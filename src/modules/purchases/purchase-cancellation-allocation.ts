import { createHash } from "node:crypto";
import { Prisma } from "../../../generated/prisma/client.js";
import { ApiError } from "../../shared/errors.js";
import { supplierPurchaseSettlement, netSupplierPayment, netSupplierReallocation } from "../payments/supplier-balance.js";
import { purchaseCancellationBlockers } from "./purchase-eligibility.js";

const zero = () => new Prisma.Decimal(0);
type RefundLine = { originalPaymentId: string; amount: number | string };

export async function calculatePurchaseCancellationPlan(tx: Prisma.TransactionClient, purchaseId: string, input: any) {
  const purchase = await tx.purchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true, supplierId: true, purchaseNumber: true, supplierInvoiceNumber: true, totalAmount: true, status: true,
      items: { select: {
        id: true, productId: true,
        product: { select: { name: true } },
        inventoryBatch: { select: { id: true, productId: true, purchaseItemId: true, source: true } },
      } },
      payments: { select: {
        id: true, purchaseId: true, supplierId: true, paymentGroupId: true, amount: true,
        reversals: { select: { amount: true } },
        transferDecisions: { select: { wasTransferred: true } },
      } },
      incomingPaymentReallocations: { select: {
        id: true, sourcePurchaseId: true, targetPurchaseId: true, originalPaymentId: true,
        predecessorReallocationId: true, amount: true,
        reversals: { select: { amount: true } },
        originalPayment: { select: { id: true, paymentGroupId: true } },
      } },
      supplierCreditApplications: { where: { reversals: { none: {} } }, select: { id: true, amount: true } },
    },
  });
  if (!purchase) throw new ApiError(404, "Purchase not found");
  if (purchase.status !== "POSTED") throw new ApiError(409, "Only posted purchases can be cancelled");
  const blockers = purchaseCancellationBlockers(purchase);
  if (blockers.length) throw new ApiError(409, `Cannot cancel purchase: ${blockers.map((entry: any) => `${entry.productName} ${entry.reason}`).join(" ")}`);
  const reason = String(input.reason ?? "").trim();
  if (!reason) throw new ApiError(400, "Cancellation reason is required");

  const paymentGroups = new Map<string, { key: string; paymentGroupId: string | null; paymentIds: string[]; targetPayments: typeof purchase.payments }>();
  for (const payment of purchase.payments) {
    const key = payment.paymentGroupId ? `group:${payment.paymentGroupId}` : `payment:${payment.id}`;
    const group = paymentGroups.get(key) ?? { key, paymentGroupId: payment.paymentGroupId, paymentIds: [], targetPayments: [] };
    group.paymentIds.push(payment.id);
    group.targetPayments.push(payment);
    paymentGroups.set(key, group);
  }
  const decisionByKey = new Map<string, boolean>();
  for (const decision of input.paymentGroupDecisions ?? []) {
    const key = decision.paymentGroupId ? `group:${decision.paymentGroupId}` : decision.paymentId ? `payment:${decision.paymentId}` : "";
    if (!key || !paymentGroups.has(key) || decisionByKey.has(key)) throw new ApiError(400, "Choose whether each supplier payment group was actually transferred");
    decisionByKey.set(key, decision.wasTransferred);
  }
  if (decisionByKey.size !== paymentGroups.size) throw new ApiError(400, "Confirm whether each supplier payment group was actually transferred");

  const paymentGroupIds = [...new Set([...paymentGroups.values()].flatMap((group) => group.paymentGroupId ? [group.paymentGroupId] : []))];
  const standalonePaymentIds = [...new Set([...paymentGroups.values()].flatMap((group) => group.paymentGroupId ? [] : group.paymentIds))];
  const groupRows = purchase.payments.length ? await tx.supplierPayment.findMany({
    where: { OR: [
      ...(paymentGroupIds.length ? [{ paymentGroupId: { in: paymentGroupIds } }] : []),
      ...(standalonePaymentIds.length ? [{ id: { in: standalonePaymentIds } }] : []),
    ] },
    select: {
      id: true, purchaseId: true, supplierId: true, paymentGroupId: true, amount: true,
      reversals: { select: { amount: true } },
      transferDecisions: { select: { wasTransferred: true } },
    },
  }) : [];
  const groupRowsByKey = new Map<string, typeof groupRows>();
  for (const payment of groupRows) {
    const key = payment.paymentGroupId ? `group:${payment.paymentGroupId}` : `payment:${payment.id}`;
    groupRowsByKey.set(key, [...(groupRowsByKey.get(key) ?? []), payment]);
  }
  for (const group of paymentGroups.values()) {
    const rows = groupRowsByKey.get(group.key) ?? [];
    if (!rows.some((row) => group.paymentIds.includes(row.id)) || rows.some((row) => row.supplierId !== purchase.supplierId)) throw new ApiError(409, "Supplier payment allocations changed; refresh and try again");
    const existingDecisionValues = new Set(rows.flatMap((row) => row.transferDecisions.map((decision) => decision.wasTransferred)));
    if (existingDecisionValues.size > 1 || (existingDecisionValues.size === 1 && !existingDecisionValues.has(decisionByKey.get(group.key)!))) throw new ApiError(409, "This supplier payment group already has a different transfer decision");
  }

  const sources: Array<{ originalPaymentId: string; predecessorReallocationId: string | null; amount: Prisma.Decimal }> = [];
  for (const payment of purchase.payments) {
    const key = payment.paymentGroupId ? `group:${payment.paymentGroupId}` : `payment:${payment.id}`;
    if (decisionByKey.get(key)) {
      const amount = netSupplierPayment(payment);
      if (amount.gt(0)) sources.push({ originalPaymentId: payment.id, predecessorReallocationId: null, amount });
    }
  }
  for (const reallocation of purchase.incomingPaymentReallocations) {
    const amount = netSupplierReallocation(reallocation);
    if (amount.gt(0)) sources.push({ originalPaymentId: reallocation.originalPaymentId, predecessorReallocationId: reallocation.id, amount });
  }
  const availableByPayment = new Map<string, Prisma.Decimal>();
  for (const source of sources) availableByPayment.set(source.originalPaymentId, (availableByPayment.get(source.originalPaymentId) ?? zero()).add(source.amount));

  const refundNow = (input.refundNow ?? []) as RefundLine[];
  const refundPending = (input.refundPending ?? []) as RefundLine[];
  const sumByPayment = (lines: RefundLine[]) => {
    const sums = new Map<string, Prisma.Decimal>();
    for (const line of lines) sums.set(line.originalPaymentId, (sums.get(line.originalPaymentId) ?? zero()).add(new Prisma.Decimal(line.amount)));
    return sums;
  };
  const refundNowByPayment = sumByPayment(refundNow);
  const refundPendingByPayment = sumByPayment(refundPending);
  const paymentGroupById = new Map<string, string | null>([
    ...purchase.payments.map((payment) => [payment.id, payment.paymentGroupId] as const),
    ...purchase.incomingPaymentReallocations.map((row) => [row.originalPayment.id, row.originalPayment.paymentGroupId] as const),
  ]);
  for (const paymentId of new Set([...refundNowByPayment.keys(), ...refundPendingByPayment.keys()])) {
    const paymentGroupId = paymentGroupById.get(paymentId);
    if (!paymentGroupById.has(paymentId) || !availableByPayment.has(paymentId)) throw new ApiError(400, "Each refund must link to transferred payment funds currently allocated to this purchase");
    const key = paymentGroupId ? `group:${paymentGroupId}` : `payment:${paymentId}`;
    if (paymentGroups.has(key) && !decisionByKey.get(key)) throw new ApiError(400, "A refund can only be recorded when that payment was actually transferred");
    const requested = (refundNowByPayment.get(paymentId) ?? zero()).add(refundPendingByPayment.get(paymentId) ?? zero());
    if (requested.gt(availableByPayment.get(paymentId)!)) throw new ApiError(400, "Refund amounts cannot exceed the transferred amount currently allocated to this purchase");
  }

  const targets = sources.length ? await tx.purchase.findMany({
    where: { supplierId: purchase.supplierId, status: "POSTED", id: { not: purchaseId } },
    orderBy: [{ purchaseDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true, purchaseNumber: true, supplierInvoiceNumber: true, totalAmount: true,
      payments: { select: { amount: true, reversals: { select: { amount: true } } } },
      incomingPaymentReallocations: { select: { amount: true, reversals: { select: { amount: true } } } },
      supplierCreditApplications: { select: { amount: true, reversals: { select: { id: true } } } },
    },
  }) : [];
  const dueByPurchase = new Map(targets.map((target) => [target.id, supplierPurchaseSettlement(target).outstanding]));
  const reallocations: Array<{ originalPaymentId: string; predecessorReallocationId: string | null; targetPurchaseId: string; amount: Prisma.Decimal }> = [];
  const refundPendingByPaymentFinal = new Map<string, Prisma.Decimal>();
  const refundNowRemainingByPayment = new Map(refundNowByPayment);
  const refundPendingRemainingByPayment = new Map(refundPendingByPayment);
  const refundNowTotal = refundNow.reduce((sum, line) => sum.add(new Prisma.Decimal(line.amount)), zero());
  let pendingTotal = refundPending.reduce((sum, line) => sum.add(new Prisma.Decimal(line.amount)), zero());
  for (const source of sources) {
    const nowForSource = Prisma.Decimal.min(source.amount, refundNowRemainingByPayment.get(source.originalPaymentId) ?? zero());
    refundNowRemainingByPayment.set(source.originalPaymentId, (refundNowRemainingByPayment.get(source.originalPaymentId) ?? zero()).sub(nowForSource));
    const pendingCapacity = source.amount.sub(nowForSource);
    const pendingForSource = Prisma.Decimal.min(pendingCapacity, refundPendingRemainingByPayment.get(source.originalPaymentId) ?? zero());
    refundPendingRemainingByPayment.set(source.originalPaymentId, (refundPendingRemainingByPayment.get(source.originalPaymentId) ?? zero()).sub(pendingForSource));
    const reserved = nowForSource.add(pendingForSource);
    let remaining = source.amount.sub(reserved);
    for (const target of targets) {
      if (remaining.isZero()) break;
      const due = dueByPurchase.get(target.id) ?? zero();
      if (due.isZero()) continue;
      const allocation = Prisma.Decimal.min(due, remaining);
      if (allocation.gt(0)) {
        reallocations.push({ originalPaymentId: source.originalPaymentId, predecessorReallocationId: source.predecessorReallocationId, targetPurchaseId: target.id, amount: allocation });
        dueByPurchase.set(target.id, due.sub(allocation));
        remaining = remaining.sub(allocation);
      }
    }
    pendingTotal = pendingTotal.add(remaining);
    const pendingForPayment = (refundPendingByPaymentFinal.get(source.originalPaymentId) ?? zero()).add(pendingForSource).add(remaining);
    refundPendingByPaymentFinal.set(source.originalPaymentId, pendingForPayment);
  }
  if ([...refundNowRemainingByPayment.values(), ...refundPendingRemainingByPayment.values()].some((remaining) => remaining.gt(0)))
    throw new ApiError(400, "Refund exceeds the transferred amount currently allocated to this purchase");
  const refundPendingTotal = pendingTotal;
  const transferredTotal = [...availableByPayment.values()].reduce((sum, value) => sum.add(value), zero());
  const allocatedTotal = reallocations.reduce((sum, row) => sum.add(row.amount), zero());
  const expected = {
    purchaseId,
    reason,
    paymentGroupDecisions: [...decisionByKey.entries()].sort(([a], [b]) => a.localeCompare(b)),
    sourceAmounts: [...availableByPayment.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, amount]) => [id, amount.toFixed(2)]),
    refundNow: refundNow.map((line) => ({ originalPaymentId: line.originalPaymentId, amount: new Prisma.Decimal(line.amount).toFixed(2), method: (line as any).method ?? null, reference: (line as any).reference ?? null })).sort((a, b) => a.originalPaymentId.localeCompare(b.originalPaymentId)),
    refundPending: refundPending.map((line) => ({ originalPaymentId: line.originalPaymentId, amount: new Prisma.Decimal(line.amount).toFixed(2) })).sort((a, b) => a.originalPaymentId.localeCompare(b.originalPaymentId)),
    reallocations: reallocations.map((row) => ({ ...row, amount: row.amount.toFixed(2) })),
    refundPendingTotal: refundPendingTotal.toFixed(2),
    refundDate: input.refundDate ? new Date(input.refundDate).toISOString() : null,
  };
  const previewToken = createHash("sha256").update(JSON.stringify(expected)).digest("hex");
  return { purchase, paymentGroups, decisionByKey, groupRowsByKey, sources, availableByPayment, refundNow, refundPending, refundNowByPayment, refundPendingByPayment, refundPendingByPaymentFinal, refundNowTotal, refundPendingTotal, transferredTotal, allocatedTotal, reallocations, targets, previewToken };
}

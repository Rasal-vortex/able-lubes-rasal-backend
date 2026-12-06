import { createHash } from "node:crypto";
import { Prisma } from "../../../generated/prisma/client.js";
import { ApiError } from "../../shared/errors.js";
import { supplierPurchaseSettlement, netSupplierPayment, netSupplierReallocation } from "../payments/supplier-balance.js";
import { purchaseCancellationBlockers } from "./purchase-eligibility.js";
import { resolveDefaultBranch } from "../../shared/branch.js";

const zero = () => new Prisma.Decimal(0);
type RefundLine = { originalPaymentId: string; amount: number | string };

async function loadPurchaseSettlements(tx: Prisma.TransactionClient, purchaseIds: string[]) {
  if (!purchaseIds.length) return new Map<string, { payments: any[]; incomingPaymentReallocations: any[]; supplierCreditApplications: any[] }>();
  const payments = await tx.supplierPayment.findMany({ where: { purchaseId: { in: purchaseIds } }, select: { id: true, purchaseId: true, supplierId: true, branchId: true, paymentGroupId: true, amount: true } });
  const paymentIds = payments.map((row) => row.id);
  const paymentReversals = paymentIds.length ? await tx.supplierPaymentReversal.findMany({ where: { originalPaymentId: { in: paymentIds } }, select: { originalPaymentId: true, amount: true } }) : [];
  const reallocations = await tx.supplierPaymentReallocation.findMany({ where: { targetPurchaseId: { in: purchaseIds } }, select: { id: true, targetPurchaseId: true, sourcePurchaseId: true, originalPaymentId: true, predecessorReallocationId: true, amount: true } });
  const reallocationIds = reallocations.map((row) => row.id);
  const reallocationReversals = reallocationIds.length ? await tx.supplierPaymentReallocationReversal.findMany({ where: { reallocationId: { in: reallocationIds } }, select: { reallocationId: true, amount: true } }) : [];
  const originalPaymentIds = [...new Set(reallocations.map((row) => row.originalPaymentId))];
  const originalPayments = originalPaymentIds.length ? await tx.supplierPayment.findMany({ where: { id: { in: originalPaymentIds } }, select: { id: true, paymentGroupId: true } }) : [];
  const creditApplications = await tx.supplierCreditApplication.findMany({ where: { purchaseId: { in: purchaseIds } }, select: { id: true, purchaseId: true, amount: true } });
  const creditApplicationIds = creditApplications.map((row) => row.id);
  const creditApplicationReversals = creditApplicationIds.length ? await tx.supplierCreditApplicationReversal.findMany({ where: { applicationId: { in: creditApplicationIds } }, select: { applicationId: true } }) : [];
  return new Map(purchaseIds.map((purchaseId) => [purchaseId, {
    payments: payments.filter((row) => row.purchaseId === purchaseId).map((row) => ({ ...row, reversals: paymentReversals.filter((reversal) => reversal.originalPaymentId === row.id) })),
    incomingPaymentReallocations: reallocations.filter((row) => row.targetPurchaseId === purchaseId).map((row) => ({ ...row, reversals: reallocationReversals.filter((reversal) => reversal.reallocationId === row.id), originalPayment: originalPayments.find((payment) => payment.id === row.originalPaymentId) ?? null })),
    supplierCreditApplications: creditApplications.filter((row) => row.purchaseId === purchaseId).map((row) => ({ ...row, reversals: creditApplicationReversals.filter((reversal) => reversal.applicationId === row.id) })),
  }]));
}

export async function calculatePurchaseCancellationPlan(tx: Prisma.TransactionClient, purchaseId: string, input: any) {
  const branch = await resolveDefaultBranch(tx);
  const purchaseBase = await tx.purchase.findUnique({
    where: { id: purchaseId },
    select: {
      id: true, branchId: true, supplierId: true, purchaseNumber: true, supplierInvoiceNumber: true, totalAmount: true, status: true,
    },
  });
  if (!purchaseBase) throw new ApiError(404, "Purchase not found");
  const itemRows = await tx.purchaseItem.findMany({ where: { purchaseId }, select: { id: true, productId: true } });
  const products = itemRows.length ? await tx.product.findMany({ where: { id: { in: [...new Set(itemRows.map((item) => item.productId))] } }, select: { id: true, name: true, branchId: true } }) : [];
  const purchaseItemIds = itemRows.map((item) => item.id);
  const batches = purchaseItemIds.length ? await tx.inventoryBatch.findMany({ where: { purchaseItemId: { in: purchaseItemIds } }, select: { id: true, productId: true, purchaseItemId: true, source: true } }) : [];
  const settlementByPurchase = await loadPurchaseSettlements(tx, [purchaseId]);
  const purchaseSettlement = settlementByPurchase.get(purchaseId)!;
  const paymentIdsForSale = purchaseSettlement.payments.map((row: any) => row.id);
  const paymentDecisions = paymentIdsForSale.length ? await tx.supplierPaymentTransferDecision.findMany({ where: { originalPaymentId: { in: paymentIdsForSale } }, select: { originalPaymentId: true, wasTransferred: true } }) : [];
  const purchase = {
    ...purchaseBase,
    items: itemRows.map((item) => ({ ...item, product: products.find((product) => product.id === item.productId)!, inventoryBatch: batches.find((batch) => batch.purchaseItemId === item.id) ?? null })),
    payments: purchaseSettlement.payments.map((payment: any) => ({ ...payment, transferDecisions: paymentDecisions.filter((decision) => decision.originalPaymentId === payment.id) })),
    incomingPaymentReallocations: purchaseSettlement.incomingPaymentReallocations,
    supplierCreditApplications: purchaseSettlement.supplierCreditApplications.filter((application: any) => application.reversals.length === 0),
  };
  if (purchase.branchId !== branch.id || purchase.items.some((item) => item.product.branchId !== branch.id || (item.inventoryBatch && item.inventoryBatch.productId !== item.productId))) throw new ApiError(409, "This purchase or its inventory does not belong to the configured branch");
  if (purchase.status !== "POSTED") throw new ApiError(409, "Only posted purchases can be cancelled");
  const blockers = purchaseCancellationBlockers(purchase);
  if (blockers.length) throw new ApiError(409, `Cannot cancel purchase: ${blockers.map((entry: any) => `${entry.productName} ${entry.reason}`).join(" ")}`);
  const reason = String(input.reason ?? "").trim();
  if (!reason) throw new ApiError(400, "Cancellation reason is required");

  const paymentGroups = new Map<string, { key: string; paymentGroupId: string | null; paymentIds: string[]; targetPayments: typeof purchase.payments }>();
  for (const payment of purchase.payments) {
    const key = payment.paymentGroupId ? `group:${payment.paymentGroupId}` : `payment:${payment.id}`;
    const group: { key: string; paymentGroupId: string | null; paymentIds: string[]; targetPayments: typeof purchase.payments } =
      paymentGroups.get(key) ?? { key, paymentGroupId: payment.paymentGroupId, paymentIds: [], targetPayments: [] };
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
  const groupRowsBase = purchase.payments.length ? await tx.supplierPayment.findMany({
    where: { OR: [
      ...(paymentGroupIds.length ? [{ paymentGroupId: { in: paymentGroupIds } }] : []),
      ...(standalonePaymentIds.length ? [{ id: { in: standalonePaymentIds } }] : []),
    ] },
    select: {
      id: true, branchId: true, purchaseId: true, supplierId: true, paymentGroupId: true, amount: true,
    },
  }) : [];
  const groupPaymentIds = groupRowsBase.map((row) => row.id);
  const groupReversals = groupPaymentIds.length ? await tx.supplierPaymentReversal.findMany({ where: { originalPaymentId: { in: groupPaymentIds } }, select: { originalPaymentId: true, amount: true } }) : [];
  const groupDecisions = groupPaymentIds.length ? await tx.supplierPaymentTransferDecision.findMany({ where: { originalPaymentId: { in: groupPaymentIds } }, select: { originalPaymentId: true, wasTransferred: true } }) : [];
  const groupRows = groupRowsBase.map((row) => ({ ...row, reversals: groupReversals.filter((reversal) => reversal.originalPaymentId === row.id), transferDecisions: groupDecisions.filter((decision) => decision.originalPaymentId === row.id) }));
  const groupRowsByKey = new Map<string, typeof groupRows>();
  for (const payment of groupRows) {
    const key = payment.paymentGroupId ? `group:${payment.paymentGroupId}` : `payment:${payment.id}`;
    groupRowsByKey.set(key, [...(groupRowsByKey.get(key) ?? []), payment]);
  }
  for (const group of paymentGroups.values()) {
    const rows = groupRowsByKey.get(group.key) ?? [];
    if (!rows.some((row) => group.paymentIds.includes(row.id)) || rows.some((row) => row.supplierId !== purchase.supplierId || row.branchId !== purchase.branchId)) throw new ApiError(409, "Supplier payment allocations changed; refresh and try again");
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

  const targetRows = sources.length ? await tx.purchase.findMany({
    where: { branchId: purchase.branchId, supplierId: purchase.supplierId, status: "POSTED", id: { not: purchaseId } },
    orderBy: [{ purchaseDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: {
      id: true, purchaseNumber: true, supplierInvoiceNumber: true, totalAmount: true,
    },
  }) : [];
  const targetSettlementByPurchase = await loadPurchaseSettlements(tx, targetRows.map((row) => row.id));
  const targets = targetRows.map((row) => ({ ...row, ...targetSettlementByPurchase.get(row.id)! }));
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

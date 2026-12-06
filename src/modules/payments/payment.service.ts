import { Prisma } from "../../../generated/prisma/client.js";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../shared/errors.js";
import { paymentModel } from "./payment.model.js";
import { supplierPurchaseSettlement } from "./supplier-balance.js";
import { paymentSerializer } from "./payment.serializer.js";
import { resolveDefaultBranch } from "../../shared/branch.js";
const amount = (value: Prisma.Decimal | number | string) => new Prisma.Decimal(value);

export async function recordCustomerPayment(input: any) {
  const resolveIdempotentPayment = async (payment: any) => {
    if (!payment) return null;
    const matches =
      payment.saleId === input.saleId &&
      payment.customerId === (input.customerId ?? payment.customerId) &&
      payment.method === input.method &&
      amount(payment.amount).eq(amount(input.amount));
    if (!matches) throw new ApiError(409, "This payment request key was already used for different payment details");
    return paymentSerializer(payment);
  };

  try {
    return await prisma.$transaction(
      async (tx) => {
        const branch = await resolveDefaultBranch(tx);
        if (input.idempotencyKey) {
          const prior = await tx.customerPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
          const resolved = await resolveIdempotentPayment(prior);
          if (resolved) return resolved;
        }
        const sale = await paymentModel.sale(input.saleId, tx);
      if (!sale || sale.status !== "POSTED")
        throw new ApiError(404, "Posted sale not found");
      if (sale.branchId !== branch.id) throw new ApiError(409, "This sale does not belong to the configured branch");
      if (input.customerId && sale.customerId !== input.customerId)
        throw new ApiError(
          400,
          "Payment customer must match the invoice customer",
        );
      const payments = await paymentModel.salePayments(sale.id, tx);
      const authoritativeBillAmount = sale.creditBill?.billAmount ?? sale.totalAmount;
      const outstanding = Prisma.Decimal.max(
        amount(0),
        authoritativeBillAmount.sub(payments._sum.amount ?? amount(0)),
      );
      const paymentAmount = amount(input.amount);
      if (paymentAmount.gt(outstanding))
        throw new ApiError(
          400,
          "Payment exceeds the invoice outstanding amount",
        );
      let paymentNotes = input.notes;
      if (input.method === "STORE_CREDIT") {
        if (!sale.customerId) throw new ApiError(400, "Store credit requires a registered customer");
        const balances = await tx.customerStoreCreditTransaction.groupBy({
          by: ["type"],
          where: { customerId: sale.customerId },
          _sum: { amount: true },
        });
        const available = balances.reduce((balance, row) => balance.add(row.type === "CREDIT" ? row._sum.amount ?? amount(0) : (row._sum.amount ?? amount(0)).neg()), amount(0));
        if (paymentAmount.gt(available)) throw new ApiError(400, "Store credit exceeds the customer's available balance");
      }
      if (input.method === "COUPON") {
        const couponCode = /^Coupon code: (.+)$/.exec(input.notes ?? "")?.[1];
        if (couponCode) {
          const recordedCoupon = await tx.coupon.findUnique({
            where: { code: couponCode },
            select: { id: true },
          });
          if (recordedCoupon)
            throw new ApiError(
              409,
              "Use an unrecorded coupon code for a split sale payment",
            );
          const priorRedemption = await tx.customerPayment.findFirst({
            where: { method: "COUPON", notes: `Coupon code: ${couponCode}` },
            select: { id: true },
          });
          if (priorRedemption)
            throw new ApiError(409, "This coupon code has already been used");
        } else {
          // Keep code-less coupon value distinct from code-based coupon redemptions.
          paymentNotes = "Coupon payment (no code)";
        }
      }
      const paymentDate = input.paymentDate ?? new Date();
      const payment = await paymentModel.createCustomerPayment(
        {
          ...input,
          branchId: sale.branchId,
          customerId: sale.customerId,
          paymentDate,
          amount: paymentAmount,
          notes: paymentNotes,
        },
        tx,
      );
      if (input.method === "STORE_CREDIT") {
        await tx.customerStoreCreditTransaction.create({
          data: { branchId: sale.branchId, customerId: sale.customerId!, type: "DEBIT", amount: paymentAmount, saleId: sale.id, paymentId: payment.id },
        });
      }
      await paymentModel.setSalePaymentStatus(
        sale.id,
        paymentAmount.eq(outstanding) ? "PAID" : "PARTIALLY_PAID",
        tx,
        paymentAmount.eq(outstanding) && !sale.settledAt ? paymentDate : undefined,
      );
      return paymentSerializer(payment);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (input.idempotencyKey && error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) {
      const prior = await prisma.customerPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      const resolved = await resolveIdempotentPayment(prior);
      if (resolved) return resolved;
    }
    throw error;
  }
}

export async function createPurchaseInitialPayment(
  tx: Prisma.TransactionClient,
  input: { supplierId: string; purchaseId: string; amount: Prisma.Decimal; method: "CASH" | "UPI"; notes?: string },
) {
  const branch = await resolveDefaultBranch(tx);
  const purchase = await tx.purchase.findUnique({
    where: { id: input.purchaseId },
    select: { id: true, branchId: true, supplierId: true, status: true, totalAmount: true },
  });
  if (!purchase || purchase.status !== "POSTED") throw new ApiError(409, "The new purchase is not available for payment");
  if (purchase.branchId !== branch.id) throw new ApiError(409, "This purchase does not belong to the configured branch");
  if (purchase.supplierId !== input.supplierId) throw new ApiError(400, "Payment supplier must match the purchase supplier");
  const [payments, incomingPaymentReallocations, supplierCreditApplications] = await (async () => {
    const payments = await tx.supplierPayment.findMany({
      where: { purchaseId: purchase.id },
      select: { amount: true, reversals: { select: { amount: true } } },
    });
    const incomingPaymentReallocations = await tx.supplierPaymentReallocation.findMany({
      where: { targetPurchaseId: purchase.id },
      select: { amount: true, reversals: { select: { amount: true } } },
    });
    const supplierCreditApplications = await tx.supplierCreditApplication.findMany({
      where: { purchaseId: purchase.id },
      select: { amount: true, reversals: { select: { id: true } } },
    });
    return [payments, incomingPaymentReallocations, supplierCreditApplications] as const;
  })();
  const settlement = supplierPurchaseSettlement({
    totalAmount: purchase.totalAmount,
    payments,
    incomingPaymentReallocations,
    supplierCreditApplications,
  });
  if (input.amount.lte(0) || input.amount.gt(settlement.outstanding))
    throw new ApiError(400, "Initial payment cannot exceed the purchase's remaining balance");
  return paymentModel.createSupplierPayment({
    branchId: purchase.branchId,
    supplierId: purchase.supplierId,
    purchaseId: purchase.id,
    paymentGroupId: randomUUID(),
    amount: input.amount,
    paymentDate: new Date(),
    method: input.method,
    notes: input.notes,
  }, tx);
}

export async function recordSupplierPayment(input: any) {
  const tenders: Array<{ method: "CASH" | "UPI"; amount: Prisma.Decimal }> = input.tenders
    ? input.tenders.map((tender: { method: "CASH" | "UPI"; amount: number | string }) => ({ method: tender.method, amount: amount(tender.amount) }))
    : [{ method: input.method, amount: amount(input.amount) }];
  const requestHash = createHash("sha256").update(JSON.stringify({
    supplierId: input.supplierId,
    purchaseId: input.purchaseId,
    tenders: tenders.map((tender) => ({ method: tender.method, amount: tender.amount.toFixed(2) })),
    paymentDate: input.paymentDate ? new Date(input.paymentDate).toISOString() : null,
    notes: input.notes ?? null,
    receiptNumber: input.receiptNumber ?? null,
  })).digest("hex");

  const resolvePrior = async (db: typeof prisma | Prisma.TransactionClient) => {
    const anchor = await db.supplierPayment.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (!anchor) return null;
    if (anchor.supplierId !== input.supplierId || anchor.requestHash !== requestHash)
      throw new ApiError(409, "This payment request key was already used for different payment details");
    const payments = await db.supplierPayment.findMany({
      where: { paymentGroupId: input.idempotencyKey },
      include: { purchase: { select: { purchaseNumber: true } } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return {
      paymentGroupId: input.idempotencyKey,
      supplierId: input.supplierId,
      amount: payments.reduce((total, payment) => total.add(payment.amount), amount(0)).toFixed(2),
      allocations: payments.map((payment) => ({
        purchaseId: payment.purchaseId,
        purchaseNumber: payment.purchase?.purchaseNumber ?? "",
        method: payment.method,
        amount: payment.amount.toFixed(2),
      })),
      payments: payments.map(paymentSerializer),
    };
  };

  try {
    return await prisma.$transaction(
      async (tx) => {
        const branch = await resolveDefaultBranch(tx);
        const prior = await resolvePrior(tx);
        if (prior) return prior;
      const reusedGroup = await tx.supplierPayment.findFirst({ where: { paymentGroupId: input.idempotencyKey }, select: { id: true } });
      if (reusedGroup) throw new ApiError(409, "This payment request key is already associated with another payment group");
      const selectedPurchase = await tx.purchase.findUnique({
        where: { id: input.purchaseId },
        select: { id: true, branchId: true, supplierId: true, status: true },
      });
      if (!selectedPurchase || selectedPurchase.status !== "POSTED")
        throw new ApiError(404, "Posted purchase not found");
      if (selectedPurchase.supplierId !== input.supplierId)
        throw new ApiError(
          400,
          "Payment supplier must match the purchase supplier",
        );
      if (selectedPurchase.branchId !== branch.id) throw new ApiError(409, "This purchase does not belong to the configured branch");
      const paymentAmount = tenders.reduce(
        (total, tender) => total.add(tender.amount),
        amount(0),
      );
      const purchases = await tx.purchase.findMany({
        where: { supplierId: input.supplierId, status: "POSTED", branchId: branch.id },
        orderBy: [{ purchaseDate: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        select: { id: true, purchaseNumber: true, totalAmount: true },
      });
      const purchaseIds = purchases.map((purchase) => purchase.id);
      const paymentRows = purchaseIds.length ? await tx.supplierPayment.findMany({ where: { purchaseId: { in: purchaseIds } }, select: { id: true, purchaseId: true, amount: true } }) : [];
      const paymentReversalRows = paymentRows.length ? await tx.supplierPaymentReversal.findMany({ where: { originalPaymentId: { in: paymentRows.map((row) => row.id) } }, select: { originalPaymentId: true, amount: true } }) : [];
      const reallocationRows = purchaseIds.length ? await tx.supplierPaymentReallocation.findMany({ where: { targetPurchaseId: { in: purchaseIds } }, select: { id: true, targetPurchaseId: true, amount: true } }) : [];
      const reallocationReversalRows = reallocationRows.length ? await tx.supplierPaymentReallocationReversal.findMany({ where: { reallocationId: { in: reallocationRows.map((row) => row.id) } }, select: { reallocationId: true, amount: true } }) : [];
      const creditApplicationRows = purchaseIds.length ? await tx.supplierCreditApplication.findMany({ where: { purchaseId: { in: purchaseIds } }, select: { id: true, purchaseId: true, amount: true } }) : [];
      const creditApplicationReversalRows = creditApplicationRows.length ? await tx.supplierCreditApplicationReversal.findMany({ where: { applicationId: { in: creditApplicationRows.map((row) => row.id) } }, select: { applicationId: true } }) : [];
      const settlements = new Map(purchases.map((purchase) => {
        const payments = paymentRows.filter((row) => row.purchaseId === purchase.id).map((row) => ({
          amount: row.amount,
          reversals: paymentReversalRows.filter((reversal) => reversal.originalPaymentId === row.id),
        }));
        const incomingPaymentReallocations = reallocationRows.filter((row) => row.targetPurchaseId === purchase.id).map((row) => ({
          amount: row.amount,
          reversals: reallocationReversalRows.filter((reversal) => reversal.reallocationId === row.id),
        }));
        const supplierCreditApplications = creditApplicationRows.filter((row) => row.purchaseId === purchase.id).map((row) => ({
          amount: row.amount,
          reversals: creditApplicationReversalRows.filter((reversal) => reversal.applicationId === row.id),
        }));
        return [purchase.id, supplierPurchaseSettlement({ ...purchase, payments, incomingPaymentReallocations, supplierCreditApplications })];
      }));
      const outstandingByPurchase = new Map<string, Prisma.Decimal>();
      for (const purchase of purchases) {
        outstandingByPurchase.set(purchase.id, settlements.get(purchase.id)!.outstanding);
      }
      const allocations: Array<{
        purchaseId: string;
        purchaseNumber: string;
        method: "CASH" | "UPI";
        amount: Prisma.Decimal;
      }> = [];
      for (const tender of tenders) {
        let remainingTender = tender.amount;
        for (const purchase of purchases) {
          const outstanding =
            outstandingByPurchase.get(purchase.id) ?? amount(0);
          if (outstanding.isZero()) continue;
          const allocation = Prisma.Decimal.min(outstanding, remainingTender);
          if (allocation.gt(0)) {
            allocations.push({
              purchaseId: purchase.id,
              purchaseNumber: purchase.purchaseNumber,
              method: tender.method,
              amount: allocation,
            });
            outstandingByPurchase.set(purchase.id, outstanding.sub(allocation));
            remainingTender = remainingTender.sub(allocation);
          }
          if (remainingTender.isZero()) break;
        }
        if (remainingTender.gt(0))
          throw new ApiError(
            400,
            "Payment exceeds this supplier's total outstanding balance",
          );
      }
      // Serialize payment allocation against purchase cancellation by writing
      // the same purchase rows, conditionally requiring them to remain posted.
      for (const purchaseId of [...new Set(allocations.map((allocation) => allocation.purchaseId))]) {
        const locked = await tx.purchase.updateMany({
          where: { id: purchaseId, status: "POSTED" },
          data: { updatedAt: new Date() },
        });
        if (locked.count !== 1)
          throw new ApiError(409, "A purchase changed while recording payment; refresh and retry");
      }
      const paymentGroupId = input.idempotencyKey;
      const payments = [];
      for (const [index, allocation] of allocations.entries()) {
        payments.push(await tx.supplierPayment.create({
            data: {
              branchId: selectedPurchase.branchId,
              ...(index === 0 ? { idempotencyKey: input.idempotencyKey, requestHash } : {}),
              supplierId: input.supplierId,
              purchaseId: allocation.purchaseId,
              paymentGroupId,
              amount: allocation.amount,
              paymentDate: input.paymentDate ? new Date(input.paymentDate) : new Date(),
              method: allocation.method,
              notes: input.notes,
              receiptNumber: input.receiptNumber,
            },
          }));
      }
      return {
        paymentGroupId,
        supplierId: input.supplierId,
        amount: paymentAmount.toFixed(2),
        allocations: allocations.map((allocation) => ({
          purchaseId: allocation.purchaseId,
          purchaseNumber: allocation.purchaseNumber,
          method: allocation.method,
          amount: allocation.amount.toFixed(2),
        })),
        payments: payments.map(paymentSerializer),
      };
    },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) {
      const prior = await resolvePrior(prisma);
      if (prior) return prior;
      if (error.code === "P2034") throw new ApiError(409, "Supplier payment allocation changed concurrently; retry the same payment request");
    }
    throw error;
  }
}

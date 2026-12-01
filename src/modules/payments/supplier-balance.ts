import { Prisma } from "../../../generated/prisma/client.js";
import { ApiError } from "../../shared/errors.js";

const zero = () => new Prisma.Decimal(0);

export const netSupplierPayment = (payment: { amount: Prisma.Decimal; reversals?: Array<{ amount: Prisma.Decimal }> }) => {
  const net = payment.amount.sub((payment.reversals ?? []).reduce((sum, row) => sum.add(row.amount), zero()));
  if (net.isNegative()) throw new ApiError(409, "Supplier payment reversals exceed the original payment; reconcile the payment history before continuing.");
  return net;
};

export const netSupplierReallocation = (reallocation: { amount: Prisma.Decimal; reversals?: Array<{ amount: Prisma.Decimal }> }) => {
  const net = reallocation.amount.sub((reallocation.reversals ?? []).reduce((sum, row) => sum.add(row.amount), zero()));
  if (net.isNegative()) throw new ApiError(409, "Supplier payment reallocation reversals exceed the allocation; reconcile the payment history before continuing.");
  return net;
};

export const netSupplierCredit = (credit: { amount: Prisma.Decimal; applications?: Array<{ amount: Prisma.Decimal; reversals?: unknown[] }>; reversals?: Array<{ amount: Prisma.Decimal }>; reconciliations?: Array<{ amount: Prisma.Decimal }> }) => {
  const applied = (credit.applications ?? []).reduce((sum, application) => application.reversals?.length ? sum : sum.add(application.amount), zero());
  const reversed = (credit.reversals ?? []).reduce((sum, row) => sum.add(row.amount), zero());
  const reconciled = (credit.reconciliations ?? []).reduce((sum, row) => sum.add(row.amount), zero());
  const net = credit.amount.sub(applied).sub(reversed).sub(reconciled);
  if (net.isNegative()) throw new ApiError(409, "Supplier credit applications and reconciliations exceed the recorded legacy balance; review its history.");
  return net;
};

export function supplierPurchaseSettlement(purchase: {
  totalAmount: Prisma.Decimal;
  payments?: Array<{ amount: Prisma.Decimal; reversals?: Array<{ amount: Prisma.Decimal }> }>;
  incomingPaymentReallocations?: Array<{ amount: Prisma.Decimal; reversals?: Array<{ amount: Prisma.Decimal }> }>;
  supplierCreditApplications?: Array<{ amount: Prisma.Decimal; reversals?: unknown[] }>;
}) {
  const directPaid = (purchase.payments ?? []).reduce((sum, payment) => sum.add(netSupplierPayment(payment)), zero());
  const reallocatedPaid = (purchase.incomingPaymentReallocations ?? []).reduce((sum, row) => sum.add(netSupplierReallocation(row)), zero());
  const historicalCreditApplied = (purchase.supplierCreditApplications ?? []).reduce(
    (sum, application) => application.reversals?.length ? sum : sum.add(application.amount),
    zero(),
  );
  const paid = directPaid.add(reallocatedPaid);
  const outstanding = purchase.totalAmount.sub(paid).sub(historicalCreditApplied);
  if (outstanding.isNegative()) throw new ApiError(409, "Supplier purchase allocations exceed the invoice total; reconcile its payment history before continuing.");
  return { directPaid, reallocatedPaid, historicalCreditApplied, paid, outstanding, paymentStatus: paid.add(historicalCreditApplied).gte(purchase.totalAmount) ? "PAID" as const : paid.add(historicalCreditApplied).gt(0) ? "PARTIALLY_PAID" as const : "UNPAID" as const };
}

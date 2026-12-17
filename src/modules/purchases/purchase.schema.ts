import { z } from "zod";
export const purchaseIdSchema = z.object({ id: z.uuid() });
const purchaseLineSchema = z.object({
  productId: z.uuid(),
  quantity: z
    .union([
      z.number().finite(),
      z
        .string()
        .trim()
        .regex(/^\d+(\.\d+)?$/),
    ])
    .refine(
      (v) => Number(v) > 0 && Number(v) <= 999999,
      "Quantity must be positive and within the supported range",
    ),
  supplierRate: z.coerce.number().finite().min(0.01).max(9999999999.99),
  sellingRate: z.coerce.number().finite().min(0.01).max(9999999999.99),
  mrp: z.coerce.number()
    .finite("Enter a valid MRP or leave it blank.")
    .max(9999999999.99, "Enter a valid MRP or leave it blank.")
    .refine((value) => value >= 0.01, "Enter a valid MRP or leave it blank.")
    .refine((value) => Number.isInteger(value * 100), "Enter a valid MRP or leave it blank.")
    .nullable().optional(),
}).superRefine((item, ctx) => {
  if (item.mrp != null && item.mrp < item.sellingRate) {
    ctx.addIssue({ code: "custom", path: ["mrp"], message: "MRP cannot be lower than the selling price." });
  }
});
export const createPurchaseSchema = z.object({
  idempotencyKey: z.uuid(),
  supplierId: z.uuid(),
  supplierInvoiceNumber: z.string().trim().max(100).optional(),
  purchaseDate: z.coerce.date().optional(),
  discountAmount: z.coerce.number().finite().min(0).default(0),
  initialPayment: z.object({
    amount: z.coerce.number().finite().positive().max(9999999999.99).refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-7, "Payment amount can have at most two decimal places"),
    method: z.enum(["CASH", "UPI"]),
    notes: z.string().trim().max(1000).optional(),
  }).optional(),
  items: z.array(purchaseLineSchema).min(1).max(100),
});

const supplierRefundLineSchema = z.object({
  originalPaymentId: z.uuid(),
  amount: z.coerce.number().finite().gt(0).max(9999999999.99),
  method: z.enum(["CASH", "UPI", "BANK", "OTHER"]),
  reference: z.string().trim().max(120).optional(),
});

export const cancelPurchaseSchema = z.object({
  idempotencyKey: z.uuid(),
  previewToken: z.string().length(64),
  reason: z.string().trim().min(1).max(500),
  paymentGroupDecisions: z.array(z.object({
    paymentGroupId: z.uuid().nullable().optional(),
    paymentId: z.uuid().optional(),
    wasTransferred: z.boolean(),
  }).refine((decision) => Boolean(decision.paymentGroupId) !== Boolean(decision.paymentId), {
    message: "Provide exactly one payment group ID or payment ID",
  })).max(100).default([]),
  refundNow: z.array(supplierRefundLineSchema).max(10).default([]),
  refundPending: z.array(z.object({
    originalPaymentId: z.uuid(),
    amount: z.coerce.number().finite().gt(0).max(9999999999.99),
  })).max(10).default([]),
  refundDate: z.coerce.date().optional(),
});

export const previewPurchaseCancellationSchema = cancelPurchaseSchema.omit({ idempotencyKey: true, previewToken: true });

export const settleSupplierRefundSchema = z.object({
  idempotencyKey: z.uuid(),
  settledAt: z.coerce.date().optional(),
  refunds: z.array(supplierRefundLineSchema).min(1).max(10),
});

export const reconcileSupplierCreditSchema = z.object({
  idempotencyKey: z.uuid(),
  amount: z.coerce.number().finite().positive().max(9999999999.99),
  status: z.enum(["REFUND_PENDING", "REFUND_RECEIVED"]),
  settledAt: z.coerce.date().optional(),
  method: z.enum(["CASH", "UPI", "BANK", "OTHER"]).optional(),
  reference: z.string().trim().max(120).optional(),
}).superRefine((input, ctx) => {
  if (input.status === "REFUND_RECEIVED" && !input.method)
    ctx.addIssue({ code: "custom", path: ["method"], message: "Select how the refund was received" });
});

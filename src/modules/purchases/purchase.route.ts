import { Router } from "express";
import * as c from "./purchase.controller.js";
import { cancelPurchaseSchema, createPurchaseSchema, previewPurchaseCancellationSchema, purchaseIdSchema, reconcileSupplierCreditSchema, settleSupplierRefundSchema } from "./purchase.schema.js";
import { authenticate, authorize } from "../../middlewares/auth.js";
import { validate } from "../../shared/validate.js";
const router = Router();
router.use(authenticate);
router.post("/", validate("body", createPurchaseSchema), c.create);
router.get(
  "/suppliers/:id/legacy-credits",
  authorize("ADMIN"),
  validate("params", purchaseIdSchema),
  c.listLegacySupplierCredits,
);
router.post(
  "/supplier-credits/:id/reconcile",
  authorize("ADMIN"),
  validate("params", purchaseIdSchema),
  validate("body", reconcileSupplierCreditSchema),
  c.reconcileLegacySupplierCredit,
);
router.post(
  "/:id/cancel-preview",
  authorize("ADMIN"),
  validate("params", purchaseIdSchema),
  validate("body", previewPurchaseCancellationSchema),
  c.previewCancel,
);
router.post(
  "/:id/cancel",
  authorize("ADMIN"),
  validate("params", purchaseIdSchema),
  validate("body", cancelPurchaseSchema),
  c.cancel,
);
router.post(
  "/:id/refunds/settlements",
  authorize("ADMIN"),
  validate("params", purchaseIdSchema),
  validate("body", settleSupplierRefundSchema),
  c.settleRefund,
);
export default router;

import { Router } from "express";
import * as c from "./report.controller.js";
import { dateRangeSchema, dailySalesQuerySchema, supplierLedgerParamsSchema } from "./report.schema.js";
import { validate } from "../../shared/validate.js";
import { authenticate, authorize } from "../../middlewares/auth.js";
const router = Router();
router.use(authenticate);
// Keep the sales report endpoint available to operational global search.
router.get("/sales", validate("query", dateRangeSchema), c.sales);
router.get("/purchases", authorize("ADMIN"), validate("query", dateRangeSchema), c.purchases);
router.get("/expenses", authorize("ADMIN"), validate("query", dateRangeSchema), c.expenses);
router.get("/suppliers/outstanding", authorize("ADMIN"), c.suppliers);
// Daily Sales and Party Ledger are operational screens used by Staff.
router.get("/suppliers/:id/ledger", validate("params", supplierLedgerParamsSchema), c.supplierLedger);
router.get("/daily-sales", validate("query", dailySalesQuerySchema), c.dailySales);
router.get("/profit", authorize("ADMIN"), validate("query", dateRangeSchema), c.profit);
router.get("/monthly", authorize("ADMIN"), validate("query", dateRangeSchema), c.monthly);
export default router;

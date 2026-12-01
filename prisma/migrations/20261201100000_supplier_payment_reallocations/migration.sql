CREATE TABLE "supplier_payment_reallocations" (
    "id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "cancellation_id" UUID NOT NULL,
    "original_payment_id" UUID NOT NULL,
    "source_purchase_id" UUID NOT NULL,
    "target_purchase_id" UUID NOT NULL,
    "predecessor_reallocation_id" UUID,
    "amount" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "supplier_payment_reallocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_payment_reallocations_amount_check" CHECK ("amount" > 0)
);

CREATE TABLE "supplier_payment_reallocation_reversals" (
    "id" UUID NOT NULL,
    "cancellation_id" UUID NOT NULL,
    "reallocation_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "reason" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "supplier_payment_reallocation_reversals_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_payment_reallocation_reversals_amount_check" CHECK ("amount" > 0)
);

CREATE TABLE "supplier_refund_allocations" (
    "id" UUID NOT NULL,
    "refund_id" UUID NOT NULL,
    "original_payment_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "supplier_refund_allocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_refund_allocations_amount_check" CHECK ("amount" > 0)
);

CREATE TYPE "SupplierCreditReconciliationStatus" AS ENUM ('REFUND_PENDING', 'REFUND_RECEIVED');

CREATE TABLE "supplier_credit_reconciliations" (
    "id" UUID NOT NULL,
    "idempotency_key" UUID NOT NULL,
    "credit_id" UUID NOT NULL,
    "refund_id" UUID NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "status" "SupplierCreditReconciliationStatus" NOT NULL,
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "supplier_credit_reconciliations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_credit_reconciliations_amount_check" CHECK ("amount" > 0)
);

CREATE UNIQUE INDEX "supplier_payment_reallocations_idempotency_key_key" ON "supplier_payment_reallocations"("idempotency_key");
CREATE INDEX "supplier_payment_reallocations_target_purchase_id_created_at_idx" ON "supplier_payment_reallocations"("target_purchase_id", "created_at");
CREATE INDEX "supplier_payment_reallocations_source_purchase_id_created_at_idx" ON "supplier_payment_reallocations"("source_purchase_id", "created_at");
CREATE INDEX "supplier_payment_reallocations_original_payment_id_created_at_idx" ON "supplier_payment_reallocations"("original_payment_id", "created_at");
CREATE INDEX "supplier_payment_reallocations_predecessor_reallocation_id_idx" ON "supplier_payment_reallocations"("predecessor_reallocation_id");
CREATE UNIQUE INDEX "supplier_payment_reallocation_reversals_cancellation_id_reallocation_id_key" ON "supplier_payment_reallocation_reversals"("cancellation_id", "reallocation_id");
CREATE INDEX "supplier_payment_reallocation_reversals_reallocation_id_idx" ON "supplier_payment_reallocation_reversals"("reallocation_id");
CREATE UNIQUE INDEX "supplier_refund_allocations_refund_id_original_payment_id_key" ON "supplier_refund_allocations"("refund_id", "original_payment_id");
CREATE INDEX "supplier_refund_allocations_original_payment_id_idx" ON "supplier_refund_allocations"("original_payment_id");
CREATE UNIQUE INDEX "supplier_credit_reconciliations_idempotency_key_key" ON "supplier_credit_reconciliations"("idempotency_key");
CREATE INDEX "supplier_credit_reconciliations_credit_id_created_at_idx" ON "supplier_credit_reconciliations"("credit_id", "created_at");
CREATE INDEX "supplier_credit_reconciliations_refund_id_idx" ON "supplier_credit_reconciliations"("refund_id");

ALTER TABLE "supplier_payment_reallocations" ADD CONSTRAINT "supplier_payment_reallocations_cancellation_id_fkey" FOREIGN KEY ("cancellation_id") REFERENCES "purchase_cancellations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_reallocations" ADD CONSTRAINT "supplier_payment_reallocations_original_payment_id_fkey" FOREIGN KEY ("original_payment_id") REFERENCES "supplier_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_reallocations" ADD CONSTRAINT "supplier_payment_reallocations_source_purchase_id_fkey" FOREIGN KEY ("source_purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_reallocations" ADD CONSTRAINT "supplier_payment_reallocations_target_purchase_id_fkey" FOREIGN KEY ("target_purchase_id") REFERENCES "purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_reallocations" ADD CONSTRAINT "supplier_payment_reallocations_predecessor_reallocation_id_fkey" FOREIGN KEY ("predecessor_reallocation_id") REFERENCES "supplier_payment_reallocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_reallocation_reversals" ADD CONSTRAINT "supplier_payment_reallocation_reversals_cancellation_id_fkey" FOREIGN KEY ("cancellation_id") REFERENCES "purchase_cancellations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_reallocation_reversals" ADD CONSTRAINT "supplier_payment_reallocation_reversals_reallocation_id_fkey" FOREIGN KEY ("reallocation_id") REFERENCES "supplier_payment_reallocations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_refund_allocations" ADD CONSTRAINT "supplier_refund_allocations_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "supplier_refunds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_refund_allocations" ADD CONSTRAINT "supplier_refund_allocations_original_payment_id_fkey" FOREIGN KEY ("original_payment_id") REFERENCES "supplier_payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_credit_reconciliations" ADD CONSTRAINT "supplier_credit_reconciliations_credit_id_fkey" FOREIGN KEY ("credit_id") REFERENCES "supplier_credits"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_credit_reconciliations" ADD CONSTRAINT "supplier_credit_reconciliations_refund_id_fkey" FOREIGN KEY ("refund_id") REFERENCES "supplier_refunds"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_credit_reconciliations" ADD CONSTRAINT "supplier_credit_reconciliations_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

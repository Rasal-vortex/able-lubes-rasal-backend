ALTER TYPE "StockMovementType" ADD VALUE 'PURCHASE_RECEIPT';

ALTER TABLE "purchases"
ADD COLUMN "request_hash" VARCHAR(64);

ALTER TABLE "supplier_payments"
ADD COLUMN "idempotency_key" UUID,
ADD COLUMN "request_hash" VARCHAR(64);

CREATE UNIQUE INDEX "supplier_payments_idempotency_key_key"
ON "supplier_payments"("idempotency_key");

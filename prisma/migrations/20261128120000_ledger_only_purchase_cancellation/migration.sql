CREATE TYPE "PurchaseCancellationMode" AS ENUM ('LEDGER_ONLY');

ALTER TABLE "purchase_cancellations"
ADD COLUMN "cancellation_mode" "PurchaseCancellationMode";

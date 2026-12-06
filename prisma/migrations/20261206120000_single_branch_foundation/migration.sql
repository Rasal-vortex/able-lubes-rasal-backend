BEGIN;

CREATE TABLE "branches" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    CONSTRAINT "branches_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "branches_code_key" ON "branches"("code");

INSERT INTO "branches" ("id", "name", "code")
VALUES (gen_random_uuid(), 'Manjeri', 'MJR');

ALTER TABLE "products" ADD COLUMN "branch_id" UUID;
ALTER TABLE "sales" ADD COLUMN "branch_id" UUID;
ALTER TABLE "purchases" ADD COLUMN "branch_id" UUID;
ALTER TABLE "expenses" ADD COLUMN "branch_id" UUID;
ALTER TABLE "customer_credit_bills" ADD COLUMN "branch_id" UUID;
ALTER TABLE "stock_movements" ADD COLUMN "branch_id" UUID;
ALTER TABLE "customer_payments" ADD COLUMN "branch_id" UUID;
ALTER TABLE "supplier_payments" ADD COLUMN "branch_id" UUID;
ALTER TABLE "customer_store_credit_transactions" ADD COLUMN "branch_id" UUID;

UPDATE "products" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "sales" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "purchases" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "expenses" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "customer_credit_bills" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "stock_movements" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "customer_payments" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "supplier_payments" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');
UPDATE "customer_store_credit_transactions" SET "branch_id" = (SELECT "id" FROM "branches" WHERE "code" = 'MJR');

ALTER TABLE "products" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "sales" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "purchases" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "expenses" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "customer_credit_bills" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "stock_movements" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "customer_payments" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "supplier_payments" ALTER COLUMN "branch_id" SET NOT NULL;
ALTER TABLE "customer_store_credit_transactions" ALTER COLUMN "branch_id" SET NOT NULL;

ALTER TABLE "products" ADD CONSTRAINT "products_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "sales" ADD CONSTRAINT "sales_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchases" ADD CONSTRAINT "purchases_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "expenses" ADD CONSTRAINT "expenses_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "customer_credit_bills" ADD CONSTRAINT "customer_credit_bills_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_movements" ADD CONSTRAINT "stock_movements_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "customer_payments" ADD CONSTRAINT "customer_payments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payments" ADD CONSTRAINT "supplier_payments_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "customer_store_credit_transactions" ADD CONSTRAINT "customer_store_credit_transactions_branch_id_fkey" FOREIGN KEY ("branch_id") REFERENCES "branches"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE INDEX "products_branch_id_idx" ON "products"("branch_id");
CREATE INDEX "sales_branch_id_idx" ON "sales"("branch_id");
CREATE INDEX "purchases_branch_id_idx" ON "purchases"("branch_id");
CREATE INDEX "expenses_branch_id_idx" ON "expenses"("branch_id");
CREATE INDEX "customer_credit_bills_branch_id_idx" ON "customer_credit_bills"("branch_id");
CREATE INDEX "stock_movements_branch_id_idx" ON "stock_movements"("branch_id");
CREATE INDEX "customer_payments_branch_id_idx" ON "customer_payments"("branch_id");
CREATE INDEX "supplier_payments_branch_id_idx" ON "supplier_payments"("branch_id");
CREATE INDEX "customer_store_credit_transactions_branch_id_idx" ON "customer_store_credit_transactions"("branch_id");

COMMIT;

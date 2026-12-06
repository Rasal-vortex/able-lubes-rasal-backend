import { Prisma } from "../../../generated/prisma/client.js";
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../shared/errors.js";
import { calculateInvoice, calculateLine } from "../../shared/money.js";
import { validateQuantity } from "../../shared/quantity.js";
import { calculatePurchaseCancellationPlan } from "../purchases/purchase-cancellation-allocation.js";
import { createPurchaseInitialPayment } from "../payments/payment.service.js";
import { netSupplierCredit, netSupplierPayment, netSupplierReallocation } from "../payments/supplier-balance.js";
import { CREDIT_BILL_CANCELLATION_TRANSACTION_TIMEOUT_MS, CREDIT_BILL_CANCELLATION_WINDOW_HOURS, PURCHASE_CANCELLATION_PREVIEW_TRANSACTION_TIMEOUT_MS } from "../../config/env.js";
import { synchronizeProductListingDefault } from "../products/product-default.js";
import { DISPLAY_UNITS_BY_MEASUREMENT_TYPE } from "../../shared/quantity-display.js";
import type { SmallQuantityMeasurementType } from "../../shared/quantity-display.js";
import { resolveDefaultBranch } from "../../shared/branch.js";

const dec = (n: Prisma.Decimal | number | string) => new Prisma.Decimal(n);
type SaleCancellationInput = {
  reason: string;
  refundMode: "PENDING" | "NOW";
  actualReceivedConfirmed?: boolean;
  refunds?: Array<{ amount: number | string; method: "CASH" | "UPI" | "BANK" | "OTHER"; reference?: string; originalPaymentId?: string }>;
  actualPayments?: Array<{ amount: number | string; method: "CASH" | "UPI" | "BANK" | "OTHER" }>;
};
const invoiceDateKey = (date: Date) =>
  `${String(date.getUTCFullYear()).slice(-2)}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`;

function aggregateItems(
  items: Array<{
    productId: string;
    quantity: number;
    discountAmount: number;
    unitSellingPrice?: number;
    supplierRate?: number;
    displayQuantity?: number;
    displayUnitName?: string;
    displayUnitSymbol?: string;
  }>,
) {
  const map = new Map<string, typeof items>();
  for (const item of items)
    map.set(item.productId, [...(map.get(item.productId) ?? []), item]);
  return map;
}
const totalQuantity = (rows: Array<{ quantity: number }>) =>
  rows.reduce((total, row) => total.add(dec(row.quantity)), dec(0));
const totalDiscount = (rows: Array<{ discountAmount: number }>) =>
  rows.reduce((total, row) => total.add(dec(row.discountAmount)), dec(0));

async function saleResponseInTransaction(tx: Prisma.TransactionClient, saleId: string) {
  const sale = await tx.sale.findUniqueOrThrow({ where: { id: saleId } });
  const items = await tx.saleItem.findMany({
    where: { saleId },
    include: { product: { include: { unit: true } } },
    orderBy: { id: "asc" },
  });
  const payments = await tx.customerPayment.findMany({
    where: { saleId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const coupon = await tx.coupon.findUnique({ where: { saleId } });
  return { ...sale, items, payments, coupon };
}

export async function createSale(input: any, attempt = 0) {
  if (!Array.isArray(input.paymentAllocations))
    throw new ApiError(400, "Payment allocations are required to create a sale");
  const requestHash = createHash("sha256").update(JSON.stringify({ ...input, idempotencyKey: undefined })).digest("hex");
  try {
    return await prisma.$transaction(
    async (tx) => {
      const branch = await resolveDefaultBranch(tx);
      const priorSale = await tx.sale.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true, requestHash: true } });
      if (priorSale) {
        if (priorSale.requestHash !== requestHash) throw new ApiError(409, "This idempotency key was already used for a different sale");
        return saleResponseInTransaction(tx, priorSale.id);
      }
      const billDate = input.billDate ?? new Date();
      const dateKey = invoiceDateKey(billDate);
      const invoiceCounter = await tx.saleInvoiceCounter.upsert({
        where: { dateKey },
        create: { dateKey, lastSequence: 1 },
        update: { lastSequence: { increment: 1 } },
        select: { lastSequence: true },
      });
      const invoiceNumber = `AL-${dateKey}-${String(invoiceCounter.lastSequence).padStart(3, "0")}`;
      const productIds = [...new Set<string>(input.items.map((item: any) => item.productId))];
      const batchIds = [...new Set<string>(input.items.map((item: any) => item.inventoryBatchId))];
      const products = await tx.product.findMany({
        where: { id: { in: productIds }, active: true, branchId: branch.id },
        include: { unit: true },
      });
      if (products.length !== productIds.length)
        throw new ApiError(400, "One or more products are missing or inactive");
      const batches = await tx.inventoryBatch.findMany({ where: {
        id: { in: batchIds }, status: "ACTIVE", remainingQuantity: { gt: 0 },
      } });
      if (batches.length !== batchIds.length)
        throw new ApiError(409, "One or more selected stock batches are unavailable");
      if (
        input.customerId &&
        !(await tx.customer.findFirst({
          where: { id: input.customerId, active: true },
          select: { id: true },
        }))
      )
        throw new ApiError(400, "Customer is missing or inactive");
      const productById = new Map<string, (typeof products)[number]>(products.map((p) => [p.id, p]));
      const batchById = new Map<string, (typeof batches)[number]>(batches.map((batch) => [batch.id, batch]));
      const lines: any[] = [];
      const quantityByProduct = new Map<string, Prisma.Decimal>();
      const quantityByBatch = new Map<string, Prisma.Decimal>();
      let subtotal = dec(0);
      let lineDiscounts = dec(0);
      for (const row of input.items) {
        const product = productById.get(row.productId)!;
        const batch = batchById.get(row.inventoryBatchId)!;
        if (batch.productId !== product.id || product.branchId !== branch.id)
          throw new ApiError(400, "Selected batch does not belong to the selected product");
        validateQuantity(row.quantity, product.unit);
        if (row.displayQuantity !== undefined) {
          const displayUnit = DISPLAY_UNITS_BY_MEASUREMENT_TYPE[
            product.unit.measurementType as SmallQuantityMeasurementType
          ];
          if (
            !displayUnit ||
            row.displayUnitName !== displayUnit.name ||
            row.displayUnitSymbol !== displayUnit.symbol ||
            !dec(row.displayQuantity)
              .div(displayUnit.unitsPerBaseUnit)
              .eq(dec(row.quantity))
          ) {
            throw new ApiError(400, "Displayed quantity does not match the product's base quantity");
          }
        }
        const quantity = dec(row.quantity);
        const priorBatchQuantity = quantityByBatch.get(batch.id) ?? dec(0);
        const nextBatchQuantity = priorBatchQuantity.add(quantity);
        if (nextBatchQuantity.gt(batch.remainingQuantity))
          throw new ApiError(409, `Insufficient stock in selected batch for ${product.name}`);
        quantityByBatch.set(batch.id, nextBatchQuantity);
        quantityByProduct.set(product.id, (quantityByProduct.get(product.id) ?? dec(0)).add(quantity));
        const rate = dec(row.unitSellingPrice ?? batch.sellingRate);
        let calculated;
        try { calculated = calculateLine(rate, quantity, dec(row.discountAmount)); }
        catch { throw new ApiError(400, "Line discount cannot exceed line value"); }
        subtotal = subtotal.add(calculated.subtotal);
        lineDiscounts = lineDiscounts.add(calculated.discountAmount);
        lines.push({
          productId: product.id,
          inventoryBatchId: batch.id,
          quantity,
          unitSellingPrice: rate,
          batchSellingPriceSnapshot: batch.sellingRate,
          historicalCostSnapshot: batch.purchaseRate,
          historicalMrpSnapshot: batch.mrp,
          costSnapshotSource: "VERIFIED_BATCH",
          discountAmount: calculated.discountAmount,
          lineTotal: calculated.total,
          unitNameSnapshot: product.unit.name,
          unitSymbolSnapshot: product.unit.symbol,
          unitAllowsDecimalsSnapshot: product.unit.allowsDecimals,
          ...(row.displayQuantity !== undefined ? {
            displayQuantity: dec(row.displayQuantity),
            displayUnitNameSnapshot: row.displayUnitName,
            displayUnitSymbolSnapshot: row.displayUnitSymbol,
          } : {}),
        });
      }
      const couponPrice = dec(input.couponPrice ?? 0);
      const invoiceDiscount = dec(input.discountAmount).add(couponPrice);
      let totals;
      try {
        totals = calculateInvoice(subtotal, lineDiscounts, invoiceDiscount);
      } catch {
        throw new ApiError(
          400,
          "Invoice discount cannot exceed the remaining subtotal",
        );
      }
      const allocations = input.paymentAllocations as Array<{ method: "CASH" | "UPI" | "COUPON" | "STORE_CREDIT" | "CREDIT"; amount: number | string; notes?: string }>;
      let allocationTotal = dec(0);
      let creditAmount = dec(0);
      for (const allocation of allocations) {
        const value = dec(allocation.amount);
        if (value.isNegative() || !value.eq(value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)))
          throw new ApiError(400, "Payment amounts must be non-negative and support up to two decimal places");
        allocationTotal = allocationTotal.add(value);
        if (allocation.method === "CREDIT") creditAmount = creditAmount.add(value);
      }
      if (!allocationTotal.eq(totals.total))
        throw new ApiError(400, allocationTotal.lt(totals.total) ? "Payment allocations are less than the final bill total" : "Payment allocations exceed the final bill total");
      if (creditAmount.gt(0) && (!input.customerId || !input.creditBill))
        throw new ApiError(400, "A registered customer and credit bill details are required for credit allocations");
      if (creditAmount.isZero() && input.creditBill)
        throw new ApiError(400, "A credit bill cannot be created without a Credit allocation");
      // Conditional decrement is atomic at the row level and prevents concurrent overselling.
      for (const [batchId, quantity] of quantityByBatch) {
        const batch = batchById.get(batchId)!;
        const changed = await tx.inventoryBatch.updateMany({
          where: { id: batchId, status: "ACTIVE", remainingQuantity: { gte: quantity } },
          data: {
            remainingQuantity: { decrement: quantity },
            ...(batch.remainingQuantity.eq(quantity) ? { status: "DEPLETED" } : {}),
          },
        });
        if (changed.count !== 1)
          throw new ApiError(409, "Selected stock batch no longer has enough quantity");
      }
      for (const [productId, quantity] of quantityByProduct) {
        const changed = await tx.product.updateMany({
          where: {
            id: productId,
            active: true,
            currentStock: { gte: quantity },
          },
          data: { currentStock: { decrement: quantity } },
        });
        if (changed.count !== 1)
          throw new ApiError(
            409,
            `Insufficient stock for product ${productById.get(productId)!.name}`,
          );
      }
      for (const productId of quantityByProduct.keys()) {
        await synchronizeProductListingDefault(tx, productId);
      }
      const sale = await tx.sale.create({
        data: {
          branchId: branch.id,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          invoiceNumber,
          customerId: input.customerId ?? null,
          billDate,
          subtotal: totals.subtotal,
          discountAmount: totals.discountAmount,
          totalAmount: totals.total,
          status: "POSTED",
          paymentStatus: "UNPAID",
          items: { create: lines },
          ...(input.couponCode
            ? {
                coupon: {
                  create: {
                    code: input.couponCode,
                    price: couponPrice,
                    isSaleBased: true,
                  },
                },
              }
            : {}),
        },
      });
      if (input.creditBill) {
        if (!sale.customerId)
          throw new ApiError(400, "A customer is required for a credit bill");
        await tx.customerCreditBill.create({
          data: {
            branchId: sale.branchId,
            customerId: sale.customerId,
            saleId: sale.id,
            billNumber: input.creditBill.billNumber,
            billDate: sale.billDate,
            dueDate: input.creditBill.dueDate,
            term: input.creditBill.term,
            billAmount: sale.totalAmount,
            priorBalance: input.creditBill.priorBalance ?? dec(0),
          },
        });
      }
      for (const allocation of allocations) {
        if (allocation.method === "CREDIT" || dec(allocation.amount).isZero()) continue;
        const value = dec(allocation.amount);
        let notes = allocation.notes;
        if (allocation.method === "STORE_CREDIT") {
          if (!sale.customerId) throw new ApiError(400, "Store Credit requires a registered customer");
          const balances = await tx.customerStoreCreditTransaction.groupBy({ by: ["type"], where: { customerId: sale.customerId }, _sum: { amount: true } });
          const available = balances.reduce((balance, row) => balance.add(row.type === "CREDIT" ? row._sum.amount ?? dec(0) : (row._sum.amount ?? dec(0)).neg()), dec(0));
          if (value.gt(available)) throw new ApiError(400, "Store Credit exceeds the customer's available balance");
        }
        if (allocation.method === "COUPON") {
          const code = /^Coupon code: (.+)$/.exec(notes ?? "")?.[1];
          if (code) {
            if (await tx.coupon.findUnique({ where: { code }, select: { id: true } })) throw new ApiError(409, "Use an unrecorded coupon code for a split sale payment");
            if (await tx.customerPayment.findFirst({ where: { method: "COUPON", notes: `Coupon code: ${code}` }, select: { id: true } })) throw new ApiError(409, "This coupon code has already been used");
          } else notes = "Coupon payment (no code)";
        }
        const payment = await tx.customerPayment.create({ data: { branchId: sale.branchId, customerId: sale.customerId, saleId: sale.id, amount: value, method: allocation.method, paymentDate: billDate, notes } });
        if (allocation.method === "STORE_CREDIT") await tx.customerStoreCreditTransaction.create({ data: { branchId: sale.branchId, customerId: sale.customerId!, type: "DEBIT", amount: value, saleId: sale.id, paymentId: payment.id } });
      }
      const paidAmount = allocations.filter((allocation) => allocation.method !== "CREDIT").reduce((total, allocation) => total.add(dec(allocation.amount)), dec(0));
      const fullyPaidAtSale = paidAmount.eq(totals.total);
      await tx.sale.update({ where: { id: sale.id }, data: {
        paymentStatus: fullyPaidAtSale ? "PAID" : paidAmount.isZero() ? "UNPAID" : "PARTIALLY_PAID",
        settledAt: fullyPaidAtSale ? billDate : null,
      } });
      return saleResponseInTransaction(tx, sale.id);
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 },
    );
  } catch (error) {
    const isSerializationConflict =
      error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034";
    if (isSerializationConflict && attempt < 4) {
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      return createSale(input, attempt + 1);
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const existing = await prisma.sale.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: { items: { include: { product: { include: { unit: true } } } }, payments: true, coupon: true } });
      if (existing) {
        if (existing.requestHash !== requestHash) throw new ApiError(409, "This idempotency key was already used for a different sale");
        return existing;
      }
    }
    throw error;
  }
}

export async function updateSaleCoupon(id: string, input: any) {
  return prisma.$transaction(
    async (tx) => {
      const branch = await resolveDefaultBranch(tx);
      const sale = await tx.sale.findUnique({
        where: { id },
        include: { coupon: true, payments: true },
      });
      if (!sale) throw new ApiError(404, "Sale not found");
      if (sale.branchId !== branch.id) throw new ApiError(409, "This sale does not belong to the configured branch");
      if (sale.status !== "POSTED")
        throw new ApiError(409, "Only posted sales can be updated");
      if (sale.payments.length)
        throw new ApiError(409, "A sale with payments cannot be updated");

      const duplicate = await tx.coupon.findUnique({
        where: { code: input.couponCode },
        select: { id: true },
      });
      if (duplicate && duplicate.id !== sale.coupon?.id)
        throw new ApiError(409, "Coupon code has already been recorded");

      const oldCouponPrice = sale.coupon?.price ?? dec(0);
      const newCouponPrice = dec(input.couponPrice);
      const newDiscount = sale.discountAmount
        .sub(oldCouponPrice)
        .add(newCouponPrice);
      if (newDiscount.gt(sale.subtotal))
        throw new ApiError(
          400,
          "Coupon discount cannot exceed the remaining sale value",
        );

      const updatedSale = await tx.sale.update({
        where: { id },
        data: {
          discountAmount: newDiscount,
          totalAmount: sale.subtotal.sub(newDiscount),
        },
      });
      const coupon = sale.coupon
        ? await tx.coupon.update({
            where: { id: sale.coupon.id },
            data: { code: input.couponCode, price: newCouponPrice },
          })
        : await tx.coupon.create({
            data: {
              code: input.couponCode,
              price: newCouponPrice,
              isSaleBased: true,
              saleId: sale.id,
            },
          });
      return { ...updatedSale, coupon };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function createPurchase(input: any, userId?: string) {
  const requestHash = createHash("sha256").update(JSON.stringify({ ...input, idempotencyKey: undefined })).digest("hex");
  try {
    const purchaseId = await prisma.$transaction(
      async (tx) => {
        const branch = await resolveDefaultBranch(tx);
        const duplicate = await tx.purchase.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
          select: { id: true, requestHash: true },
        });
        if (duplicate) {
          if (duplicate.requestHash && duplicate.requestHash !== requestHash)
            throw new ApiError(409, "This purchase request key was already used for different purchase details");
          return duplicate.id;
        }

        const productIds: string[] = [...new Set<string>(input.items.map((item: any) => item.productId))];
        const products = await tx.product.findMany({
          where: { id: { in: productIds }, active: true, branchId: branch.id },
        });
        if (products.length !== productIds.length)
          throw new ApiError(400, "One or more products are missing or inactive");
        const units = await tx.unit.findMany({ where: { id: { in: [...new Set(products.map((product) => product.unitId))] } } });
        const unitById = new Map(units.map((unit) => [unit.id, unit]));
        const productsWithUnit = products.map((product) => ({ ...product, unit: unitById.get(product.unitId)! }));
        if (!(await tx.supplier.findFirst({ where: { id: input.supplierId, active: true }, select: { id: true } })))
          throw new ApiError(400, "Supplier is missing or inactive");
        const productById = new Map<string, (typeof productsWithUnit)[number]>(productsWithUnit.map((p) => [p.id, p]));
        let subtotal = dec(0);
        const purchaseLines = input.items.map((row: any) => {
          const product = productById.get(row.productId)!;
          validateQuantity(row.quantity, product.unit);
          const rate = dec(row.supplierRate);
          const sellingRate = dec(row.sellingRate);
          const mrp = row.mrp === undefined || row.mrp === null ? row.mrp : dec(row.mrp);
          if (mrp != null && mrp.lte(product.sellingPrice))
            throw new ApiError(400, "MRP must be greater than the product's configured selling price");
          const quantity = dec(row.quantity);
          const line = calculateLine(rate, quantity);
          subtotal = subtotal.add(line.subtotal);
          return { product, row, rate, sellingRate, mrp, quantity, line };
        });
        let totals;
        try {
          totals = calculateInvoice(subtotal, 0, dec(input.discountAmount));
        } catch {
          throw new ApiError(400, "Purchase discount cannot exceed subtotal");
        }
        const initialPaymentAmount = input.initialPayment ? dec(input.initialPayment.amount) : dec(0);
        if (initialPaymentAmount.isNegative() || initialPaymentAmount.gt(totals.total))
          throw new ApiError(400, "Initial payment cannot exceed the final purchase total");
        const purchase = await tx.purchase.create({
        data: {
          branchId: branch.id,
          idempotencyKey: input.idempotencyKey,
          requestHash,
          purchaseNumber: `PUR-${Date.now()}-${randomUUID().slice(0, 8).toUpperCase()}`,
          supplierId: input.supplierId,
          supplierInvoiceNumber: input.supplierInvoiceNumber,
          purchaseDate: input.purchaseDate ?? new Date(),
          subtotal: totals.subtotal,
          discountAmount: totals.discountAmount,
          totalAmount: totals.total,
          status: "POSTED",
        },
      });
      for (const { product, rate, sellingRate, mrp, quantity, line } of purchaseLines) {
        const purchaseItem = await tx.purchaseItem.create({ data: {
          purchaseId: purchase.id, productId: product.id, quantity,
          supplierRate: rate, lineTotal: line.total,
          unitNameSnapshot: product.unit.name, unitSymbolSnapshot: product.unit.symbol,
          unitAllowsDecimalsSnapshot: product.unit.allowsDecimals,
        } });
        const batch = await tx.inventoryBatch.create({ data: {
          productId: product.id, purchaseItemId: purchaseItem.id,
          label: null,
          receivedQuantity: quantity, remainingQuantity: quantity,
          purchaseRate: rate, sellingRate, mrp: mrp == null ? null : mrp,
          receivedAt: input.purchaseDate ?? new Date(), source: "PURCHASE", status: "ACTIVE",
        } });
        const updatedProduct = await tx.product.update({ where: { id: product.id }, data: {
          currentStock: { increment: quantity }, purchaseRate: rate,
        } });
        await tx.stockMovement.create({ data: {
          branchId: purchase.branchId,
          productId: product.id,
          inventoryBatchId: batch.id,
          type: "PURCHASE_RECEIPT",
          direction: "IN",
          quantity,
          stockAfter: updatedProduct.currentStock,
          reason: "Purchase stock received",
          notes: purchase.purchaseNumber,
          createdById: userId,
        } });
      }
      for (const productId of productIds) {
        await synchronizeProductListingDefault(tx, productId);
      }
      if (input.initialPayment) {
        await createPurchaseInitialPayment(tx, {
          supplierId: purchase.supplierId,
          purchaseId: purchase.id,
          amount: initialPaymentAmount,
          method: input.initialPayment.method,
          notes: input.initialPayment.notes,
        });
      }
      return purchase.id;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 },
    );
    return prisma.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: {
      items: { include: { product: { include: { unit: true } }, inventoryBatch: true } }, payments: { include: { reversals: true } },
      supplierCreditApplications: { include: { reversals: true } },
    } });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) {
      const duplicate = await prisma.purchase.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: {
        items: { include: { product: { include: { unit: true } }, inventoryBatch: true } }, payments: { include: { reversals: true } }, supplierCreditApplications: { include: { reversals: true } },
      } });
      if (duplicate) {
        if (duplicate.requestHash && duplicate.requestHash !== requestHash)
          throw new ApiError(409, "This purchase request key was already used for different purchase details");
        return duplicate;
      }
      if (error.code === "P2034") throw new ApiError(409, "Purchase creation changed concurrently; retry the same purchase request");
    }
    throw error;
  }
}

async function cancelSaleWithinTransaction(
  tx: Prisma.TransactionClient,
  id: string,
  input: SaleCancellationInput,
  userId?: string,
) {
      const saleBase = await tx.sale.findUnique({ where: { id } });
      if (!saleBase) throw new ApiError(404, "Sale not found");
      const items = await tx.saleItem.findMany({ where: { saleId: id } });
      const products = items.length ? await tx.product.findMany({ where: { id: { in: [...new Set(items.map((item) => item.productId))] } }, select: { id: true, branchId: true } }) : [];
      const inventoryBatches = items.length ? await tx.inventoryBatch.findMany({ where: { id: { in: [...new Set(items.flatMap((item) => item.inventoryBatchId ? [item.inventoryBatchId] : []))] } } }) : [];
      const payments = await tx.customerPayment.findMany({ where: { saleId: id } });
      const creditBill = await tx.customerCreditBill.findUnique({ where: { saleId: id }, select: { id: true, createdAt: true } });
      const cancellationBase = await tx.saleCancellation.findUnique({ where: { saleId: id } });
      const cancellationRefunds = cancellationBase ? await tx.saleRefund.findMany({ where: { cancellationId: cancellationBase.id } }) : [];
      const returns = await tx.salesReturn.findMany({ where: { saleId: id }, select: { id: true, creditAppliedAmount: true } });
      const productById = new Map(products.map((product) => [product.id, product]));
      const inventoryBatchById = new Map(inventoryBatches.map((batch) => [batch.id, batch]));
      const sale = {
        ...saleBase,
        items: items.map((item) => ({ ...item, product: productById.get(item.productId)!, inventoryBatch: item.inventoryBatchId ? inventoryBatchById.get(item.inventoryBatchId) ?? null : null })),
        payments,
        creditBill,
        cancellation: cancellationBase ? { ...cancellationBase, refunds: cancellationRefunds } : null,
        returns,
      };
      const branch = await resolveDefaultBranch(tx);
      if (sale.branchId !== branch.id || sale.items.some((item) => item.product.branchId !== branch.id || (item.inventoryBatch && item.inventoryBatch.productId !== item.productId))) throw new ApiError(409, "This sale or its inventory does not belong to the configured branch");
      if (sale.status === "CANCELLED") {
        if (sale.cancellation) return sale;
        throw new ApiError(409, "This sale was already cancelled and has no cancellation audit record");
      }
      if (sale.creditBill) {
        const expiresAt = sale.creditBill.createdAt.getTime() + CREDIT_BILL_CANCELLATION_WINDOW_HOURS * 60 * 60 * 1000;
        if (Date.now() >= expiresAt)
          throw new ApiError(409, `Credit bill cancellation is only allowed within ${CREDIT_BILL_CANCELLATION_WINDOW_HOURS} hours of creation`);
      }
      if (sale.status !== "POSTED")
        throw new ApiError(409, "Only posted sales can be cancelled");
      if (sale.returns.length)
        throw new ApiError(409, "A sale with recorded returns cannot be cancelled; return its remaining products through Sales Return");
      const reason = input.reason.trim();
      if (!reason) throw new ApiError(400, "Cancellation reason is required");
      const creditBillAmount = Prisma.Decimal.max(
        dec(0),
        sale.totalAmount.sub(sale.returns.reduce((total, row) => total.add(row.creditAppliedAmount), dec(0))),
      );
      const creditPaidAmount = sale.payments.reduce((total, payment) => total.add(payment.amount), dec(0));
      // Match the linked Credit Bill's pre-cancellation netDue calculation and snapshot it
      // before cancellation-time payment corrections or refunds are recorded.
      const creditReversedAmount = sale.creditBill
        ? Prisma.Decimal.max(dec(0), creditBillAmount.sub(creditPaidAmount))
        : dec(0);
      const recordedCollected = sale.payments
        .filter((payment) => payment.method === "CASH" || payment.method === "UPI")
        .reduce((total, payment) => total.add(payment.amount), dec(0));
      if (sale.creditBill && input.actualPayments !== undefined && input.actualPayments.length === 0 && recordedCollected.gt(0))
        throw new ApiError(400, "Enter the actual received payments before cancelling this credit sale");
      const actualPayments = input.actualPayments ?? sale.payments
        .filter((payment) => payment.method === "CASH" || payment.method === "UPI")
        .map((payment) => ({ amount: payment.amount, method: payment.method as "CASH" | "UPI" }));
      const storeCreditPayments = sale.payments.filter((payment) => payment.method === "STORE_CREDIT");
      const storeCreditDebits = storeCreditPayments.length
        ? await tx.customerStoreCreditTransaction.findMany({
            where: { paymentId: { in: storeCreditPayments.map((payment) => payment.id) } },
          })
        : [];
      if (storeCreditPayments.length) {
        if (!sale.customerId)
          throw new ApiError(409, "Store credit on this sale has no customer to restore it to");
        for (const payment of storeCreditPayments) {
          const debit = storeCreditDebits.find((entry) => entry.paymentId === payment.id);
          if (!debit || debit.type !== "DEBIT" || debit.customerId !== sale.customerId || debit.saleId !== sale.id || !dec(debit.amount).eq(payment.amount))
            throw new ApiError(409, "Store credit history for this sale is incomplete; cancellation was stopped to protect the customer balance");
        }
      }
      const actualByMethod = new Map<string, Prisma.Decimal>();
      for (const payment of actualPayments) {
        const amount = dec(payment.amount);
        if (amount.lt(0)) throw new ApiError(400, "Actual payment amounts cannot be negative");
        actualByMethod.set(payment.method, (actualByMethod.get(payment.method) ?? dec(0)).add(amount));
      }
      const actualTotal = [...actualByMethod.values()].reduce((total, amount) => total.add(amount), dec(0));
      if (actualTotal.gt(recordedCollected) || actualTotal.gt(sale.totalAmount))
        throw new ApiError(400, "Actual received amount cannot exceed the recorded collection or sale total");
      const refunds = input.refunds ?? [];
      if (input.refundMode === "PENDING" && refunds.length)
        throw new ApiError(400, "Pending refund mode cannot record an actual refund");
      if (input.refundMode === "NOW" && actualTotal.gt(0) && !refunds.length)
        throw new ApiError(400, "Enter an actual refund amount or choose pending");
      const refundTotal = refunds.reduce((total, refund) => total.add(dec(refund.amount)), dec(0));
      if (refundTotal.gt(actualTotal)) throw new ApiError(400, "Refund total cannot exceed the amount actually received");
      const originalPayments = new Map(sale.payments.map((payment) => [payment.id, payment]));
      const retainedByPayment = new Map<string, Prisma.Decimal>();
      const corrections: Array<{
        cancellationId?: string;
        originalPaymentId?: string;
        type: "REVERSAL" | "ACTUAL_RECEIPT";
        amount: Prisma.Decimal;
        method: "CASH" | "UPI" | "BANK" | "OTHER";
        reason: string;
        createdById?: string;
      }> = [];
      for (const payment of sale.payments) {
        if (payment.method !== "CASH" && payment.method !== "UPI") continue;
        const method = payment.method as "CASH" | "UPI";
        const remainingActual = actualByMethod.get(method) ?? dec(0);
        const retained = Prisma.Decimal.min(payment.amount, remainingActual);
        retainedByPayment.set(payment.id, retained);
        actualByMethod.set(method, remainingActual.sub(retained));
        const reversed = payment.amount.sub(retained);
        if (reversed.gt(0)) corrections.push({
          originalPaymentId: payment.id, type: "REVERSAL", amount: reversed,
          method, reason, createdById: userId,
        });
      }
      for (const [method, amount] of actualByMethod) {
        if (amount.gt(0)) corrections.push({
          type: "ACTUAL_RECEIPT", amount,
          method: method as "CASH" | "UPI" | "BANK" | "OTHER", reason, createdById: userId,
        });
      }
      const refundsByPayment = new Map<string, Prisma.Decimal>();
      for (const refund of refunds) {
        if (!refund.originalPaymentId) continue;
        const originalPayment = originalPayments.get(refund.originalPaymentId);
        if (!originalPayment) throw new ApiError(400, "Refund reference must belong to a payment on this sale");
        const refundedForPayment = (refundsByPayment.get(originalPayment.id) ?? dec(0)).add(dec(refund.amount));
        if (refundedForPayment.gt(retainedByPayment.get(originalPayment.id) ?? dec(0)))
          throw new ApiError(400, "Refunds linked to a payment cannot exceed the verified amount received from it");
        refundsByPayment.set(originalPayment.id, refundedForPayment);
      }
      const quantitiesByBatch = new Map<string, Prisma.Decimal>();
      const batches = new Map<string, (typeof sale.items)[number]["inventoryBatch"]>();
      const quantitiesByProduct = new Map<string, Prisma.Decimal>();
      for (const item of sale.items) {
        const batch = item.inventoryBatch;
        if (!item.inventoryBatchId || !batch || batch.productId !== item.productId)
          throw new ApiError(
            409,
            "This sale has no reliable stock batch reference and cannot be safely cancelled",
          );
        if (batch.status === "CANCELLED")
          throw new ApiError(409, "The stock batch for this sale is no longer available");
        quantitiesByBatch.set(
          batch.id,
          (quantitiesByBatch.get(batch.id) ?? dec(0)).add(item.quantity),
        );
        batches.set(batch.id, batch);
        quantitiesByProduct.set(
          item.productId,
          (quantitiesByProduct.get(item.productId) ?? dec(0)).add(item.quantity),
        );
      }
      const changedSale = await tx.sale.updateMany({
        where: { id, status: "POSTED" },
        data: { status: "CANCELLED" },
      });
      if (changedSale.count !== 1)
        throw new ApiError(409, "Sale status changed while cancellation was being processed");

      const cancellation = await tx.saleCancellation.create({
        data: {
          saleId: sale.id,
          reason,
          cancelledById: userId,
          collectedAmount: actualTotal,
          actualReceivedAmount: actualTotal,
          pendingAmount: actualTotal.sub(refundTotal),
          creditReversedAmount,
          paymentCorrections: corrections.length ? { create: corrections } : undefined,
          refunds: refunds.length ? { create: refunds.map((refund) => ({
            amount: dec(refund.amount), method: refund.method, reference: refund.reference?.trim() || null,
            originalPaymentId: refund.originalPaymentId, createdById: userId,
          })) } : undefined,
        },
      });
      if (storeCreditPayments.length) {
        for (const debit of storeCreditDebits) {
          await tx.customerStoreCreditTransaction.create({
            data: {
            branchId: sale.branchId,
            customerId: debit.customerId,
            type: "CREDIT",
            amount: debit.amount,
            saleId: sale.id,
            cancellationId: cancellation.id,
            reversalOfTransactionId: debit.id,
          },
          });
        }
      }
      for (const [batchId, quantity] of quantitiesByBatch) {
        const batch = batches.get(batchId)!;
        if (batch.remainingQuantity.add(quantity).gt(batch.receivedQuantity))
          throw new ApiError(409, "Sale quantity cannot be restored to its original stock batch");
        const changed = await tx.inventoryBatch.updateMany({
          where: {
            id: batchId,
            status: batch.status,
            remainingQuantity: batch.remainingQuantity,
          },
          data: {
            remainingQuantity: { increment: quantity },
            status: "ACTIVE",
          },
        });
        if (changed.count !== 1)
          throw new ApiError(409, "Stock batch changed during sale cancellation; retry the request");
      }
      const stockMovements: Prisma.StockMovementCreateManyInput[] = [];
      for (const [productId, quantity] of quantitiesByProduct) {
        const product = await tx.product.update({
          where: { id: productId },
          data: { currentStock: { increment: quantity } },
          select: { currentStock: true },
        });
        const productBatchIds = [...quantitiesByBatch.entries()]
          .filter(([batchId]) => batches.get(batchId)?.productId === productId);
        for (const [batchId, restoredQuantity] of productBatchIds) {
          stockMovements.push({
            branchId: sale.branchId,
            productId,
            inventoryBatchId: batchId,
            type: "ADJUSTMENT",
            direction: "IN",
            quantity: restoredQuantity,
            stockAfter: product.currentStock,
            reason: `Sale cancellation ${sale.invoiceNumber}`,
            notes: reason,
            createdById: userId,
          });
        }
      }
      if (stockMovements.length) await tx.stockMovement.createMany({ data: stockMovements });
      for (const productId of quantitiesByProduct.keys()) {
        await synchronizeProductListingDefault(tx, productId);
      }
      return { ...sale, status: "CANCELLED", cancellation: { ...cancellation, refunds } };
}

export async function cancelSale(
  id: string,
  input: SaleCancellationInput = { reason: "Sale cancelled", refundMode: "PENDING" },
  userId?: string,
) {
  return prisma.$transaction(
    (tx) => cancelSaleWithinTransaction(tx, id, input, userId),
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function cancelCreditBillSale(
  creditBillId: string,
  input: SaleCancellationInput,
  userId?: string,
) {
  const actualPayments = input.actualPayments;
  if (input.actualReceivedConfirmed !== true || actualPayments === undefined)
    throw new ApiError(400, "Confirm the amount actually received before cancelling this credit sale");
  try {
    return await prisma.$transaction(async (tx) => {
      const bill = await tx.customerCreditBill.findUnique({ where: { id: creditBillId }, select: { id: true, saleId: true } });
      if (!bill) throw new ApiError(404, "Credit bill not found");
      if (!bill.saleId) throw new ApiError(409, "Only Billing-generated credit bills can be cancelled as sales");
      return cancelSaleWithinTransaction(tx, bill.saleId, { ...input, actualPayments }, userId);
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: CREDIT_BILL_CANCELLATION_TRANSACTION_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028")
      throw new ApiError(503, "Credit bill cancellation timed out. No cancellation was confirmed; refresh the bill before taking further action.");
    throw error;
  }
}

export async function settleCreditBillRefund(
  creditBillId: string,
  input: { amount: number | string; method: "CASH" | "UPI" | "BANK" | "OTHER"; reference?: string; idempotencyKey: string; originalPaymentId?: string },
  userId?: string,
) {
  try { return await prisma.$transaction(async (tx) => {
    const branch = await resolveDefaultBranch(tx);
    const bill = await tx.customerCreditBill.findUnique({ where: { id: creditBillId }, select: { branchId: true, saleId: true, sale: { select: { branchId: true } } } });
    if (!bill?.saleId) throw new ApiError(404, "Cancelled sales credit bill not found");
    if (bill.branchId !== branch.id || bill.sale?.branchId !== branch.id) throw new ApiError(409, "This credit bill does not belong to the configured branch");
    const priorRefund = await tx.saleRefund.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
    if (priorRefund) return { id: bill.saleId, duplicate: true };
    const cancellation = await tx.saleCancellation.findUnique({ where: { saleId: bill.saleId } });
    if (!cancellation) throw new ApiError(409, "This sale has no pending refund record");
    const amount = dec(input.amount);
    if (amount.lte(0) || amount.gt(cancellation.pendingAmount))
      throw new ApiError(400, "Refund settlement must be positive and cannot exceed the pending refund");
    if (input.originalPaymentId) {
      const originalPayment = await tx.customerPayment.findFirst({ where: { id: input.originalPaymentId, saleId: bill.saleId } });
      if (!originalPayment) throw new ApiError(400, "Refund reference must belong to a payment on this sale");
      const reversals = await tx.salePaymentCorrection.aggregate({
        where: { cancellationId: cancellation.id, originalPaymentId: originalPayment.id, type: "REVERSAL" },
        _sum: { amount: true },
      });
      const priorRefunds = await tx.saleRefund.aggregate({
        where: { cancellationId: cancellation.id, originalPaymentId: originalPayment.id },
        _sum: { amount: true },
      });
      const verifiedFromPayment = originalPayment.amount.sub(reversals._sum.amount ?? dec(0));
      if ((priorRefunds._sum.amount ?? dec(0)).add(amount).gt(verifiedFromPayment))
        throw new ApiError(400, "Refunds linked to a payment cannot exceed the verified amount received from it");
    }
    const updated = await tx.saleCancellation.updateMany({
      where: { id: cancellation.id, pendingAmount: { gte: amount } },
      data: { pendingAmount: { decrement: amount } },
    });
    if (updated.count !== 1) throw new ApiError(409, "Pending refund changed; refresh and try again");
    await tx.saleRefund.create({ data: {
      cancellationId: cancellation.id, amount, method: input.method,
      reference: input.reference?.trim() || null, createdById: userId, idempotencyKey: input.idempotencyKey,
      originalPaymentId: input.originalPaymentId,
    } });
    return { id: bill.saleId, pendingAmount: cancellation.pendingAmount.sub(amount).toFixed(2) };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable }); }
  catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const priorRefund = await prisma.saleRefund.findUnique({ where: { idempotencyKey: input.idempotencyKey }, select: { id: true } });
      if (priorRefund) return { duplicate: true };
    }
    throw error;
  }
}

export async function previewPurchaseCancellation(id: string, input: any) {
  try {
    return await prisma.$transaction(async (tx) => {
      const plan = await calculatePurchaseCancellationPlan(tx, id, input);
      const targetById = new Map(plan.targets.map((purchase) => [purchase.id, purchase]));
      return {
        previewToken: plan.previewToken,
        purchaseId: id,
        cancelledBillAmount: plan.purchase.totalAmount.toFixed(2),
        transferredPaymentAmount: plan.transferredTotal.toFixed(2),
        refundReceivedNow: plan.refundNowTotal.toFixed(2),
        refundPending: plan.refundPendingTotal.toFixed(2),
        reallocations: plan.reallocations.map((row) => ({
          originalPaymentId: row.originalPaymentId,
          predecessorReallocationId: row.predecessorReallocationId,
          targetPurchaseId: row.targetPurchaseId,
          targetPurchaseNumber: targetById.get(row.targetPurchaseId)?.supplierInvoiceNumber || targetById.get(row.targetPurchaseId)?.purchaseNumber,
          amount: row.amount.toFixed(2),
        })),
      };
    }, {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: PURCHASE_CANCELLATION_PREVIEW_TRANSACTION_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028")
      throw new ApiError(503, "Purchase cancellation preview timed out. No records were changed; refresh the ledger and try again.");
    throw error;
  }
}

async function loadPurchaseCancellationResponse(tx: Prisma.TransactionClient, purchaseId: string, cancellationId: string) {
  const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId } });
  const cancellation = await tx.purchaseCancellation.findUniqueOrThrow({ where: { id: cancellationId } });
  const items = await tx.purchaseItem.findMany({ where: { purchaseId } });
  const products = items.length ? await tx.product.findMany({ where: { id: { in: [...new Set(items.map((item) => item.productId))] } }, include: { unit: true } }) : [];
  const batches = items.length ? await tx.inventoryBatch.findMany({ where: { purchaseItemId: { in: items.map((item) => item.id) } } }) : [];
  const payments = await tx.supplierPayment.findMany({ where: { purchaseId } });
  const paymentIds = payments.map((row) => row.id);
  const paymentReversals = paymentIds.length ? await tx.supplierPaymentReversal.findMany({ where: { originalPaymentId: { in: paymentIds } } }) : [];
  const reallocations = await tx.supplierPaymentReallocation.findMany({ where: { targetPurchaseId: purchaseId } });
  const reallocationIds = reallocations.map((row) => row.id);
  const reallocationReversals = reallocationIds.length ? await tx.supplierPaymentReallocationReversal.findMany({ where: { reallocationId: { in: reallocationIds } } }) : [];
  const sourcePaymentIds = [...new Set(reallocations.map((row) => row.originalPaymentId))];
  const sourcePayments = sourcePaymentIds.length ? await tx.supplierPayment.findMany({ where: { id: { in: sourcePaymentIds } } }) : [];
  const creditApplications = await tx.supplierCreditApplication.findMany({ where: { purchaseId } });
  const applicationIds = creditApplications.map((row) => row.id);
  const applicationReversals = applicationIds.length ? await tx.supplierCreditApplicationReversal.findMany({ where: { applicationId: { in: applicationIds } } }) : [];

  const paymentReversalsForCancellation = await tx.supplierPaymentReversal.findMany({ where: { cancellationId } });
  const cancellationReallocations = await tx.supplierPaymentReallocation.findMany({ where: { cancellationId } });
  const cancellationReallocationIds = cancellationReallocations.map((row) => row.id);
  const cancellationReallocationReversals = cancellationReallocationIds.length ? await tx.supplierPaymentReallocationReversal.findMany({ where: { reallocationId: { in: cancellationReallocationIds } } }) : [];
  const cancellationApplicationReversals = await tx.supplierCreditApplicationReversal.findMany({ where: { cancellationId } });
  const refund = await tx.supplierRefund.findUnique({ where: { cancellationId } });
  const refundAllocations = refund ? await tx.supplierRefundAllocation.findMany({ where: { refundId: refund.id } }) : [];
  const refundPaymentIds = [...new Set(refundAllocations.map((row) => row.originalPaymentId))];
  const refundPayments = refundPaymentIds.length ? await tx.supplierPayment.findMany({ where: { id: { in: refundPaymentIds } } }) : [];
  const refundSettlements = refund ? await tx.supplierRefundSettlement.findMany({ where: { refundId: refund.id } }) : [];
  const refundSettlementIds = refundSettlements.map((row) => row.id);
  const refundLines = refundSettlementIds.length ? await tx.supplierRefundSettlementLine.findMany({ where: { settlementId: { in: refundSettlementIds } } }) : [];
  const mappedRefund = refund ? { ...refund,
    allocations: refundAllocations.map((row) => ({ ...row, originalPayment: refundPayments.find((payment) => payment.id === row.originalPaymentId)! })),
    settlements: refundSettlements.map((row) => ({ ...row, lines: refundLines.filter((line) => line.settlementId === row.id) })),
  } : null;
  return {
    ...purchase,
    items: items.map((item) => ({ ...item, product: products.find((product) => product.id === item.productId)!, inventoryBatch: batches.find((batch) => batch.purchaseItemId === item.id) ?? null })),
    payments: payments.map((row) => ({ ...row, reversals: paymentReversals.filter((reversal) => reversal.originalPaymentId === row.id) })),
    incomingPaymentReallocations: reallocations.map((row) => ({ ...row, originalPayment: sourcePayments.find((payment) => payment.id === row.originalPaymentId)!, reversals: reallocationReversals.filter((reversal) => reversal.reallocationId === row.id) })),
    supplierCreditApplications: creditApplications.map((row) => ({ ...row, reversals: applicationReversals.filter((reversal) => reversal.applicationId === row.id) })),
    cancellation: {
      ...cancellation,
      paymentReversals: paymentReversalsForCancellation,
      paymentReallocations: cancellationReallocations,
      paymentReallocationReversals: cancellationReallocationReversals,
      supplierCreditApplicationReversals: cancellationApplicationReversals,
      supplierRefund: mappedRefund,
    },
  };
}

export async function cancelPurchase(id: string, input: any = {}, userId?: string) {
  if (!input.idempotencyKey || !input.previewToken) throw new ApiError(400, "Review the server-calculated cancellation summary before confirming");
  return prisma.$transaction(async (tx) => {
    const prior = await tx.purchaseCancellation.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      select: { id: true, purchaseId: true },
    });
    if (prior) {
      const priorResult = await loadPurchaseCancellationResponse(tx, prior.purchaseId, prior.id);
      return { ...priorResult, status: "CANCELLED" };
    }
    const plan = await calculatePurchaseCancellationPlan(tx, id, input);
    if (input.previewToken !== plan.previewToken) throw new ApiError(409, "Payment allocations changed. Review the updated cancellation summary before confirming again.");
    const reason = String(input.reason).trim();
    const paymentGroups = plan.paymentGroups;
    const groupRowsByKey = plan.groupRowsByKey;
    const decisionByKey = plan.decisionByKey;
    const untransferredPurchaseIds = [...new Set([...paymentGroups.values()]
      .filter((group) => !decisionByKey.get(group.key))
      .flatMap((group) => (groupRowsByKey.get(group.key) ?? []).map((payment) => payment.purchaseId).filter((purchaseId): purchaseId is string => Boolean(purchaseId))))]
      .filter((purchaseId) => purchaseId !== id);
    const affectedIds = [...new Set([id, ...untransferredPurchaseIds, ...plan.reallocations.map((row) => row.targetPurchaseId)])].sort();
    for (const purchaseId of affectedIds) {
      const locked = await tx.purchase.updateMany({ where: { id: purchaseId, status: "POSTED" }, data: { updatedAt: new Date() } });
      if (locked.count !== 1) throw new ApiError(409, "A purchase changed while cancellation was being processed; review the updated summary");
    }
    const changed = await tx.purchase.updateMany({ where: { id, status: "POSTED" }, data: { status: "CANCELLED" } });
    if (changed.count !== 1) throw new ApiError(409, "Purchase status changed while cancellation was being processed");
    const cancellation = await tx.purchaseCancellation.create({ data: {
      idempotencyKey: input.idempotencyKey, purchaseId: id, reason, cancellationMode: "LEDGER_ONLY", cancelledById: userId,
    } });
    const transferDecisionRows = [...paymentGroups.values()].flatMap((group) => (groupRowsByKey.get(group.key) ?? []).map((payment) => ({
      cancellationId: cancellation.id, originalPaymentId: payment.id, paymentGroupId: payment.paymentGroupId, wasTransferred: decisionByKey.get(group.key)!,
    })));
    if (transferDecisionRows.length) await tx.supplierPaymentTransferDecision.createMany({ data: transferDecisionRows, skipDuplicates: true });
    const paymentReversalRows: Array<{ cancellationId: string; originalPaymentId: string; amount: Prisma.Decimal; reason: string }> = [];
    for (const group of paymentGroups.values()) {
      const rows = decisionByKey.get(group.key) ? group.targetPayments : groupRowsByKey.get(group.key) ?? [];
      for (const payment of rows) {
        const net = netSupplierPayment(payment);
        if (net.gt(0)) paymentReversalRows.push({ cancellationId: cancellation.id, originalPaymentId: payment.id, amount: net, reason });
      }
    }
    if (paymentReversalRows.length) await tx.supplierPaymentReversal.createMany({ data: paymentReversalRows, skipDuplicates: true });
    const reallocationReversalRows = plan.purchase.incomingPaymentReallocations.flatMap((row) => {
      const net = netSupplierReallocation(row);
      return net.gt(0) ? [{ cancellationId: cancellation.id, reallocationId: row.id, amount: net, reason }] : [];
    });
    if (reallocationReversalRows.length) await tx.supplierPaymentReallocationReversal.createMany({ data: reallocationReversalRows });
    if (plan.purchase.supplierCreditApplications.length) await tx.supplierCreditApplicationReversal.createMany({
      data: plan.purchase.supplierCreditApplications.map((application) => ({ cancellationId: cancellation.id, applicationId: application.id, amount: application.amount })),
    });
    if (plan.reallocations.length) await tx.supplierPaymentReallocation.createMany({
      data: plan.reallocations.map((row) => ({ idempotencyKey: randomUUID(), cancellationId: cancellation.id, originalPaymentId: row.originalPaymentId, sourcePurchaseId: id, targetPurchaseId: row.targetPurchaseId, predecessorReallocationId: row.predecessorReallocationId, amount: row.amount })),
    });
    const refundAllocationByPayment = new Map<string, Prisma.Decimal>();
    for (const [paymentId, amount] of plan.refundNowByPayment) refundAllocationByPayment.set(paymentId, amount);
    for (const [paymentId, amount] of plan.refundPendingByPaymentFinal) refundAllocationByPayment.set(paymentId, (refundAllocationByPayment.get(paymentId) ?? new Prisma.Decimal(0)).add(amount));
    const refundTotal = plan.refundNowTotal.add(plan.refundPendingTotal);
    if (refundTotal.gt(0)) await tx.supplierRefund.create({ data: {
      cancellationId: cancellation.id,
      amount: refundTotal,
      allocations: { create: [...refundAllocationByPayment].filter(([, amount]) => amount.gt(0)).map(([originalPaymentId, amount]) => ({ originalPaymentId, amount })) },
      settlements: plan.refundNowTotal.gt(0) ? { create: [{
        idempotencyKey: input.idempotencyKey, createdById: userId, settledAt: input.refundDate ?? new Date(),
        lines: { create: plan.refundNow.map((line: any) => ({ originalPaymentId: line.originalPaymentId, amount: new Prisma.Decimal(line.amount), method: line.method, reference: line.reference?.trim() || null })) },
      }] } : undefined,
    } });
    const responsePurchase = await loadPurchaseCancellationResponse(tx, id, cancellation.id);
    const targetById = new Map(plan.targets.map((purchase) => [purchase.id, purchase]));
    return {
      ...responsePurchase, status: "CANCELLED", supplierCreditApplications: [],
      reallocationSummary: plan.reallocations.map((row) => ({ ...row, amount: row.amount.toFixed(2), targetPurchaseNumber: targetById.get(row.targetPurchaseId)?.supplierInvoiceNumber || targetById.get(row.targetPurchaseId)?.purchaseNumber })),
      refundSummary: { receivedNow: plan.refundNowTotal.toFixed(2), pending: plan.refundPendingTotal.toFixed(2) },
    };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
}

export async function reconcileLegacySupplierCredit(creditId: string, input: any, userId: string) {
  return prisma.$transaction(async (tx) => {
    const prior = await tx.supplierCreditReconciliation.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
    if (prior) {
      if (prior.creditId !== creditId) throw new ApiError(409, "This reconciliation request key was already used for a different legacy balance");
      return { id: prior.id, amount: prior.amount.toFixed(2), status: prior.status, replayed: true };
    }
    const credit = await tx.supplierCredit.findUnique({
      where: { id: creditId },
      include: {
        applications: { select: { amount: true, reversals: { select: { id: true } } } },
        reversals: { select: { amount: true } },
        reconciliations: { select: { amount: true } },
        cancellation: { include: { supplierRefund: { include: { allocations: true } } } },
        sourcePayment: { include: {
          reversals: { select: { amount: true } },
          transferDecisions: { select: { cancellationId: true, wasTransferred: true } },
          refundAllocations: { select: { amount: true } },
          reallocations: { select: { amount: true, reversals: { select: { amount: true } } } },
          supplierCredits: { include: { applications: { select: { amount: true, reversals: { select: { id: true } } } }, reversals: { select: { amount: true } }, reconciliations: { select: { amount: true } } } },
        } },
      },
    });
    if (!credit) throw new ApiError(404, "Legacy supplier credit not found");
    const locked = await tx.supplier.updateMany({ where: { id: credit.supplierId }, data: { updatedAt: new Date() } });
    if (locked.count !== 1) throw new ApiError(404, "Supplier not found");
    const available = netSupplierCredit(credit);
    const amount = new Prisma.Decimal(input.amount);
    if (amount.lte(0) || amount.gt(available)) throw new ApiError(409, "The requested reconciliation exceeds the unresolved legacy balance. Refresh and try again.");
    if (!credit.sourcePayment.transferDecisions.some((decision) => decision.cancellationId === credit.cancellationId && decision.wasTransferred) || !netSupplierPayment(credit.sourcePayment).isZero())
      throw new ApiError(409, "This legacy balance has no confirmed transferred payment allocation. Review the original cancellation before reconciling it.");
    const sourceRefunds = credit.sourcePayment.refundAllocations.reduce((sum, row) => sum.add(row.amount), new Prisma.Decimal(0));
    const activeSourceReallocations = credit.sourcePayment.reallocations.reduce((sum, row) => {
      return sum.add(netSupplierReallocation(row));
    }, new Prisma.Decimal(0));
    const remainingSourceCredits = credit.sourcePayment.supplierCredits.reduce((sum, row) => sum.add(netSupplierCredit(row)), new Prisma.Decimal(0));
    if (sourceRefunds.add(activeSourceReallocations).add(remainingSourceCredits).gt(credit.sourcePayment.amount))
      throw new ApiError(409, "This legacy balance cannot be reconciled because its source payment is already fully allocated or refunded. Review the payment history first.");

    const cancellation = credit.cancellation;
    const existingRefund = cancellation.supplierRefund;
    const refund = existingRefund
      ? await tx.supplierRefund.update({ where: { id: existingRefund.id }, data: { amount: { increment: amount } } })
      : await tx.supplierRefund.create({ data: { cancellationId: cancellation.id, amount } });
    const allocation = await tx.supplierRefundAllocation.findUnique({ where: { refundId_originalPaymentId: { refundId: refund.id, originalPaymentId: credit.sourcePaymentId } } });
    if (allocation) await tx.supplierRefundAllocation.update({ where: { id: allocation.id }, data: { amount: { increment: amount } } });
    else await tx.supplierRefundAllocation.create({ data: { refundId: refund.id, originalPaymentId: credit.sourcePaymentId, amount } });
    let settlementId: string | null = null;
    if (input.status === "REFUND_RECEIVED") {
      const settlement = await tx.supplierRefundSettlement.create({
        data: {
          idempotencyKey: input.idempotencyKey,
          refundId: refund.id,
          createdById: userId,
          settledAt: input.settledAt ?? new Date(),
          lines: { create: [{ originalPaymentId: credit.sourcePaymentId, amount, method: input.method, reference: input.reference?.trim() || null }] },
        },
      });
      settlementId = settlement.id;
    }
    const reconciliation = await tx.supplierCreditReconciliation.create({ data: {
      idempotencyKey: input.idempotencyKey, creditId: credit.id, refundId: refund.id, amount,
      status: input.status, createdById: userId,
    } });
    return { id: reconciliation.id, amount: amount.toFixed(2), status: reconciliation.status, settlementId, pendingAmount: input.status === "REFUND_PENDING" ? amount.toFixed(2) : "0.00", replayed: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
}

export async function listLegacySupplierCredits(supplierId: string) {
  const credits = await prisma.supplierCredit.findMany({
    where: { supplierId },
    include: {
      applications: { select: { amount: true, reversals: { select: { id: true } } } },
      reversals: { select: { amount: true } },
      reconciliations: { select: { id: true, amount: true, status: true, createdAt: true } },
      sourcePayment: { select: { id: true, amount: true, method: true, paymentDate: true, receiptNumber: true } },
      cancellation: { include: {
        purchase: { select: { id: true, purchaseNumber: true, supplierInvoiceNumber: true, purchaseDate: true } },
        supplierRefund: { include: { settlements: { include: { lines: true } } } },
      } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return credits.flatMap((credit) => {
    const applied = credit.applications.reduce((sum, row) => row.reversals.length ? sum : sum.add(row.amount), new Prisma.Decimal(0));
    const reversed = credit.reversals.reduce((sum, row) => sum.add(row.amount), new Prisma.Decimal(0));
    const reconciled = credit.reconciliations.reduce((sum, row) => sum.add(row.amount), new Prisma.Decimal(0));
    const unresolved = netSupplierCredit(credit);
    if (unresolved.isZero()) return [];
    const refund = credit.cancellation.supplierRefund;
    const refundSettled = refund?.settlements.flatMap((row) => row.lines).reduce((sum, line) => sum.add(line.amount), new Prisma.Decimal(0)) ?? new Prisma.Decimal(0);
    return [{
      id: credit.id, supplierId: credit.supplierId, amount: credit.amount.toFixed(2),
      applied: applied.toFixed(2), reversed: reversed.toFixed(2), reconciled: reconciled.toFixed(2),
      unresolved: unresolved.toFixed(2), createdAt: credit.createdAt,
      purchase: { id: credit.cancellation.purchase.id, purchaseNumber: credit.cancellation.purchase.supplierInvoiceNumber || credit.cancellation.purchase.purchaseNumber, date: credit.cancellation.purchase.purchaseDate },
      sourcePayment: { id: credit.sourcePayment.id, amount: credit.sourcePayment.amount.toFixed(2), method: credit.sourcePayment.method, date: credit.sourcePayment.paymentDate, receiptNumber: credit.sourcePayment.receiptNumber },
      refund: refund ? { id: refund.id, amount: refund.amount.toFixed(2), settled: refundSettled.toFixed(2), pending: Prisma.Decimal.max(0, refund.amount.sub(refundSettled)).toFixed(2) } : null,
      reconciliations: credit.reconciliations.map((row) => ({ id: row.id, amount: row.amount.toFixed(2), status: row.status, date: row.createdAt })),
    }];
  });
}

export async function settleSupplierRefund(purchaseId: string, input: any, userId?: string) {
  return prisma.$transaction(async (tx) => {
    const prior = await tx.supplierRefundSettlement.findUnique({ where: { idempotencyKey: input.idempotencyKey }, include: { lines: true } });
    if (prior) return { id: prior.id, replayed: true };
    const purchase = await tx.purchase.findUnique({
      where: { id: purchaseId },
      include: { cancellation: { include: { supplierRefund: { include: { allocations: true, settlements: { include: { lines: true } } } } } } },
    });
    const refund = purchase?.cancellation?.supplierRefund;
    if (!purchase || purchase.status !== "CANCELLED" || !refund)
      throw new ApiError(404, "This cancelled purchase has no supplier refund to settle");
    const settled = refund.settlements.flatMap((row) => row.lines).reduce((sum, line) => sum.add(line.amount), new Prisma.Decimal(0));
    const pending = refund.amount.sub(settled);
    const lines = input.refunds ?? [];
    const settlementAmount = lines.reduce((sum: Prisma.Decimal, line: any) => sum.add(new Prisma.Decimal(line.amount)), new Prisma.Decimal(0));
    if (settlementAmount.lte(0) || settlementAmount.gt(pending))
      throw new ApiError(400, "Refund settlement must be positive and cannot exceed the pending supplier refund");
    const allocationSettled = new Map<string, Prisma.Decimal>();
    for (const line of refund.settlements.flatMap((row) => row.lines)) {
      allocationSettled.set(line.originalPaymentId, (allocationSettled.get(line.originalPaymentId) ?? new Prisma.Decimal(0)).add(line.amount));
    }
    const allocationRequested = new Map<string, Prisma.Decimal>();
    for (const line of lines) {
      const refundAllocation = refund.allocations.find((row) => row.originalPaymentId === line.originalPaymentId);
      if (!refundAllocation) throw new ApiError(400, "Each refund line must link to an original transferred payment allocation");
      const requested = (allocationRequested.get(line.originalPaymentId) ?? new Prisma.Decimal(0)).add(new Prisma.Decimal(line.amount));
      const alreadySettled = allocationSettled.get(line.originalPaymentId) ?? new Prisma.Decimal(0);
      if (alreadySettled.add(requested).gt(refundAllocation.amount))
        throw new ApiError(400, "Refund settlement cannot exceed the remaining amount for its original payment allocation");
      allocationRequested.set(line.originalPaymentId, requested);
    }
    const settlement = await tx.supplierRefundSettlement.create({
      data: {
        idempotencyKey: input.idempotencyKey,
        refundId: refund.id,
        createdById: userId,
        settledAt: input.settledAt ?? new Date(),
      lines: { create: lines.map((line: any) => ({ originalPaymentId: line.originalPaymentId, amount: new Prisma.Decimal(line.amount), method: line.method, reference: line.reference?.trim() || null })) },
      },
      include: { lines: true },
    });
    return { id: settlement.id, amount: settlementAmount.toFixed(2), pendingAmount: pending.sub(settlementAmount).toFixed(2), replayed: false };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
}

import { ApiError } from "../../shared/errors.js";
import { prisma } from "../../config/prisma.js";
import { pageMeta } from "../../shared/pagination.js";
import { productModel } from "./product.model.js";
import { productSerializer } from "./product.serializer.js";
import { validateQuantity } from "../../shared/quantity.js";
import { Prisma } from "../../../generated/prisma/client.js";
import { createHash } from "node:crypto";
import { synchronizeProductListingDefault } from "./product-default.js";
import { PRODUCT_CREATION_TRANSACTION_TIMEOUT_MS } from "../../config/env.js";
import { resolveDefaultBranch } from "../../shared/branch.js";

const stableValue = (value: any): any => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stableValue(value[key])]));
  }
  return value;
};

const productUpdateIncludes = {
  brand: true,
  unit: true,
  inventoryBatches: { where: { status: "ACTIVE" as const, remainingQuantity: { gt: 0 } }, orderBy: { receivedAt: "asc" as const } },
};

export async function listProducts(query: any) {
  const { page, limit, search, active } = query;
  const where: any = {
    ...(active === undefined ? {} : { active }),
    ...(search
      ? {
          OR: [
            { name: { contains: search, mode: "insensitive" } },
            { brand: { name: { contains: search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const [rows, total] = await Promise.all([
    productModel.list(where, (page - 1) * limit, limit),
    productModel.count(where),
  ]);
  return {
    data: rows.map(productSerializer),
    meta: pageMeta(page, limit, total),
  };
}
export async function getProduct(id: string) {
  const p = await productModel.get(id);
  if (!p) throw new ApiError(404, "Product not found");
  return productSerializer(p);
}

export async function getProductBatchManagement(id: string) {
  return prisma.$transaction(async (tx) => {
    const branch = await resolveDefaultBranch(tx);
    const product = await tx.product.findFirst({
      where: { id, branchId: branch.id },
      include: {
        brand: true,
        unit: true,
        inventoryBatches: { orderBy: [{ receivedAt: "asc" }, { id: "asc" }] },
      },
    });
    if (!product) throw new ApiError(404, "Product not found");
    return productSerializer(product);
  });
}

export async function deleteProductBatch(
  productId: string,
  batchId: string,
  input: { confirmErroneousOpeningStock?: boolean } = {},
) {
  try {
    return await prisma.$transaction(async (tx) => {
      const branch = await resolveDefaultBranch(tx);
      const product = await tx.product.findFirst({
        where: { id: productId, branchId: branch.id },
      });
      if (!product) throw new ApiError(404, "Product not found");

      const batch = await tx.inventoryBatch.findFirst({
        where: { id: batchId, productId },
      });
      if (!batch) throw new ApiError(404, "Batch not found for this product");
      if (batch.status === "CANCELLED")
        throw new ApiError(409, "This batch is cancelled and cannot be deleted.");
      if (batch.purchaseItemId)
        throw new ApiError(409, "Batches linked to a purchase cannot be deleted.");

      const saleItemCount = await tx.saleItem.count({ where: { inventoryBatchId: batchId } });
      if (saleItemCount > 0)
        throw new ApiError(409, "This batch has sales history and cannot be deleted.");

      const movements = await tx.stockMovement.findMany({
        where: { inventoryBatchId: batchId },
        select: { id: true, productId: true, type: true, direction: true, quantity: true, reason: true },
      });
      const onlyPairedOpeningMovement = batch.source === "OPENING"
        && movements.length === 1
        && movements[0].productId === productId
        && movements[0].type === "OPENING_STOCK"
        && movements[0].direction === "IN"
        && movements[0].reason === "Initial product batch"
        && movements[0].quantity.eq(batch.receivedQuantity);
      const hasNoStockHistory = batch.source !== "PURCHASE"
        && movements.length === 0
        && batch.receivedQuantity.isZero()
        && batch.remainingQuantity.isZero();
      if (!onlyPairedOpeningMovement && !hasNoStockHistory) {
        if (movements.length > 0)
          throw new ApiError(409, "This batch has inventory history that must be retained.");
        throw new ApiError(409, "This batch does not meet the safe deletion requirements.");
      }
      if (onlyPairedOpeningMovement && !batch.remainingQuantity.eq(batch.receivedQuantity))
        throw new ApiError(409, "This batch has changed since opening stock was recorded and cannot be deleted.");
      if (onlyPairedOpeningMovement && batch.remainingQuantity.gt(0) && !input.confirmErroneousOpeningStock)
        throw new ApiError(409, "Confirm that this opening-stock entry was entered by mistake before removing its stock.");

      const aggregate = await tx.inventoryBatch.aggregate({
        where: { productId },
        _sum: { remainingQuantity: true },
      });
      if (!(aggregate._sum.remainingQuantity ?? new Prisma.Decimal(0)).eq(product.currentStock))
        throw new ApiError(409, "Product stock does not match its batches. Reconcile stock before deleting a batch.");

      const changedProduct = await tx.product.updateMany({
        where: { id: productId, branchId: branch.id, currentStock: product.currentStock },
        data: { currentStock: { decrement: batch.remainingQuantity } },
      });
      if (changedProduct.count !== 1)
        throw new ApiError(409, "Product stock changed while deleting the batch. Refresh and review it again.");

      // Only the exact opening movement paired with this confirmed erroneous batch is removed.
      if (onlyPairedOpeningMovement) await tx.stockMovement.delete({ where: { id: movements[0].id } });
      await tx.inventoryBatch.delete({ where: { id: batchId } });
      await synchronizeProductListingDefault(tx, productId);

      const updatedProduct = await tx.product.findUniqueOrThrow({
        where: { id: productId },
        include: {
          brand: true,
          unit: true,
          inventoryBatches: { orderBy: [{ receivedAt: "asc" }, { id: "asc" }] },
        },
      });
      return { deletedBatchId: batchId, product: productSerializer(updatedProduct) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2003", "P2034"].includes(error.code))
      throw new ApiError(409, "Batch history or stock changed while deleting. Refresh the product and review it again.");
    throw error;
  }
}

export async function createProduct(data: any, userId: string) {
  const { qty = 0, batches, branchId: _ignoredBranchId, ...product } = data;
  try {
    const createdProduct = await prisma.$transaction(async (tx) => {
      const branch = await resolveDefaultBranch(tx);
      // Interactive transactions use one PostgreSQL connection; keep its queries sequential.
      const brand = await tx.brand.findFirst({
        where: { id: product.brandId, active: true },
        select: { id: true },
      });
      const unit = await tx.unit.findFirst({
        where: { id: product.unitId, active: true },
        select: { id: true, name: true, allowsDecimals: true },
      });
      if (!brand) throw new ApiError(400, "Brand is missing or inactive");
      if (!unit) throw new ApiError(400, "Unit is missing or inactive");
      const batchInputs = batches ?? (Number(qty) > 0 ? [{
        quantity: qty,
        purchaseRate: product.purchaseRate,
        sellingRate: product.sellingPrice,
        mrp: product.mrp ?? null,
        isDefaultSellingRate: true,
      }] : []);
      for (const batch of batchInputs) validateQuantity(batch.quantity, unit);
      const totalQuantity = batchInputs.reduce((total: Prisma.Decimal, batch: any) => total.add(new Prisma.Decimal(batch.quantity)), new Prisma.Decimal(0));
      const defaultBatch = batchInputs.find((batch: any) => batch.isDefaultSellingRate);
      if (batches && (!defaultBatch || batchInputs.filter((batch: any) => batch.isDefaultSellingRate).length !== 1)) {
        throw new ApiError(400, "Select exactly one default selling rate");
      }
      const totalCost = batchInputs.reduce((total: Prisma.Decimal, batch: any) => total.add(new Prisma.Decimal(batch.quantity).mul(batch.purchaseRate)), new Prisma.Decimal(0));
      const averagePurchaseRate = totalQuantity.gt(0)
        ? totalCost.div(totalQuantity).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
        : new Prisma.Decimal(product.purchaseRate);
      const created = await tx.product.create({
        data: {
          branchId: branch.id,
          ...product,
          purchaseRate: averagePurchaseRate,
          sellingPrice: defaultBatch?.sellingRate ?? product.sellingPrice,
          mrp: defaultBatch?.mrp ?? (defaultBatch ? null : product.mrp),
          currentStock: totalQuantity,
        },
      });
      let stockAfter = new Prisma.Decimal(0);
      for (const batch of batchInputs) {
        const batchQuantity = new Prisma.Decimal(batch.quantity);
        const createdBatch = await tx.inventoryBatch.create({
          data: {
            productId: created.id,
            receivedQuantity: batchQuantity,
            remainingQuantity: batchQuantity,
            purchaseRate: new Prisma.Decimal(batch.purchaseRate),
            sellingRate: new Prisma.Decimal(batch.sellingRate),
            mrp: batch.mrp == null ? null : new Prisma.Decimal(batch.mrp),
            isDefaultSellingRate: Boolean(batch.isDefaultSellingRate),
            receivedAt: new Date(),
            source: "OPENING",
            status: "ACTIVE",
          },
        });
        await tx.stockMovement.create({
          data: {
            branchId: branch.id,
            productId: created.id,
            inventoryBatchId: createdBatch.id,
            type: "OPENING_STOCK",
            direction: "IN",
            quantity: batchQuantity,
            stockAfter: stockAfter.add(batchQuantity),
            reason: "Initial product batch",
            createdById: userId,
          },
        });
        stockAfter = stockAfter.add(batchQuantity);
      }
      await synchronizeProductListingDefault(tx, created.id);
      const finalProduct = await tx.product.findUniqueOrThrow({ where: { id: created.id } });
      const finalBrand = await tx.brand.findUnique({ where: { id: finalProduct.brandId } });
      const finalUnit = await tx.unit.findUnique({ where: { id: finalProduct.unitId } });
      const inventoryBatches = await tx.inventoryBatch.findMany({
        where: { productId: created.id, status: "ACTIVE", remainingQuantity: { gt: 0 } },
      });
      return { ...finalProduct, brand: finalBrand, unit: finalUnit, inventoryBatches };
    }, { timeout: PRODUCT_CREATION_TRANSACTION_TIMEOUT_MS });
    return productSerializer(createdProduct);
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028") {
      throw new ApiError(
        503,
        "Product creation took too long. Check the product list before submitting again.",
      );
    }
    throw error;
  }
}

export async function updateProduct(id: string, data: any, userId?: string, userRole = "STAFF") {
  const idempotencyKey = data.idempotencyKey as string | undefined;
  const { idempotencyKey: _ignoredKey, branchId: _ignoredBranchId, ...requestPayload } = data;
  const requestHash = createHash("sha256").update(JSON.stringify(stableValue({ productId: id, payload: requestPayload }))).digest("hex");
  const fetchProduct = async (tx: Prisma.TransactionClient) => {
    const product = await tx.product.findUniqueOrThrow({ where: { id } });
    const brand = await tx.brand.findUnique({ where: { id: product.brandId } });
    const unit = await tx.unit.findUnique({ where: { id: product.unitId } });
    const inventoryBatches = await tx.inventoryBatch.findMany({
      where: { productId: id, ...productUpdateIncludes.inventoryBatches.where },
      orderBy: productUpdateIncludes.inventoryBatches.orderBy,
      // Keep the same full batch payload the previous include returned.
    });
    return { ...product, brand, unit, inventoryBatches };
  };

  try {
    const updated = await prisma.$transaction(
      async (tx) => {
        const branch = await resolveDefaultBranch(tx);
        if (idempotencyKey) {
          const prior = await tx.productUpdateOperation.findUnique({ where: { idempotencyKey } });
          if (prior) {
            if (prior.productId !== id || prior.requestHash !== requestHash)
              throw new ApiError(409, "This idempotency key was already used for a different product update");
            return fetchProduct(tx);
          }
        }

        const { batchPricing, ...requestedProductData } = requestPayload;
        const product = await tx.product.findUnique({ where: { id }, include: { unit: true, brand: true } });
        if (!product) throw new ApiError(404, "Product not found");
        if (product.branchId !== branch.id) throw new ApiError(409, "This product does not belong to the configured branch");
        if (idempotencyKey) await tx.productUpdateOperation.create({ data: { idempotencyKey, productId: id, requestHash } });
        const sellingPrice = requestedProductData.sellingPrice ?? product.sellingPrice;
        const mrp = requestedProductData.mrp !== undefined ? requestedProductData.mrp : product.mrp;
        if (
          (requestedProductData.mrp !== undefined || requestedProductData.sellingPrice !== undefined) &&
          mrp != null && Number(mrp) > 0 &&
          Number(mrp) < Number(sellingPrice)
        )
          throw new ApiError(400, "MRP cannot be lower than the selling price.");
        if (
          requestedProductData.brandId && requestedProductData.brandId !== product.brandId &&
          !(await tx.brand.findFirst({ where: { id: requestedProductData.brandId, active: true }, select: { id: true } }))
        )
          throw new ApiError(400, "Brand is missing or inactive");
        if (requestedProductData.unitId && requestedProductData.unitId !== product.unitId) {
          const unit = await tx.unit.findFirst({ where: { id: requestedProductData.unitId, active: true } });
          if (!unit) throw new ApiError(400, "Unit is missing or inactive");
          // These checks share the interactive transaction's single PostgreSQL connection.
          const saleHistory = await tx.saleItem.count({ where: { productId: id } });
          const purchaseHistory = await tx.purchaseItem.count({ where: { productId: id } });
          const stockHistory = await tx.stockMovement.count({ where: { productId: id } });
          if (saleHistory > 0 || purchaseHistory > 0 || stockHistory > 0)
            throw new ApiError(409, "The product unit cannot be changed because transaction or stock history exists.");
          if (product.currentStock.gt(0)) validateQuantity(product.currentStock.toString(), unit);
        }

        const productData: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(requestedProductData)) {
          if (field === "purchaseRate" || field === "sellingPrice" || field === "mrp") continue;
          if (value !== (product as any)[field]) productData[field] = value;
        }
        if (!batchPricing) {
          for (const field of ["purchaseRate", "sellingPrice", "mrp"] as const) {
            const value = requestedProductData[field];
            if (value === undefined) continue;
            const current = product[field];
            const unchanged = value == null ? current == null : current != null && new Prisma.Decimal(value).eq(current);
            if (!unchanged) productData[field] = value;
          }
        }
        if (Object.keys(productData).length) await tx.product.update({ where: { id }, data: productData as any });

        if (batchPricing) {
          const batchAggregate = await tx.inventoryBatch.aggregate({ where: { productId: id }, _sum: { remainingQuantity: true } });
          const batchStock = batchAggregate._sum.remainingQuantity ?? new Prisma.Decimal(0);
          if (!batchStock.eq(product.currentStock))
            throw new ApiError(409, "Product stock does not reconcile with its inventory batches; reconcile stock before editing batches");

          const updateIds: string[] = batchPricing.updates.map((batch: any) => batch.id);
          const existingBatches = updateIds.length
            ? await tx.inventoryBatch.findMany({ where: { id: { in: updateIds }, productId: id, status: { in: ["ACTIVE", "DEPLETED"] } } })
            : [];
          if (existingBatches.length !== updateIds.length)
            throw new ApiError(409, "One or more batches are no longer available; refresh the product and retry");
          const existingById = new Map(existingBatches.map((batch) => [batch.id, batch]));
          let currentStock = product.currentStock;
          const updatedById = new Map<string, any>();

          for (const change of batchPricing.updates as Array<any>) {
            const existing = existingById.get(change.id)!;
            const requestedQuantity = change.remainingQuantity === undefined ? undefined : new Prisma.Decimal(change.remainingQuantity);
            if (requestedQuantity !== undefined) {
              validateQuantity(change.remainingQuantity, product.unit, { allowZero: true });
              if (!new Prisma.Decimal(change.expectedRemainingQuantity).eq(existing.remainingQuantity))
                throw new ApiError(409, "Batch stock changed since this product was opened. Refresh the product data before changing its quantity.");
              if (requestedQuantity.gt(existing.remainingQuantity))
                throw new ApiError(400, "To add more stock, create a new batch.");
              if (!requestedQuantity.eq(existing.remainingQuantity) && userRole !== "ADMIN")
                throw new ApiError(403, "Only Admin users can change batch quantities");
            }

            const nextSellingRate = change.sellingRate === undefined ? existing.sellingRate : new Prisma.Decimal(change.sellingRate);
            const nextMrp = change.mrp === undefined ? existing.mrp : change.mrp == null ? null : new Prisma.Decimal(change.mrp);
            if (nextMrp != null && nextMrp.gt(0) && nextMrp.lt(nextSellingRate))
              throw new ApiError(400, "MRP cannot be lower than the selling price.");
            const nextRemaining = requestedQuantity ?? existing.remainingQuantity;
            const delta = existing.remainingQuantity.sub(nextRemaining);
            const batchData: Record<string, unknown> = {};
            if (requestedQuantity !== undefined && !requestedQuantity.eq(existing.remainingQuantity)) {
              batchData.remainingQuantity = requestedQuantity;
              batchData.status = requestedQuantity.isZero() ? "DEPLETED" : "ACTIVE";
            }
            if (!nextSellingRate.eq(existing.sellingRate)) batchData.sellingRate = nextSellingRate;
            if (nextMrp == null ? existing.mrp != null : existing.mrp == null || !nextMrp.eq(existing.mrp)) batchData.mrp = nextMrp;

            if (Object.keys(batchData).length) {
              const changed = await tx.inventoryBatch.updateMany({
                where: {
                  id: existing.id,
                  productId: id,
                  status: { in: ["ACTIVE", "DEPLETED"] },
                  ...(requestedQuantity !== undefined ? { remainingQuantity: new Prisma.Decimal(change.expectedRemainingQuantity) } : {}),
                },
                data: batchData as any,
              });
              if (changed.count !== 1) {
                if (requestedQuantity !== undefined)
                  throw new ApiError(409, "Batch stock changed since this product was opened. Refresh the product data before changing its quantity.");
                throw new ApiError(409, "A batch changed while saving; refresh the product and retry");
              }
            }
            if (delta.gt(0)) {
              const stockChanged = await tx.product.updateMany({ where: { id, currentStock: { gte: delta } }, data: { currentStock: { decrement: delta } } });
              if (stockChanged.count !== 1) throw new ApiError(409, "Product stock changed while reducing a batch; refresh and retry");
              currentStock = currentStock.sub(delta);
              await tx.stockMovement.create({ data: {
                branchId: product.branchId,
                productId: id, inventoryBatchId: existing.id, type: "ADJUSTMENT", direction: "OUT", quantity: delta,
                stockAfter: currentStock, reason: "Product batch quantity reduced", notes: "Batch quantity edited in product drawer", createdById: userId,
              } });
            }
            updatedById.set(existing.id, { ...existing, remainingQuantity: nextRemaining, status: nextRemaining.isZero() ? "DEPLETED" : "ACTIVE", sellingRate: nextSellingRate, mrp: nextMrp });
          }

          if (batchPricing.additions.length && userRole !== "ADMIN")
            throw new ApiError(403, "Only Admin users can add stock batches");
          const createdByKey = new Map<string, any>();
          for (const batch of batchPricing.additions as Array<any>) {
            validateQuantity(batch.quantity, product.unit);
            const quantity = new Prisma.Decimal(batch.quantity);
            const createdBatch = await tx.inventoryBatch.create({
              data: {
                productId: id,
                receivedQuantity: quantity, remainingQuantity: quantity,
                purchaseRate: new Prisma.Decimal(batch.purchaseRate), sellingRate: new Prisma.Decimal(batch.sellingRate),
                mrp: batch.mrp == null ? null : new Prisma.Decimal(batch.mrp), isDefaultSellingRate: false,
                receivedAt: new Date(), source: "ADJUSTMENT", status: "ACTIVE",
              },
            });
            const stockChanged = await tx.product.update({ where: { id }, data: { currentStock: { increment: quantity } }, select: { currentStock: true } });
            currentStock = stockChanged.currentStock;
            await tx.stockMovement.create({ data: {
              branchId: product.branchId,
              productId: id, inventoryBatchId: createdBatch.id, type: "ADJUSTMENT", direction: "IN", quantity,
              stockAfter: currentStock, reason: "Product batch added", createdById: userId,
            } });
            if (batch.clientKey) createdByKey.set(batch.clientKey, createdBatch);
          }

          await tx.inventoryBatch.updateMany({
            where: { productId: id, status: "ACTIVE", remainingQuantity: new Prisma.Decimal(0) },
            data: { status: "DEPLETED" },
          });

          let selectedDefault: any = null;
          // With no stock, there can be no eligible default. Ignore any stale client selection;
          // synchronization clears batch flags while retaining the last product prices.
          if (batchPricing.defaultBatchKey && currentStock.gt(0)) {
            selectedDefault = updatedById.get(batchPricing.defaultBatchKey) ?? createdByKey.get(batchPricing.defaultBatchKey);
            if (!selectedDefault) selectedDefault = await tx.inventoryBatch.findFirst({ where: { id: batchPricing.defaultBatchKey, productId: id, status: "ACTIVE", remainingQuantity: { gt: 0 } } });
            if (!selectedDefault || selectedDefault.status !== "ACTIVE" || !new Prisma.Decimal(selectedDefault.remainingQuantity).gt(0))
              throw new ApiError(400, "The default selling rate must belong to a batch with available stock");
            await tx.inventoryBatch.updateMany({ where: { productId: id, isDefaultSellingRate: true }, data: { isDefaultSellingRate: false } });
            await tx.inventoryBatch.update({ where: { id: selectedDefault.id }, data: { isDefaultSellingRate: true } });
          }
        } else if (requestedProductData.sellingPrice !== undefined || requestedProductData.mrp !== undefined) {
          const defaultBatch = await tx.inventoryBatch.findFirst({ where: { productId: id, isDefaultSellingRate: true, status: "ACTIVE", remainingQuantity: { gt: 0 } } });
          if (defaultBatch) {
            const nextSellingRate = requestedProductData.sellingPrice ?? defaultBatch.sellingRate;
            const nextMrp = requestedProductData.mrp !== undefined ? requestedProductData.mrp : defaultBatch.mrp;
            if (!new Prisma.Decimal(nextSellingRate).eq(defaultBatch.sellingRate) || (nextMrp == null ? defaultBatch.mrp != null : defaultBatch.mrp == null || !new Prisma.Decimal(nextMrp).eq(defaultBatch.mrp)))
              await tx.inventoryBatch.update({ where: { id: defaultBatch.id }, data: { sellingRate: nextSellingRate, mrp: nextMrp } });
          }
        }
        await synchronizeProductListingDefault(tx, id);
        return fetchProduct(tx);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 15_000 },
    );
    return productSerializer(updated);
  } catch (error) {
    if (idempotencyKey && error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) {
      const prior = await prisma.productUpdateOperation.findUnique({ where: { idempotencyKey } });
      if (prior) {
        if (prior.productId !== id || prior.requestHash !== requestHash)
          throw new ApiError(409, "This idempotency key was already used for a different product update");
        const product = await productModel.get(id);
        if (!product) throw new ApiError(404, "Product not found");
        return productSerializer(product);
      }
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2034") {
      if (idempotencyKey) throw new ApiError(409, "This product update is still resolving. Retry the same update shortly.");
      throw new ApiError(409, "Product or batch stock changed while saving. Refresh the product data and retry.");
    }
    throw error;
  }
}

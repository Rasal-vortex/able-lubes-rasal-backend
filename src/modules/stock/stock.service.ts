import { Prisma } from "../../../generated/prisma/client.js";
import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../shared/errors.js";
import { pageMeta } from "../../shared/pagination.js";
import { validateQuantity } from "../../shared/quantity.js";
import { synchronizeProductListingDefault } from "../products/product-default.js";
import { resolveDefaultBranch } from "../../shared/branch.js";

const dec = (n: number | string) => new Prisma.Decimal(n);
export async function createAdjustment(input: any, userId: string) {
  if (input.direction === "IN" && input.inventoryBatchId)
    throw new ApiError(400, "To add more stock, create a new batch.");
  return prisma.$transaction(
    async (tx) => {
      const branch = await resolveDefaultBranch(tx);
      const product = await tx.product.findFirst({
        where: { id: input.productId, active: true, branchId: branch.id },
      });
      if (!product) throw new ApiError(404, "Active product not found");
      const batchAggregate = await tx.inventoryBatch.aggregate({
        where: { productId: product.id },
        _sum: { remainingQuantity: true },
      });
      if (!(batchAggregate._sum.remainingQuantity ?? new Prisma.Decimal(0)).eq(product.currentStock))
        throw new ApiError(409, "Product stock does not match its batches. Reconcile stock before adjusting inventory.");
      const unit = await tx.unit.findUnique({ where: { id: product.unitId } });
      if (!unit) throw new ApiError(409, "Product unit is unavailable");
      validateQuantity(input.quantity, unit);
      const quantity = dec(input.quantity);
      let batchId: string;
      if (input.direction === "IN") {
        if (
          !input.purchaseRate ||
          !input.sellingRate ||
          dec(input.purchaseRate).lte(0) ||
          dec(input.sellingRate).lte(0)
        )
          throw new ApiError(
            400,
            "Stock increases for a new batch require positive purchase and selling rates",
          );
        const batch = await tx.inventoryBatch.create({
          data: {
            productId: product.id,
            label: null,
            receivedQuantity: quantity,
            remainingQuantity: quantity,
            purchaseRate: dec(input.purchaseRate),
            sellingRate: dec(input.sellingRate),
            receivedAt: new Date(),
            source: "ADJUSTMENT",
            status: "ACTIVE",
          },
        });
        batchId = batch.id;
      } else {
        const batch = input.inventoryBatchId
          ? await tx.inventoryBatch.findUnique({
              where: { id: input.inventoryBatchId },
            })
          : null;
        if (
          !batch ||
          batch.productId !== product.id ||
          batch.status !== "ACTIVE"
        )
          throw new ApiError(
            409,
            "Select an available stock batch for this product",
          );
        if (batch.remainingQuantity.lt(quantity))
          throw new ApiError(
            409,
            "Adjustment would reduce the selected batch below zero",
          );
        const changedBatch = await tx.inventoryBatch.updateMany({
          where: {
            id: batch.id,
            productId: product.id,
            status: "ACTIVE",
            remainingQuantity: { gte: quantity },
          },
          data: {
            remainingQuantity: { decrement: quantity },
            ...(batch.remainingQuantity.eq(quantity)
              ? { status: "DEPLETED" }
              : {}),
          },
        });
        if (changedBatch.count !== 1)
          throw new ApiError(
            409,
            "Selected stock batch changed; retry the adjustment",
          );
        batchId = batch.id;
      }
      if (input.direction === "OUT" && product.currentStock.lt(quantity))
        throw new ApiError(409, "Adjustment would make stock negative");
      const next =
        input.direction === "IN"
          ? product.currentStock.add(quantity)
          : product.currentStock.sub(quantity);
      const changed = await tx.product.updateMany({
        where: {
          id: product.id,
          currentStock:
            input.direction === "OUT"
              ? { equals: product.currentStock, gte: quantity }
              : product.currentStock,
        },
        data: {
          currentStock:
            input.direction === "IN"
              ? { increment: quantity }
              : { decrement: quantity },
        },
      });
      if (changed.count !== 1)
        throw new ApiError(
          409,
          "Concurrent stock change; retry the adjustment",
        );
      const movement = await tx.stockMovement.create({
        data: {
          branchId: product.branchId,
          productId: product.id,
          inventoryBatchId: batchId,
          type: "ADJUSTMENT",
          direction: input.direction,
          quantity,
          stockAfter: next,
          reason: input.reason ?? "",
          notes: input.notes ?? null,
          createdById: userId,
        },
      });
      await synchronizeProductListingDefault(tx, product.id);
      const updatedProduct = await tx.product.findUniqueOrThrow({ where: { id: product.id } });
      const brand = await tx.brand.findUnique({ where: { id: updatedProduct.brandId } });
      const inventoryBatch = await tx.inventoryBatch.findUnique({ where: { id: batchId } });
      const createdBy = await tx.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true } });
      return {
        ...movement,
        unitId: product.unitId,
        unitName: unit.name,
        unitSymbol: unit.symbol,
        unitAllowsDecimals: unit.allowsDecimals,
        product: { ...updatedProduct, brand, unit },
        inventoryBatch,
        createdBy,
      };
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}
export async function listMovements(q: any) {
  const where = q.productId ? { productId: q.productId } : {};
  const [data, total] = await Promise.all([
    prisma.stockMovement.findMany({
      where,
      include: {
        createdBy: { select: { id: true, name: true } },
        product: { include: { unit: true } },
        inventoryBatch: true,
      },
      orderBy: { createdAt: "desc" },
      skip: (q.page - 1) * q.limit,
      take: q.limit,
    }),
    prisma.stockMovement.count({ where }),
  ]);
  return {
    data: data.map((m) => ({
      ...m,
      quantity: m.quantity.toString(),
      stockAfter: m.stockAfter.toString(),
      unitId: m.product.unit.id,
      unitName: m.product.unit.name,
      unitSymbol: m.product.unit.symbol,
      unitAllowsDecimals: m.product.unit.allowsDecimals,
      product: {
        ...m.product,
        purchaseRate: m.product.purchaseRate.toString(),
        sellingPrice: m.product.sellingPrice.toString(),
        mrp: m.product.mrp?.toString() ?? null,
        currentStock: m.product.currentStock.toString(),
        unit: m.product.unit.symbol || m.product.unit.name,
      },
    })),
    meta: pageMeta(q.page, q.limit, total),
  };
}

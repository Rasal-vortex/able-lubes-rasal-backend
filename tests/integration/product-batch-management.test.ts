import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest,
  cleanupOpeningStockProduct,
  createCatalogFixtures,
  createEmptyProductFixture,
  loginAsTestAdmin,
  openingStockProductPayload,
  prisma,
  startTestApi,
} from "./helpers.js";

describe("product batch management regression", () => {
  const suffix = randomUUID();
  const productIds: string[] = [];
  let brandId = "";
  let unitId = "";
  let productId = "";
  let batchId = "";
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupSession: (() => Promise<void>) | undefined;

  async function createProduct(nameSuffix = randomUUID(), quantity = 3) {
    const response = await apiRequest<any>(baseUrl, "/products", {
      method: "POST",
      token,
      body: openingStockProductPayload({
        name: `Batch regression ${suffix} ${nameSuffix}`,
        brandId,
        unitId,
        quantity,
        purchaseRate: 300,
        sellingRate: 400,
        mrp: 500,
      }),
    });
    if (response.response.status !== 201)
      throw new Error(`Could not create batch test product (${response.response.status}): ${JSON.stringify(response.body)}`);
    productIds.push(response.body.data.id);
    return response.body.data as { id: string; batches: Array<{ id: string }> };
  }

  async function updateBatch(input: {
    batchId: string;
    expected: number;
    remaining: number;
    defaultBatchKey: string | null;
    idempotencyKey?: string;
  }) {
    return apiRequest<any>(baseUrl, `/products/${productId}`, {
      method: "PATCH",
      token,
      body: {
        idempotencyKey: input.idempotencyKey ?? randomUUID(),
        batchPricing: {
          updates: [{ id: input.batchId, expectedRemainingQuantity: input.expected, remainingQuantity: input.remaining }],
          additions: [],
          defaultBatchKey: input.defaultBatchKey,
        },
      },
    });
  }

  async function addBatch(quantity: number, purchaseRate: number, sellingRate: number, mrp: number | null = null) {
    const clientKey = `batch-${randomUUID()}`;
    const response = await apiRequest<any>(baseUrl, `/products/${productId}`, {
      method: "PATCH",
      token,
      body: {
        idempotencyKey: randomUUID(),
        batchPricing: {
          updates: [],
          additions: [{ clientKey, quantity, purchaseRate, sellingRate, mrp }],
          defaultBatchKey: clientKey,
        },
      },
    });
    if (response.response.status !== 200)
      throw new Error(`Could not add batch fixture (${response.response.status}): ${JSON.stringify(response.body)}`);
    return prisma.inventoryBatch.findFirstOrThrow({ where: { productId, purchaseRate } });
  }

  beforeAll(async () => {
    const api = await startTestApi();
    baseUrl = api.baseUrl;
    closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl);
    token = admin.token;
    cleanupSession = admin.cleanup;
    const catalog = await createCatalogFixtures(baseUrl, token, `batch-${suffix}`);
    brandId = catalog.brandId;
    unitId = catalog.unitId;
  });

  beforeEach(async () => {
    const product = await createProduct("primary");
    productId = product.id;
    batchId = product.batches[0].id;
  });

  afterEach(async () => {
    for (const id of productIds.splice(0)) await cleanupOpeningStockProduct({ productId: id });
    productId = "";
    batchId = "";
  });

  afterAll(async () => {
    try {
      await cleanupOpeningStockProduct({ brandId, unitId });
    } finally {
      await cleanupSession?.();
      await closeApi?.();
      await prisma.$disconnect();
    }
  });

  it("rejects existing-batch increases while preserving decreases and new-batch stock receipt", async () => {
    const increase = await updateBatch({ batchId, expected: 3, remaining: 5, defaultBatchKey: batchId });
    expect(increase.response.status).toBe(400);
    expect(JSON.stringify(increase.body)).toContain("To add more stock, create a new batch.");
    let [batch, product, movements] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.stockMovement.findMany({ where: { productId, type: "ADJUSTMENT" } }),
    ]);
    expect(batch.receivedQuantity.toString()).toBe("3");
    expect(batch.remainingQuantity.toString()).toBe("3");
    expect(product.currentStock.toString()).toBe("3");
    expect(movements).toHaveLength(0);

    const reduce = await updateBatch({ batchId, expected: 3, remaining: 2, defaultBatchKey: batchId });
    expect(reduce.response.status).toBe(200);
    const deplete = await updateBatch({ batchId, expected: 2, remaining: 0, defaultBatchKey: null });
    expect(deplete.response.status).toBe(200);

    [batch, product, movements] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.stockMovement.findMany({ where: { productId, type: "ADJUSTMENT" }, orderBy: { createdAt: "asc" } }),
    ]);
    expect(batch.remainingQuantity.toString()).toBe("0");
    expect(batch.status).toBe("DEPLETED");
    expect(batch.isDefaultSellingRate).toBe(false);
    expect(batch.purchaseRate.toString()).toBe("300");
    expect(batch.sellingRate.toString()).toBe("400");
    expect(batch.mrp?.toString()).toBe("500");
    expect(product.currentStock.toString()).toBe("0");
    expect(product.sellingPrice.toString()).toBe("400");
    expect(product.mrp?.toString()).toBe("500");
    expect(movements.map((row) => [row.direction, row.quantity.toString(), row.stockAfter.toString()])).toEqual([
      ["OUT", "1", "2"], ["OUT", "2", "0"],
    ]);

    const invalidBelowZero = await updateBatch({ batchId, expected: 0, remaining: -1, defaultBatchKey: null });
    expect(invalidBelowZero.response.status).toBe(400);
    const stale = await updateBatch({ batchId, expected: 2, remaining: 1, defaultBatchKey: null });
    expect(stale.response.status).toBe(409);
    [batch, product, movements] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.stockMovement.findMany({ where: { productId, type: "ADJUSTMENT" } }),
    ]);
    expect(batch.remainingQuantity.toString()).toBe("0");
    expect(product.currentStock.toString()).toBe("0");
    expect(movements).toHaveLength(2);

    const restoreExisting = await updateBatch({ batchId, expected: 0, remaining: 4, defaultBatchKey: batchId });
    expect(restoreExisting.response.status).toBe(400);
    const [batchAfterRestoreRejected, productAfterRestoreRejected] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
    ]);
    expect(batchAfterRestoreRejected.receivedQuantity.toString()).toBe("3");
    expect(batchAfterRestoreRejected.remainingQuantity.toString()).toBe("0");
    expect(productAfterRestoreRejected.currentStock.toString()).toBe("0");
    expect(await prisma.stockMovement.count({ where: { productId, type: "ADJUSTMENT" } })).toBe(2);
    const newBatch = await addBatch(4, 320, 430, 530);
    [batch, product] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
    ]);
    expect(batch.status).toBe("DEPLETED");
    expect(batch.isDefaultSellingRate).toBe(false);
    expect(batch.receivedQuantity.toString()).toBe("3");
    expect(batch.remainingQuantity.toString()).toBe("0");
    expect(product.currentStock.toString()).toBe("4");
    expect(newBatch.id).not.toBe(batchId);
    expect(newBatch.receivedQuantity.toString()).toBe("4");
    expect(newBatch.remainingQuantity.toString()).toBe("4");
    expect(newBatch.isDefaultSellingRate).toBe(true);

    const movementsBeforeExistingIn = await prisma.stockMovement.count({ where: { productId, type: "ADJUSTMENT" } });
    const stockAdjustmentExistingIn = await apiRequest<any>(baseUrl, "/stock-adjustments", {
      method: "POST", token,
      body: { productId, inventoryBatchId: batchId, quantity: 2, direction: "IN", reason: "Existing batch replenishment" },
    });
    expect(stockAdjustmentExistingIn.response.status).toBe(400);
    expect(JSON.stringify(stockAdjustmentExistingIn.body)).toContain("To add more stock, create a new batch.");
    const [batchAfterRejectedIn, productAfterRejectedIn] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
    ]);
    expect(batchAfterRejectedIn.receivedQuantity.toString()).toBe("3");
    expect(batchAfterRejectedIn.remainingQuantity.toString()).toBe("0");
    expect(productAfterRejectedIn.currentStock.toString()).toBe("4");
    expect(await prisma.stockMovement.count({ where: { productId, type: "ADJUSTMENT" } })).toBe(movementsBeforeExistingIn);

    const stockAdjustmentNewIn = await apiRequest<any>(baseUrl, "/stock-adjustments", {
      method: "POST", token,
      body: { productId, quantity: 2, direction: "IN", purchaseRate: 360, sellingRate: 460, reason: "New adjustment batch" },
    });
    expect(stockAdjustmentNewIn.response.status).toBe(201);
    const adjustmentBatch = await prisma.inventoryBatch.findFirstOrThrow({ where: { productId, source: "ADJUSTMENT", purchaseRate: 360 } });
    expect(adjustmentBatch.id).not.toBe(batchId);
    expect(adjustmentBatch.receivedQuantity.toString()).toBe("2");
    expect(adjustmentBatch.remainingQuantity.toString()).toBe("2");

    const stockAdjustmentOut = await apiRequest<any>(baseUrl, "/stock-adjustments", {
      method: "POST", token,
      body: { productId, inventoryBatchId: adjustmentBatch.id, quantity: 1, direction: "OUT", reason: "Existing batch reduction" },
    });
    expect(stockAdjustmentOut.response.status).toBe(201);
    const [batchAfterOut, productAfterOut] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: adjustmentBatch.id } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
    ]);
    expect(batchAfterOut.remainingQuantity.toString()).toBe("1");
    expect(batchAfterOut.receivedQuantity.toString()).toBe("2");
    expect(productAfterOut.currentStock.toString()).toBe("5");
    expect(await prisma.stockMovement.count({ where: { productId, type: "ADJUSTMENT" } })).toBe(movementsBeforeExistingIn + 2);
  });

  it("keeps multiple batches independent, clears defaults at zero, and preserves the last listing prices", async () => {
    const second = await addBatch(5, 350, 450, 550);
    const batches = await prisma.inventoryBatch.findMany({ where: { productId }, orderBy: { receivedAt: "asc" } });
    expect(batches).toHaveLength(2);
    const original = batches.find((row) => row.id === batchId)!;
    const first = await updateBatch({ batchId: original.id, expected: 3, remaining: 0, defaultBatchKey: null });
    expect(first.response.status).toBe(200);
    const depleteSecond = await updateBatch({ batchId: second.id, expected: 5, remaining: 0, defaultBatchKey: null });
    expect(depleteSecond.response.status).toBe(200);

    let [savedBatches, product] = await Promise.all([
      prisma.inventoryBatch.findMany({ where: { productId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
    ]);
    expect(savedBatches.every((row) => row.status === "DEPLETED" && !row.isDefaultSellingRate)).toBe(true);
    expect(product.currentStock.toString()).toBe("0");
    expect(product.sellingPrice.toString()).toBe("450");
    expect(product.mrp?.toString()).toBe("550");
    expect(savedBatches.reduce((sum, row) => sum + Number(row.remainingQuantity), 0)).toBe(Number(product.currentStock));

    const replenishOriginal = await updateBatch({ batchId, expected: 0, remaining: 1, defaultBatchKey: batchId });
    expect(replenishOriginal.response.status).toBe(400);
    expect(JSON.stringify(replenishOriginal.body)).toContain("To add more stock, create a new batch.");
    const replacement = await addBatch(1, 310, 410, 510);
    [savedBatches, product] = await Promise.all([
      prisma.inventoryBatch.findMany({ where: { productId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
    ]);
    expect(savedBatches.find((row) => row.id === batchId)).toMatchObject({ status: "DEPLETED", isDefaultSellingRate: false });
    expect(savedBatches.find((row) => row.id === second.id)).toMatchObject({ status: "DEPLETED", isDefaultSellingRate: false });
    expect(savedBatches.find((row) => row.id === replacement.id)).toMatchObject({ status: "ACTIVE", isDefaultSellingRate: true });
    expect(product.currentStock.toString()).toBe("1");
    expect(product.sellingPrice.toString()).toBe("410");
    expect(product.mrp?.toString()).toBe("510");
    expect(savedBatches.reduce((sum, row) => sum + Number(row.remainingQuantity), 0)).toBe(Number(product.currentStock));

    const listed = await apiRequest<any>(baseUrl, `/products/${productId}/batch-management`, { token });
    expect(listed.response.status).toBe(200);
    expect(listed.body.data.batches).toHaveLength(3);
  });

  it("rejects stale concurrent quantity edits without double-adjusting stock", async () => {
    const requests = await Promise.all([
      updateBatch({ batchId, expected: 3, remaining: 2, defaultBatchKey: batchId }),
      updateBatch({ batchId, expected: 3, remaining: 1, defaultBatchKey: batchId }),
    ]);
    expect(requests.map((row) => row.response.status).sort()).toEqual([200, 409]);
    const [batch, product, movements] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.stockMovement.findMany({ where: { productId, type: "ADJUSTMENT" } }),
    ]);
    expect(batch.remainingQuantity.toString()).toBe(product.currentStock.toString());
    expect(["1", "2"]).toContain(batch.remainingQuantity.toString());
    expect(movements).toHaveLength(1);
    expect(movements[0].direction).toBe("OUT");
    expect(movements[0].stockAfter.toString()).toBe(batch.remainingQuantity.toString());
  });

  it("surfaces stock reconciliation mismatches and leaves prices, stock, and history unchanged", async () => {
    await prisma.product.update({ where: { id: productId }, data: { currentStock: { increment: 1 } } });
    const response = await apiRequest<any>(baseUrl, `/products/${productId}`, {
      method: "PATCH",
      token,
      body: {
        idempotencyKey: randomUUID(),
        batchPricing: { updates: [{ id: batchId, sellingRate: 425 }], additions: [], defaultBatchKey: batchId },
      },
    });
    expect(response.response.status).toBe(409);
    const [product, batch, movements] = await Promise.all([
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.stockMovement.findMany({ where: { productId } }),
    ]);
    expect(product.currentStock.toString()).toBe("4");
    expect(batch.remainingQuantity.toString()).toBe("3");
    expect(batch.sellingRate.toString()).toBe("400");
    expect(movements).toHaveLength(1);
  });

  it("shows zero-stock products in product data and keeps search and pagination usable", async () => {
    // Zero-quantity products use the normal empty-product payload rather than an opening batch.
    const second = await createEmptyProductFixture(baseUrl, token, {
      name: `Batch regression ${suffix} searchable`, brandId, unitId,
    });
    productIds.push(second.id);
    const deplete = await updateBatch({ batchId, expected: 3, remaining: 0, defaultBatchKey: null });
    expect(deplete.response.status).toBe(200);
    const response = await apiRequest<any>(baseUrl, `/products?active=true&page=1&limit=1&search=${encodeURIComponent(`Batch regression ${suffix}`)}`, { token });
    expect(response.response.status).toBe(200);
    expect(response.body.meta.total).toBeGreaterThanOrEqual(2);
    expect(response.body.data).toHaveLength(1);
    const matching = await apiRequest<any>(baseUrl, `/products?active=true&page=1&limit=10&search=${encodeURIComponent(`Batch regression ${suffix}`)}`, { token });
    const productRows = matching.body.data as Array<any>;
    expect(productRows.some((row) => row.id === productId && row.currentStock === "0" && row.batches.length === 0)).toBe(true);
    expect(productRows.some((row) => row.id === second.id && row.currentStock === "0")).toBe(true);
  });

  it("deletes only a confirmed untouched opening batch and preserves the product's other batches", async () => {
    const second = await addBatch(2, 350, 450, 550);
    const withoutConfirmation = await apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, { method: "DELETE", token, body: {} });
    expect(withoutConfirmation.response.status).toBe(409);
    expect(await prisma.inventoryBatch.count({ where: { id: batchId } })).toBe(1);

    const deleted = await apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(deleted.response.status).toBe(200);
    expect(deleted.body.data.deletedBatchId).toBe(batchId);
    const [product, batches, movements] = await Promise.all([
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.inventoryBatch.findMany({ where: { productId } }),
      prisma.stockMovement.findMany({ where: { productId } }),
    ]);
    expect(product.currentStock.toString()).toBe("2");
    expect(batches).toHaveLength(1);
    expect(batches[0].id).toBe(second.id);
    expect(batches[0].isDefaultSellingRate).toBe(true);
    expect(movements).toHaveLength(1);
    expect(movements[0].inventoryBatchId).toBe(second.id);
  });

  it("protects batches with adjustment history and rejects cross-product batch IDs", async () => {
    const other = await createProduct("other");
    const adjusted = await apiRequest<any>(baseUrl, "/stock-adjustments", {
      method: "POST", token,
      body: { productId, inventoryBatchId: batchId, quantity: 1, direction: "OUT", reason: "Batch history protection" },
    });
    expect(adjusted.response.status).toBe(201);
    const historyDelete = await apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(historyDelete.response.status).toBe(409);
    const crossProductDelete = await apiRequest<any>(baseUrl, `/products/${productId}/batches/${other.batches[0].id}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(crossProductDelete.response.status).toBe(404);
    const [batch, product, movementCount] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.stockMovement.count({ where: { productId } }),
    ]);
    expect(batch.remainingQuantity.toString()).toBe("2");
    expect(product.currentStock.toString()).toBe("2");
    expect(movementCount).toBe(2);
    expect(await prisma.inventoryBatch.count({ where: { id: other.batches[0].id } })).toBe(1);
  });

  it("serializes competing deletion requests so the opening stock is removed at most once", async () => {
    const results = await Promise.all([
      apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, { method: "DELETE", token, body: { confirmErroneousOpeningStock: true } }),
      apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, { method: "DELETE", token, body: { confirmErroneousOpeningStock: true } }),
    ]);
    expect(results.filter((result) => result.response.status === 200)).toHaveLength(1);
    expect(results.some((result) => result.response.status === 404 || result.response.status === 409)).toBe(true);
    const [product, batchCount, movementCount] = await Promise.all([
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.inventoryBatch.count({ where: { id: batchId } }),
      prisma.stockMovement.count({ where: { productId } }),
    ]);
    expect(product.currentStock.toString()).toBe("0");
    expect(batchCount).toBe(0);
    expect(movementCount).toBe(0);
  });

  it("rejects opening-batch deletion when its quantity snapshot or product aggregate does not reconcile", async () => {
    await prisma.inventoryBatch.update({ where: { id: batchId }, data: { remainingQuantity: 2 } });
    await prisma.product.update({ where: { id: productId }, data: { currentStock: 2 } });
    const changedOpening = await apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(changedOpening.response.status).toBe(409);
    expect(await prisma.inventoryBatch.count({ where: { id: batchId } })).toBe(1);

    await prisma.inventoryBatch.update({ where: { id: batchId }, data: { remainingQuantity: 3 } });
    await prisma.product.update({ where: { id: productId }, data: { currentStock: 2 } });
    const aggregateMismatch = await apiRequest<any>(baseUrl, `/products/${productId}/batches/${batchId}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(aggregateMismatch.response.status).toBe(409);
    const [batch, product, movementCount] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: productId } }),
      prisma.stockMovement.count({ where: { productId } }),
    ]);
    expect(batch.remainingQuantity.toString()).toBe("3");
    expect(product.currentStock.toString()).toBe("2");
    expect(movementCount).toBe(1);
  });
});

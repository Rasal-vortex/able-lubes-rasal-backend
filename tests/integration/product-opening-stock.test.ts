import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { apiRequest, createCatalogFixtures, loginAsTestAdmin, openingStockProductPayload, prisma, startTestApi } from "./helpers.js";

describe("product creation with opening stock", () => {
  const suffix = randomUUID();
  const names = { product: `Integration Product ${suffix}` };
  const createdIds: { productId?: string; brandId?: string; unitId?: string } = {};
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupAdminSession: (() => Promise<void>) | undefined;
  let openingBatchId = "";
  let addedBatchId = "";

  beforeAll(async () => {
    const api = await startTestApi();
    baseUrl = api.baseUrl;
    closeApi = api.close;
    const adminSession = await loginAsTestAdmin(baseUrl);
    token = adminSession.token;
    cleanupAdminSession = adminSession.cleanup;

    Object.assign(createdIds, await createCatalogFixtures(baseUrl, token, suffix));
  });

  afterAll(async () => {
    try {
      if (createdIds.brandId) await prisma.brand.deleteMany({ where: { id: createdIds.brandId } });
      if (createdIds.unitId) await prisma.unit.deleteMany({ where: { id: createdIds.unitId } });
    } finally {
      await cleanupAdminSession?.();
      await closeApi?.();
      await prisma.$disconnect();
    }
  });

  beforeEach(async () => {
    const response = await apiRequest<any>(baseUrl, "/products", {
      method: "POST", token,
      body: { ...openingStockProductPayload({ name: names.product, brandId: createdIds.brandId!, unitId: createdIds.unitId! }), branchId: randomUUID() },
    });
    if (response.response.status !== 201) throw new Error(`Could not create opening stock fixture (${response.response.status}).`);
    createdIds.productId = response.body.data.id;
    openingBatchId = response.body.data.batches[0].id;
    addedBatchId = "";
  });

  afterEach(async () => {
    if (createdIds.productId) {
      await prisma.productUpdateOperation.deleteMany({ where: { productId: createdIds.productId } });
      await prisma.stockMovement.deleteMany({ where: { productId: createdIds.productId } });
      await prisma.inventoryBatch.deleteMany({ where: { productId: createdIds.productId } });
      await prisma.product.deleteMany({ where: { id: createdIds.productId } });
      createdIds.productId = undefined;
    }
  });

  it("creates a branch-owned product, batch, and opening stock movement", async () => {
    const [product, branch, batches, movements] = await Promise.all([
      prisma.product.findUnique({ where: { id: createdIds.productId }, select: { id: true, branchId: true, currentStock: true } }),
      prisma.branch.findUnique({ where: { code: "MJR" }, select: { id: true, code: true, name: true } }),
      prisma.inventoryBatch.findMany({ where: { productId: createdIds.productId } }),
      prisma.stockMovement.findMany({ where: { productId: createdIds.productId, type: "OPENING_STOCK" } }),
    ]);

    expect(branch).toMatchObject({ code: "MJR", name: "Manjeri" });
    expect(product?.branchId).toBe(branch?.id);
    expect(product?.currentStock.toString()).toBe("3");
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ productId: product?.id, source: "OPENING" });
    expect(batches[0].receivedQuantity.toString()).toBe("3");
    expect(batches[0].remainingQuantity.toString()).toBe("3");
    expect(Object.hasOwn(batches[0], "branchId")).toBe(false);
    expect(movements).toHaveLength(1);
    expect(movements[0].branchId).toBe(branch?.id);
    expect(movements[0].inventoryBatchId).toBe(batches[0].id);
    expect(movements[0].quantity.toString()).toBe("3");
    expect(movements[0].stockAfter.toString()).toBe("3");
  });

  it("edits one batch and adds a separately priced batch without changing the original cost", async () => {
    const batchKey = `additional-${suffix}`;
    const response = await apiRequest<any>(baseUrl, `/products/${createdIds.productId}`, {
      method: "PATCH",
      token,
      body: {
        idempotencyKey: randomUUID(),
        batchPricing: {
          updates: [{ id: openingBatchId, sellingRate: 420, mrp: 520 }],
          additions: [{ clientKey: batchKey, quantity: 2, purchaseRate: 350, sellingRate: 450, mrp: 550 }],
          defaultBatchKey: batchKey,
        },
      },
    });
    expect(response.response.status).toBe(200);
    expect(response.body.success).toBe(true);
    createdIds.productId = response.body.data.id;

    const batches = await prisma.inventoryBatch.findMany({ where: { productId: createdIds.productId }, orderBy: { receivedAt: "asc" } });
    expect(batches).toHaveLength(2);
    expect(batches[0]).toMatchObject({ id: openingBatchId, isDefaultSellingRate: false });
    expect(batches[0].purchaseRate.toString()).toBe("300");
    expect(batches[0].sellingRate.toString()).toBe("420");
    expect(batches[1]).toMatchObject({ isDefaultSellingRate: true, source: "ADJUSTMENT" });
    expect(batches[1].purchaseRate.toString()).toBe("350");
    expect(batches[1].sellingRate.toString()).toBe("450");
    addedBatchId = batches[1].id;
    const product = await prisma.product.findUnique({ where: { id: createdIds.productId }, select: { currentStock: true, sellingPrice: true } });
    expect(product?.currentStock.toString()).toBe("5");
    expect(product?.sellingPrice.toString()).toBe("450");
  });

  it("records stock increases and reductions against their correct batches", async () => {
    const addBatch = await apiRequest<any>(baseUrl, `/products/${createdIds.productId}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(), batchPricing: { updates: [], additions: [{ clientKey: `stock-${suffix}`, quantity: 2, purchaseRate: 350, sellingRate: 450, mrp: 550 }], defaultBatchKey: `stock-${suffix}` },
    } });
    expect(addBatch.response.status).toBe(200);
    const stockBatch = await prisma.inventoryBatch.findFirstOrThrow({ where: { productId: createdIds.productId, source: "ADJUSTMENT" } });
    addedBatchId = stockBatch.id;
    const increase = await apiRequest<any>(baseUrl, "/stock-adjustments", {
      method: "POST", token,
      body: { productId: createdIds.productId, quantity: 1, direction: "IN", purchaseRate: 320, sellingRate: 430, reason: "Integration stock increase" },
    });
    expect(increase.response.status).toBe(201);
    const out = await apiRequest<any>(baseUrl, "/stock-adjustments", {
      method: "POST", token,
      body: { productId: createdIds.productId, inventoryBatchId: addedBatchId, quantity: 1, direction: "OUT", reason: "Integration stock reduction" },
    });
    expect(out.response.status).toBe(201);

    const product = await prisma.product.findUnique({ where: { id: createdIds.productId }, select: { branchId: true, currentStock: true } });
    const branch = await prisma.branch.findUnique({ where: { code: "MJR" }, select: { id: true } });
    const batches = await prisma.inventoryBatch.findMany({ where: { productId: createdIds.productId } });
    const movements = await prisma.stockMovement.findMany({ where: { productId: createdIds.productId }, orderBy: { createdAt: "asc" } });

    expect(product?.branchId).toBe(branch?.id);
    expect(product?.currentStock.toString()).toBe("5");
    expect(batches.find((batch) => batch.id === addedBatchId)?.remainingQuantity.toString()).toBe("1");
    expect(batches).toHaveLength(3);
    expect(movements).toHaveLength(4);
    expect(movements.every((movement) => movement.branchId === branch?.id)).toBe(true);
    expect(movements.map((movement) => movement.direction)).toEqual(["IN", "IN", "IN", "OUT"]);
  });
});

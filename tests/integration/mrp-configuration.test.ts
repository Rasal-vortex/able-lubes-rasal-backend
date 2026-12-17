import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest,
  cleanupOpeningStockProduct,
  createCatalogFixtures,
  loginAsTestAdmin,
  openingStockProductPayload,
  prisma,
  startTestApi,
} from "./helpers.js";

describe("optional MRP configuration", () => {
  const suffix = randomUUID();
  const productIds: string[] = [];
  let brandId = "";
  let unitId = "";
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupSession: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const api = await startTestApi();
    baseUrl = api.baseUrl;
    closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl);
    token = admin.token;
    cleanupSession = admin.cleanup;
    ({ brandId, unitId } = await createCatalogFixtures(baseUrl, token, `mrp-${suffix}`));
  });

  afterEach(async () => {
    for (const productId of productIds.splice(0)) {
      await cleanupOpeningStockProduct({ productId });
    }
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

  async function createProduct(input: { name: string; sellingRate: number; mrp?: number | null }) {
    const payload = openingStockProductPayload({
      name: input.name,
      brandId,
      unitId,
      quantity: 4,
      purchaseRate: 300,
      sellingRate: input.sellingRate,
      ...(input.mrp === undefined ? {} : { mrp: input.mrp }),
    });
    if (input.mrp === undefined) {
      delete (payload as any).mrp;
      delete (payload as any).batches[0].mrp;
    }
    const created = await apiRequest<any>(baseUrl, "/products", { method: "POST", token, body: payload });
    if (created.response.status === 201) productIds.push(created.body.data.id);
    return created;
  }

  it("accepts greater, equal, null, and omitted MRP while storing missing values as null", async () => {
    const cases: Array<{ label: string; mrp?: number | null; expected: string | null }> = [
      { label: "greater", mrp: 600, expected: "600" },
      { label: "equal", mrp: 500, expected: "500" },
      { label: "null", mrp: null, expected: null },
      { label: "omitted", expected: null },
    ];

    for (const testCase of cases) {
      const created = await createProduct({
        name: `MRP ${testCase.label} ${suffix}`,
        sellingRate: 500,
        ...(testCase.mrp === undefined ? {} : { mrp: testCase.mrp }),
      });
      expect(created.response.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.data.mrp).toBe(testCase.expected);
      expect(created.body.data.batches[0].mrp).toBe(testCase.expected);
      const saved = await prisma.product.findUniqueOrThrow({ where: { id: created.body.data.id }, select: { mrp: true } });
      const batch = await prisma.inventoryBatch.findFirstOrThrow({ where: { productId: created.body.data.id }, select: { mrp: true } });
      expect(saved.mrp?.toString() ?? null).toBe(testCase.expected);
      expect(batch.mrp?.toString() ?? null).toBe(testCase.expected);
    }
  });

  it.each([
    { label: "below selling price", mrp: 499 },
    { label: "zero", mrp: 0 },
  ])("rejects MRP $label without creating product or stock", async ({ label, mrp }) => {
    const name = `Invalid MRP ${label} ${suffix}`;
    const created = await createProduct({ name, sellingRate: 500, mrp });
    expect(created.response.status).toBe(400);
    expect(await prisma.product.count({ where: { name } })).toBe(0);
    expect(await prisma.inventoryBatch.count({ where: { product: { name } } })).toBe(0);
  });

  it("preserves omitted MRP, allows clearing and restoring it, and validates effective batch prices", async () => {
    const created = await createProduct({ name: `MRP update ${suffix}`, sellingRate: 500, mrp: 500 });
    expect(created.response.status).toBe(201);
    const productId = created.body.data.id as string;
    const batchId = created.body.data.batches[0].id as string;

    const omitted = await apiRequest<any>(baseUrl, `/products/${productId}`, {
      method: "PATCH", token, body: { name: `MRP update preserved ${suffix}` },
    });
    expect(omitted.response.status).toBe(200);
    expect(omitted.body.data.mrp).toBe("500");

    const cleared = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: { mrp: null } });
    expect(cleared.response.status).toBe(200);
    expect(cleared.body.data.mrp).toBeNull();
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId }, select: { mrp: true } })).mrp).toBeNull();

    const restored = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: { mrp: 500 } });
    expect(restored.response.status).toBe(200);
    expect(restored.body.data.mrp).toBe("500");

    const invalidProductPair = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: { sellingPrice: 510 } });
    expect(invalidProductPair.response.status).toBe(400);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { sellingPrice: true, mrp: true } })).sellingPrice.toString()).toBe("500");

    const equalBatch = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(),
      batchPricing: { updates: [{ id: batchId, sellingRate: 500, mrp: 500 }], additions: [
        { clientKey: `equal-${suffix}`, quantity: 2, purchaseRate: 350, sellingRate: 450, mrp: 450 },
        { clientKey: `null-${suffix}`, quantity: 1, purchaseRate: 320, sellingRate: 420, mrp: null },
      ], defaultBatchKey: batchId },
    } });
    expect(equalBatch.response.status, JSON.stringify(equalBatch.body)).toBe(200);
    expect(equalBatch.body.data.batches.find((batch: any) => batch.id === batchId).mrp).toBe("500");
    expect(equalBatch.body.data.batches.find((batch: any) => batch.label === null && batch.mrp === null)).toBeTruthy();

    const preserveExistingOnBatchUpdate = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(), batchPricing: {
        updates: [{ id: batchId, sellingRate: 490 }], additions: [], defaultBatchKey: batchId,
      },
    } });
    expect(preserveExistingOnBatchUpdate.response.status).toBe(200);
    expect(preserveExistingOnBatchUpdate.body.data.batches.find((batch: any) => batch.id === batchId).mrp).toBe("500");

    const invalidEffectivePair = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(), batchPricing: {
        updates: [{ id: batchId, sellingRate: 510 }], additions: [], defaultBatchKey: batchId,
      },
    } });
    expect(invalidEffectivePair.response.status).toBe(400);
    expect((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId }, select: { sellingRate: true, mrp: true } })).sellingRate.toString()).toBe("490");
  });

  it("preserves a legacy zero MRP when an update omits MRP", async () => {
    const created = await createProduct({ name: `Legacy zero MRP ${suffix}`, sellingRate: 500, mrp: 500 });
    expect(created.response.status).toBe(201);
    const productId = created.body.data.id as string;
    const batchId = created.body.data.batches[0].id as string;

    await prisma.$transaction([
      prisma.product.update({ where: { id: productId }, data: { mrp: 0 } }),
      prisma.inventoryBatch.update({ where: { id: batchId }, data: { mrp: 0 } }),
    ]);

    const updated = await apiRequest<any>(baseUrl, `/products/${productId}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(), batchPricing: {
        updates: [{ id: batchId, sellingRate: 510 }], additions: [], defaultBatchKey: batchId,
      },
    } });
    expect(updated.response.status, JSON.stringify(updated.body)).toBe(200);
    const [product, batch] = await Promise.all([
      prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { sellingPrice: true, mrp: true } }),
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batchId }, select: { sellingRate: true, mrp: true } }),
    ]);
    expect(product.sellingPrice.toString()).toBe("510");
    expect(product.mrp?.toString()).toBe("0");
    expect(batch.sellingRate.toString()).toBe("510");
    expect(batch.mrp?.toString()).toBe("0");
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest, cleanupSalesFixture, createCatalogFixtures, createCustomerFixture,
  loginAsTestAdmin, openingStockProductPayload, prisma, startTestApi,
} from "./helpers.js";

describe("sales billing, pricing, tenders, and unit conversions", () => {
  const suffix = randomUUID();
  const catalogIds: Array<{ brandId: string; unitId: string }> = [];
  const productIds: string[] = [];
  const saleIds: string[] = [];
  let customerId = "";
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupSession: (() => Promise<void>) | undefined;
  const products = new Map<string, { id: string; batchId: string }>();

  beforeAll(async () => {
    const api = await startTestApi(); baseUrl = api.baseUrl; closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl); token = admin.token; cleanupSession = admin.cleanup;
  });

  beforeEach(async () => {
    catalogIds.length = 0; productIds.length = 0; saleIds.length = 0; products.clear();
    customerId = (await createCustomerFixture(baseUrl, token, `Sales test customer ${suffix}`)).id;
    for (const [key, type, quantity] of [
      ["standard", "QUANTITY", 10], ["weight", "WEIGHT", 2], ["liquid", "LIQUID", 10],
    ] as const) {
      const catalog = await createCatalogFixtures(baseUrl, token, `${suffix}-${key}`, type);
      catalogIds.push(catalog);
      const response = await apiRequest<any>(baseUrl, "/products", {
        method: "POST", token,
        body: openingStockProductPayload({ name: `Sales ${key} ${suffix}`, ...catalog, quantity, purchaseRate: 200, sellingRate: 400, mrp: 500 }),
      });
      if (response.response.status !== 201) throw new Error(`Could not create ${key} test product (${response.response.status}).`);
      const product = response.body.data;
      productIds.push(product.id);
      products.set(key, { id: product.id, batchId: product.batches[0].id });
    }
  });

  afterAll(async () => {
    await cleanupSession?.(); await closeApi?.(); await prisma.$disconnect();
  });

  afterEach(async () => {
    await cleanupSalesFixture({ saleIds, productIds, customerId, brandId: catalogIds[0]?.brandId, unitId: catalogIds[0]?.unitId });
    for (const catalog of catalogIds.slice(1)) {
      await prisma.brand.deleteMany({ where: { id: catalog.brandId } });
      await prisma.unit.deleteMany({ where: { id: catalog.unitId } });
    }
  });

  async function createSale(input: {
    productKey: string; quantity: number; rate: number; allocations: Array<{ method: "CASH" | "UPI" | "COUPON" | "CREDIT"; amount: number }>;
    batchId?: string; discountAmount?: number; lineDiscount?: number; displayQuantity?: number; displayUnitName?: "Gram" | "Millilitre"; displayUnitSymbol?: "g" | "ml"; billDate?: string;
  }) {
    const product = products.get(input.productKey)!;
    const credit = input.allocations.find((row) => row.method === "CREDIT")?.amount ?? 0;
    const response = await apiRequest<any>(baseUrl, "/sales", {
      method: "POST", token,
      body: {
        idempotencyKey: randomUUID(), customerId: credit ? customerId : undefined,
        ...(credit ? { creditBill: { billNumber: `CB-${suffix}-${saleIds.length}`, dueDate: "2027-01-31T00:00:00.000Z", term: "30 days" } } : {}),
        ...(input.billDate ? { billDate: input.billDate } : {}),
        discountAmount: input.discountAmount ?? 0,
        paymentAllocations: input.allocations,
        items: [{ productId: product.id, inventoryBatchId: input.batchId ?? product.batchId, quantity: input.quantity, unitSellingPrice: input.rate, discountAmount: input.lineDiscount ?? 0,
          ...(input.displayQuantity === undefined ? {} : { displayQuantity: input.displayQuantity, displayUnitName: input.displayUnitName, displayUnitSymbol: input.displayUnitSymbol }) }],
      },
    });
    if (response.response.status !== 201) throw new Error(`Sale creation failed (${response.response.status}): ${JSON.stringify(response.body)}`);
    saleIds.push(response.body.data.id);
    return response.body.data;
  }

  it("uses the manually billed price, applies discounts once, and snapshots batch cost", async () => {
    const sale = await createSale({ productKey: "standard", quantity: 2, rate: 500, lineDiscount: 50, discountAmount: 100, allocations: [{ method: "CASH", amount: 400 }, { method: "UPI", amount: 450 }] });
    expect(Number(sale.subtotal)).toBe(1000);
    expect(Number(sale.discountAmount)).toBe(150);
    expect(Number(sale.totalAmount)).toBe(850);
    expect(Number(sale.items[0].unitSellingPrice)).toBe(500);
    expect(Number(sale.items[0].historicalCostSnapshot)).toBe(200);
    expect(Number(sale.items[0].batchSellingPriceSnapshot)).toBe(400);
    expect(sale.payments.map((row: any) => row.method).sort()).toEqual(["CASH", "UPI"]);
    const [saved, batch, product, branch] = await Promise.all([
      prisma.sale.findUnique({ where: { id: sale.id }, select: { branchId: true } }),
      prisma.inventoryBatch.findUnique({ where: { id: products.get("standard")!.batchId }, select: { remainingQuantity: true } }),
      prisma.product.findUnique({ where: { id: products.get("standard")!.id }, select: { currentStock: true } }),
      prisma.branch.findUnique({ where: { code: "MJR" }, select: { id: true } }),
    ]);
    expect(saved?.branchId).toBe(branch?.id);
    expect(batch?.remainingQuantity.toString()).toBe("8");
    expect(product?.currentStock.toString()).toBe("8");

    const batchPriceEdit = await apiRequest<any>(baseUrl, `/products/${products.get("standard")!.id}`, {
      method: "PATCH", token,
      body: { idempotencyKey: randomUUID(), batchPricing: {
        updates: [{ id: products.get("standard")!.batchId, sellingRate: 450, mrp: 550 }],
        additions: [], defaultBatchKey: products.get("standard")!.batchId,
      } },
    });
    expect(batchPriceEdit.response.status).toBe(200);
    const historicalItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id } });
    expect(historicalItem.unitSellingPrice.toString()).toBe("500");
    expect(historicalItem.batchSellingPriceSnapshot.toString()).toBe("400");
    expect(historicalItem.historicalCostSnapshot.toString()).toBe("200");
    const editedBatch = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: products.get("standard")!.batchId } });
    expect(editedBatch.sellingRate.toString()).toBe("450");
    expect(editedBatch.purchaseRate.toString()).toBe("200");
  });

  it("keeps sold-out batch history, rejects further billing, and restores the same batch on sale cancellation", async () => {
    const product = products.get("standard")!;
    const sale = await createSale({ productKey: "standard", quantity: 10, rate: 400, allocations: [{ method: "CASH", amount: 4000 }] });
    const [soldBatch, soldProduct, salesMovements] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: product.batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: product.id } }),
      prisma.stockMovement.findMany({ where: { productId: product.id, direction: "OUT" } }),
    ]);
    expect(soldBatch.status).toBe("DEPLETED");
    expect(soldBatch.remainingQuantity.toString()).toBe("0");
    expect(soldProduct.currentStock.toString()).toBe("0");
    expect(salesMovements).toHaveLength(0);
    expect(await prisma.saleItem.count({ where: { saleId: sale.id, inventoryBatchId: product.batchId } })).toBe(1);

    const unavailableSale = await apiRequest<any>(baseUrl, "/sales", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), discountAmount: 0, paymentAllocations: [{ method: "CASH", amount: 400 }],
      items: [{ productId: product.id, inventoryBatchId: product.batchId, quantity: 1, unitSellingPrice: 400, discountAmount: 0 }],
    } });
    expect(unavailableSale.response.status).toBe(409);
    const deleted = await apiRequest<any>(baseUrl, `/products/${product.id}/batches/${product.batchId}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(deleted.response.status).toBe(409);
    expect(await prisma.inventoryBatch.count({ where: { id: product.batchId } })).toBe(1);

    const cancelled = await apiRequest<any>(baseUrl, `/sales/${sale.id}/cancel`, { method: "POST", token, body: {
      reason: "Batch history cancellation regression", refundMode: "PENDING", refunds: [],
    } });
    expect(cancelled.response.status).toBe(200);
    const [restoredBatch, restoredProduct, returnMovements] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: product.batchId } }),
      prisma.product.findUniqueOrThrow({ where: { id: product.id } }),
      prisma.stockMovement.findMany({ where: { productId: product.id, direction: "IN", type: "ADJUSTMENT" } }),
    ]);
    expect(restoredBatch.id).toBe(product.batchId);
    expect(restoredBatch.status).toBe("ACTIVE");
    expect(restoredBatch.remainingQuantity.toString()).toBe("10");
    expect(restoredProduct.currentStock.toString()).toBe("10");
    expect(returnMovements).toHaveLength(1);
    expect(returnMovements[0].inventoryBatchId).toBe(product.batchId);
  });

  it("deducts from the selected batch and snapshots that batch's distinct purchase cost", async () => {
    const product = products.get("standard")!;
    const batchKey = `second-rate-${randomUUID()}`;
    const edited = await apiRequest<any>(baseUrl, `/products/${product.id}`, {
      method: "PATCH", token,
      body: { idempotencyKey: randomUUID(), batchPricing: {
        updates: [], additions: [{ clientKey: batchKey, quantity: 5, purchaseRate: 350, sellingRate: 700, mrp: 800 }],
        defaultBatchKey: batchKey,
      } },
    });
    expect(edited.response.status).toBe(200);
    const selectedBatch = await prisma.inventoryBatch.findFirstOrThrow({ where: { productId: product.id, purchaseRate: 350 } });
    const sale = await createSale({ productKey: "standard", batchId: selectedBatch.id, quantity: 2, rate: 700, allocations: [{ method: "CASH", amount: 1400 }] });
    expect(Number(sale.items[0].historicalCostSnapshot)).toBe(350);
    expect(sale.items[0].inventoryBatchId).toBe(selectedBatch.id);
    const batches = await prisma.inventoryBatch.findMany({ where: { productId: product.id }, orderBy: { purchaseRate: "asc" } });
    expect(batches.map((batch) => batch.remainingQuantity.toString())).toEqual(["10", "3"]);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id }, select: { currentStock: true } })).currentStock.toString()).toBe("13");
  });

  it("distinguishes a coupon discount from a coupon payment tender", async () => {
    const discount = await createSale({ productKey: "standard", quantity: 1, rate: 2000, discountAmount: 400, allocations: [{ method: "CASH", amount: 1600 }] });
    expect(Number(discount.totalAmount)).toBe(1600);
    expect(Number(discount.discountAmount)).toBe(400);
    expect(discount.payments.map((row: any) => row.method)).toEqual(["CASH"]);
    const split = await createSale({ productKey: "standard", quantity: 1, rate: 2000, allocations: [{ method: "CASH", amount: 1600 }, { method: "COUPON", amount: 400 }] });
    expect(Number(split.totalAmount)).toBe(2000);
    expect(Number(split.discountAmount)).toBe(0);
    expect(split.payments.map((row: any) => row.method).sort()).toEqual(["CASH", "COUPON"]);
    expect(Number(split.payments.find((row: any) => row.method === "COUPON").amount)).toBe(400);
    const savedCoupon = await prisma.coupon.findUnique({ where: { saleId: split.id } });
    expect(savedCoupon).toBeNull();
  });

  it("keeps split Coupon as a tender and tracks the unpaid remainder as customer credit", async () => {
    const sale = await createSale({ productKey: "standard", quantity: 1, rate: 2000, allocations: [
      { method: "CASH", amount: 1000 }, { method: "COUPON", amount: 400 }, { method: "CREDIT", amount: 600 },
    ] });
    expect(Number(sale.totalAmount)).toBe(2000);
    expect(sale.paymentStatus).toBe("PARTIALLY_PAID");
    expect(sale.payments.map((row: any) => row.method).sort()).toEqual(["CASH", "COUPON"]);
    expect(sale.payments.reduce((sum: number, row: any) => sum + Number(row.amount), 0)).toBe(1400);
    const bill = await prisma.customerCreditBill.findUniqueOrThrow({ where: { saleId: sale.id } });
    expect(Number(bill.billAmount)).toBe(2000);
    const repayments = await prisma.customerCreditBillPayment.aggregate({ where: { creditBillId: bill.id }, _sum: { amount: true } });
    expect(Number(repayments._sum.amount ?? 0)).toBe(0);
    const listedBills = await apiRequest<any>(baseUrl, "/credit-bills", { token });
    const listedBill = listedBills.body.data.find((row: any) => row.id === bill.id);
    expect(listedBill).toMatchObject({ billAmount: "2000.00", paidAmount: "1400.00", netDue: "600.00", status: "Partially Paid" });
    const branch = await prisma.branch.findUniqueOrThrow({ where: { code: "MJR" }, select: { id: true } });
    expect(bill.branchId).toBe(branch.id);
  });

  it.each([
    { productKey: "weight", quantity: 0.25, displayQuantity: 250, displayUnitName: "Gram" as const, displayUnitSymbol: "g" as const },
    { productKey: "liquid", quantity: 0.25, displayQuantity: 250, displayUnitName: "Millilitre" as const, displayUnitSymbol: "ml" as const },
  ])("converts displayed $displayUnitName quantities while retaining base stock and per-base prices", async (input) => {
    const sale = await createSale({ ...input, rate: 600, allocations: [{ method: "CASH", amount: 150 }] });
    expect(Number(sale.totalAmount)).toBe(150);
    expect(Number(sale.items[0].quantity)).toBe(0.25);
    expect(Number(sale.items[0].displayQuantity)).toBe(250);
    expect(sale.items[0].displayUnitSymbolSnapshot).toBe(input.displayUnitSymbol);
    const batch = await prisma.inventoryBatch.findUnique({ where: { id: products.get(input.productKey)!.batchId }, select: { remainingQuantity: true } });
    expect(batch?.remainingQuantity.toString()).toBe(input.productKey === "weight" ? "1.75" : "9.75");
    expect(Number(sale.items[0].historicalCostSnapshot) * Number(sale.items[0].quantity)).toBe(50);
  });

  it("rejects fractional sales for a whole-quantity unit without changing stock", async () => {
    const product = products.get("standard")!;
    const response = await apiRequest<any>(baseUrl, "/sales", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), paymentAllocations: [{ method: "CASH", amount: 200 }],
      items: [{ productId: product.id, inventoryBatchId: product.batchId, quantity: 0.5, unitSellingPrice: 400 }],
    } });
    expect(response.response.status).toBe(400);
    const batch = await prisma.inventoryBatch.findUnique({ where: { id: product.batchId }, select: { remainingQuantity: true } });
    expect(batch?.remainingQuantity.toString()).toBe("10");
  });

  it("keeps same-selling-rate batches distinct by MRP while preserving manual overrides and sale snapshots", async () => {
    const product = products.get("standard")!;
    const initialBatch = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: product.batchId } });
    expect([initialBatch.receivedQuantity.toString(), initialBatch.purchaseRate.toString(), initialBatch.sellingRate.toString(), initialBatch.mrp?.toString() ?? null])
      .toEqual(["10", "200", "400", "500"]);
    const newBatchKey = `same-rate-no-mrp-${suffix}`;
    const edited = await apiRequest<any>(baseUrl, `/products/${product.id}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(), batchPricing: {
        updates: [],
        additions: [{ clientKey: newBatchKey, quantity: 3, purchaseRate: 200, sellingRate: 400, mrp: null }],
        defaultBatchKey: product.batchId,
      },
    } });
    expect(edited.response.status).toBe(200);
    expect(edited.body.data.batches).toHaveLength(2);
    const noMrpBatch = edited.body.data.batches.find((batch: any) => batch.mrp === null);
    expect(noMrpBatch).toBeTruthy();
    expect(noMrpBatch.sellingRate).toBe("400");
    const configuredBatch = edited.body.data.batches.find((batch: any) => batch.id === product.batchId);
    expect(configuredBatch.sellingRate).toBe("400");
    expect(configuredBatch.mrp).toBe("500");

    const aboveMrp = await createSale({ productKey: "standard", batchId: product.batchId, quantity: 1, rate: 600, allocations: [{ method: "CASH", amount: 600 }] });
    expect(Number(aboveMrp.items[0].unitSellingPrice)).toBe(600);
    expect(aboveMrp.items[0].historicalMrpSnapshot).toBe("500");
    expect(Number(aboveMrp.items[0].historicalCostSnapshot)).toBe(200);

    const belowConfiguredRate = await createSale({ productKey: "standard", batchId: noMrpBatch.id, quantity: 1, rate: 350, allocations: [{ method: "CASH", amount: 350 }] });
    const saleItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: belowConfiguredRate.id } });
    expect(Number(saleItem.unitSellingPrice)).toBe(350);
    expect(saleItem.historicalMrpSnapshot).toBeNull();
    expect(Number(saleItem.historicalCostSnapshot)).toBe(200);

    const batchPriceEdit = await apiRequest<any>(baseUrl, `/products/${product.id}`, { method: "PATCH", token, body: {
      idempotencyKey: randomUUID(), batchPricing: {
        updates: [{ id: noMrpBatch.id, mrp: 400 }], additions: [], defaultBatchKey: product.batchId,
      },
    } });
    expect(batchPriceEdit.response.status).toBe(200);
    expect((await prisma.saleItem.findUniqueOrThrow({ where: { id: saleItem.id }, select: { historicalMrpSnapshot: true } })).historicalMrpSnapshot).toBeNull();

    const returned = await apiRequest<any>(baseUrl, `/sales/${belowConfiguredRate.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "MRP snapshot and batch restoration", settlementType: "REFUND",
      items: [{ saleItemId: saleItem.id, quantity: 1 }], refunds: [{ amount: 350, method: "CASH" }],
    } });
    expect(returned.response.status, JSON.stringify(returned.body)).toBe(201);
    const [restoredBatch, productAfterReturn] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: noMrpBatch.id }, select: { remainingQuantity: true, mrp: true } }),
      prisma.product.findUniqueOrThrow({ where: { id: product.id }, select: { currentStock: true } }),
    ]);
    expect(restoredBatch.remainingQuantity.toString()).toBe("3");
    expect(restoredBatch.mrp?.toString()).toBe("400");
    expect(productAfterReturn.currentStock.toString()).toBe("12");
    expect((await prisma.saleItem.findUniqueOrThrow({ where: { id: saleItem.id }, select: { historicalMrpSnapshot: true } })).historicalMrpSnapshot).toBeNull();
  });
});

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest, cleanupSalesFixture, createCatalogFixtures, createCustomerFixture,
  loginAsTestAdmin, openingStockProductPayload, prisma, startTestApi,
} from "./helpers.js";

describe("dashboard and expense reporting", () => {
  const suffix = randomUUID();
  const productIds: string[] = [];
  const saleIds: string[] = [];
  let catalog = { brandId: "", unitId: "" };
  let customerId = "";
  let expenseId = "";
  let manualCreditBillId = "";
  let product: { id: string; batchId: string };
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupSession: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const api = await startTestApi(); baseUrl = api.baseUrl; closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl); token = admin.token; cleanupSession = admin.cleanup;
  });

  beforeEach(async () => {
    productIds.length = 0; saleIds.length = 0; expenseId = ""; manualCreditBillId = "";
    catalog = await createCatalogFixtures(baseUrl, token, suffix);
    customerId = (await createCustomerFixture(baseUrl, token, `Dashboard customer ${suffix}`)).id;
    const created = await apiRequest<any>(baseUrl, "/products", { method: "POST", token,
      body: openingStockProductPayload({ name: `Dashboard product ${suffix}`, ...catalog, quantity: 3, purchaseRate: 300, sellingRate: 500, mrp: 600 }) });
    if (created.response.status !== 201) throw new Error(`Could not create dashboard test product (${created.response.status}).`);
    product = { id: created.body.data.id, batchId: created.body.data.batches[0].id };
    productIds.push(product.id);
  });

  afterAll(async () => {
    await cleanupSession?.(); await closeApi?.(); await prisma.$disconnect();
  });

  afterEach(async () => {
    if (expenseId) await prisma.expense.deleteMany({ where: { id: expenseId } });
    if (manualCreditBillId) {
      await prisma.customerCreditBillPayment.deleteMany({ where: { creditBillId: manualCreditBillId } });
      await prisma.customerCreditBill.deleteMany({ where: { id: manualCreditBillId } });
    }
    await cleanupSalesFixture({ saleIds, productIds, customerId, brandId: catalog.brandId, unitId: catalog.unitId });
  });

  it("assigns expenses to Manjeri and reflects sales, collections, and expenses in dashboard and reports", async () => {
    const date = new Date().toISOString().slice(0, 10);
    const dashboardBefore = await apiRequest<any>(baseUrl, `/dashboard/summary?month=${date.slice(0, 7)}`, { token });
    const expensesBefore = await apiRequest<any>(baseUrl, `/reports/expenses?from=${date}&to=${date}`, { token });
    const profitBefore = await apiRequest<any>(baseUrl, `/reports/profit?from=${date}&to=${date}`, { token });
    expect(dashboardBefore.response.status).toBe(200);
    expect(expensesBefore.response.status).toBe(200);
    expect(profitBefore.response.status).toBe(200);

    const saleResponse = await apiRequest<any>(baseUrl, "/sales", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), customerId,
      creditBill: { billNumber: `DASH-${suffix}`, dueDate: "2027-01-31T00:00:00.000Z", term: "30 days" },
      paymentAllocations: [{ method: "CREDIT", amount: 500 }],
      items: [{ productId: product.id, inventoryBatchId: product.batchId, quantity: 1, unitSellingPrice: 500 }],
    } });
    expect(saleResponse.response.status).toBe(201);
    const sale = saleResponse.body.data;
    saleIds.push(sale.id);
    const payment = await apiRequest<any>(baseUrl, "/customer-payments", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), saleId: sale.id, customerId, amount: 100, method: "CASH", paymentDate: new Date().toISOString(),
    } });
    expect(payment.response.status).toBe(201);

    const expenseResponse = await apiRequest<any>(baseUrl, "/expenses", { method: "POST", token, body: {
      category: `Integration expense ${suffix}`, amount: 123.45, expenseDate: new Date().toISOString(), paymentMethod: "UPI", branchId: randomUUID(),
    } });
    expect(expenseResponse.response.status).toBe(201);
    expenseId = expenseResponse.body.data.id;

    const manualBillResponse = await apiRequest<any>(baseUrl, "/credit-bills", { method: "POST", token, body: {
      customerId, billNumber: `MANUAL-${suffix}`, billDate: new Date().toISOString(), dueDate: "2027-01-31T00:00:00.000Z",
      term: "30 days", billAmount: 75, branchId: randomUUID(),
    } });
    expect(manualBillResponse.response.status).toBe(201);
    manualCreditBillId = manualBillResponse.body.data.id;

    const branch = await prisma.branch.findUniqueOrThrow({ where: { code: "MJR" }, select: { id: true } });
    const [savedExpense, savedCustomerPayment, savedBill, savedManualBill] = await Promise.all([
      prisma.expense.findUniqueOrThrow({ where: { id: expenseId }, select: { amount: true, branchId: true } }),
      prisma.customerPayment.findFirstOrThrow({ where: { saleId: sale.id }, select: { amount: true, branchId: true } }),
      prisma.customerCreditBill.findUniqueOrThrow({ where: { saleId: sale.id }, select: { branchId: true, billAmount: true } }),
      prisma.customerCreditBill.findUniqueOrThrow({ where: { id: manualCreditBillId }, select: { branchId: true, billAmount: true } }),
    ]);
    expect(savedExpense.branchId).toBe(branch.id);
    expect(savedExpense.amount.toString()).toBe("123.45");
    expect(savedCustomerPayment.branchId).toBe(branch.id);
    expect(savedBill.branchId).toBe(branch.id);
    expect(savedBill.billAmount.toString()).toBe("500");
    expect(savedManualBill.branchId).toBe(branch.id);
    expect(savedManualBill.billAmount.toString()).toBe("75");

    const dashboardAfter = await apiRequest<any>(baseUrl, `/dashboard/summary?month=${date.slice(0, 7)}`, { token });
    const expensesAfter = await apiRequest<any>(baseUrl, `/reports/expenses?from=${date}&to=${date}`, { token });
    const profitAfter = await apiRequest<any>(baseUrl, `/reports/profit?from=${date}&to=${date}`, { token });
    expect(dashboardAfter.response.status).toBe(200);
    expect(Number(dashboardAfter.body.data.today.salesTotal) - Number(dashboardBefore.body.data.today.salesTotal)).toBe(500);
    expect(Number(dashboardAfter.body.data.today.paymentsCollected) - Number(dashboardBefore.body.data.today.paymentsCollected)).toBe(100);
    expect(Number(dashboardAfter.body.data.today.expensesTotal) - Number(dashboardBefore.body.data.today.expensesTotal)).toBeCloseTo(123.45, 2);
    expect(Number(expensesAfter.body.data.total) - Number(expensesBefore.body.data.total)).toBeCloseTo(123.45, 2);
    expect(Number(profitAfter.body.data.totals.totalExpenses) - Number(profitBefore.body.data.totals.totalExpenses)).toBeCloseTo(123.45, 2);
  });
});

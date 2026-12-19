import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest, cleanupSalesFixture, createCatalogFixtures, createCustomerFixture,
  loginAsTestAdmin, openingStockProductPayload, prisma, startTestApi,
} from "./helpers.js";

describe("credit settlement, returns, reports, and branch attribution", () => {
  const suffix = randomUUID();
  const catalog = { brandId: "", unitId: "" };
  const productIds: string[] = [];
  const saleIds: string[] = [];
  const testProducts = new Map<string, { id: string; batchId: string }>();
  let customerId = "";
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupSession: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const api = await startTestApi(); baseUrl = api.baseUrl; closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl); token = admin.token; cleanupSession = admin.cleanup;
  });

  beforeEach(async () => {
    productIds.length = 0; saleIds.length = 0; testProducts.clear();
    customerId = (await createCustomerFixture(baseUrl, token, `Credit return customer ${suffix}`)).id;
    catalog.brandId = ""; catalog.unitId = "";
    Object.assign(catalog, await createCatalogFixtures(baseUrl, token, suffix, "LIQUID"));
    for (const [key, quantity, cost, rate] of [["credit", 20, 400, 600], ["return", 10, 400, 600]] as const) {
      const created = await apiRequest<any>(baseUrl, "/products", { method: "POST", token,
        body: openingStockProductPayload({ name: `${key} workflow ${suffix}`, ...catalog, quantity, purchaseRate: cost, sellingRate: rate, mrp: 700 }) });
      if (created.response.status !== 201) throw new Error(`Could not create ${key} workflow product (${created.response.status}).`);
      productIds.push(created.body.data.id);
      testProducts.set(key, { id: created.body.data.id, batchId: created.body.data.batches[0].id });
    }
  });

  afterAll(async () => {
    await cleanupSession?.(); await closeApi?.(); await prisma.$disconnect();
  });

  afterEach(async () => {
    await cleanupSalesFixture({ saleIds, productIds, customerId, brandId: catalog.brandId, unitId: catalog.unitId });
  });

  async function makeSale(input: { key: string; quantity: number; rate: number; allocations: Array<{ method: "CASH" | "UPI" | "CREDIT"; amount: number }>; billDate?: string; displayQuantity?: number; discountAmount?: number; registeredCustomer?: boolean }) {
    const product = testProducts.get(input.key)!;
    const creditAmount = input.allocations.find((allocation) => allocation.method === "CREDIT")?.amount ?? 0;
    const created = await apiRequest<any>(baseUrl, "/sales", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), customerId: creditAmount || input.registeredCustomer ? customerId : undefined,
      ...(creditAmount ? { creditBill: { billNumber: `CB-${suffix}-${saleIds.length}`, dueDate: "2027-01-31T00:00:00.000Z", term: "30 days" } } : {}),
      billDate: input.billDate ?? new Date().toISOString(), discountAmount: input.discountAmount ?? 0, paymentAllocations: input.allocations,
      items: [{ productId: product.id, inventoryBatchId: product.batchId, quantity: input.quantity, unitSellingPrice: input.rate,
        ...(input.displayQuantity === undefined ? {} : { displayQuantity: input.displayQuantity, displayUnitName: "Millilitre", displayUnitSymbol: "ml" }) }],
    } });
    if (created.response.status !== 201) throw new Error(`Sale creation failed (${created.response.status}): ${JSON.stringify(created.body)}`);
    saleIds.push(created.body.data.id);
    return created.body.data;
  }

  it("defers all gross profit until the final credit repayment and dates repayments correctly", async () => {
    const sale = await makeSale({ key: "credit", quantity: 5, rate: 600,
      billDate: "2026-12-02T12:00:00.000Z", allocations: [{ method: "CASH", amount: 1500 }, { method: "CREDIT", amount: 1500 }] });
    const creditBill = await prisma.customerCreditBill.findUnique({ where: { saleId: sale.id }, select: { id: true, branchId: true } });
    const branch = await prisma.branch.findUnique({ where: { code: "MJR" }, select: { id: true } });
    expect(creditBill?.branchId).toBe(branch?.id);
    expect(sale.paymentStatus).toBe("PARTIALLY_PAID");
    const initial = await apiRequest<any>(baseUrl, "/reports/profit?from=2026-12-02&to=2026-12-02", { token });
    expect(initial.response.status).toBe(200);
    expect(initial.body.data.totals.totalProfit).toBe("0.00");

    for (const [date, idempotencyKey] of [["2026-12-03T12:00:00.000Z", randomUUID()], ["2026-12-04T12:00:00.000Z", randomUUID()]] as const) {
      const payment = await apiRequest<any>(baseUrl, "/customer-payments", { method: "POST", token, body: {
        idempotencyKey, saleId: sale.id, customerId, amount: 750, method: "UPI", paymentDate: date,
      } });
      expect(payment.response.status).toBe(201);
      const daily = await apiRequest<any>(baseUrl, `/reports/daily-sales?date=${date.slice(0, 10)}`, { token });
      expect(daily.response.status).toBe(200);
      expect(daily.body.data.totals.collected).toBe("750.00");
      expect(daily.body.data.invoices.find((row: any) => row.saleId === sale.id)?.paymentsOnDate).toEqual(
        [expect.objectContaining({ method: "UPI", amount: "750.00" })],
      );
    }
    const partialProfit = await apiRequest<any>(baseUrl, "/reports/profit?from=2026-12-03&to=2026-12-03", { token });
    expect(partialProfit.body.data.totals.totalProfit).toBe("0.00");
    const settledProfit = await apiRequest<any>(baseUrl, "/reports/profit?from=2026-12-04&to=2026-12-04", { token });
    expect(settledProfit.response.status).toBe(200);
    expect(settledProfit.body.data.totals.netSales).toBe("3000.00");
    expect(settledProfit.body.data.totals.totalProfit).toBe("1000.00");
    expect(settledProfit.body.data.daily[0].netProfit).toBe("1000.00");
    const paymentRows = await prisma.customerPayment.findMany({ where: { saleId: sale.id }, select: { branchId: true } });
    expect(paymentRows).toHaveLength(3);
    expect(paymentRows.every((row) => row.branchId === branch?.id)).toBe(true);
  });

  it("values a partial millilitre return from historical sale price and cost, restores stock, and reports returned units", async () => {
    const sale = await makeSale({ key: "return", quantity: 0.25, rate: 600, displayQuantity: 250, discountAmount: 30, allocations: [{ method: "CASH", amount: 120 }] });
    const saleItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id }, select: { id: true } });
    const created = await apiRequest<any>(baseUrl, `/sales/${sale.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "Test partial ml return", settlementType: "REFUND",
      items: [{ saleItemId: saleItem.id, quantity: 0.125 }], refunds: [{ amount: 60, method: "CASH" }],
    } });
    expect(created.response.status).toBe(201);
    expect(Number(created.body.data.amount)).toBe(60);
    const [returnItem, batch, product, stockMovements] = await Promise.all([
      prisma.salesReturnItem.findFirstOrThrow({ where: { salesReturnId: created.body.data.id }, select: { quantity: true, amount: true, costAmount: true } }),
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: testProducts.get("return")!.batchId }, select: { remainingQuantity: true } }),
      prisma.product.findUniqueOrThrow({ where: { id: testProducts.get("return")!.id }, select: { currentStock: true } }),
      prisma.stockMovement.findMany({ where: { productId: testProducts.get("return")!.id, type: "SALE_RETURN" }, select: { quantity: true, branchId: true } }),
    ]);
    expect(returnItem.quantity.toString()).toBe("0.125");
    expect(returnItem.amount.toString()).toBe("60");
    expect(returnItem.costAmount.toString()).toBe("50");
    expect(batch.remainingQuantity.toString()).toBe("9.875");
    expect(product.currentStock.toString()).toBe("9.875");
    expect(stockMovements).toHaveLength(1);
    expect(stockMovements[0].quantity.toString()).toBe("0.125");
    const detail = await apiRequest<any>(baseUrl, `/sales/${sale.id}`, { token });
    expect(detail.response.status).toBe(200);
    expect(detail.body.data.returns[0].items[0]).toMatchObject({ productName: expect.stringContaining("return workflow"), quantity: "0.125", displayQuantity: "125", displayUnitSymbol: "ml" });
    const daily = await apiRequest<any>(baseUrl, `/reports/daily-sales?date=${new Date().toISOString().slice(0, 10)}`, { token });
    expect(daily.response.status).toBe(200);
    expect(daily.body.data.salesReturns.some((row: any) => row.id === created.body.data.id && row.items.some((item: any) => item.quantity === "0.125" && item.displayUnitSymbol === "ml"))).toBe(true);
  });

  it("restores a sold-out batch to its original ID when a later return is recorded", async () => {
    const sale = await makeSale({ key: "return", quantity: 10, rate: 600, allocations: [{ method: "CASH", amount: 6000 }] });
    const saleItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id }, select: { id: true, inventoryBatchId: true } });
    const depletedBatch = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: saleItem.inventoryBatchId! } });
    expect(depletedBatch.status).toBe("DEPLETED");
    expect(depletedBatch.remainingQuantity.toString()).toBe("0");

    const returned = await apiRequest<any>(baseUrl, `/sales/${sale.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "Return after depletion", settlementType: "REFUND",
      items: [{ saleItemId: saleItem.id, quantity: 1 }], refunds: [{ amount: 600, method: "CASH" }],
    } });
    expect(returned.response.status).toBe(201);
    const [restoredBatch, product, returnMovement] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: saleItem.inventoryBatchId! } }),
      prisma.product.findUniqueOrThrow({ where: { id: testProducts.get("return")!.id } }),
      prisma.stockMovement.findFirstOrThrow({ where: { productId: testProducts.get("return")!.id, type: "SALE_RETURN" } }),
    ]);
    expect(restoredBatch.status).toBe("ACTIVE");
    expect(restoredBatch.remainingQuantity.toString()).toBe("1");
    expect(product.currentStock.toString()).toBe("1");
    expect(returnMovement.inventoryBatchId).toBe(saleItem.inventoryBatchId);
    expect(returnMovement.quantity.toString()).toBe("1");
  });

  it("creates a pending refund for a return and supports partial settlements through completion", async () => {
    const sale = await makeSale({ key: "return", quantity: 0.25, rate: 600, allocations: [{ method: "CASH", amount: 150 }] });
    const saleItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id }, select: { id: true } });
    const pending = await apiRequest<any>(baseUrl, `/sales/${sale.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "Pending return settlement", settlementType: "PENDING",
      items: [{ saleItemId: saleItem.id, quantity: 0.125 }],
    } });
    expect(pending.response.status).toBe(201);
    expect(Number(pending.body.data.amount)).toBe(75);
    const initialSettlement = await prisma.salesReturnSettlement.findFirstOrThrow({ where: { salesReturnId: pending.body.data.id } });
    expect(initialSettlement.type).toBe("PENDING");
    expect(initialSettlement.amount.toString()).toBe("75");

    for (const [amount, method] of [[25, "UPI"], [50, "CASH"]] as const) {
      const settled = await apiRequest<any>(baseUrl, `/sales/returns/${pending.body.data.id}/settlements`, { method: "POST", token, body: {
        idempotencyKey: randomUUID(), refunds: [{ amount, method }],
      } });
      expect(settled.response.status).toBe(200);
      expect(Number(settled.body.data.pendingRefundPayable)).toBe(amount === 25 ? 50 : 0);
    }
    const settlements = await prisma.salesReturnSettlement.findMany({ where: { salesReturnId: pending.body.data.id }, orderBy: { createdAt: "asc" } });
    expect(settlements.map((row) => [row.type, row.amount.toString()])).toEqual([
      ["PENDING", "75"], ["REFUND", "25"], ["REFUND", "50"],
    ]);
    expect(settlements.filter((row) => row.type === "REFUND").reduce((sum, row) => sum + Number(row.amount), 0)).toBe(75);
  });

  it("rejects a return greater than the unreturned quantity without a second stock restoration", async () => {
    const sale = await makeSale({ key: "return", quantity: 0.25, rate: 600, displayQuantity: 250, allocations: [{ method: "CASH", amount: 150 }] });
    const saleItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id }, select: { id: true } });
    const first = await apiRequest<any>(baseUrl, `/sales/${sale.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "First partial return", settlementType: "REFUND",
      items: [{ saleItemId: saleItem.id, quantity: 0.125 }], refunds: [{ amount: 75, method: "UPI" }],
    } });
    expect(first.response.status).toBe(201);
    const duplicateExcess = await apiRequest<any>(baseUrl, `/sales/${sale.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "Excess return", settlementType: "REFUND",
      items: [{ saleItemId: saleItem.id, quantity: 0.126 }], refunds: [{ amount: 75, method: "UPI" }],
    } });
    expect(duplicateExcess.response.status).toBe(409);
    const returns = await prisma.salesReturn.count({ where: { saleId: sale.id } });
    const batch = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: testProducts.get("return")!.batchId }, select: { remainingQuantity: true } });
    expect(returns).toBe(1);
    expect(batch.remainingQuantity.toString()).toBe("9.875");
  });

  it("records a full return as customer credit, marks the invoice fully returned, and restores stock once", async () => {
    const sale = await makeSale({ key: "return", quantity: 0.25, rate: 600, registeredCustomer: true, allocations: [{ method: "CASH", amount: 150 }] });
    const saleItem = await prisma.saleItem.findFirstOrThrow({ where: { saleId: sale.id }, select: { id: true } });
    const returned = await apiRequest<any>(baseUrl, `/sales/${sale.id}/returns`, { method: "POST", token, body: {
      idempotencyKey: randomUUID(), reason: "Full return test", settlementType: "CUSTOMER_CREDIT", items: [{ saleItemId: saleItem.id, quantity: 0.25 }],
    } });
    expect(returned.response.status).toBe(201);
    const detail = await apiRequest<any>(baseUrl, `/sales/${sale.id}`, { token });
    expect(detail.body.data.returnStatus).toBe("FULLY_RETURNED");
    expect(detail.body.data.returns[0].settlements).toEqual([expect.objectContaining({ type: "CUSTOMER_CREDIT", amount: "150" })]);
    const [storeCredit, product, batch, branch] = await Promise.all([
      prisma.customerStoreCreditTransaction.findFirstOrThrow({ where: { salesReturnId: returned.body.data.id } }),
      prisma.product.findUniqueOrThrow({ where: { id: testProducts.get("return")!.id }, select: { currentStock: true, branchId: true } }),
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: testProducts.get("return")!.batchId }, select: { remainingQuantity: true } }),
      prisma.branch.findUniqueOrThrow({ where: { code: "MJR" }, select: { id: true } }),
    ]);
    expect(storeCredit.type).toBe("CREDIT");
    expect(storeCredit.amount.toString()).toBe("150");
    expect(storeCredit.branchId).toBe(branch.id);
    expect(product.branchId).toBe(branch.id);
    expect(product.currentStock.toString()).toBe(batch.remainingQuantity.toString());
  });

  it("cancels a fully unpaid credit sale within 24 hours, but rejects it at expiry without changing inventory", async () => {
    const unpaidCreditSale = async () => {
      const sale = await makeSale({ key: "credit", quantity: 1, rate: 600, allocations: [{ method: "CREDIT", amount: 600 }] });
      const bill = await prisma.customerCreditBill.findUniqueOrThrow({ where: { saleId: sale.id } });
      return { sale, bill };
    };
    const allowed = await unpaidCreditSale();
    const canceled = await apiRequest<any>(baseUrl, `/credit-bills/${allowed.bill.id}/cancel`, { method: "POST", token, body: {
      actualPayments: [], actualReceivedConfirmed: true, refunds: [], refundMode: "PENDING", reason: "Test accidental credit bill",
    } });
    expect(canceled.response.status).toBe(200);
    const canceledSale = await prisma.sale.findUniqueOrThrow({ where: { id: allowed.sale.id }, select: { status: true } });
    const cancellation = await prisma.saleCancellation.findUniqueOrThrow({ where: { saleId: allowed.sale.id } });
    expect(canceledSale.status).toBe("CANCELLED");
    expect(cancellation.actualReceivedAmount.toString()).toBe("0");
    expect(cancellation.pendingAmount.toString()).toBe("0");

    const expired = await unpaidCreditSale();
    await prisma.customerCreditBill.update({ where: { id: expired.bill.id }, data: { createdAt: new Date(Date.now() - 25 * 60 * 60 * 1000) } });
    const blocked = await apiRequest<any>(baseUrl, `/credit-bills/${expired.bill.id}/cancel`, { method: "POST", token, body: {
      actualPayments: [], actualReceivedConfirmed: true, refunds: [], refundMode: "PENDING", reason: "Test expired credit bill",
    } });
    expect(blocked.response.status).toBe(409);
    expect(blocked.body.message).toContain("within 24 hours");
    const [stillPosted, batch] = await Promise.all([
      prisma.sale.findUniqueOrThrow({ where: { id: expired.sale.id }, select: { status: true } }),
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: testProducts.get("credit")!.batchId }, select: { remainingQuantity: true } }),
    ]);
    expect(stillPosted.status).toBe("POSTED");
    expect(batch.remainingQuantity.toString()).toBe("19");
  });
});

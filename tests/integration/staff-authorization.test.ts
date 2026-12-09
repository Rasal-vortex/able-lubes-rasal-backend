import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest,
  cleanupOpeningStockProduct,
  cleanupSalesFixture,
  createCatalogFixtures,
  loginAsTestAdmin,
  openingStockProductPayload,
  prisma,
  startTestApi,
} from "./helpers.js";

describe("Staff authorization boundaries", () => {
  const suffix = randomUUID();
  const staffPassword = `Test-${randomUUID()}-Pass!`;
  const ids: { staffId?: string; brandId?: string; unitId?: string; productId?: string; batchId?: string; customerId?: string; supplierId?: string; manualBillId?: string; saleId?: string; saleCreditBillId?: string; purchaseId?: string } = {};
  let baseUrl = "";
  let adminToken = "";
  let staffToken = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupAdminSession: (() => Promise<void>) | undefined;
  let cleanupStaffSession: (() => Promise<void>) | undefined;
  let managedCouponId: string | undefined;

  beforeAll(async () => {
    const api = await startTestApi();
    baseUrl = api.baseUrl;
    closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl);
    adminToken = admin.token;
    cleanupAdminSession = admin.cleanup;

    const staffEmail = `integration-staff-${suffix}@example.test`;
    const createdStaff = await apiRequest<any>(baseUrl, "/auth/users", {
      method: "POST",
      token: adminToken,
      body: { name: `Integration Staff ${suffix}`, email: staffEmail, password: staffPassword, role: "STAFF" },
    });
    if (createdStaff.response.status !== 201) throw new Error(`Could not create test Staff account (${createdStaff.response.status}).`);
    ids.staffId = createdStaff.body.data.id;

    const staffLogin = await apiRequest<any>(baseUrl, "/auth/login", {
      method: "POST",
      body: { email: staffEmail, password: staffPassword },
    });
    if (!staffLogin.response.ok || !staffLogin.body?.data?.token) throw new Error("Test Staff login failed.");
    staffToken = staffLogin.body.data.token;
    const refreshCookie = staffLogin.response.headers.get("set-cookie")?.split(";")[0];
    cleanupStaffSession = async () => {
      if (refreshCookie) await apiRequest(baseUrl, "/auth/logout", { method: "POST", cookie: refreshCookie });
    };

    Object.assign(ids, await createCatalogFixtures(baseUrl, adminToken, suffix));
    const product = await apiRequest<any>(baseUrl, "/products", {
      method: "POST",
      token: adminToken,
      body: openingStockProductPayload({ name: `Staff Authorization Product ${suffix}`, brandId: ids.brandId!, unitId: ids.unitId!, quantity: 10, purchaseRate: 300, sellingRate: 400, mrp: 500 }),
    });
    if (product.response.status !== 201) throw new Error(`Could not create test product (${product.response.status}).`);
    ids.productId = product.body.data.id;
    ids.batchId = product.body.data.batches[0].id;

    const customer = await apiRequest<any>(baseUrl, "/customers", { method: "POST", token: adminToken, body: { name: `Staff Authorization Customer ${suffix}` } });
    if (customer.response.status !== 201) throw new Error(`Could not create test customer (${customer.response.status}).`);
    ids.customerId = customer.body.data.id;
    const supplier = await apiRequest<any>(baseUrl, "/suppliers", { method: "POST", token: adminToken, body: { name: `Staff Authorization Supplier ${suffix}` } });
    if (supplier.response.status !== 201) throw new Error(`Could not create test supplier (${supplier.response.status}).`);
    ids.supplierId = supplier.body.data.id;

    const manualBill = await apiRequest<any>(baseUrl, "/credit-bills", { method: "POST", token: staffToken, body: {
      customerId: ids.customerId, billNumber: `AUTH-MANUAL-${suffix}`, billDate: new Date(), dueDate: new Date(Date.now() + 14 * 86_400_000), term: "14 days", billAmount: 100,
    } });
    if (manualBill.response.status !== 201) throw new Error(`Could not create test manual credit bill (${manualBill.response.status}).`);
    ids.manualBillId = manualBill.body.data.id;
  });

  afterAll(async () => {
    try {
      if (managedCouponId) await prisma.coupon.deleteMany({ where: { id: managedCouponId } });
      if (ids.manualBillId) {
        await prisma.customerCreditBillPayment.deleteMany({ where: { creditBillId: ids.manualBillId } });
        await prisma.customerCreditBill.deleteMany({ where: { id: ids.manualBillId } });
      }
      if (ids.purchaseId) {
        const purchaseItems = await prisma.purchaseItem.findMany({ where: { purchaseId: ids.purchaseId }, select: { id: true } });
        const itemIds = purchaseItems.map((item) => item.id);
        if (ids.productId) await prisma.stockMovement.deleteMany({ where: { productId: ids.productId } });
        await prisma.supplierPayment.deleteMany({ where: { purchaseId: ids.purchaseId } });
        if (itemIds.length) await prisma.inventoryBatch.deleteMany({ where: { purchaseItemId: { in: itemIds } } });
        await prisma.purchaseItem.deleteMany({ where: { purchaseId: ids.purchaseId } });
        await prisma.purchase.deleteMany({ where: { id: ids.purchaseId } });
      }
      if (ids.saleId && ids.productId && ids.customerId) {
        await cleanupSalesFixture({ saleIds: [ids.saleId], productIds: [ids.productId], customerId: ids.customerId, brandId: ids.brandId, unitId: ids.unitId });
        ids.productId = undefined;
        ids.customerId = undefined;
        ids.brandId = undefined;
        ids.unitId = undefined;
      }
      if (ids.productId || ids.brandId || ids.unitId) {
        await cleanupOpeningStockProduct({ productId: ids.productId, brandId: ids.brandId, unitId: ids.unitId });
      }
      if (ids.supplierId) await prisma.supplier.deleteMany({ where: { id: ids.supplierId } });
    } finally {
      await cleanupStaffSession?.();
      await cleanupAdminSession?.();
      if (ids.staffId) await prisma.user.deleteMany({ where: { id: ids.staffId } });
      await closeApi?.();
      await prisma.$disconnect();
    }
  });

  it("allows Staff sales with discount and Split Coupon, then accepts a credit repayment", async () => {
    const saleDate = new Date();
    const discountCode = `AUTH-DISCOUNT-${suffix}`.toUpperCase();
    const splitCode = `AUTH-SPLIT-${suffix}`.toUpperCase();
    const response = await apiRequest<any>(baseUrl, "/sales", {
      method: "POST",
      token: staffToken,
      body: {
        idempotencyKey: randomUUID(),
        customerId: ids.customerId,
        billDate: saleDate,
        discountAmount: 0,
        couponCode: discountCode,
        couponPrice: 40,
        paymentAllocations: [
          { method: "CASH", amount: 100 },
          { method: "COUPON", amount: 60, notes: `Coupon code: ${splitCode}` },
          { method: "CREDIT", amount: 200 },
        ],
        creditBill: { billNumber: `AUTH-SALE-${suffix}`, dueDate: new Date(Date.now() + 14 * 86_400_000), term: "14 days", priorBalance: 0 },
        items: [{ productId: ids.productId, inventoryBatchId: ids.batchId, quantity: 1, unitSellingPrice: 400 }],
      },
    });
    expect(response.response.status, JSON.stringify(response.body)).toBe(201);
    ids.saleId = response.body.data.id;
    const creditBill = await prisma.customerCreditBill.findFirstOrThrow({ where: { saleId: ids.saleId } });
    ids.saleCreditBillId = creditBill.id;
    const [coupon, couponPayment, product] = await Promise.all([
      prisma.coupon.findUnique({ where: { code: discountCode } }),
      prisma.customerPayment.findFirst({ where: { saleId: ids.saleId, method: "COUPON" } }),
      prisma.product.findUniqueOrThrow({ where: { id: ids.productId } }),
    ]);
    expect(coupon?.price.toString()).toBe("40");
    expect(couponPayment?.amount.toString()).toBe("60");
    expect(product.currentStock.toString()).toBe("9");

    const repayment = await apiRequest<any>(baseUrl, "/customer-payments", { method: "POST", token: staffToken, body: {
      saleId: ids.saleId, customerId: ids.customerId, amount: 50, method: "UPI", paymentDate: new Date(), idempotencyKey: randomUUID(),
    } });
    expect(repayment.response.status, JSON.stringify(repayment.body)).toBe(201);
    expect(repayment.body.data.method).toBe("UPI");
    const staffBills = await apiRequest<any>(baseUrl, "/credit-bills", { token: staffToken });
    expect(staffBills.response.status).toBe(200);
  });

  it("blocks Staff credit bill deletion and cancellation without changing records", async () => {
    const saleBefore = await prisma.sale.findUniqueOrThrow({ where: { id: ids.saleId! }, select: { status: true } });
    const stockBefore = await prisma.product.findUniqueOrThrow({ where: { id: ids.productId! }, select: { currentStock: true } });
    const cancelled = await apiRequest<any>(baseUrl, `/credit-bills/${ids.saleCreditBillId}/cancel`, { method: "POST", token: staffToken, body: {
      reason: "Authorization regression check", refundMode: "PENDING", actualPayments: [], refunds: [], actualReceivedConfirmed: true,
    } });
    const deleted = await apiRequest<any>(baseUrl, `/credit-bills/${ids.manualBillId}`, { method: "DELETE", token: staffToken });
    expect(cancelled.response.status).toBe(403);
    expect(deleted.response.status).toBe(403);
    expect(await prisma.sale.findUniqueOrThrow({ where: { id: ids.saleId! }, select: { status: true } })).toEqual(saleBefore);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: ids.productId! }, select: { currentStock: true } })).currentStock.toString()).toBe(stockBefore.currentStock.toString());
    expect(await prisma.customerCreditBill.findUnique({ where: { id: ids.manualBillId } })).not.toBeNull();

    const invalidAdminCancel = await apiRequest<any>(baseUrl, `/credit-bills/${randomUUID()}/cancel`, { method: "POST", token: adminToken, body: {
      reason: "Authorization regression check", refundMode: "PENDING", actualPayments: [], refunds: [], actualReceivedConfirmed: true,
    } });
    const invalidAdminDelete = await apiRequest<any>(baseUrl, `/credit-bills/${randomUUID()}`, { method: "DELETE", token: adminToken });
    expect(invalidAdminCancel.response.status).toBe(404);
    expect(invalidAdminDelete.response.status).toBe(404);
  });

  it("blocks Staff product stock edits and manual stock adjustments", async () => {
    const before = await prisma.product.findUniqueOrThrow({ where: { id: ids.productId! }, select: { currentStock: true } });
    const addBatch = await apiRequest<any>(baseUrl, `/products/${ids.productId}`, { method: "PATCH", token: staffToken, body: {
      idempotencyKey: randomUUID(), batchPricing: { updates: [], additions: [{ clientKey: `staff-add-${suffix}`, quantity: 2, purchaseRate: 300, sellingRate: 400, mrp: 500 }], defaultBatchKey: null },
    } });
    const reduceBatch = await apiRequest<any>(baseUrl, `/products/${ids.productId}`, { method: "PATCH", token: staffToken, body: {
      idempotencyKey: randomUUID(), batchPricing: { updates: [{ id: ids.batchId, expectedRemainingQuantity: 9, remainingQuantity: 8 }], additions: [], defaultBatchKey: null },
    } });
    const stockAdjustment = await apiRequest<any>(baseUrl, "/stock-adjustments", { method: "POST", token: staffToken, body: {
      productId: ids.productId, inventoryBatchId: ids.batchId, quantity: 1, direction: "OUT", reason: "Authorization regression check",
    } });
    expect(addBatch.response.status).toBe(403);
    expect(reduceBatch.response.status).toBe(403);
    expect(stockAdjustment.response.status).toBe(403);
    const after = await prisma.product.findUniqueOrThrow({ where: { id: ids.productId! }, select: { currentStock: true } });
    expect(after.currentStock.toString()).toBe(before.currentStock.toString());

    const adminAttempt = await apiRequest<any>(baseUrl, `/products/${ids.productId}`, { method: "PATCH", token: adminToken, body: {
      idempotencyKey: randomUUID(), batchPricing: { updates: [{ id: ids.batchId, sellingRate: 420 }], additions: [], defaultBatchKey: null },
    } });
    expect(adminAttempt.response.status).toBe(200);
    expect((await prisma.product.findUniqueOrThrow({ where: { id: ids.productId! }, select: { currentStock: true } })).currentStock.toString()).toBe("9");
  });

  it("restricts Reports-only endpoints but keeps Staff Daily Sales, Party Ledger, and global search access", async () => {
    const date = new Date().toISOString().slice(0, 10);
    const from = `${date}T00:00:00.000Z`;
    const to = `${date}T23:59:59.999Z`;
    const restrictedPaths = [
      `/reports/profit?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      `/reports/purchases?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      `/reports/expenses?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
      "/reports/suppliers/outstanding",
      `/reports/monthly?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    ];
    for (const path of restrictedPaths) {
      expect((await apiRequest(baseUrl, path, { token: staffToken })).response.status, path).toBe(403);
      expect((await apiRequest(baseUrl, path, { token: adminToken })).response.status, path).toBe(200);
    }
    expect((await apiRequest(baseUrl, `/reports/daily-sales?date=${date}`, { token: staffToken })).response.status).toBe(200);
    expect((await apiRequest(baseUrl, `/reports/suppliers/${ids.supplierId}/ledger`, { token: staffToken })).response.status).toBe(200);
    expect((await apiRequest(baseUrl, `/reports/sales?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`, { token: staffToken })).response.status).toBe(200);
  });

  it("restricts coupon management to Admin while preserving Staff purchase and repayment workflows", async () => {
    const createdCoupon = await apiRequest<any>(baseUrl, "/coupons", { method: "POST", token: adminToken, body: { code: `AUTH-MANAGED-${suffix}`.toUpperCase(), price: 75 } });
    expect(createdCoupon.response.status).toBe(201);
    managedCouponId = createdCoupon.body.data.id;
    const paths = ["/coupons", "/coupons/redemptions", `/coupons/${managedCouponId}`];
    for (const path of paths) expect((await apiRequest(baseUrl, path, { token: staffToken })).response.status, path).toBe(403);
    const staffCouponCode = `STAFF-MANAGED-${suffix}`.toUpperCase();
    expect((await apiRequest(baseUrl, "/coupons", { method: "POST", token: staffToken, body: { code: staffCouponCode, price: 50 } })).response.status).toBe(403);
    expect(await prisma.coupon.findUnique({ where: { code: staffCouponCode } })).toBeNull();
    expect((await apiRequest(baseUrl, `/coupons/${managedCouponId}`, { method: "PATCH", token: staffToken, body: { price: 80 } })).response.status).toBe(403);
    expect((await apiRequest(baseUrl, `/coupons/${managedCouponId}`, { method: "DELETE", token: staffToken })).response.status).toBe(403);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: managedCouponId } })).price.toString()).toBe("75");

    expect((await apiRequest(baseUrl, "/coupons", { token: adminToken })).response.status).toBe(200);
    expect((await apiRequest(baseUrl, `/coupons/${managedCouponId}`, { method: "PATCH", token: adminToken, body: { price: 80 } })).response.status).toBe(200);
    expect((await apiRequest(baseUrl, `/coupons/${managedCouponId}`, { method: "DELETE", token: adminToken })).response.status).toBe(204);
    managedCouponId = undefined;

    const repayment = await apiRequest<any>(baseUrl, `/credit-bills/${ids.manualBillId}/payments`, { method: "POST", token: staffToken, body: {
      amount: 25, method: "CASH", paymentDate: new Date(), notes: "Authorization regression repayment",
    } });
    expect(repayment.response.status).toBe(200);

    const purchase = await apiRequest<any>(baseUrl, "/purchases", { method: "POST", token: staffToken, body: {
      idempotencyKey: randomUUID(), supplierId: ids.supplierId, supplierInvoiceNumber: `AUTH-PURCHASE-${suffix}`,
      items: [{ productId: ids.productId, quantity: 2, supplierRate: 300, sellingRate: 400, mrp: 500 }],
    } });
    expect(purchase.response.status).toBe(201);
    ids.purchaseId = purchase.body.data.id;
    expect((await prisma.product.findUniqueOrThrow({ where: { id: ids.productId! }, select: { currentStock: true } })).currentStock.toString()).toBe("11");
  });
});

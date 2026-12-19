import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  apiRequest,
  cleanupOpeningStockProduct,
  createCatalogFixtures,
  createEmptyProductFixture,
  createSupplierFixture,
  loginAsTestAdmin,
  prisma,
  startTestApi,
} from "./helpers.js";

describe("purchase receipt and supplier payment workflows", () => {
  const suffix = randomUUID();
  const ids: { productId?: string; brandId?: string; unitId?: string; supplierId?: string; cancelSupplierId?: string } = {};
  const purchaseIds: string[] = [];
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupAdminSession: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const api = await startTestApi();
    baseUrl = api.baseUrl;
    closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl);
    token = admin.token;
    cleanupAdminSession = admin.cleanup;
    Object.assign(ids, await createCatalogFixtures(baseUrl, token, suffix));
    const product = await createEmptyProductFixture(baseUrl, token, {
      name: `Purchase integration product ${suffix}`,
      brandId: ids.brandId!,
      unitId: ids.unitId!,
      sellingRate: 400,
    });
    ids.productId = product.id;
    const supplier = await createSupplierFixture(baseUrl, token, `Purchase integration supplier ${suffix}`);
    ids.supplierId = supplier.id;
    ids.cancelSupplierId = (await createSupplierFixture(baseUrl, token, `Cancellation integration supplier ${suffix}`)).id;
  });

  afterAll(async () => {
    try {
      if (purchaseIds.length) {
        const items = await prisma.purchaseItem.findMany({ where: { purchaseId: { in: purchaseIds } }, select: { id: true } });
        const itemIds = items.map((item) => item.id);
        const cancellations = await prisma.purchaseCancellation.findMany({ where: { purchaseId: { in: purchaseIds } }, select: { id: true } });
        const cancellationIds = cancellations.map((row) => row.id);
        const refunds = cancellationIds.length ? await prisma.supplierRefund.findMany({ where: { cancellationId: { in: cancellationIds } }, select: { id: true } }) : [];
        const refundIds = refunds.map((row) => row.id);
        const settlements = refundIds.length ? await prisma.supplierRefundSettlement.findMany({ where: { refundId: { in: refundIds } }, select: { id: true } }) : [];
        const settlementIds = settlements.map((row) => row.id);
        if (settlementIds.length) await prisma.supplierRefundSettlementLine.deleteMany({ where: { settlementId: { in: settlementIds } } });
        if (refundIds.length) await prisma.supplierRefundSettlement.deleteMany({ where: { id: { in: settlementIds } } });
        if (refundIds.length) await prisma.supplierRefundAllocation.deleteMany({ where: { refundId: { in: refundIds } } });
        if (refundIds.length) await prisma.supplierRefund.deleteMany({ where: { id: { in: refundIds } } });
        if (cancellationIds.length) {
          await prisma.supplierPaymentReallocationReversal.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
          await prisma.supplierPaymentReallocation.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
          await prisma.supplierPaymentReversal.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
          await prisma.supplierPaymentTransferDecision.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
          await prisma.supplierCreditApplicationReversal.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
          await prisma.purchaseCancellation.deleteMany({ where: { id: { in: cancellationIds } } });
        }
        if (ids.productId) await prisma.stockMovement.deleteMany({ where: { productId: ids.productId } });
        await prisma.supplierPayment.deleteMany({ where: { purchaseId: { in: purchaseIds } } });
        if (itemIds.length) await prisma.inventoryBatch.deleteMany({ where: { purchaseItemId: { in: itemIds } } });
        await prisma.purchaseItem.deleteMany({ where: { purchaseId: { in: purchaseIds } } });
        await prisma.purchase.deleteMany({ where: { id: { in: purchaseIds } } });
      }
      if (ids.supplierId) await prisma.supplier.deleteMany({ where: { id: ids.supplierId } });
      if (ids.cancelSupplierId) await prisma.supplier.deleteMany({ where: { id: ids.cancelSupplierId } });
      await cleanupOpeningStockProduct(ids);
    } finally {
      await cleanupAdminSession?.();
      await closeApi?.();
      await prisma.$disconnect();
    }
  });

  it("creates fully paid, partially paid, and unpaid purchases with separate inventory batches", async () => {
    const created: Array<{ id: string; purchaseDate: string; total: number; initial?: number }> = [];
    const inputs = [
      { daysAgo: 3, quantity: 2, rate: 100, initial: 200 },
      { daysAgo: 2, quantity: 2, rate: 150, initial: 100 },
      { daysAgo: 1, quantity: 1, rate: 200 },
    ];

    for (const [index, input] of inputs.entries()) {
      const purchaseDate = new Date(Date.now() - input.daysAgo * 24 * 60 * 60 * 1000).toISOString();
      const idempotencyKey = randomUUID();
      const response = await apiRequest<any>(baseUrl, "/purchases", {
        method: "POST",
        token,
        body: {
          idempotencyKey,
          supplierId: ids.supplierId,
          supplierInvoiceNumber: `IT-${suffix}-${index}`,
          purchaseDate,
          items: [{ productId: ids.productId, quantity: input.quantity, supplierRate: input.rate, sellingRate: input.rate + 1000, mrp: input.rate + 2000 }],
          ...(input.initial === undefined ? {} : { initialPayment: { amount: input.initial, method: "CASH" } }),
        },
      });
      expect(response.response.status).toBe(201);
      const purchase = response.body.data;
      purchaseIds.push(purchase.id);
      created.push({ id: purchase.id, purchaseDate, total: input.quantity * input.rate, initial: input.initial });
      expect(Number(purchase.outstanding)).toBeCloseTo(input.quantity * input.rate - (input.initial ?? 0), 2);
      expect(purchase.items[0].inventoryBatch.receivedQuantity).toBe(String(input.quantity));
      expect(Number(purchase.items[0].inventoryBatch.purchaseRate)).toBe(input.rate);
    }

    const supplierPaymentKey = randomUUID();
    const payment = await apiRequest<any>(baseUrl, "/supplier-payments", {
      method: "POST",
      token,
      body: {
        idempotencyKey: supplierPaymentKey,
        supplierId: ids.supplierId,
        purchaseId: created[2].id,
        tenders: [{ method: "UPI", amount: 250 }],
        paymentDate: new Date().toISOString(),
      },
    });
    expect(payment.response.status).toBe(201);
    expect(payment.body.data.allocations).toEqual([
      expect.objectContaining({ purchaseId: created[1].id, amount: "200.00" }),
      expect.objectContaining({ purchaseId: created[2].id, amount: "50.00" }),
    ]);

    const [rows, product, branch] = await Promise.all([
      prisma.purchase.findMany({ where: { id: { in: purchaseIds } }, select: { id: true, branchId: true, totalAmount: true } }),
      prisma.product.findUnique({ where: { id: ids.productId }, select: { branchId: true, currentStock: true } }),
      prisma.branch.findUnique({ where: { code: "MJR" }, select: { id: true } }),
    ]);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.branchId === branch?.id)).toBe(true);
    expect(product?.branchId).toBe(branch?.id);
    expect(product?.currentStock.toString()).toBe("5");
    const savedPayments = await prisma.supplierPayment.findMany({ where: { purchaseId: { in: purchaseIds } } });
    expect(savedPayments.reduce((total, row) => total + Number(row.amount), 0)).toBe(550);
    expect(savedPayments.find((row) => row.idempotencyKey === supplierPaymentKey)).toBeTruthy();
    expect(savedPayments.every((row) => row.branchId === branch?.id)).toBe(true);
  });

  it("reallocates transferred payments to another purchase and tracks partial supplier refund settlements", async () => {
    const createPurchase = async (suffixPart: string, amount: number, initialPayment?: number) => {
      const response = await apiRequest<any>(baseUrl, "/purchases", { method: "POST", token, body: {
        idempotencyKey: randomUUID(), supplierId: ids.cancelSupplierId, supplierInvoiceNumber: `CANCEL-${suffix}-${suffixPart}`,
        purchaseDate: new Date(Date.now() - (purchaseIds.length + 10) * 86_400_000).toISOString(),
        items: [{ productId: ids.productId, quantity: 1, supplierRate: amount, sellingRate: amount + 100, mrp: amount + 200 }],
        ...(initialPayment === undefined ? {} : { initialPayment: { amount: initialPayment, method: "CASH" } }),
      } });
      expect(response.response.status).toBe(201);
      purchaseIds.push(response.body.data.id);
      return response.body.data;
    };
    const source = await createPurchase("source", 5000, 2000);
    const target = await createPurchase("target", 4000);
    const previewInput = { reason: "Integration test cancellation", paymentGroupDecisions: [{ paymentGroupId: source.payments[0].paymentGroupId, wasTransferred: true }], refundNow: [], refundPending: [] };
    const preview = await apiRequest<any>(baseUrl, `/purchases/${source.id}/cancel-preview`, { method: "POST", token, body: previewInput });
    expect(preview.response.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data.reallocations).toEqual([expect.objectContaining({ targetPurchaseNumber: target.supplierInvoiceNumber, amount: "2000.00" })]);
    const sourceBatchId = source.items[0].inventoryBatch.id;
    const [stockBeforeCancellation, movementsBeforeCancellation] = await Promise.all([
      prisma.product.findUniqueOrThrow({ where: { id: ids.productId }, select: { currentStock: true } }),
      prisma.stockMovement.count({ where: { productId: ids.productId } }),
    ]);
    const cancelled = await apiRequest<any>(baseUrl, `/purchases/${source.id}/cancel`, { method: "POST", token, body: {
      ...previewInput, idempotencyKey: randomUUID(), previewToken: preview.body.data.previewToken,
    } });
    expect(cancelled.response.status).toBe(200);
    expect(cancelled.body.data.status).toBe("CANCELLED");
    expect(cancelled.body.data.refundSummary).toEqual({ receivedNow: "0.00", pending: "0.00" });
    const [sourceBatchAfterCancellation, sourceMovementsAfterCancellation, productAfterCancellation] = await Promise.all([
      prisma.inventoryBatch.findUniqueOrThrow({ where: { id: sourceBatchId }, select: { remainingQuantity: true } }),
      prisma.stockMovement.count({ where: { productId: ids.productId } }),
      prisma.product.findUniqueOrThrow({ where: { id: ids.productId }, select: { currentStock: true } }),
    ]);
    // Purchase cancellation is intentionally financial-only: it does not reverse received inventory.
    expect(sourceBatchAfterCancellation.remainingQuantity.toString()).toBe("1");
    expect(sourceMovementsAfterCancellation).toBe(movementsBeforeCancellation);
    expect(productAfterCancellation.currentStock.toString()).toBe(stockBeforeCancellation.currentStock.toString());
    const purchaseBatchDelete = await apiRequest<any>(baseUrl, `/products/${ids.productId}/batches/${sourceBatchId}`, {
      method: "DELETE", token, body: { confirmErroneousOpeningStock: true },
    });
    expect(purchaseBatchDelete.response.status).toBe(409);
    expect(await prisma.inventoryBatch.count({ where: { id: sourceBatchId } })).toBe(1);
    const targetAllocation = await prisma.supplierPaymentReallocation.findFirstOrThrow({ where: { sourcePurchaseId: source.id, targetPurchaseId: target.id } });
    expect(targetAllocation.amount.toString()).toBe("2000");

    const excess = await createPurchase("excess", 5000, 5000);
    const excessPreviewInput = { reason: "Integration test excess refund", paymentGroupDecisions: [{ paymentGroupId: excess.payments[0].paymentGroupId, wasTransferred: true }], refundNow: [], refundPending: [] };
    const excessPreview = await apiRequest<any>(baseUrl, `/purchases/${excess.id}/cancel-preview`, { method: "POST", token, body: excessPreviewInput });
    expect(excessPreview.response.status).toBe(200);
    expect(excessPreview.body.data.transferredPaymentAmount).toBe("5000.00");
    expect(excessPreview.body.data.refundPending).toBe("3000.00");
    const excessCancelled = await apiRequest<any>(baseUrl, `/purchases/${excess.id}/cancel`, { method: "POST", token, body: {
      ...excessPreviewInput, idempotencyKey: randomUUID(), previewToken: excessPreview.body.data.previewToken,
    } });
    expect(excessCancelled.response.status).toBe(200);
    expect(excessCancelled.body.data.refundSummary.pending).toBe("3000.00");
    const refund = await prisma.supplierRefund.findFirstOrThrow({ where: { cancellation: { purchaseId: excess.id } }, include: { allocations: true } });
    expect(refund.amount.toString()).toBe("3000");
    const originalPaymentId = refund.allocations[0].originalPaymentId;

    for (const [amount, method] of [[1000, "CASH"], [2000, "UPI"]] as const) {
      const settlement = await apiRequest<any>(baseUrl, `/purchases/${excess.id}/refunds/settlements`, { method: "POST", token, body: {
        idempotencyKey: randomUUID(), refunds: [{ originalPaymentId, amount, method }],
      } });
      expect(settlement.response.status).toBe(200);
    }
    const settlementLines = await prisma.supplierRefundSettlementLine.findMany({ where: { settlement: { refundId: refund.id } } });
    expect(settlementLines.reduce((total, line) => total + Number(line.amount), 0)).toBe(3000);
    const finalRefund = await prisma.supplierRefund.findUniqueOrThrow({ where: { id: refund.id }, include: { settlements: { include: { lines: true } } } });
    expect(finalRefund.settlements).toHaveLength(2);
    expect(finalRefund.settlements.flatMap((row) => row.lines).reduce((total, line) => total + Number(line.amount), 0)).toBe(Number(finalRefund.amount));
  });

  it("validates purchase MRP against the new batch selling rate and accepts missing MRP", async () => {
    const configured = await apiRequest<any>(baseUrl, `/products/${ids.productId}`, {
      method: "PATCH", token, body: { sellingPrice: 800, mrp: 800 },
    });
    expect(configured.response.status).toBe(200);

    const equalToNewRate = await apiRequest<any>(baseUrl, "/purchases", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), supplierId: ids.supplierId,
      supplierInvoiceNumber: `MRP-EQUAL-${suffix}`,
      items: [{ productId: ids.productId, quantity: 1, supplierRate: 300, sellingRate: 600, mrp: 600 }],
    } });
    expect(equalToNewRate.response.status, JSON.stringify(equalToNewRate.body)).toBe(201);
    purchaseIds.push(equalToNewRate.body.data.id);
    expect(equalToNewRate.body.data.items[0].inventoryBatch.mrp).toBe("600");
    expect(equalToNewRate.body.data.items[0].inventoryBatch.sellingRate).toBe("600");

    const reconfigured = await apiRequest<any>(baseUrl, `/products/${ids.productId}`, {
      method: "PATCH", token, body: { sellingPrice: 800, mrp: 800 },
    });
    expect(reconfigured.response.status).toBe(200);
    const withoutMrp = await apiRequest<any>(baseUrl, "/purchases", { method: "POST", token, body: {
      idempotencyKey: randomUUID(), supplierId: ids.supplierId,
      supplierInvoiceNumber: `MRP-NULL-${suffix}`,
      items: [{ productId: ids.productId, quantity: 1, supplierRate: 310, sellingRate: 620 }],
    } });
    expect(withoutMrp.response.status, JSON.stringify(withoutMrp.body)).toBe(201);
    purchaseIds.push(withoutMrp.body.data.id);
    expect(withoutMrp.body.data.items[0].inventoryBatch.mrp).toBeNull();
    const storedBatch = await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: withoutMrp.body.data.items[0].inventoryBatch.id }, select: { mrp: true } });
    expect(storedBatch.mrp).toBeNull();
  });
});

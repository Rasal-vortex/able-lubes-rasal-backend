import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import app from "../../src/app.js";
import prisma from "../../src/config/prisma.js";
import { validateEffectiveTestDatabaseUrl } from "../../scripts/test-db-safety.js";

export async function startTestApi() {
  validateEffectiveTestDatabaseUrl();
  const server = await new Promise<Server>((resolve, reject) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
    listener.once("error", reject);
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/api/v1`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

export async function apiRequest<T = any>(baseUrl: string, path: string, options: {
  method?: string;
  token?: string;
  cookie?: string;
  body?: unknown;
} = {}) {
  validateEffectiveTestDatabaseUrl();
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? "GET",
    headers: {
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.cookie ? { cookie: options.cookie } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const responseText = await response.text();
  return { response, body: (responseText ? JSON.parse(responseText) : undefined) as T };
}

export async function loginAsTestAdmin(baseUrl: string) {
  const { response, body } = await apiRequest<any>(baseUrl, "/auth/login", {
    method: "POST",
    body: { email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD },
  });
  if (!response.ok || !body?.data?.token) throw new Error("Test Admin login failed; check .env.test credentials and run the guarded seed command.");
  const refreshCookie = response.headers.get("set-cookie")?.split(";")[0];
  return {
    token: body.data.token as string,
    cleanup: async () => {
      if (!refreshCookie) return;
      await apiRequest(baseUrl, "/auth/logout", { method: "POST", cookie: refreshCookie });
    },
  };
}

export async function createCatalogFixtures(
  baseUrl: string,
  token: string,
  suffix: string,
  measurementType: "QUANTITY" | "WEIGHT" | "LIQUID" = "QUANTITY",
) {
  validateEffectiveTestDatabaseUrl();
  const brand = await apiRequest<any>(baseUrl, "/brands", {
    method: "POST", token, body: { name: `Integration Brand ${suffix}` },
  });
  if (brand.response.status !== 201) throw new Error(`Could not create test brand (${brand.response.status}).`);

  const unit = await apiRequest<any>(baseUrl, "/units", {
    method: "POST",
    token,
    body: {
      name: `Integration Unit ${suffix}`,
      symbol: measurementType === "LIQUID" ? "L" : measurementType === "WEIGHT" ? "kg" : "it",
      measurementType,
      allowsDecimals: measurementType !== "QUANTITY",
    },
  });
  if (unit.response.status !== 201) {
    validateEffectiveTestDatabaseUrl();
    await prisma.brand.deleteMany({ where: { id: brand.body.data.id } });
    throw new Error(`Could not create test unit (${unit.response.status}).`);
  }
  return { brandId: brand.body.data.id as string, unitId: unit.body.data.id as string };
}

export function openingStockProductPayload(input: {
  name: string;
  brandId: string;
  unitId: string;
  quantity?: number;
  purchaseRate?: number;
  sellingRate?: number;
  mrp?: number | null;
}) {
  const quantity = input.quantity ?? 3;
  const purchaseRate = input.purchaseRate ?? 300;
  const sellingRate = input.sellingRate ?? 400;
  const mrp = input.mrp === undefined ? 500 : input.mrp;
  return {
    name: input.name,
    brandId: input.brandId,
    unitId: input.unitId,
    purchaseRate,
    sellingPrice: sellingRate,
    mrp,
    qty: quantity,
    batches: [{
      clientKey: `opening-${input.name}`,
      quantity,
      purchaseRate,
      sellingRate,
      mrp,
      isDefaultSellingRate: true,
    }],
  };
}

export async function createEmptyProductFixture(
  baseUrl: string,
  token: string,
  input: { name: string; brandId: string; unitId: string; purchaseRate?: number; sellingRate?: number; mrp?: number | null },
) {
  const { response, body } = await apiRequest<any>(baseUrl, "/products", {
    method: "POST",
    token,
    body: {
      name: input.name,
      brandId: input.brandId,
      unitId: input.unitId,
      purchaseRate: input.purchaseRate ?? 300,
      sellingPrice: input.sellingRate ?? 400,
      mrp: input.mrp === undefined ? 500 : input.mrp,
      qty: 0,
    },
  });
  if (response.status !== 201) throw new Error(`Could not create test product (${response.status}).`);
  return body.data as { id: string; branchId: string; currentStock: string; batches: Array<{ id: string }> };
}

export async function createCustomerFixture(baseUrl: string, token: string, name: string) {
  const { response, body } = await apiRequest<any>(baseUrl, "/customers", {
    method: "POST", token, body: { name },
  });
  if (response.status !== 201) throw new Error(`Could not create test customer (${response.status}).`);
  return body.data as { id: string; name: string };
}

export async function createSupplierFixture(baseUrl: string, token: string, name: string) {
  const { response, body } = await apiRequest<any>(baseUrl, "/suppliers", {
    method: "POST", token, body: { name },
  });
  if (response.status !== 201) throw new Error(`Could not create test supplier (${response.status}).`);
  return body.data as { id: string; name: string };
}

export async function cleanupOpeningStockProduct(ids: {
  productId?: string;
  brandId?: string;
  unitId?: string;
}) {
  validateEffectiveTestDatabaseUrl();
  if (ids.productId) {
    await prisma.productUpdateOperation.deleteMany({ where: { productId: ids.productId } });
    await prisma.stockMovement.deleteMany({ where: { productId: ids.productId } });
    await prisma.inventoryBatch.deleteMany({ where: { productId: ids.productId } });
    await prisma.product.deleteMany({ where: { id: ids.productId } });
  }
  if (ids.brandId) await prisma.brand.deleteMany({ where: { id: ids.brandId } });
  if (ids.unitId) await prisma.unit.deleteMany({ where: { id: ids.unitId } });
}

export async function cleanupSalesFixture(input: {
  saleIds: string[];
  productIds: string[];
  brandId?: string;
  unitId?: string;
  customerId?: string;
}) {
  validateEffectiveTestDatabaseUrl();
  const saleIds = input.saleIds;
  const returns = saleIds.length
    ? await prisma.salesReturn.findMany({ where: { saleId: { in: saleIds } }, select: { id: true } })
    : [];
  const returnIds = returns.map((row) => row.id);
  const cancellations = saleIds.length
    ? await prisma.saleCancellation.findMany({ where: { saleId: { in: saleIds } }, select: { id: true } })
    : [];
  const cancellationIds = cancellations.map((row) => row.id);
  if (saleIds.length || returnIds.length) {
    await prisma.customerStoreCreditTransaction.deleteMany({ where: { OR: [
      ...(saleIds.length ? [{ saleId: { in: saleIds } }] : []),
      ...(returnIds.length ? [{ salesReturnId: { in: returnIds } }] : []),
      ...(cancellationIds.length ? [{ cancellationId: { in: cancellationIds } }] : []),
    ] } });
    if (cancellationIds.length) {
      await prisma.salePaymentCorrection.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
      await prisma.saleRefund.deleteMany({ where: { cancellationId: { in: cancellationIds } } });
      await prisma.saleCancellation.deleteMany({ where: { id: { in: cancellationIds } } });
    }
    if (returnIds.length) {
      await prisma.salesReturnSettlement.deleteMany({ where: { salesReturnId: { in: returnIds } } });
      await prisma.salesReturnItem.deleteMany({ where: { salesReturnId: { in: returnIds } } });
      await prisma.salesReturn.deleteMany({ where: { id: { in: returnIds } } });
    }
    await prisma.customerCreditBillPayment.deleteMany({ where: { creditBill: { saleId: { in: saleIds } } } });
    await prisma.customerCreditBill.deleteMany({ where: { saleId: { in: saleIds } } });
    await prisma.customerPayment.deleteMany({ where: { saleId: { in: saleIds } } });
    await prisma.coupon.deleteMany({ where: { saleId: { in: saleIds } } });
    await prisma.saleItem.deleteMany({ where: { saleId: { in: saleIds } } });
    await prisma.sale.deleteMany({ where: { id: { in: saleIds } } });
  }
  for (const productId of input.productIds) {
    await prisma.productUpdateOperation.deleteMany({ where: { productId } });
    await prisma.stockMovement.deleteMany({ where: { productId } });
    await prisma.inventoryBatch.deleteMany({ where: { productId } });
    await prisma.product.deleteMany({ where: { id: productId } });
  }
  if (input.customerId) await prisma.customer.deleteMany({ where: { id: input.customerId } });
  if (input.brandId) await prisma.brand.deleteMany({ where: { id: input.brandId } });
  if (input.unitId) await prisma.unit.deleteMany({ where: { id: input.unitId } });
}

export { prisma };

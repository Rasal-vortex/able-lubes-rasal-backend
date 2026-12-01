import {
  createPurchase as postPurchase,
  cancelPurchase as reversePurchase,
  previewPurchaseCancellation as previewPurchaseCancel,
  reconcileLegacySupplierCredit as reconcileLegacyCredit,
  listLegacySupplierCredits as listLegacyCreditRows,
  settleSupplierRefund as settlePurchaseRefund,
} from "../transactions/transaction.service.js";
import { purchaseSerializer } from "./purchase.serializer.js";
export const createPurchase = async (data: any, userId?: string) =>
  purchaseSerializer(await postPurchase(data, userId));
export const cancelPurchase = async (id: string, input: any, userId: string) =>
  purchaseSerializer(await reversePurchase(id, input, userId));
export const previewPurchaseCancellation = (id: string, input: any) => previewPurchaseCancel(id, input);
export const reconcileLegacySupplierCredit = (id: string, input: any, userId: string) => reconcileLegacyCredit(id, input, userId);
export const listLegacySupplierCredits = (supplierId: string) => listLegacyCreditRows(supplierId);
export const settleSupplierRefund = (id: string, input: any, userId: string) =>
  settlePurchaseRefund(id, input, userId);

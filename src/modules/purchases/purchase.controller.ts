import type { Request, Response } from "express";
import * as service from "./purchase.service.js";
export const create = async (req: Request, res: Response) =>
  res
    .status(201)
    .json({ success: true, data: await service.createPurchase(req.body, req.user!.id) });
export const cancel = async (req: Request, res: Response) =>
  res.json({
    success: true,
    data: await service.cancelPurchase(req.params.id as string, req.body, req.user!.id),
  });
export const previewCancel = async (req: Request, res: Response) =>
  res.json({ success: true, data: await service.previewPurchaseCancellation(req.params.id as string, req.body) });
export const settleRefund = async (req: Request, res: Response) =>
  res.json({
    success: true,
    data: await service.settleSupplierRefund(req.params.id as string, req.body, req.user!.id),
  });
export const reconcileLegacySupplierCredit = async (req: Request, res: Response) =>
  res.json({ success: true, data: await service.reconcileLegacySupplierCredit(req.params.id as string, req.body, req.user!.id) });
export const listLegacySupplierCredits = async (req: Request, res: Response) =>
  res.json({ success: true, data: await service.listLegacySupplierCredits(req.params.id as string) });

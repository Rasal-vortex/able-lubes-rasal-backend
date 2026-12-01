import { z } from "zod";
const reportDate = z.string().refine((value) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return z.iso.date().safeParse(value).success;
  return Number.isFinite(new Date(value).getTime());
}, "Expected a valid date or timestamp");
export const dateRangeSchema = z
  .object({ from: reportDate, to: reportDate })
  .refine((x) => new Date(x.from) <= new Date(x.to), "from must be on or before to");

export const dailySalesQuerySchema = z.object({ date: z.iso.date() });
export const supplierLedgerParamsSchema = z.object({ id: z.uuid() });

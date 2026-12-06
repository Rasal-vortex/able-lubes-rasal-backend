import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  DATABASE_URL: z.string().min(1),
  JWT_SECRET: z.string().min(32),
  JWT_EXPIRES_IN: z.string().default("15m"),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().max(90).default(30),
  CORS_ORIGIN: z.string().default("http://localhost:3000"),
  BUSINESS_TIME_ZONE: z.string().default("Asia/Kolkata"),
  DEFAULT_BRANCH_CODE: z.string().trim().min(1).default("MJR"),
  ADMIN_NAME: z.string().default("Able Lubes Admin"),
  ADMIN_EMAIL: z.string().email().default("admin@example.com"),
  ADMIN_PASSWORD: z.string().min(12).optional(),
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error(
    "Invalid environment configuration:",
    parsed.error.flatten().fieldErrors,
  );
  process.exit(1);
}
export const env = parsed.data;

export const CREDIT_BILL_CANCELLATION_WINDOW_HOURS = 24;
export const CREDIT_BILL_CANCELLATION_TRANSACTION_TIMEOUT_MS = 15000;
export const PURCHASE_CANCELLATION_PREVIEW_TRANSACTION_TIMEOUT_MS = 15000;
export const PRODUCT_CREATION_TRANSACTION_TIMEOUT_MS = 15000;

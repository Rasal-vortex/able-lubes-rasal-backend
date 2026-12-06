import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";

const TEST_ENV_PATH = resolve(process.cwd(), ".env.test");
const REQUIRED_TEST_ENV = [
  "DATABASE_URL", "NODE_ENV", "JWT_SECRET", "PORT", "JWT_EXPIRES_IN",
  "REFRESH_TOKEN_TTL_DAYS", "CORS_ORIGIN", "BUSINESS_TIME_ZONE", "DEFAULT_BRANCH_CODE",
  "ADMIN_NAME", "ADMIN_EMAIL", "ADMIN_PASSWORD",
] as const;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function isPlaceholder(value: string) {
  return /replace|placeholder|your[_ -]|change[_ -]me/i.test(value);
}

export function loadAndValidateTestEnvironment(options: { requireAdmin?: boolean } = {}) {
  let fileValues: Record<string, string>;
  try {
    fileValues = parse(readFileSync(TEST_ENV_PATH));
  } catch {
    throw new Error("Local test setup is missing .env.test. Create it from the provided template first.");
  }

  for (const key of REQUIRED_TEST_ENV) {
    if (!fileValues[key]?.trim()) {
      throw new Error(`Local test setup requires ${key} in .env.test.`);
    }
  }
  if (fileValues.NODE_ENV !== "test") {
    throw new Error("Local test setup requires NODE_ENV=test in .env.test.");
  }
  if (fileValues.DEFAULT_BRANCH_CODE !== "MJR") {
    throw new Error("Local integration tests are restricted to the configured Manjeri branch (DEFAULT_BRANCH_CODE=MJR).");
  }
  if (fileValues.JWT_SECRET.length < 32 || isPlaceholder(fileValues.JWT_SECRET)) {
    throw new Error("JWT_SECRET in .env.test must be a generated, non-placeholder secret of at least 32 characters.");
  }
  if (!/^\S+@\S+\.\S+$/.test(fileValues.ADMIN_EMAIL)) {
    throw new Error("ADMIN_EMAIL in .env.test must be a valid test email address.");
  }
  if (fileValues.ADMIN_PASSWORD.length < 12) {
    throw new Error("ADMIN_PASSWORD in .env.test must be at least 12 characters.");
  }

  if (options.requireAdmin) {
    for (const key of ["ADMIN_EMAIL", "ADMIN_PASSWORD"] as const) {
      const value = fileValues[key]?.trim();
      if (!value || isPlaceholder(value)) {
        throw new Error(`Set a local test ${key} in .env.test before seeding or running integration tests.`);
      }
    }
  }

  // .env.test is authoritative, even when the shell inherited a production DATABASE_URL.
  for (const key of Object.keys(process.env)) {
    if (/^PG[A-Z0-9_]*$/i.test(key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, fileValues);
  validateEffectiveTestDatabaseUrl(process.env.DATABASE_URL);
  return process.env;
}

export function validateEffectiveTestDatabaseUrl(connectionString = process.env.DATABASE_URL) {
  if (process.env.NODE_ENV !== "test") {
    throw new Error("Refusing database access because NODE_ENV is not test.");
  }
  if (!connectionString) throw new Error("DATABASE_URL is missing from the effective test environment.");

  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("The effective test DATABASE_URL is not a valid PostgreSQL URL.");
  }

  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  const schema = url.searchParams.get("schema");
  const unsafeOverrides = url.searchParams.size !== 1;
  const credentialsContainPlaceholder = isPlaceholder(decodeURIComponent(url.username)) ||
    isPlaceholder(decodeURIComponent(url.password));

  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !LOCAL_HOSTS.has(url.hostname.toLowerCase()) ||
    url.port !== "5432" ||
    database !== "able_lubes_test" ||
    schema !== "public" ||
    !url.username ||
    !url.password ||
    unsafeOverrides ||
    credentialsContainPlaceholder
  ) {
    throw new Error(
      "Refusing database access. Test commands are restricted to localhost:5432/able_lubes_test?schema=public; check .env.test.",
    );
  }
}

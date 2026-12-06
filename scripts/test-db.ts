import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { loadAndValidateTestEnvironment } from "./test-db-safety.js";

const args = process.argv.slice(2);
const action = args.shift();
const commands: Record<string, string[]> = {
  status: ["migrate", "status"],
  deploy: ["migrate", "deploy"],
  seed: ["db", "seed"],
};

try {
  const requiresAdmin = action === "seed" || action === "integration";
  const env = loadAndValidateTestEnvironment({ requireAdmin: requiresAdmin });

  let childArgs: string[];
  if (action === "integration") {
    childArgs = [
      resolve("node_modules/vitest/vitest.mjs"),
      "run",
      "--config",
      "vitest.integration.config.ts",
      ...args,
    ];
  } else if (action && commands[action]) {
    childArgs = [resolve("node_modules/prisma/build/index.js"), ...commands[action]];
  } else {
    throw new Error("Choose a guarded action: status, deploy, seed, or integration.");
  }

  const child = spawn(process.execPath, childArgs, { stdio: "inherit", env });
  child.on("error", (error) => {
    console.error("Could not start the guarded test command:", error.message);
    process.exitCode = 1;
  });
  child.on("exit", (code, signal) => {
    process.exitCode = code ?? (signal ? 1 : 0);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : "Local test database preflight failed.");
  process.exitCode = 1;
}

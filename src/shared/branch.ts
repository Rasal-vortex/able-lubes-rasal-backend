import { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { env } from "../config/env.js";
import { prisma } from "../config/prisma.js";
import { ApiError } from "./errors.js";

type BranchDatabase = PrismaClient | Prisma.TransactionClient;
export type OperatingBranch = { id: string; code: string };

export async function resolveDefaultBranch(db: BranchDatabase = prisma): Promise<OperatingBranch> {
  const branches = await db.branch.findMany({
    select: { id: true, code: true },
    take: 2,
  });

  if (branches.length > 1) {
    throw new ApiError(503, "More than one branch is configured. Multi-branch operation is not enabled.");
  }

  const branch = branches.find((candidate) => candidate.code === env.DEFAULT_BRANCH_CODE);
  if (!branch) {
    throw new ApiError(503, `Configured branch ${env.DEFAULT_BRANCH_CODE} could not be resolved.`);
  }

  return branch;
}

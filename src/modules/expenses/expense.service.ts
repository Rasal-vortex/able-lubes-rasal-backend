import { ApiError } from "../../shared/errors.js";
import { pageMeta } from "../../shared/pagination.js";
import { expenseModel } from "./expense.model.js";
import { expenseSerializer } from "./expense.serializer.js";
import { prisma } from "../../config/prisma.js";
import { resolveDefaultBranch } from "../../shared/branch.js";
export async function listExpenses(q: any) {
  const where: any = {
    ...(q.search
      ? {
          OR: [
            { description: { contains: q.search, mode: "insensitive" } },
            { category: { contains: q.search, mode: "insensitive" } },
          ],
        }
      : {}),
    ...(q.from || q.to
      ? {
          expenseDate: {
            ...(q.from ? { gte: q.from } : {}),
            ...(q.to ? { lte: q.to } : {}),
          },
        }
      : {}),
  };
  const [data, total] = await Promise.all([
    expenseModel.list(where, (q.page - 1) * q.limit, q.limit),
    expenseModel.count(where),
  ]);
  return {
    data: data.map(expenseSerializer),
    meta: pageMeta(q.page, q.limit, total),
  };
}
export async function createExpense(data: any) {
  return prisma.$transaction(async (tx) => {
    const branch = await resolveDefaultBranch(tx);
    const { branchId: _ignoredBranchId, ...expenseData } = data;
    const created = await tx.expense.create({
      data: {
        ...expenseData,
        branchId: branch.id,
        description: typeof data.description === "string" ? data.description.trim() : "",
        expenseDate: data.expenseDate ?? new Date(),
      },
    });
    return expenseSerializer(created);
  });
}
export async function updateExpense(id: string, data: any) {
  return prisma.$transaction(async (tx) => {
    const branch = await resolveDefaultBranch(tx);
    const existing = await tx.expense.findUnique({ where: { id } });
    if (!existing) throw new ApiError(404, "Expense not found");
    if (existing.branchId !== branch.id) throw new ApiError(409, "This expense does not belong to the configured branch");
    const { branchId: _ignoredBranchId, ...expenseData } = data;
    return expenseSerializer(await tx.expense.update({ where: { id }, data: expenseData }));
  });
}

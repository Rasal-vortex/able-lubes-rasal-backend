import { prisma } from "../../config/prisma.js";
import { ApiError } from "../../shared/errors.js";
import { pageMeta } from "../../shared/pagination.js";
import { Prisma } from "../../../generated/prisma/client.js";

const model = (kind: "brand" | "unit") => (prisma as any)[kind];
const normalizeUnitName = (name: string) => name.trim().toLowerCase();
export async function list(kind: "brand" | "unit", q: any) {
  const where = {
    ...(q.active === undefined ? {} : { active: q.active }),
    ...(q.search ? { name: { contains: q.search, mode: "insensitive" } } : {}),
  };
  const [data, total] = await Promise.all([
    model(kind).findMany({
      where,
      skip: (q.page - 1) * q.limit,
      take: q.limit,
      orderBy: { name: "asc" },
    }),
    model(kind).count({ where }),
  ]);
  return { data, meta: pageMeta(q.page, q.limit, total) };
}
export async function get(kind: "brand" | "unit", id: string) {
  const row = await model(kind).findUnique({ where: { id } });
  if (!row)
    throw new ApiError(404, `${kind === "brand" ? "Brand" : "Unit"} not found`);
  return row;
}
export async function create(kind: "brand" | "unit", data: any) {
  if (kind === "unit") {
    const measurementType = data.measurementType ?? "QUANTITY";
    const existing = await prisma.unit.findMany({
      select: { id: true, name: true },
    });
    const duplicate = existing.find(
      (row) => normalizeUnitName(row.name) === normalizeUnitName(data.name),
    );
    if (duplicate)
      throw new ApiError(409, "A unit with this name already exists");
    try {
      return await prisma.unit.create({
        data: {
          ...data,
          name: data.name.trim(),
          measurementType,
          allowsDecimals:
            data.allowsDecimals ?? measurementType !== "QUANTITY",
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      )
        throw new ApiError(409, "A unit with this name already exists");
      throw error;
    }
  }
  return model(kind).create({ data });
}
export async function update(kind: "brand" | "unit", id: string, data: any) {
  if (kind === "unit") {
    const currentUnit = await get("unit", id);
    const normalizedInput = {
      ...data,
      ...(data.name ? { name: data.name.trim() } : {}),
    };
    const changesMeasurementType =
      normalizedInput.measurementType !== undefined &&
      normalizedInput.measurementType !== currentUnit.measurementType;

    // Display-name and legacy quantity-setting edits do not need the history guard.
    if (!changesMeasurementType) {
      if (normalizedInput.name) {
        const existing = await prisma.unit.findMany({
          select: { id: true, name: true },
        });
        const duplicate = existing.find(
          (row) =>
            row.id !== id &&
            normalizeUnitName(row.name) ===
              normalizeUnitName(normalizedInput.name),
        );
        if (duplicate)
          throw new ApiError(409, "A unit with this name already exists");
      }
      try {
        return await prisma.unit.update({ where: { id }, data: normalizedInput });
      } catch (error) {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === "P2002"
        )
          throw new ApiError(409, "A unit with this name already exists");
        throw error;
      }
    }

    try {
      return await prisma.$transaction(
        async (tx) => {
          const current = await tx.unit.findUnique({ where: { id } });
          if (!current) throw new ApiError(404, "Unit not found");

          const normalized = normalizedInput;
          if (normalized.name) {
            const existing = await tx.unit.findMany({
              select: { id: true, name: true },
            });
            const duplicate = existing.find(
              (row) =>
                row.id !== id &&
                normalizeUnitName(row.name) ===
                  normalizeUnitName(normalized.name),
            );
            if (duplicate)
              throw new ApiError(409, "A unit with this name already exists");
          }

          const measurementChanged =
            normalized.measurementType !== undefined &&
            normalized.measurementType !== current.measurementType;
          if (measurementChanged) {
            const hasInventoryOrHistory = await tx.product.findFirst({
              where: {
                unitId: id,
                OR: [
                  { currentStock: { gt: 0 } },
                  { inventoryBatches: { some: {} } },
                  { purchaseItems: { some: {} } },
                  { saleItems: { some: {} } },
                  { stockMovements: { some: {} } },
                ],
              },
              select: { id: true },
            });
            if (hasInventoryOrHistory) {
              throw new ApiError(
                409,
                "This unit's measurement type cannot be changed because products using it have inventory or transaction history.",
              );
            }

            normalized.allowsDecimals =
              normalized.measurementType !== "QUANTITY";
          }

          return tx.unit.update({ where: { id }, data: normalized });
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      )
        throw new ApiError(409, "A unit with this name already exists");
      throw error;
    }
  }
  await get(kind, id);
  return model(kind).update({ where: { id }, data });
}

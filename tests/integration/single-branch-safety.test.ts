import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { apiRequest, loginAsTestAdmin, prisma, startTestApi } from "./helpers.js";

describe("single-branch safety enforcement", () => {
  let baseUrl = "";
  let token = "";
  let closeApi: (() => Promise<void>) | undefined;
  let cleanupSession: (() => Promise<void>) | undefined;
  let additionalBranchId = "";

  beforeAll(async () => {
    const api = await startTestApi(); baseUrl = api.baseUrl; closeApi = api.close;
    const admin = await loginAsTestAdmin(baseUrl); token = admin.token; cleanupSession = admin.cleanup;
  });

  afterAll(async () => {
    if (additionalBranchId) await prisma.branch.deleteMany({ where: { id: additionalBranchId } });
    await cleanupSession?.(); await closeApi?.(); await prisma.$disconnect();
  });

  it("blocks API writes while another branch exists, then resumes when test data is removed", async () => {
    const configured = await prisma.branch.findMany({ select: { id: true, code: true } });
    expect(configured).toHaveLength(1);
    expect(configured[0].code).toBe("MJR");
    const branch = await prisma.branch.create({ data: { name: `Integration branch ${randomUUID()}`, code: `T${randomUUID().replaceAll("-", "").slice(0, 9)}` } });
    additionalBranchId = branch.id;
    const attemptedName = `Blocked cross-branch product ${randomUUID()}`;

    try {
      const blocked = await apiRequest<any>(baseUrl, "/products", { method: "POST", token, body: {
        name: attemptedName,
        branchId: branch.id,
      } });
      expect(blocked.response.status).toBe(503);
      expect(blocked.body.message).toContain("Multi-branch operation is not enabled");
      expect(await prisma.product.count({ where: { name: attemptedName } })).toBe(0);
    } finally {
      await prisma.branch.delete({ where: { id: branch.id } });
      additionalBranchId = "";
    }

    const resumed = await apiRequest<any>(baseUrl, "/products", { token });
    expect(resumed.response.status).toBe(200);
  });
});

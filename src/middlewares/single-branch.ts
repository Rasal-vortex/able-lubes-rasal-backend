import type { NextFunction, Request, Response } from "express";
import { resolveDefaultBranch } from "../shared/branch.js";

export function requireSingleBranch(_req: Request, _res: Response, next: NextFunction) {
  void resolveDefaultBranch().then(() => next()).catch(next);
}

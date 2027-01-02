import { Router, type IRouter } from "express";
import { HealthCheckResponse } from "@workspace/api-zod";
import { getDailyScanProgress } from "../lib/api-quota";
import { morningState } from "../lib/scan-watch";

const router: IRouter = Router();

router.get("/healthz", (_req, res) => {
  const data = HealthCheckResponse.parse({ status: "ok" });
  res.json(data);
});

// 서버 밖(.github/workflows/morning-check.yml)에서 아침 검색과 결과 메일이 끝났는지 본다. 로그인 없이 열리므로
// 끝났는지만 알리고 건수나 공고는 내보내지 않는다.
router.get("/healthz/morning", async (_req, res) => {
  try {
    const { ok, state } = morningState(new Date(), await getDailyScanProgress());
    res.status(ok ? 200 : 503).json({ ok, state });
  } catch {
    res.status(503).json({ ok: false, state: "database" });
  }
});

export default router;

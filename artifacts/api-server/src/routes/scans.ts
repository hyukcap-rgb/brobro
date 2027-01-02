import { Router, type IRouter } from "express";
import { GetScanParams, ListScansQueryParams, TriggerScanBody } from "@workspace/api-zod";
import { deleteAllScanData, deleteFailedScanRuns, getScanRun, lateFoundMatches, listScanRuns } from "../lib/matches-store";
import {
  cancelScanRun,
  createPendingScanRun,
  executeScanRun,
  getRunningScanRun,
  ScanAlreadyRunningError,
} from "../lib/daily-scan";
import { logger } from "../lib/logger";
import { pendingSummary, recheckRunIds, viewOfRun } from "../lib/scan-run-view";

const router: IRouter = Router();

function serializeRun(run: Awaited<ReturnType<typeof listScanRuns>>["scans"][number], recheck = false) {
  return {
    ...run,
    ...viewOfRun(run, recheck),
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
  };
}

// 요구사항(2026-09-13 사용자 요청: "히스토리는 계속 누적으로 남겨두고 다만
// 10개까지 보여주고 페이지를 넘기는 방식으로 수정하자"): offset을 받아 서버
// 페이지네이션을 지원하고, 화면이 전체 페이지 수를 계산할 수 있도록 total도
// 함께 내려준다.
router.get("/scans", async (req, res) => {
  const params = ListScansQueryParams.safeParse(req.query);
  const limit = params.success ? params.data.limit : undefined;
  const offset = params.success ? params.data.offset : undefined;
  const { scans, total } = await listScanRuns(req.session.userId!, limit, offset);
  const ids = scans.map((run) => run.id);
  const [recheck, pending, late] = await Promise.all([recheckRunIds(ids), pendingSummary(req.session.userId!), lateFoundMatches(req.session.userId!, ids)]);
  const lateFound = new Map(late.map((row) => [row.runId, row.notices]));
  res.json({ scans: scans.map((run) => ({ ...serializeRun(run, recheck.has(run.id)), lateFound: lateFound.get(run.id) ?? 0 })), total, pending });
});

// 요구사항(2026-09-10 사용자 요청: "우선 지금 test로 되어있는 결과값들은 모두
// 삭제해줘"): 배포 확인용으로 수동 실행했던 스캔 기록 + 그로 인한 매칭 결과를
// 한 번에 정리하는 일회성 전체 삭제. 화면 버튼은 만들지 않고 관리자가 필요할
// 때 직접 호출한다.
router.delete("/scans", async (req, res) => {
  const result = await deleteAllScanData(req.session.userId!);
  res.json(result);
});

// 실행 기록 중 실패한 것만 지운다(화면의 "실패 기록 삭제" 버튼).
router.delete("/scans/failed", async (req, res) => {
  const result = await deleteFailedScanRuns(req.session.userId!);
  res.json(result);
});

router.get("/scans/:id", async (req, res) => {
  const params = GetScanParams.safeParse(req.params);
  if (!params.success) {
    res.status(404).json({ error: "실행 기록을 찾을 수 없습니다." });
    return;
  }
  const run = await getScanRun(req.session.userId!, params.data.id);
  if (!run) {
    res.status(404).json({ error: "실행 기록을 찾을 수 없습니다." });
    return;
  }
  res.json(serializeRun(run, (await recheckRunIds([run.id])).has(run.id)));
});

// 즉시 실행 요청은 실행 기록만 만들어 바로 202로 응답하고, 실제 스캔(첨부파일 다운로드/
// 파싱 포함, 수 분 소요 가능)은 백그라운드에서 진행한다. 진행 상황은 /scans 폴링으로 확인.
// 요구사항(기간 검색, 2026-09-09 사용자 요청: "이날짜로 검색은 검색 기간을
// 내가 설정하는거야"): body.startDate(YYYY-MM-DD)만 주면 그 하루만, startDate+
// endDate를 함께 주면 그 기간(포함) 전체를 정확히 재검색한다. 둘 다 생략하면
// 기존 자동 로직(전일 기준 + 미완료 구간 자동 보충)을 그대로 사용한다.
const MAX_MANUAL_RANGE_DAYS = 31;

function daysInclusive(startKey: string, endKey: string): number {
  const start = new Date(`${startKey}T00:00:00Z`);
  const end = new Date(`${endKey}T00:00:00Z`);
  return Math.round((end.getTime() - start.getTime()) / (24 * 60 * 60 * 1000)) + 1;
}

router.post("/scans/run", async (req, res) => {
  // 요구사항(2026-09-15 사용자 리포트: "9/1~2일로 날짜를 바꾸고 이 기간으로
  // 검색을 누르면 대상일이 9/14일로 나와"): 실제로 클라이언트가 무엇을
  // 보냈는지 원인 파악을 위해 요청 바디를 그대로 로그에 남긴다.
  logger.info({ body: req.body }, "POST /scans/run 요청 바디");
  const input = TriggerScanBody.safeParse(req.body ?? {});
  if (!input.success) {
    logger.warn({ body: req.body, issues: input.error.issues }, "POST /scans/run 바디 검증 실패");
    res.status(400).json({ error: "날짜 형식을 확인해 주세요 (YYYY-MM-DD)." });
    return;
  }
  const { startDate, endDate } = input.data;
  let explicitRange: { start: string; end: string } | undefined;
  if (startDate) {
    const rangeEnd = endDate || startDate;
    if (rangeEnd < startDate) {
      res.status(400).json({ error: "종료일이 시작일보다 빠를 수 없습니다." });
      return;
    }
    if (daysInclusive(startDate, rangeEnd) > MAX_MANUAL_RANGE_DAYS) {
      res.status(400).json({ error: `검색 기간은 최대 ${MAX_MANUAL_RANGE_DAYS}일까지 지정할 수 있습니다.` });
      return;
    }
    explicitRange = { start: startDate, end: rangeEnd };
  }
  try {
    const run = await createPendingScanRun("manual", req.session.userId!, explicitRange);
    // 요구사항(2026-09-11 사용자 재지적: "모든 검색의 기준은 낙찰일이란
    // 말이야 — 낙찰 된 건 >> 키워드가 있는 건, 이 순서대로 하란말이야"):
    // "지금 실행"과 "이 기간으로 검색" 모두 낙찰일(fnlSucsfDate) 기준으로
    // 대상 날짜를 정하고, 개찰일은 그 낙찰일을 찾기 위해 내부적으로 넓게
    // 훑는 조회 수단일 뿐이므로 더 이상 옵션을 분기하지 않는다(daily-scan.ts
    // executeScanRun 참고).
    void executeScanRun(run).catch((error) => {
      logger.error({ err: error, runId: run.id }, "Manual scan run failed");
    });
    res.status(202).json(serializeRun(run));
  } catch (error) {
    if (error instanceof ScanAlreadyRunningError) {
      // 요구사항(2026-09-11): 동시 실행을 API 호출 낭비 없이 막았다는 신호이지
      // 서버 오류가 아니므로 500이 아닌 409(Conflict)로 명확히 구분한다.
      // 요구사항(2026-10-18 사용자 리포트: "7/23~24로 설정하고 검색을 눌렀는데
      // 10/17 검색이 검색중으로 나와"): 어떤 검색 때문에 막혔는지 알 수 있도록
      // 진행 중인 실행의 대상일을 함께 알려준다(화면에서 "중지" 후 재시도 가능).
      const running = await getRunningScanRun(req.session.userId!).catch(() => null);
      const label = running ? formatDatesLabel(running.targetDates) : null;
      res.status(409).json({
        error: label
          ? `이미 다른 검색(대상일 ${label})이 진행 중입니다. 실행 기록에서 "중지"를 누른 뒤 다시 검색해 주세요.`
          : "이미 다른 검색이 진행 중입니다. 완료되거나 중지한 뒤 다시 시도해 주세요.",
        runningScanId: running?.id ?? null,
      });
      return;
    }
    logger.error({ err: error }, "Could not start manual scan");
    res.status(500).json({ error: error instanceof Error ? error.message : "스캔을 시작하지 못했습니다." });
  }
});

function formatDatesLabel(dates: string[]): string {
  if (dates.length === 0) return "-";
  const sorted = [...dates].sort();
  const fmt = (key: string) => {
    const [, m, d] = key.split("-").map(Number);
    return `${m}/${d}`;
  };
  return sorted.length === 1 ? fmt(sorted[0]) : `${fmt(sorted[0])}~${fmt(sorted[sorted.length - 1])}`;
}

// 요구사항(2026-10-18 사용자 요청: "지금 돌고있는 검색을 중지 시킬 수 있는 중지
// 버튼도 필요함"): 진행 중인 실행을 중지한다. 이미 끝난 실행이면 409.
router.post("/scans/:id/cancel", async (req, res) => {
  const params = GetScanParams.safeParse(req.params);
  if (!params.success) {
    res.status(404).json({ error: "실행 기록을 찾을 수 없습니다." });
    return;
  }
  const cancelled = await cancelScanRun(req.session.userId!, params.data.id);
  if (!cancelled) {
    res.status(409).json({ error: "이미 끝났거나 진행 중이 아닌 검색입니다." });
    return;
  }
  res.json(serializeRun(cancelled));
});

export default router;

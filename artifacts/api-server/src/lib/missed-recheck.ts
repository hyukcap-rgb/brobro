// 누락분 다시 검색(2026-12-30, 일회성).
//
// 2026-11-17에 수량 판정을 "표 머리행으로 읽기"로 바꾼 뒤, 표 양식·파일 형식에 따라 내역서의 부직포를 놓치고
// 있었다. 고친 코드로 그 기간(낙찰일 11/17~12/29)을 다시 확인한다. 전체를 다시 받으면 하루치에 30분 넘게
// 걸리므로, 놓쳤을 가능성이 있는 공고만 본다:
//   ① 내역서에서 키워드 글자가 나와 파일을 저장해 둔 공고(SCAN_ROOT/<공고번호>)
//   ② 예전에 못 읽던 형식(.xls·.cell·.xlsb·.zip, 이름만으로 내역서인지 모르는 엑셀)이 첨부된 공고
// 메일은 보내지 않고 결과 목록과 실행 기록("기간 지정")에만 남긴다. 주 단위로 나눠 돌고, 끝난 구간은 DB에
// 적어 두어 서버가 다시 떠도 이어서 하며, 한 번 끝나면 다시 돌지 않는다.
import path from "node:path";
import { readdir } from "node:fs/promises";
import { adminUsersTable, db, pool } from "@workspace/db";
import { callsToday } from "./api-quota";
import { collectAttachments } from "./bid-processing";
import { isSpreadsheetName, looksLikeBoqName, UNDECIDED_QUANTITY_TEXT } from "./boq-check";
import { createPendingScanRun, executeScanRun, ScanAlreadyRunningError } from "./daily-scan";
import { logger } from "./logger";
import { listAwardedMatchesForRun } from "./matches-store";
import { SCAN_ROOT } from "./scan-storage";
import { takeScanIssues } from "./scan-issues";

export const JOB_NAME = "missed-boq-2026-12-30-b";
export interface RecheckPeriod {
  start: string;
  end: string;
  /** 그날 낙찰 목록이 덜 와서 아예 안 본 공고가 있다. 놓쳤을 만한 공고만이 아니라 전부 본다. */
  full?: boolean;
  /** 상세나 첨부 목록을 못 받아 어느 구간에서도 못 본 공고만 본다. 하루 호출 한도가 풀리는 자정 뒤에 돈다. */
  onlyMissingLookup?: boolean;
  notBefore?: string;
  /** 이 계정만(없으면 모두). */
  adminId?: number;
}
export const PERIODS: RecheckPeriod[] = [
  { start: "2026-12-23", end: "2026-12-29" },
  { start: "2026-12-16", end: "2026-12-22" },
  { start: "2026-12-09", end: "2026-12-15" },
  { start: "2026-12-02", end: "2026-12-08" },
  { start: "2026-11-25", end: "2026-12-01" },
  { start: "2026-11-17", end: "2026-11-24" },
  // 매일 검색 기록을 보니 소요량 판정을 넣은 11/4부터 이미 하루 6건에서 1~2건으로 줄어 있었다. 그때 검색분까지 넓힌다.
  { start: "2026-11-10", end: "2026-11-16" },
  { start: "2026-11-03", end: "2026-11-09" },
  // 10/30(금)은 두 계정 모두 낙찰 목록이 0건, 12/18(금)은 2번 계정이 평소의 1/4만 받았다.
  { start: "2026-10-30", end: "2026-10-31", full: true },
  { start: "2026-12-18", end: "2026-12-18", full: true, adminId: 2 },
  // 12/30 오후에 공공데이터 하루 호출 한도가 차서 상세를 못 받은 공고가 생겼다. 자정 뒤에 그 공고들만 다시 본다.
  { start: "2026-10-30", end: "2026-12-29", onlyMissingLookup: true, notBefore: "2026-12-31T00:05:00+09:00" },
];
export const stepKey = (period: RecheckPeriod, adminId: number) =>
  `${period.start}~${period.end}${period.full ? "(전체)" : period.onlyMissingLookup ? "(상세 못 받은 공고)" : ""}#${adminId}`;
/** 이 작업이 처음 돈 시각. 이 뒤에 이 작업이 만든 결과만 집계·정리한다. */
export const JOB_STARTED_AT = "2026-12-30T05:33:00Z";
/** 07시 자동 검색 몫(하루 10,000번 중 4,000번)을 남기고 멈춘다. */
const MAX_CALLS_PER_DAY = 6000;
const RETRY_WAIT_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 3;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** 매일 07시 자동 검색과 겹치면 자동 검색이 건너뛰어지므로, 04~10시(KST)에는 새 구간을 시작하지 않는다. */
export function isDailyScanWindow(now: Date = new Date()): boolean {
  const kstHour = (now.getUTCHours() + 9) % 24;
  return kstHour >= 4 && kstHour < 10;
}

const FORMERLY_UNREAD_EXT = new Set([".xls", ".cell", ".xlsb", ".zip"]);
/** 예전 코드가 못 읽었거나 내역서로 못 알아봤을 첨부인가. */
export function wasLikelyUnread(attachmentName: string): boolean {
  const ext = path.extname(attachmentName).toLowerCase();
  if (FORMERLY_UNREAD_EXT.has(ext) || attachmentName.includes("..")) return true;
  return isSpreadsheetName(attachmentName) && !looksLikeBoqName(attachmentName);
}

export async function ensureOneOffTable(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS one_off_job_steps (
      job TEXT NOT NULL,
      step TEXT NOT NULL,
      result JSONB,
      finished_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (job, step)
    )
  `);
}

export async function finishedSteps(): Promise<Set<string>> {
  await ensureOneOffTable();
  const { rows } = await pool.query<{ step: string }>("SELECT step FROM one_off_job_steps WHERE job = $1", [JOB_NAME]);
  return new Set(rows.map((row) => row.step));
}

async function markFinished(step: string, result: unknown): Promise<void> {
  await pool.query(
    "INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT (job, step) DO NOTHING",
    [JOB_NAME, step, JSON.stringify(result)],
  );
}

/** 지금까지 새로 찾은 공고를 계정별로 로그에 남긴다(구간마다 재시작돼도 전체 수를 알 수 있게). */
async function logRecheckSummary(): Promise<void> {
  const { rows } = await pool.query<{ admin_user_id: number; notice: string; quantities: string }>(
    `SELECT m.admin_user_id, COALESCE(m.notice_name, m.notice_number) AS notice,
            string_agg(COALESCE(m.quantity_text, ''), ', ' ORDER BY m.id) AS quantities
       FROM awarded_matches m JOIN daily_scan_runs r ON r.id = m.scan_run_id
      WHERE m.created_at >= $1 AND r.trigger_type = 'range' AND m.matched_keyword <> '사용자지정'
        AND r.target_dates::text NOT LIKE '%2026-12-30%'
      GROUP BY m.admin_user_id, m.notice_number, m.notice_name ORDER BY min(m.id)`,
    [JOB_STARTED_AT],
  );
  for (const adminId of new Set(rows.map((row) => row.admin_user_id))) {
    const own = rows.filter((row) => row.admin_user_id === adminId);
    logger.info(
      { adminId, noticeCount: own.length, notices: own.slice(0, 80).map((row) => `${row.notice}: ${row.quantities}`) },
      "누락분 다시 검색: 지금까지 새로 찾은 공고",
    );
  }
}

/** 이 작업이 넣은 행을 공고마다 한 줄씩 근거와 함께 로그에 남긴다(부직포가 맞는지, 예전에 이미 나온 공고인지 확인용). */
async function logRecheckDetails(): Promise<void> {
  const { rows } = await pool.query(
    `SELECT m.admin_user_id AS "adminId", m.notice_number AS "noticeNumber", max(m.notice_name) AS "noticeName",
            json_agg(json_build_object('keyword', m.matched_keyword, 'quantity', m.quantity_text, 'file', m.attachment_file_name,
                     'text', left(m.surrounding_text, 420)) ORDER BY m.id) AS items,
            (SELECT json_agg(json_build_object('keyword', old.matched_keyword, 'quantity', old.quantity_text, 'at', old.created_at::date))
               FROM awarded_matches old
              WHERE old.admin_user_id = m.admin_user_id AND old.notice_number = m.notice_number AND old.created_at < $1) AS before
       FROM awarded_matches m JOIN daily_scan_runs r ON r.id = m.scan_run_id
      WHERE m.created_at >= $1 AND r.trigger_type = 'range' AND m.matched_keyword <> '사용자지정'
      GROUP BY m.admin_user_id, m.notice_number ORDER BY min(m.id)`,
    [JOB_STARTED_AT],
  );
  for (const row of rows) logger.info(row, "누락분 다시 검색: 공고별 근거");
}

export async function runMissedRecheck(): Promise<void> {
  const finished = await finishedSteps();
  // 첫 구간을 고쳐 가며 도는 동안 이 작업이 잘못 넣은 행(1,000㎡ 이하인데 단위를 못 알아본 135㎡, 산출서·1차분의
  // 빈 수량)을 한 번만 지운다. 이 작업이 시작된 뒤 만든 행으로 한정하므로 예전 결과는 건드리지 않는다.
  if (!finished.has("cleanup-2")) {
    const removed = await pool.query(
      `DELETE FROM awarded_matches WHERE created_at >= $1
         AND (quantity_text IN ($2, '135 보양면적㎡') OR (notice_name LIKE '회성 꽃리단센터%' AND quantity_text = '10 ㎡'))`,
      [JOB_STARTED_AT, UNDECIDED_QUANTITY_TEXT],
    );
    await markFinished("cleanup-2", { removed: removed.rowCount });
    logger.info({ removed: removed.rowCount }, "누락분 다시 검색: 이 작업이 잘못 넣은 행 정리");
  }
  // 앞선 판이 넣은 "수량 확인 필요" 행과 함께 들어갔다가 홀로 남은 61㎡ 행(총 61㎡라 사용자 규칙으로 빠질 공고).
  if (!finished.has("cleanup-3")) {
    const removed = await pool.query(
      "DELETE FROM awarded_matches WHERE created_at >= $1 AND notice_number = 'R26BK01908760-000' AND quantity_text = '61 ㎡'",
      [JOB_STARTED_AT],
    );
    await markFinished("cleanup-3", { removed: removed.rowCount });
    logger.info({ removed: removed.rowCount }, "누락분 다시 검색: 이 작업이 잘못 넣은 행 정리");
  }
  await logRecheckSummary();
  await logRecheckDetails();
  const admins = await db.select({ id: adminUsersTable.id }).from(adminUsersTable).orderBy(adminUsersTable.id);
  const steps = PERIODS.flatMap((period) =>
    admins
      .filter((admin) => period.adminId === undefined || period.adminId === admin.id)
      .map((admin) => ({ period, adminId: admin.id, key: stepKey(period, admin.id) })),
  )
    .filter((step) => !finished.has(step.key));
  if (steps.length === 0) return;

  const savedNotices = new Set(await readdir(SCAN_ROOT).catch(() => [] as string[]));
  // 낙찰 목록은 구간·계정이 겹쳐 쓰므로 한 번만 받는다(공공데이터 호출량 절약).
  const awardCache = new Map<string, Record<string, unknown>[]>();
  logger.info({ steps: steps.length, savedNotices: savedNotices.size }, "누락분 다시 검색 시작");
  let added = 0;
  for (const step of steps) {
    while (step.period.notBefore && Date.now() < Date.parse(step.period.notBefore)) await sleep(RETRY_WAIT_MS / 2);
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      while (isDailyScanWindow()) await sleep(RETRY_WAIT_MS);
      let run;
      try {
        run = await createPendingScanRun("manual", step.adminId, step.period);
      } catch (error) {
        if (!(error instanceof ScanAlreadyRunningError)) throw error;
        // 사람이 돌린 검색이 먼저다. 끝날 때까지 기다린다(시도 횟수에 넣지 않음).
        await sleep(RETRY_WAIT_MS);
        attempt -= 1;
        continue;
      }
      const lookupFailed = new Set<string>();
      const done = await executeScanRun(run, {
        recheck: {
          awardCache,
          onlyMissingLookup: step.period.onlyMissingLookup,
          mayCallApi: async () => (await callsToday()) < MAX_CALLS_PER_DAY,
          onLookupFailed: (noticeNumber) => lookupFailed.add(noticeNumber),
          shouldCheck: (noticeNumber, detail) =>
            step.period.full === true ||
            step.period.onlyMissingLookup === true ||
            savedNotices.has(noticeNumber) || collectAttachments(detail).some((attachment) => wasLikelyUnread(attachment.name)),
        },
      });
      const issues = takeScanIssues(run.id);
      const inserted = await listAwardedMatchesForRun(run.id);
      const notices = [
        ...new Map(inserted.map((m) => [m.noticeNumber, `${m.noticeName ?? m.noticeNumber}: ${inserted.filter((x) => x.noticeNumber === m.noticeNumber).map((x) => x.quantityText).join(", ")}`])).values(),
      ];
      const result = {
        runId: run.id,
        status: done.status,
        matchesFound: done.matchesFound,
        lookupFailed: lookupFailed.size,
        noticeCount: notices.length,
        notices: notices.slice(0, 60),
        unread: issues.filter((issue) => issue.kind === "unread").length,
        small: issues.filter((issue) => issue.kind === "small").length,
        excluded: issues.filter((issue) => issue.kind === "excluded").length,
        suspect: issues.filter((issue) => issue.kind === "suspect").map((issue) => `${issue.noticeNumber} ${issue.fileName}: ${issue.reason}`).slice(0, 30),
        outside: issues.filter((issue) => issue.kind === "outside").length,
      };
      logger.info({ step: step.key, attempt, ...result }, "누락분 다시 검색: 구간 끝");
      if (done.status === "cancelled") {
        // 화면에서 중지한 것은 "하지 말라"는 뜻이다. 남은 구간까지 끝난 것으로 적어 다시 시작하지 않는다.
        for (const rest of steps) await markFinished(rest.key, { status: "cancelled" });
        logger.info("누락분 다시 검색: 사용자가 중지해 남은 구간도 하지 않음");
        return;
      }
      if (done.status === "completed" && step.period.onlyMissingLookup && lookupFailed.size > 0) {
        // 아직도 못 받은 공고가 있으면 끝났다고 적지 않는다(모음 메일에 빠진 것으로 나온다).
        added += done.matchesFound;
        if (attempt < MAX_ATTEMPTS) await sleep(RETRY_WAIT_MS);
        continue;
      }
      if (done.status === "completed") {
        added += done.matchesFound;
        await markFinished(step.key, result);
        break;
      }
      if (attempt < MAX_ATTEMPTS) await sleep(RETRY_WAIT_MS);
    }
  }
  logger.info({ added }, "누락분 다시 검색 완료");
  await logRecheckSummary();
  await logRecheckDetails();
}

/** 서버가 요청을 받기 시작한 뒤 뒤에서 돈다. 실패해도 서버와 매일 검색에는 영향이 없다. */
export function startMissedRecheck(): void {
  setTimeout(() => {
    runMissedRecheck().catch((error) => logger.error({ err: error }, "누락분 다시 검색 실패"));
  }, 60_000).unref();
}

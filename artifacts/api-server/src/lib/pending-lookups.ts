// 못 본 공고를 스스로 다시 본다(2026-12-31). 보관함은 pending-store.ts.
//
// 하루 호출 한도는 매일 07시 자동 검색이 먼저 쓴다. 자동 검색이 끝나기 전(00:05~05:30)에는 그 몫을 남기고, 끝난 뒤에는
// 남은 만큼 쓴다. 다 쓰면 다음 날 이어서 한다. 자동 검색이나 사용자가 돌린 검색이 시작되면 바로 비켜 준다.
import { adminUsersTable, db, pool } from "@workspace/db";
import { backlogAllowance, getApiQuotaStatus } from "./api-quota";
import { networkPausedUntil } from "./bid-processing";
import { UNDECIDED_QUANTITY_TEXT } from "./boq-check";
import {
  awardNoticeNumber,
  buildDateRange,
  createPendingScanRun,
  executeScanRun,
  fetchAwardsForDate,
  resolveWorkSources,
  ScanAlreadyRunningError,
  selectCandidates,
  type WorkSource,
} from "./daily-scan";
import { logSettlement, reconcileRecentAwards } from "./award-reconcile";
import { splitAutoScan } from "./auto-scan";
import { BELOW_MIN_BUDGET } from "./daily-scan";
import { redecideUnnamedSheets, recordOutcome, requeueNoAttachment } from "./notice-outcomes";
import { kstToday, shiftKstDate } from "./kr-holidays";
import { logger } from "./logger";
import { lookupUrls } from "./notice-bulk";
import {
  addPendingNotices,
  countUnresolved,
  endPendingRun,
  ensureOneOffTable,
  ensurePendingTables,
  isStopping,
  nextPendingBatch,
  pendingCounts,
  registerPendingRun,
  resolvePending,
  savePending,
  type PendingBatch,
} from "./pending-store";
import { getAppSettings } from "./settings";

const TICK_MS = 5 * 60 * 1000;
const BATCH = 300;
const SOURCES: WorkSource[] = ["공사", "용역", "물품"];

/** 지금 다시 보기를 해도 되는 시각인가. 05:30부터 자동 검색이 끝날 때까지는 쉰다(끝났다는 표시가 없으면 11시부터). */
export function isBacklogTime(now: Date, dailyScanDone: boolean, dailyScanRunning: boolean): boolean {
  if (dailyScanRunning) return false;
  const kst = new Date(now.getTime() + 9 * 3600_000);
  const minutes = kst.getUTCHours() * 60 + kst.getUTCMinutes();
  if (minutes >= 23 * 60 + 50 || minutes < 5) return false;
  if (minutes < 5 * 60 + 30) return true;
  return minutes >= 7 * 60 && (dailyScanDone || minutes >= 11 * 60);
}

const dateOf = (key: string) => buildDateRange(key, key)[0]!;

/** 낙찰 목록을 못 받은 날: 목록을 다시 받아 그날 건을 모두 남긴다. */
async function refetchAwards(batch: PendingBatch): Promise<void> {
  const settings = await getAppSettings(batch.adminUserId);
  for (const row of batch.rows) {
    if (networkPausedUntil()) return;
    const { openDate, targetDates } = row.award as { openDate: string; targetDates: string[] };
    try {
      const source = row.source as WorkSource;
      const items = await fetchAwardsForDate(dateOf(openDate), source);
      if (items.length === 0) throw new Error("평일인데 낙찰 목록이 0건");
      const targets = new Set(targetDates);
      const added = await queueCandidates(batch.adminUserId, source, selectCandidates(items, (key) => targets.has(key), settings).candidates, () => batch.origin, "낙찰 목록을 나중에 받음");
      await resolvePending(batch.adminUserId, row.key);
      logger.info({ adminUserId: batch.adminUserId, key: row.key, awards: items.length, added }, "못 본 공고: 낙찰 목록을 다시 받음");
    } catch (error) {
      logger.warn({ err: error, key: row.key }, "못 본 공고: 낙찰 목록 다시 받기 실패");
      await savePending({ adminUserId: batch.adminUserId, ...row, origin: batch.origin, error });
    }
  }
}

async function queueCandidates(
  adminUserId: number,
  source: WorkSource,
  awards: Record<string, unknown>[],
  originOf: (awardDate: string) => "daily" | "backlog",
  reason: string,
): Promise<number> {
  const rows = awards.flatMap((award) => {
    const key = awardNoticeNumber(award);
    return key ? [{ key, award, awardDate: String(award.fnlSucsfDate ?? "").trim().slice(0, 10) }] : [];
  });
  let added = 0;
  for (const origin of ["daily", "backlog"] as const) {
    added += await addPendingNotices(adminUserId, source, origin, rows.filter((row) => originOf(row.awardDate) === origin), reason);
  }
  return added;
}

/**
 * 한 묶음을 돈 뒤 바로 다음 묶음으로 갈 것인가. busy면 5분 뒤에 다시 깨어난다. 다른 검색에 자리를 내줬거나(그 검색이 먼저
 * 시작돼야 한다), 연결이 끊겼거나, 하나도 끝까지 못 봤으면 쉰다. 본 건수(candidatesChecked)에는 못 본 공고도 들어 있어
 * 그것으로 정하면 연결이 끊긴 동안 남은 공고를 모두 헛시도한다.
 */
export function afterBatch(run: { status: string; yielded: boolean; paused: boolean; resolved: number }): "done" | "busy" | "cancelled" {
  if (run.status === "cancelled") return "cancelled";
  return run.status === "completed" && !run.yielded && !run.paused && run.resolved > 0 ? "done" : "busy";
}

async function recheckNotices(batch: PendingBatch, mayCall: (url: string) => boolean): Promise<"done" | "busy" | "cancelled"> {
  // 남겨 둔 뒤에 설정(업무구분, 최소 공사 규모)이 바뀌어 이제 대상이 아닌 공고는 지운다.
  const settings = await getAppSettings(batch.adminUserId);
  const sources = resolveWorkSources(settings.workCategories);
  const rows: typeof batch.rows = [];
  for (const row of batch.rows) {
    const wanted = sources.includes(row.source as WorkSource) && selectCandidates([row.award], () => true, settings).candidates.length > 0;
    if (wanted) rows.push(row);
    else if (sources.includes(row.source as WorkSource)) {
      await recordOutcome({ adminUserId: batch.adminUserId, key: row.key, source: row.source, awardDate: row.awardDate, outcome: "excluded", reason: BELOW_MIN_BUDGET, award: row.award, detail: null, runId: null });
    } else await resolvePending(batch.adminUserId, row.key);
  }
  if (rows.length === 0) return "done";
  const dates = rows.map((row) => row.awardDate).sort();
  let run;
  try {
    run = await createPendingScanRun("manual", batch.adminUserId, { start: dates[0]!, end: dates[dates.length - 1]! }, { pendingWorker: true });
  } catch (error) {
    if (error instanceof ScanAlreadyRunningError) return "busy";
    throw error;
  }
  try {
    await registerPendingRun(run.id, batch.adminUserId, batch.origin);
    const awards: Partial<Record<WorkSource, Record<string, unknown>[]>> = {};
    for (const row of rows) (awards[row.source as WorkSource] ??= []).push(row.award);
    // 다시 볼 시각이 지나거나(05:30, 23:50) 나라장터 연결이 끊기면 하던 공고까지만 보고 멈춘다.
    const done = await executeScanRun(run, {
      pending: { origin: batch.origin, awards, mayCall, shouldStop: () => isStopping(run.id) || networkPausedUntil() > 0 || !isBacklogTime(new Date(), true, false) },
    });
    const left = await pendingCounts();
    const resolved = rows.length - (await countUnresolved(batch.adminUserId, rows.map((row) => row.key)));
    const paused = networkPausedUntil();
    logger.info(
      { runId: run.id, adminUserId: batch.adminUserId, origin: batch.origin, dates: [dates[0], dates[dates.length - 1]], asked: rows.length, status: done.status, checked: done.candidatesChecked, resolved, matchesFound: done.matchesFound, left, ...(paused ? { pausedUntil: new Date(paused).toISOString() } : {}) },
      "못 본 공고: 한 묶음 끝",
    );
    return afterBatch({ status: done.status, yielded: isStopping(run.id), paused: paused > 0, resolved });
  } finally {
    endPendingRun(run.id);
  }
}

let upkeepDay = "";
/** 하루 한 번, 아침 검색이 끝난 뒤: 결론이 없는 공고와 첨부가 없던 공고를 다시 볼 목록에 넣는다. */
async function dailyUpkeep(dailyScanDone: boolean): Promise<void> {
  const today = kstToday().key;
  if (!dailyScanDone || upkeepDay === today) return;
  const admins = await db.select({ id: adminUsersTable.id, username: adminUsersTable.username }).from(adminUsersTable).orderBy(adminUsersTable.id);
  for (const admin of splitAutoScan(admins).on) {
    const settings = await getAppSettings(admin.id);
    await redecideUnnamedSheets(admin.id);
    await reconcileRecentAwards(admin.id, settings, resolveWorkSources(settings.workCategories), false);
    await requeueNoAttachment(admin.id);
  }
  upkeepDay = today;
}

let pausedUntil = 0;
let didWork = false;
let settlementLogged = false;
/** 한 번 깨어나 할 수 있는 만큼 한다. */
export async function runPendingOnce(): Promise<void> {
  if (Date.now() < pausedUntil) return;
  for (;;) {
    const quota = await getApiQuotaStatus();
    if (!isBacklogTime(new Date(), quota.dailyScanDone, quota.dailyScanRunning)) return;
    const paused = networkPausedUntil();
    if (paused) {
      logger.info({ until: new Date(paused).toISOString() }, "못 본 공고: 나라장터 연결이 끊겨 쉬는 중");
      return;
    }
    await undoOutageAttempts();
    await seedBacklog();
    await dailyUpkeep(quota.dailyScanDone).catch((error) => logger.warn({ err: error }, "낙찰 건수 맞춰 보기 실패(5분 뒤 다시)"));
    const awards = await nextPendingBatch("awards", SOURCES, 20);
    if (awards) await refetchAwards(awards);
    const mayCall = await backlogAllowance();
    const batch = await nextPendingBatch("notice", SOURCES.filter((source) => lookupUrls(source).every(mayCall)), BATCH);
    if (!batch) {
      if (didWork || !settlementLogged) await logSettlement();
      settlementLogged = true;
      didWork = false;
      return;
    }
    didWork = true;
    const result = await recheckNotices(batch, mayCall);
    if (result === "busy") return;
    if (result === "cancelled") {
      // 화면에서 중지한 것은 "지금은 하지 말라"는 뜻이다.
      pausedUntil = Date.now() + 12 * 3600_000;
      logger.info("못 본 공고: 사용자가 중지해 12시간 쉼");
      return;
    }
  }
}

// ── 누락분 채워 넣기(한 번만) ───────────────────────────────────────────────
// 낙찰 목록을 등록일 기준으로 다시 받아, 한 번도 확인하지 못한 낙찰 건을 보관함에 넣는다. 매일 검색을 시작한 9/14
// 낙찰분부터 본다. 공고가 오래된 낙찰 건은 처음부터 계속 빠졌기 때문이다(daily-scan.ts의 2026-12-31 설명). 상세와 첨부
// 목록을 이미 받은 공고는 그때 확인했으므로 뺀다.
export const SEED_JOB = "pending-seed-2026-12-31";
export const SEED_FROM = "2026-09-14";
const SEED_TO = "2026-12-30";
/** 이날부터는 매일 검색이 못 본 것이라 다음 결과 메일에 넣는다. 그 전은 모음 엑셀로 보낸다. */
export const DAILY_FROM = "2026-12-30";
/** 개찰일 기준으로 채웠던 것과 구분하는 단계 이름. */
const SEED_DONE_STEP = "all-registered";

/** 2027-01-01 09:09~09:10 연결이 끊긴 동안 헛시도로 올라간 횟수를 한 번만 되돌린다. */
async function undoOutageAttempts(): Promise<void> {
  await ensureOneOffTable();
  await ensurePendingTables();
  const step = "outage-2027-01-01";
  const { rows: done } = await pool.query("SELECT 1 FROM one_off_job_steps WHERE job = $1 AND step = $2", [SEED_JOB, step]);
  if (done.length > 0) return;
  const { rows: before } = await pool.query(
    "SELECT attempts, count(*)::int AS notices, count(gave_up_at)::int AS \"gaveUp\" FROM pending_lookups GROUP BY attempts ORDER BY attempts",
  );
  const undone = await pool.query(
    `UPDATE pending_lookups SET attempts = 0, gave_up_at = NULL, last_tried_at = NULL
      WHERE attempts > 0 AND (reason LIKE '%외부 연결 회로%' OR reason LIKE '%외부 연결 장애%' OR reason LIKE '%ETIMEDOUT, hostname=apis.data.go.kr%')`,
  );
  const result = { before, undone: undone.rowCount ?? 0 };
  await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [SEED_JOB, step, JSON.stringify(result)]);
  logger.info(result, "못 본 공고: 연결이 끊긴 동안의 헛시도 횟수를 되돌림");
}

export async function seedFinished(): Promise<boolean> {
  await ensureOneOffTable();
  const { rows } = await pool.query("SELECT 1 FROM one_off_job_steps WHERE job = $1 AND step = $2", [SEED_JOB, SEED_DONE_STEP]);
  return rows.length > 0;
}

/**
 * 배포할 때마다 돌던 옛 정리가 지운 "수량 확인 필요" 공고의 이름(계정별). 다시 검색의 실행 기록에 남아 있다. 이미 본
 * 공고라도 아래 채워 넣기에서 이 이름이면 다시 보게 한다.
 */
async function lostUndecided(): Promise<Map<number, Set<string>>> {
  const { rows } = await pool.query<{ step: string; notices: string[] | null }>(
    "SELECT step, result->'notices' AS notices FROM one_off_job_steps WHERE job = 'missed-boq-2026-12-30-b'",
  );
  const lost = new Map<number, Set<string>>();
  for (const { step, notices } of rows) {
    const adminUserId = Number(step.split("#")[1]);
    for (const line of notices ?? []) {
      if (!line.endsWith(`: ${UNDECIDED_QUANTITY_TEXT}`)) continue;
      lost.set(adminUserId, (lost.get(adminUserId) ?? new Set()).add(line.slice(0, -UNDECIDED_QUANTITY_TEXT.length - 2)));
    }
  }
  return lost;
}

async function seedBacklog(): Promise<void> {
  if (await seedFinished()) return;
  const admins = await db.select({ id: adminUsersTable.id }).from(adminUsersTable).orderBy(adminUsersTable.id);
  const targets = new Set(buildDateRange(SEED_FROM, SEED_TO).map((date) => date.key));
  const days = buildDateRange(SEED_FROM, shiftKstDate(dateOf(SEED_TO), 1).key);
  const lost = await lostUndecided();
  const { rows: finished } = await pool.query<{ step: string }>("SELECT step FROM one_off_job_steps WHERE job = $1", [SEED_JOB]);
  const doneSteps = new Set(finished.map((row) => row.step));
  for (const source of SOURCES) {
    const owners = [];
    for (const admin of admins) {
      const settings = await getAppSettings(admin.id);
      if (resolveWorkSources(settings.workCategories).includes(source)) owners.push({ id: admin.id, settings });
    }
    if (owners.length === 0) continue;
    const added: Record<number, number> = {};
    for (const date of days) {
      const step = `등록:${source}:${date.key}`;
      if (doneSteps.has(step)) continue;
      let items: Record<string, unknown>[];
      try {
        items = await fetchAwardsForDate(date, source);
      } catch (error) {
        logger.warn({ err: error, step }, "못 본 공고 채워 넣기: 낙찰 목록 조회 실패(다음에 이어서)");
        return;
      }
      for (const owner of owners) {
        const { candidates } = selectCandidates(items, (key) => targets.has(key), owner.settings);
        const keys = candidates.map(awardNoticeNumber).filter((key): key is string => key !== null);
        const { rows: seen } = await pool.query<{ notice_number: string }>(
          `SELECT notice_number FROM notice_detail_cache WHERE notice_number = ANY($1)
              AND (detail_json ? '__atchFiles' OR COALESCE(detail_json->>'ntceSpecDocUrl1', '') <> '')`,
          [keys],
        );
        const known = new Set(seen.map((row) => row.notice_number));
        const again = candidates.filter((award) => lost.get(owner.id)?.has(String(award.bidNtceNm ?? "").trim()));
        const unseen = candidates.filter((award) => !known.has(awardNoticeNumber(award) ?? "") || again.includes(award));
        for (const award of again) {
          await pool.query("INSERT INTO one_off_job_steps (job, step) VALUES ($1, $2) ON CONFLICT DO NOTHING", [SEED_JOB, `restore:${awardNoticeNumber(award)}`]);
        }
        added[owner.id] = (added[owner.id] ?? 0) + (await queueCandidates(owner.id, source, unseen, (key) => (key >= DAILY_FROM ? "daily" : "backlog"), "누락분 다시 보기"));
      }
      await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [SEED_JOB, step, JSON.stringify({ awards: items.length })]);
    }
    logger.info({ source, added }, "못 본 공고 채워 넣기: 업무구분 하나 끝");
  }
  await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [SEED_JOB, SEED_DONE_STEP, JSON.stringify(await pendingCounts())]);
  for (const admin of admins) logger.info({ adminUserId: admin.id, ...(await pendingCounts(admin.id)) }, "못 본 공고 채워 넣기 끝: 남은 건수");
}

/** 서버가 뜬 뒤 5분마다 확인한다. 실패해도 서버와 매일 검색에는 영향이 없다. */
export function startPendingLookups(): void {
  const loop = async () => {
    try {
      await runPendingOnce();
    } catch (error) {
      logger.error({ err: error }, "못 본 공고 다시 보기 실패(5분 뒤 이어서)");
    }
    setTimeout(() => void loop(), TICK_MS).unref();
  };
  setTimeout(() => void loop(), 60_000).unref();
}

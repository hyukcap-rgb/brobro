// 못 본 공고를 스스로 다시 본다(2026-12-31). 보관함은 pending-store.ts.
//
// 하루 호출 한도는 매일 07시 자동 검색이 먼저 쓴다. 자동 검색이 끝나기 전(00:05~05:30)에는 그 몫을 남기고, 끝난 뒤에는
// 남은 만큼 쓴다. 다 쓰면 다음 날 이어서 한다. 자동 검색이나 사용자가 돌린 검색이 시작되면 바로 비켜 준다.
import { adminUsersTable, db, pool } from "@workspace/db";
import { backlogAllowance, getApiQuotaStatus } from "./api-quota";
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
import { shiftKstDate } from "./kr-holidays";
import { logger } from "./logger";
import { lookupUrls } from "./notice-bulk";
import {
  addPendingNotices,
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

async function recheckNotices(batch: PendingBatch, mayCall: (url: string) => boolean): Promise<"done" | "busy" | "cancelled"> {
  // 남겨 둔 뒤에 설정(업무구분, 최소 공사 규모)이 바뀌어 이제 대상이 아닌 공고는 지운다.
  const settings = await getAppSettings(batch.adminUserId);
  const sources = resolveWorkSources(settings.workCategories);
  const rows: typeof batch.rows = [];
  for (const row of batch.rows) {
    const wanted = sources.includes(row.source as WorkSource) && selectCandidates([row.award], () => true, settings).candidates.length > 0;
    if (wanted) rows.push(row);
    else await resolvePending(batch.adminUserId, row.key);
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
    // 다시 볼 시각이 지나면(05:30, 23:50) 하던 공고까지만 보고 멈춘다.
    const done = await executeScanRun(run, {
      pending: { origin: batch.origin, awards, mayCall, shouldStop: () => isStopping(run.id) || !isBacklogTime(new Date(), true, false) },
    });
    const left = await pendingCounts();
    logger.info(
      { runId: run.id, adminUserId: batch.adminUserId, origin: batch.origin, dates: [dates[0], dates[dates.length - 1]], asked: rows.length, status: done.status, checked: done.candidatesChecked, matchesFound: done.matchesFound, left },
      "못 본 공고: 한 묶음 끝",
    );
    if (done.status === "cancelled") return "cancelled";
    // 다른 검색에 자리를 내줬으면 바로 다음 묶음을 시작하지 않는다. 그 검색이 먼저 시작돼야 한다.
    if (isStopping(run.id)) return "busy";
    // 하나도 못 봤으면 같은 묶음을 바로 되풀이하지 않고 5분 뒤에 다시 한다.
    return done.status === "completed" && done.candidatesChecked > 0 ? "done" : "busy";
  } finally {
    endPendingRun(run.id);
  }
}

let pausedUntil = 0;
/** 한 번 깨어나 할 수 있는 만큼 한다. */
export async function runPendingOnce(): Promise<void> {
  if (Date.now() < pausedUntil) return;
  for (;;) {
    const quota = await getApiQuotaStatus();
    if (!isBacklogTime(new Date(), quota.dailyScanDone, quota.dailyScanRunning)) return;
    await seedBacklog();
    const awards = await nextPendingBatch("awards", SOURCES, 20);
    if (awards) await refetchAwards(awards);
    const mayCall = await backlogAllowance();
    const batch = await nextPendingBatch("notice", SOURCES.filter((source) => lookupUrls(source).every(mayCall)), BATCH);
    if (!batch) return;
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

// ── 11~12월 누락분 채워 넣기(한 번만) ─────────────────────────────────────────
// 12/30~31에 하루 한도를 넘겨 못 본 공고를 보관함에 넣는다. 상세와 첨부 목록을 이미 받은 공고는 그때 확인했으므로 뺀다.
export const SEED_JOB = "pending-seed-2026-12-31";
const SEED_FROM = "2026-10-30";
const SEED_TO = "2026-12-30";
/** 이날부터는 매일 검색이 못 본 것이라 다음 결과 메일에 넣는다. 그 전은 모음 엑셀로 보낸다. */
export const DAILY_FROM = "2026-12-30";
const SEED_LOOKBACK_DAYS = 14;

export async function seedFinished(): Promise<boolean> {
  await ensureOneOffTable();
  const { rows } = await pool.query("SELECT 1 FROM one_off_job_steps WHERE job = $1 AND step = 'all'", [SEED_JOB]);
  return rows.length > 0;
}

/**
 * 배포할 때마다 돌던 옛 정리가 지운 "수량 확인 필요" 공고를 되살린다. 다시 검색의 실행 기록에 이름이 남아 있으므로,
 * 낙찰 건을 찾아 보관함에 넣어 다시 보게 한다.
 */
async function restoreUndecided(): Promise<void> {
  const { rows: done } = await pool.query("SELECT 1 FROM one_off_job_steps WHERE job = $1 AND step = 'restore'", [SEED_JOB]);
  if (done.length > 0) return;
  const { rows: steps } = await pool.query<{ step: string; notices: string[] | null }>(
    "SELECT step, result->'notices' AS notices FROM one_off_job_steps WHERE job = 'missed-boq-2026-12-30-b'",
  );
  const lost = steps.flatMap(({ step, notices }) =>
    (notices ?? [])
      .filter((line) => line.endsWith(`: ${UNDECIDED_QUANTITY_TEXT}`))
      .map((line) => ({ adminUserId: Number(step.split("#")[1]), name: line.slice(0, -UNDECIDED_QUANTITY_TEXT.length - 2) })),
  );
  const names = [...new Set(lost.map((item) => item.name))];
  const { rows: notices } = await pool.query<{ key: string; source: WorkSource; name: string; openDate: string }>(
    `SELECT notice_number AS key, source, btrim(detail_json->>'bidNtceNm') AS name, left(detail_json->>'opengDt', 10) AS "openDate"
       FROM notice_detail_cache WHERE btrim(detail_json->>'bidNtceNm') = ANY($1)`,
    [names],
  );
  const keys = new Set<string>();
  for (const notice of notices) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(notice.openDate ?? "")) continue;
    const award = (await fetchAwardsForDate(dateOf(notice.openDate), notice.source)).find((item) => awardNoticeNumber(item) === notice.key);
    if (!award) continue;
    for (const { adminUserId, name } of lost) {
      if (name !== notice.name) continue;
      await queueCandidates(adminUserId, notice.source, [award], () => "backlog", "지워진 '수량 확인 필요' 공고 되살리기");
      keys.add(notice.key);
    }
  }
  // 12/31 07시 자동 검색이 이미 확인한 12/30 낙찰분. 늦게 올라온 것으로 여겨 또 보지 않게 적어 둔다.
  await ensurePendingTables();
  await pool.query(
    `INSERT INTO checked_notices (admin_user_id, key)
     SELECT u.id, c.notice_number FROM notice_detail_cache c CROSS JOIN admin_users u
      WHERE c.fetched_at >= '2026-12-30T22:00:00Z' AND c.fetched_at < '2026-12-30T22:30:00Z' ON CONFLICT DO NOTHING`,
  );
  const result = { names, keys: [...keys] };
  await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, 'restore', $2) ON CONFLICT DO NOTHING", [SEED_JOB, JSON.stringify(result)]);
  logger.info(result, "못 본 공고: 지워진 '수량 확인 필요' 공고 되살리기");
}

async function seedBacklog(): Promise<void> {
  await restoreUndecided().catch((error) => logger.warn({ err: error }, "못 본 공고: 되살리기 실패(다음에 다시)"));
  if (await seedFinished()) return;
  const admins = await db.select({ id: adminUsersTable.id }).from(adminUsersTable).orderBy(adminUsersTable.id);
  const targets = new Set(buildDateRange(SEED_FROM, SEED_TO).map((date) => date.key));
  const openDates = buildDateRange(shiftKstDate(dateOf(SEED_FROM), -SEED_LOOKBACK_DAYS).key, SEED_TO);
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
    for (const date of openDates) {
      const step = `${source}:${date.key}`;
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
        const unseen = candidates.filter((award) => !known.has(awardNoticeNumber(award) ?? ""));
        added[owner.id] = (added[owner.id] ?? 0) + (await queueCandidates(owner.id, source, unseen, (key) => (key >= DAILY_FROM ? "daily" : "backlog"), "하루 호출 한도 초과"));
      }
      await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [SEED_JOB, step, JSON.stringify({ awards: items.length })]);
    }
    logger.info({ source, added }, "못 본 공고 채워 넣기: 업무구분 하나 끝");
  }
  await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, 'all', $2) ON CONFLICT DO NOTHING", [SEED_JOB, JSON.stringify(await pendingCounts())]);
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

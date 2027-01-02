// 못 본 공고 보관함(2026-12-31).
//
// 나라장터 하루 호출 한도가 차거나 연결이 끊겨 상세·첨부 목록·내역서를 못 받은 공고는, 예전에는 건수만 남기고 그날
// 검색이 "완료"로 끝나 다시는 확인되지 않았다(12/30 낙찰분 771건). 이제 낙찰 건을 통째로 여기 남기고, 끝까지 확인했을
// 때만 지운다. 다시 보는 일은 pending-lookups.ts가 한다.
import { pool } from "@workspace/db";
import { QuotaExceededError } from "./api-quota";
import { AUTO_SCAN_OFF } from "./auto-scan";
import { isOutageError, lastNetworkSuccess } from "./bid-processing";
import { logger } from "./logger";

/** daily: 매일 검색이 못 본 것(찾으면 다음 결과 메일에 넣는다) / backlog: 11~12월 누락분(모음 엑셀로 보낸다). */
export type PendingOrigin = "daily" | "backlog";

export interface PendingEntry {
  adminUserId: number;
  /** 공고번호-차수, 또는 낙찰 목록을 못 받은 날이면 "awards:공사:2026-12-30". */
  key: string;
  kind: "notice" | "awards";
  source: string;
  award: Record<string, unknown>;
  awardDate: string;
  origin: PendingOrigin;
  error: unknown;
}

/**
 * 12/29까지 낙찰된 옛 누락분을 다시 볼 것인가. 2027-01-02 사용자 말 "더 나올 수 있는건 소용없으니"로 껐다. 보관함에는 그대로
 * 남아 있어, 환경변수 RECHECK_BACKLOG=on을 넣으면 멈춘 데부터 이어서 본다(놓친 공고 모음 최종 메일도 함께 켜진다).
 */
export const recheckBacklog = (): boolean => process.env.RECHECK_BACKLOG === "on";

/** 한도 초과나 연결 끊김이 아닌 이유로 이만큼 실패하면 그만두고 메일에 알린다. */
export const MAX_ATTEMPTS = 8;
export const OUTAGE_REASON = "나라장터 연결 끊김";

/**
 * 이번 실패를 공고별 횟수에 넣을 것인가. 한도 초과와 연결 끊김은 공고 탓이 아니므로 넣지 않는다. 다만 지난번에도 연결
 * 끊김으로 못 봤고 그 사이 다른 공고는 됐다면, 이 공고만 계속 멈추는 것이므로 넣는다(끝없이 되풀이하지 않게).
 */
export function countsAsAttempt(error: unknown, previous: { reason: string | null; lastTriedAt: Date | null } | undefined, networkOkAt: number): boolean {
  if (error instanceof QuotaExceededError) return false;
  if (!isOutageError(error)) return true;
  return previous?.reason === OUTAGE_REASON && previous.lastTriedAt !== null && previous.lastTriedAt.getTime() < networkOkAt;
}

let ready: Promise<unknown> | null = null;
export async function ensurePendingTables(): Promise<void> {
  ready ??= pool
    .query(
      `CREATE TABLE IF NOT EXISTS pending_lookups (
         admin_user_id INTEGER NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL, source TEXT NOT NULL,
         award JSONB NOT NULL, award_date TEXT NOT NULL, origin TEXT NOT NULL, reason TEXT,
         attempts INTEGER NOT NULL DEFAULT 0, last_tried_at TIMESTAMPTZ, gave_up_at TIMESTAMPTZ,
         created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (admin_user_id, key));
       CREATE TABLE IF NOT EXISTS pending_recheck_runs (
         run_id INTEGER PRIMARY KEY, admin_user_id INTEGER NOT NULL, origin TEXT NOT NULL,
         mailed_run_id INTEGER, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
       CREATE TABLE IF NOT EXISTS checked_notices (
         admin_user_id INTEGER NOT NULL, key TEXT NOT NULL, checked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         PRIMARY KEY (admin_user_id, key));`,
    )
    .catch((error) => {
      ready = null;
      throw error;
    });
  await ready;
}

/** 한 번만 하는 작업의 끝난 단계를 적는 표. */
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

/** 남긴다. 저장에 실패하면 예외를 올려 검색을 "실패"로 끝낸다. 조용히 빠지는 것보다 낫고, 다음 날 그 날짜를 다시 본다. */
export async function savePending(entry: PendingEntry): Promise<void> {
  await ensurePendingTables();
  const quota = entry.error instanceof QuotaExceededError;
  const outage = isOutageError(entry.error);
  let counted = !quota;
  if (outage) {
    const { rows } = await pool.query<{ reason: string | null; lastTriedAt: Date | null }>(
      'SELECT reason, last_tried_at AS "lastTriedAt" FROM pending_lookups WHERE admin_user_id = $1 AND key = $2',
      [entry.adminUserId, entry.key],
    );
    counted = countsAsAttempt(entry.error, rows[0], lastNetworkSuccess());
  }
  const reason = quota ? "하루 호출 한도 초과" : outage ? OUTAGE_REASON : (entry.error instanceof Error ? entry.error.message : String(entry.error)).slice(0, 300);
  await pool.query(
    `INSERT INTO pending_lookups (admin_user_id, key, kind, source, award, award_date, origin, reason, attempts, last_tried_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (admin_user_id, key) DO UPDATE SET
       reason = excluded.reason, last_tried_at = now(), award = excluded.award,
       attempts = pending_lookups.attempts + excluded.attempts,
       gave_up_at = CASE WHEN pending_lookups.attempts + excluded.attempts >= $10 THEN COALESCE(pending_lookups.gave_up_at, now()) END`,
    [entry.adminUserId, entry.key, entry.kind, entry.source, JSON.stringify(entry.award), entry.awardDate, entry.origin, reason, counted ? 1 : 0, MAX_ATTEMPTS],
  );
}

/** 끝까지 확인한 공고를 보관함에서 지우고, 확인했다고 적는다(늦게 올라온 낙찰 건을 가려내는 데 쓴다). */
export async function markChecked(adminUserId: number, key: string): Promise<void> {
  await resolvePending(adminUserId, key);
  await pool.query("INSERT INTO checked_notices (admin_user_id, key) VALUES ($1, $2) ON CONFLICT DO NOTHING", [adminUserId, key]);
}

/** 이 가운데 아직 한 번도 확인하지 않았고 보관함에도 없는 공고. */
export async function unseenKeys(adminUserId: number, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  await ensurePendingTables();
  const { rows } = await pool.query<{ key: string }>(
    `SELECT key FROM checked_notices WHERE admin_user_id = $1 AND key = ANY($2)
     UNION SELECT key FROM pending_lookups WHERE admin_user_id = $1 AND key = ANY($2)`,
    [adminUserId, keys],
  );
  const seen = new Set(rows.map((row) => row.key));
  return new Set(keys.filter((key) => !seen.has(key)));
}

/** 보관함에서 지운다. */
export async function resolvePending(adminUserId: number, key: string): Promise<void> {
  await ensurePendingTables();
  await pool.query("DELETE FROM pending_lookups WHERE admin_user_id = $1 AND key = $2", [adminUserId, key]);
}

/** 여러 건을 한꺼번에 남긴다(이미 있으면 그대로 둔다). */
export async function addPendingNotices(
  adminUserId: number,
  source: string,
  origin: PendingOrigin,
  rows: { key: string; award: Record<string, unknown>; awardDate: string }[],
  reason: string,
): Promise<number> {
  await ensurePendingTables();
  let added = 0;
  for (let i = 0; i < rows.length; i += 500) {
    const chunk = rows.slice(i, i + 500);
    const result = await pool.query(
      `INSERT INTO pending_lookups (admin_user_id, key, kind, source, award, award_date, origin, reason)
       SELECT $1, x->>'key', 'notice', $2, x->'award', x->>'awardDate', $3, $4 FROM jsonb_array_elements($5::jsonb) AS x
       ON CONFLICT (admin_user_id, key) DO NOTHING`,
      [adminUserId, source, origin, reason, JSON.stringify(chunk)],
    );
    added += result.rowCount ?? 0;
  }
  return added;
}

export interface PendingRow {
  key: string;
  kind: "notice" | "awards";
  source: string;
  award: Record<string, unknown>;
  awardDate: string;
}
export interface PendingBatch {
  adminUserId: number;
  origin: PendingOrigin;
  rows: PendingRow[];
}

/** 다음에 볼 묶음: 매일 검색이 못 본 것 먼저, 그다음 최근 공고부터. 공고번호는 올라온 순서라, 번호순으로 묶으면 같은
 * 날 올라온 공고가 모여 상세와 첨부 목록을 몇 번 만에 받는다(notice-bulk.ts). 지금 부를 수 있는 업무구분만 고른다. */
export async function nextPendingBatch(kind: "notice" | "awards", sources: string[], limit: number): Promise<PendingBatch | null> {
  if (sources.length === 0) return null;
  await ensurePendingTables();
  const eligible = `${recheckBacklog() ? "" : "origin = 'daily' AND "}kind = $1 AND source = ANY($2) AND gave_up_at IS NULL
    AND ((attempts = 0 AND reason IS DISTINCT FROM '${OUTAGE_REASON}') OR last_tried_at IS NULL OR last_tried_at < now() - interval '30 minutes')`;
  const { rows: first } = await pool.query<{ adminUserId: number; origin: PendingOrigin; source: string }>(
    `SELECT admin_user_id AS "adminUserId", origin, source FROM pending_lookups WHERE ${eligible}
        AND NOT (origin = 'daily' AND admin_user_id IN (SELECT id FROM admin_users WHERE username = ANY($3)))
      ORDER BY (origin = 'daily') DESC, (source = '공사') DESC, key DESC, admin_user_id LIMIT 1`,
    [kind, sources, AUTO_SCAN_OFF],
  );
  if (!first[0]) return null;
  const { source, ...owner } = first[0];
  const { rows } = await pool.query<PendingRow>(
    `SELECT key, kind, source, award, award_date AS "awardDate" FROM pending_lookups
      WHERE ${eligible} AND admin_user_id = $3 AND origin = $4 ORDER BY key DESC LIMIT $5`,
    [kind, [source], owner.adminUserId, owner.origin, limit],
  );
  return { ...owner, rows };
}

/** 이 가운데 아직 끝까지 보지 못한 것의 수. */
export async function countUnresolved(adminUserId: number, keys: string[]): Promise<number> {
  const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM pending_lookups WHERE admin_user_id = $1 AND key = ANY($2)", [adminUserId, keys]);
  return rows[0]?.n ?? 0;
}

export async function pendingCounts(adminUserId?: number): Promise<{ daily: number; backlog: number; gaveUp: number }> {
  await ensurePendingTables();
  const { rows } = await pool.query<{ daily: number; backlog: number; gaveUp: number }>(
    `SELECT count(*) FILTER (WHERE gave_up_at IS NULL AND origin = 'daily')::int AS daily,
            count(*) FILTER (WHERE gave_up_at IS NULL AND origin = 'backlog')::int AS backlog,
            count(*) FILTER (WHERE gave_up_at > now() - interval '7 days')::int AS "gaveUp"
       FROM pending_lookups WHERE $1::int IS NULL OR admin_user_id = $1`,
    [adminUserId ?? null],
  );
  return rows[0] ?? { daily: 0, backlog: 0, gaveUp: 0 };
}

// 다시 보기로 돌린 실행. 매일 검색이 못 본 것에서 찾은 결과는 다음 결과 메일에 한 번 넣는다.
const active = new Set<number>();
const stopping = new Set<number>();
export async function registerPendingRun(runId: number, adminUserId: number, origin: PendingOrigin): Promise<void> {
  active.add(runId);
  await ensurePendingTables();
  await pool.query("INSERT INTO pending_recheck_runs (run_id, admin_user_id, origin) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [runId, adminUserId, origin]);
}
export function endPendingRun(runId: number): void {
  active.delete(runId);
  stopping.delete(runId);
}
export const isPendingRun = (runId: number): boolean => active.has(runId);
export const stopPendingRun = (runId: number): void => void stopping.add(runId);
export const isStopping = (runId: number): boolean => stopping.has(runId);

export async function listLateRuns(adminUserId: number, currentRunId: number): Promise<number[]> {
  try {
    await ensurePendingTables();
    // 같은 실행의 메일을 다시 보낼 때는 그때 넣었던 것도 다시 넣는다.
    const { rows } = await pool.query<{ run_id: number }>(
      `SELECT run_id FROM pending_recheck_runs WHERE admin_user_id = $1 AND origin = 'daily'
          AND (mailed_run_id = $2 OR (mailed_run_id IS NULL AND created_at > now() - interval '10 days')) ORDER BY run_id`,
      [adminUserId, currentRunId],
    );
    return rows.map((row) => row.run_id);
  } catch (error) {
    logger.warn({ err: error, adminUserId }, "다시 본 공고 불러오기 실패(메일은 그대로 보냄)");
    return [];
  }
}

export async function markLateRunsMailed(runIds: number[], currentRunId: number): Promise<void> {
  if (runIds.length === 0) return;
  await pool.query("UPDATE pending_recheck_runs SET mailed_run_id = $2 WHERE run_id = ANY($1) AND mailed_run_id IS NULL", [runIds, currentRunId]);
}

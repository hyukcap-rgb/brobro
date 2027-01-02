// data.go.kr 공용 서비스키 호출량 공유(2026-10-19 결정):
// 나라장터 API 키는 brog2b(이 서비스)와 narafile(brog2b-v2)이 같이 쓴다.
// 우선순위는 brog2b가 1순위, narafile이 2순위다 — brog2b가 일일 검색을
// 끝내면 narafile이 "남은 콜"만큼 쓴다. 그러려면 brog2b가
//   ① apis.data.go.kr 호출을 하루(KST) 단위로 세고
//   ② 07시 일일 검색이 끝났다는 표시를 남기고
//   ③ 그 둘을 narafile이 읽을 수 있는 엔드포인트로 내보내야 한다.
// 카운터는 재시작 후에도 유지되도록 DB(api_quota_days)에 둔다. 호출마다
// UPDATE 한 번이지만 하루 수백 콜 수준이라 부담이 없다.
import { pool } from "@workspace/db";
import { kstToday } from "./kr-holidays";
import { logger } from "./logger";

const ensured = { done: false, promise: null as Promise<void> | null };

export async function ensureApiQuotaSchema(): Promise<void> {
  if (ensured.done) return;
  if (!ensured.promise) {
    ensured.promise = pool
      .query(`
        CREATE TABLE IF NOT EXISTS api_quota_days (
          day TEXT PRIMARY KEY,
          calls INTEGER NOT NULL DEFAULT 0,
          scan_started_at TIMESTAMPTZ,
          scan_finished_at TIMESTAMPTZ,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        ALTER TABLE api_quota_days ADD COLUMN IF NOT EXISTS scan_attempts INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE api_quota_days ADD COLUMN IF NOT EXISTS mail_sent_at TIMESTAMPTZ;
        -- 이 칸을 만든 날의 메일은 07:29에 나갔다(발송 기록으로 확인).
        UPDATE api_quota_days SET mail_sent_at = scan_finished_at WHERE day = '2027-01-02' AND mail_sent_at IS NULL AND scan_finished_at IS NOT NULL;
      `)
      .then(() => {
        ensured.done = true;
      });
  }
  await ensured.promise;
}

// 메모리 카운터(즉시 반영) + DB 반영(비동기). 응답 시에는 둘 중 큰 값을 쓴다.
let memDay = "";
let memCalls = 0;

export function recordDataGoKrCall(url: string): void {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    return;
  }
  if (host !== "apis.data.go.kr") return;
  const day = kstToday().key;
  if (day !== memDay) {
    memDay = day;
    memCalls = 0;
  }
  memCalls += 1;
  void ensureApiQuotaSchema()
    .then(() =>
      pool.query(
        `INSERT INTO api_quota_days (day, calls) VALUES ($1, 1)
         ON CONFLICT (day) DO UPDATE SET calls = api_quota_days.calls + 1, updated_at = now()`,
        [day],
      ),
    )
    .catch((error) => logger.warn({ err: error }, "API 호출 카운터 DB 반영 실패(무시)"));
}

// ── 기능(오퍼레이션)별 하루 한도 ─────────────────────────────────────────────
// 2026-12-31: 하루 한도는 서비스키 전체가 아니라 기능마다 따로다. 입찰공고 "공사 상세"는 하루 1,000번뿐인데(그날
// 0시부터 정확히 1,000번째 뒤에 막힌 것을 실행 기록으로 확인), 전체 호출 수만 세는 바람에 밤사이 다시 검색이 07시
// 자동 검색 몫까지 다 썼다. 이제 기능별로 세고, 한 번 막힌 기능은 그날 다시 부르지 않는다.
export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuotaExceededError";
  }
}

const DAILY_LIMIT_CODE = "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR";
/** 응답이 "하루 한도 초과"인가(초당 한도 초과는 아니다). HTTP 200에 담겨 오기도 한다. */
export function isDailyLimitResponse(status: number, body: string): boolean {
  return (status === 429 || status === 200) && body.slice(0, 1000).includes(DAILY_LIMIT_CODE);
}

export function operationOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.hostname === "apis.data.go.kr" ? (parsed.pathname.split("/").filter(Boolean).pop() ?? null) : null;
  } catch {
    return null;
  }
}

interface OperationDay {
  ok: number;
  /** 한도 초과로 막힌 시각(ms). */
  limitedAt: number | null;
}
/** 막힌 기능도 한 시간에 한 번은 불러 본다. 자정 직후에 받은 전날 치 거절로 하루를 통째로 버리지 않기 위함. */
const REPROBE_MS = 60 * 60 * 1000;
let opsDay = "";
let ops = new Map<string, OperationDay>();
let opsLoaded: Promise<void> | null = null;

function operationToday(op: string): OperationDay {
  const day = kstToday().key;
  if (day !== opsDay) {
    opsDay = day;
    ops = new Map();
    opsLoaded = null;
  }
  let state = ops.get(op);
  if (!state) ops.set(op, (state = { ok: 0, limitedAt: null }));
  return state;
}

/** 서버가 다시 떠도 오늘 센 것을 잇는다. 검색을 시작하기 전에 부른다. */
export async function loadOperationUsage(): Promise<void> {
  operationToday("-");
  opsLoaded ??= (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS api_quota_ops (
      day TEXT NOT NULL, op TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, limited_at TIMESTAMPTZ, PRIMARY KEY (day, op))`);
    const { rows } = await pool.query<{ op: string; ok: number; limited_at: Date | null }>(
      "SELECT op, ok, limited_at FROM api_quota_ops WHERE day = $1",
      [opsDay],
    );
    for (const row of rows) {
      const state = operationToday(row.op);
      state.ok = Math.max(state.ok, Number(row.ok));
      state.limitedAt ??= row.limited_at ? new Date(row.limited_at).getTime() : null;
    }
  })().catch((error) => {
    opsLoaded = null;
    logger.warn({ err: error }, "기능별 호출량 불러오기 실패(0부터 셈)");
  });
  await opsLoaded;
}

/** 오늘 한도가 찬 기능이면 부르지 않고 바로 알린다. */
export function assertOperationAvailable(url: string): void {
  const op = operationOf(url);
  if (!op) return;
  const state = operationToday(op);
  if (state.limitedAt !== null && Date.now() - state.limitedAt < REPROBE_MS) {
    throw new QuotaExceededError("공공데이터포털 일일 호출 한도를 초과했습니다.");
  }
}

export function noteOperationResult(url: string, status: number, body: Buffer): void {
  const op = operationOf(url);
  if (!op) return;
  const state = operationToday(op);
  if (isDailyLimitResponse(status, body.subarray(0, 1000).toString("utf8"))) {
    if (state.limitedAt === null) logger.warn({ op, ok: state.ok }, "공공데이터 기능별 하루 한도 도달: 오늘은 더 부르지 않음");
    state.limitedAt = Date.now();
  } else if (status >= 200 && status < 300) {
    state.ok += 1;
    state.limitedAt = null;
  } else return;
  void pool
    .query(
      `INSERT INTO api_quota_ops (day, op, ok, limited_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (day, op) DO UPDATE SET ok = GREATEST(api_quota_ops.ok, excluded.ok), limited_at = excluded.limited_at`,
      [opsDay, op, state.ok, state.limitedAt === null ? null : new Date(state.limitedAt)],
    )
    .catch(() => undefined);
}

/** 기능별 하루 한도와, 07시 자동 검색을 위해 남겨 둘 몫. 첨부 목록은 하루 1,700번 넘게 되는 것까지만 확인했다. */
const ATTACHMENT_LIST_OP = "getBidPblancListInfoAtchFileInfo02";
export function operationPlan(op: string): { limit: number; reserve: number } {
  return op === ATTACHMENT_LIST_OP ? { limit: 1700, reserve: 1100 } : { limit: 1000, reserve: 600 };
}
/** 늘 남겨 두는 여유(사용자가 직접 돌리는 검색, 같은 키를 쓰는 narafile). */
const MARGIN = 100;

/** 못 본 공고를 다시 보는 데 이 기능을 더 불러도 되는가. 자동 검색이 끝나기 전에는 그 몫을 남긴다. */
export function mayUseForBacklog(usage: { ok: number; limited: boolean }, op: string, dailyScanDone: boolean): boolean {
  if (usage.limited) return false;
  const { limit, reserve } = operationPlan(op);
  return usage.ok < limit - (dailyScanDone ? MARGIN : reserve);
}

export async function backlogAllowance(): Promise<(url: string) => boolean> {
  await loadOperationUsage();
  const { dailyScanDone } = await getApiQuotaStatus();
  return (url) => {
    const op = operationOf(url);
    if (!op) return true;
    const state = operationToday(op);
    return mayUseForBacklog({ ok: state.ok, limited: state.limitedAt !== null }, op, dailyScanDone);
  };
}

export async function markDailyScanStarted(): Promise<void> {
  const day = kstToday().key;
  await ensureApiQuotaSchema();
  await pool.query(
    `INSERT INTO api_quota_days (day, calls, scan_started_at, scan_finished_at, scan_attempts)
     VALUES ($1, 0, now(), NULL, 1)
     ON CONFLICT (day) DO UPDATE SET scan_started_at = now(), scan_finished_at = NULL, updated_at = now(),
       scan_attempts = api_quota_days.scan_attempts + 1`,
    [day],
  );
}

export async function markDailyScanFinished(): Promise<void> {
  const day = kstToday().key;
  await ensureApiQuotaSchema();
  await pool.query(
    `INSERT INTO api_quota_days (day, calls, scan_finished_at)
     VALUES ($1, 0, now())
     ON CONFLICT (day) DO UPDATE SET scan_finished_at = now(), updated_at = now()`,
    [day],
  );
}

/** 오늘 아침 결과 메일이 한 사람에게라도 나갔다(보낼 사람이 없는 계정뿐이면 보낸 것으로 친다). */
export async function markDailyMailSent(): Promise<void> {
  await ensureApiQuotaSchema();
  await pool.query(
    "INSERT INTO api_quota_days (day, calls, mail_sent_at) VALUES ($1, 0, now()) ON CONFLICT (day) DO UPDATE SET mail_sent_at = now(), updated_at = now()",
    [kstToday().key],
  );
}

/** 오늘 아침 검색이 어디까지 갔는가(scan-watch.ts). */
export async function getDailyScanProgress(): Promise<{ attempts: number; finished: boolean; mailed: boolean }> {
  await ensureApiQuotaSchema();
  const { rows } = await pool.query<{ attempts: number; finished: boolean; mailed: boolean }>(
    "SELECT scan_attempts AS attempts, scan_finished_at IS NOT NULL AS finished, mail_sent_at IS NOT NULL AS mailed FROM api_quota_days WHERE day = $1",
    [kstToday().key],
  );
  return rows[0] ?? { attempts: 0, finished: false, mailed: false };
}

export type ApiQuotaStatus = {
  service: "brog2b";
  day: string;
  calls: number;
  scanStartedAt: string | null;
  scanFinishedAt: string | null;
  // 오늘 07시 일일 검색이 끝났는가. narafile은 이 값이 true일 때만 2순위로 시작한다.
  dailyScanDone: boolean;
  // 아직 시작 전인지(true면 narafile은 기다려야 함), 진행 중인지 구분용.
  dailyScanRunning: boolean;
  now: string;
};

export async function getApiQuotaStatus(): Promise<ApiQuotaStatus> {
  const day = kstToday().key;
  await ensureApiQuotaSchema();
  const { rows } = await pool.query<{
    calls: number;
    scan_started_at: Date | null;
    scan_finished_at: Date | null;
  }>(`SELECT calls, scan_started_at, scan_finished_at FROM api_quota_days WHERE day = $1`, [day]);
  const row = rows[0];
  const dbCalls = row ? Number(row.calls) : 0;
  const calls = memDay === day ? Math.max(memCalls, dbCalls) : dbCalls;
  const started = row?.scan_started_at ?? null;
  const finished = row?.scan_finished_at ?? null;
  return {
    service: "brog2b",
    day,
    calls,
    scanStartedAt: started ? started.toISOString() : null,
    scanFinishedAt: finished ? finished.toISOString() : null,
    dailyScanDone: finished !== null,
    dailyScanRunning: started !== null && finished === null,
    now: new Date().toISOString(),
  };
}

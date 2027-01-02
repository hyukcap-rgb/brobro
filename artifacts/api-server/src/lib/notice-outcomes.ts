// 낙찰 공고마다 결론을 하나씩 남긴다(2027-01-02). docs/missed-notice-design.md의 2번과 3번.
//
// 예전에는 결과에 안 나온 공고가 "봤는데 없음"인지 "첨부를 못 읽음"인지 "아예 안 봄"인지 알 수 없었다. 이제 받은 공고
// 수와 결론별 합계가 같아야 하고, 결론이 없는 공고는 다시 본다. "부직포 없음"은 내역서를 실제로 읽었을 때만 쓴다.
import { pool } from "@workspace/db";
import { kstToday } from "./kr-holidays";
import { logger } from "./logger";
import { addPendingNotices, ensureOneOffTable, ensurePendingTables, resolvePending } from "./pending-store";

export type Outcome = "found" | "none" | "excluded" | "check" | "unread" | "no_boq" | "no_attachment";
export const OUTCOME_LABEL: Record<Outcome, string> = {
  found: "찾음",
  none: "부직포 없음",
  excluded: "이유가 있어 제외",
  check: "글자에는 있는데 표에서 못 찾음",
  unread: "못 읽은 파일 있음",
  no_boq: "첨부에 내역서 없음",
  no_attachment: "첨부 없음",
};

/** 공고 하나를 보면서 모은 사실. */
export interface Evidence {
  /** 설정(금액, 공종)에 걸려 첨부를 보지 않은 이유. */
  filtered: string | null;
  attachments: number;
  /** 본 파일 이름(ZIP 안의 것 포함). 내역서가 없다고 할 때 무엇이 있었는지 적는다. */
  files: string[];
  /** 결과에 들어갔는가(수량 확인 필요 포함). */
  found: boolean;
  /** 내역서를 하나라도 제대로 읽었는가. */
  boqRead: boolean;
  /** 내역서일 수 있는데 못 읽은 파일. */
  unread: string[];
  /** 내역서 이름은 아니지만 못 읽은 문서. 내역서를 따로 읽었으면 문제 삼지 않는다. */
  otherUnread: string[];
  excluded: string[];
  suspects: string[];
  /** 시방서·도면 등에 이름만 나왔는가. */
  mentioned: boolean;
}
export const newEvidence = (): Evidence => ({ filtered: null, attachments: 0, files: [], found: false, boqRead: false, unread: [], otherUnread: [], excluded: [], suspects: [], mentioned: false });

const FILES_PREFIX = "첨부 파일: ";
const join = (reasons: string[]) => [...new Set(reasons)].join(", ").slice(0, 500);

export function decideOutcome(e: Evidence): { outcome: Outcome; reason: string } {
  if (e.found) return { outcome: "found", reason: e.unread.length > 0 ? `다른 파일을 못 읽음: ${join(e.unread)}` : "" };
  if (e.filtered) return { outcome: "excluded", reason: e.filtered };
  if (e.attachments === 0) return { outcome: "no_attachment", reason: "나라장터 공고에 첨부 파일이 없음" };
  if (e.suspects.length > 0) return { outcome: "check", reason: join(e.suspects) };
  // "확인 못 함"은 뺄 이유가 아니라 모른다는 뜻이다. 조용히 빼지 않고 직접 보라고 올린다.
  const unsure = e.excluded.filter((reason) => reason.includes("확인 못 함"));
  if (unsure.length > 0) return { outcome: "check", reason: join(unsure) };
  if (e.unread.length > 0) return { outcome: "unread", reason: join(e.unread) };
  if (e.excluded.length > 0) return { outcome: "excluded", reason: join(e.excluded) };
  if (e.boqRead) return { outcome: "none", reason: e.mentioned ? "시방서·도면 등에 이름만 나옴" : "" };
  if (e.otherUnread.length > 0) return { outcome: "unread", reason: join(e.otherUnread) };
  const more = e.files.length > 6 ? ` 외 ${e.files.length - 6}개` : "";
  return { outcome: "no_boq", reason: `${e.mentioned ? "시방서·도면 등에 이름만 나옴. " : ""}${FILES_PREFIX}${e.files.slice(0, 6).join(", ")}${more}`.slice(0, 500) };
}

let ready: Promise<unknown> | null = null;
export async function ensureOutcomeTable(): Promise<void> {
  ready ??= pool
    .query(
      `CREATE TABLE IF NOT EXISTS notice_outcomes (
         admin_user_id INTEGER NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL, award_date TEXT NOT NULL,
         outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', notice_name TEXT, agency TEXT, work_type TEXT, amount BIGINT,
         award JSONB NOT NULL, run_id INTEGER, first_decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
         decided_at TIMESTAMPTZ NOT NULL DEFAULT now(), mailed_run_id INTEGER, PRIMARY KEY (admin_user_id, key))`,
    )
    .catch((error) => {
      ready = null;
      throw error;
    });
  await ready;
}

export interface OutcomeEntry {
  adminUserId: number;
  key: string;
  source: string;
  awardDate: string;
  outcome: Outcome;
  reason: string;
  award: Record<string, unknown>;
  detail: Record<string, unknown> | null;
  runId: number | null;
}

/** 결론을 적고 보관함에서 지운다. 결론이 달라졌을 때만 메일에 다시 올린다. */
export async function recordOutcome(entry: OutcomeEntry): Promise<void> {
  await ensureOutcomeTable();
  const text = (...values: unknown[]) => values.map((value) => String(value ?? "").trim()).find(Boolean) ?? null;
  const { detail, award } = entry;
  await pool.query(
    `INSERT INTO notice_outcomes AS o (admin_user_id, key, source, award_date, outcome, reason, notice_name, agency, work_type, amount, award, run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (admin_user_id, key) DO UPDATE SET
       source = excluded.source, award_date = excluded.award_date, outcome = excluded.outcome, reason = excluded.reason,
       notice_name = COALESCE(excluded.notice_name, o.notice_name), agency = COALESCE(excluded.agency, o.agency),
       work_type = COALESCE(excluded.work_type, o.work_type), amount = excluded.amount, award = excluded.award, run_id = excluded.run_id,
       first_decided_at = CASE WHEN o.outcome = excluded.outcome THEN o.first_decided_at ELSE now() END, decided_at = now(),
       mailed_run_id = CASE WHEN o.outcome = excluded.outcome AND o.reason = excluded.reason THEN o.mailed_run_id END`,
    [
      entry.adminUserId,
      entry.key,
      entry.source,
      entry.awardDate,
      entry.outcome,
      entry.reason.replace(/\u0000/g, ""),
      text(detail?.bidNtceNm, award.bidNtceNm),
      text(detail?.dminsttNm, award.dminsttNm),
      text(detail?.mainCnsttyNm),
      Math.round(Number(award.sucsfbidAmt ?? 0)) || null,
      JSON.stringify(award),
      entry.runId,
    ],
  );
  await resolvePending(entry.adminUserId, entry.key);
}

/** 이 가운데 결론이 없고 보관함에도 없는 공고. */
export async function unseenKeys(adminUserId: number, keys: string[]): Promise<Set<string>> {
  const { outcomes, waiting } = await loadStates(adminUserId, keys);
  return new Set(keys.filter((key) => !outcomes.has(key) && !waiting.has(key)));
}

/** waiting의 값은 여러 번 실패해 그만둔 공고이면 true. */
export async function loadStates(adminUserId: number, keys: string[]): Promise<{ outcomes: Map<string, Outcome>; waiting: Map<string, boolean> }> {
  if (keys.length === 0) return { outcomes: new Map(), waiting: new Map() };
  await ensureOutcomeTable();
  await ensurePendingTables();
  const done = await pool.query<{ key: string; outcome: Outcome }>("SELECT key, outcome FROM notice_outcomes WHERE admin_user_id = $1 AND key = ANY($2)", [adminUserId, keys]);
  const left = await pool.query<{ key: string; gaveUp: boolean }>(
    'SELECT key, gave_up_at IS NOT NULL AS "gaveUp" FROM pending_lookups WHERE admin_user_id = $1 AND key = ANY($2)',
    [adminUserId, keys],
  );
  return { outcomes: new Map(done.rows.map((row) => [row.key, row.outcome])), waiting: new Map(left.rows.map((row) => [row.key, row.gaveUp])) };
}

/** 한 번만(2027-01-02): 파일 안에 글자만 있다고 적은 결론은 시트 이름이 적히도록 다시 보게 하고, "확인 못 함"으로 뺀 것은 직접 볼 공고로 옮긴다. */
export async function redecideUnnamedSheets(adminUserId: number): Promise<void> {
  await ensureOutcomeTable();
  await ensureOneOffTable();
  const step = `sheet-names-2#${adminUserId}`;
  const { rowCount } = await pool.query("INSERT INTO one_off_job_steps (job, step) VALUES ('notice-outcomes', $1) ON CONFLICT DO NOTHING", [step]);
  await pool.query("UPDATE notice_outcomes SET outcome = 'check' WHERE admin_user_id = $1 AND outcome = 'excluded' AND reason LIKE '%확인 못 함%'", [adminUserId]);
  if (rowCount) await pool.query("DELETE FROM notice_outcomes WHERE admin_user_id = $1 AND outcome = 'excluded' AND reason LIKE '%파일 안에 글자만 있음%'", [adminUserId]);
}

/** 사람이 봐야 하는 공고와 뺀 이유를 로그에 남긴다. 판정이 맞는지 나중에 확인하는 데 쓴다. */
export async function logReviewList(adminUserId: number, keys: string[]): Promise<void> {
  const { rows } = await pool.query<{ key: string; name: string; outcome: Outcome; reason: string }>(
    `SELECT key, left(COALESCE(notice_name, ''), 60) AS name, outcome, left(reason, 300) AS reason FROM notice_outcomes
      WHERE admin_user_id = $1 AND key = ANY($2) AND (outcome IN ('check', 'unread', 'no_boq', 'no_attachment', 'excluded') OR (outcome = 'found' AND reason <> ''))
      ORDER BY outcome, key`,
    [adminUserId, keys],
  );
  for (let i = 0; i < rows.length; i += 20) {
    logger.info({ adminUserId, notices: rows.slice(i, i + 20).map((row) => `${row.outcome}|${row.key}|${row.name}|${row.reason}`) }, "결론 목록: 직접 볼 공고와 뺀 공고");
  }
}

export interface DaySettlement {
  day: string;
  /** 나라장터가 낙찰로 준 공고 수. */
  received: number;
  outcomes: Partial<Record<Outcome, number>>;
  /** 다시 볼 차례를 기다림. */
  waiting: number;
  /** 여러 번 실패해 그만둠. */
  gaveUp: number;
  /** 결론도 없고 기다리지도 않음. 0이어야 한다. */
  missing: number;
}

/** 낙찰일마다 받은 공고 수를 결론별로 나눈다. received = 결론 합계 + waiting + gaveUp + missing. */
export function settleDays(awards: { key: string; day: string }[], outcomes: Map<string, Outcome>, waiting: Map<string, boolean>): DaySettlement[] {
  const days = new Map<string, DaySettlement>();
  for (const { key, day } of new Map(awards.map((award) => [award.key, award])).values()) {
    const row = days.get(day) ?? { day, received: 0, outcomes: {}, waiting: 0, gaveUp: 0, missing: 0 };
    days.set(day, row);
    row.received += 1;
    const outcome = outcomes.get(key);
    if (outcome) row.outcomes[outcome] = (row.outcomes[outcome] ?? 0) + 1;
    else if (!waiting.has(key)) row.missing += 1;
    else if (waiting.get(key)) row.gaveUp += 1;
    else row.waiting += 1;
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

const shortDay = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8))}`;
/** 메일에 적는 한 줄: "1/1 낙찰 공사 11건 = 찾음 1 + 부직포 없음 10". */
export function describeDay(source: string, row: DaySettlement): string {
  const parts = (Object.keys(OUTCOME_LABEL) as Outcome[]).filter((kind) => row.outcomes[kind]).map((kind) => `${OUTCOME_LABEL[kind]} ${row.outcomes[kind]!.toLocaleString("ko-KR")}`);
  if (row.waiting > 0) parts.push(`다시 볼 차례를 기다림 ${row.waiting.toLocaleString("ko-KR")}`);
  if (row.gaveUp > 0) parts.push(`여러 번 시도해도 못 받음 ${row.gaveUp.toLocaleString("ko-KR")}`);
  if (row.missing > 0) parts.push(`결론 없음 ${row.missing.toLocaleString("ko-KR")}`);
  return `${shortDay(row.day)} 낙찰 ${source} ${row.received.toLocaleString("ko-KR")}건 = ${parts.join(" + ")}`;
}

// ── 메일과 엑셀에 이름을 적을 공고 ───────────────────────────────────────────

/** 이날 낙찰분부터 메일에 이름을 적는다. 그 전 것은 2027-01-02에 결론만 채웠다. */
const LIST_SINCE = "2027-01-01";
const LIKELY = /토목|하천|제방|호안|도로|포장|사면|비탈|옹벽|배수|하수|관로|우수|오수|조경|공원|조성|부지|단지|매립|터널|교량|철도|궤도|방수|옥상|지붕|녹화|준설|저수지|수로|농로|임도|사방|산책로|둘레길|운동장|인조\s*잔디|체육|주차장|상수|항만|어항|방파제|재해|복구|소하천|정비|보도블록|보도\s*정비/;
const UNLIKELY = /전기|통신|소방|기계\s*설비|승강기|엘리베이터|도장|인테리어|창호|석면|냉난방|공조|태양광|CCTV|조명|방송|간판|가구|철거/i;
/** 부직포가 들어갈 만한 공사인가: 2 그럴듯함 / 1 모름 / 0 드묾. */
export function likelihood(name: string | null, workType: string | null): number {
  const text = `${name ?? ""} ${workType ?? ""}`;
  return LIKELY.test(text) ? 2 : UNLIKELY.test(text) ? 0 : 1;
}

export interface ListedNotice {
  key: string;
  name: string;
  agency: string;
  awardDate: string;
  amount: number | null;
  workType: string;
  /** 결론. 그만둔 공고는 gave_up. */
  kind: Outcome | "gave_up";
  reason: string;
}

/** 부직포가 들어갈 만한 공사 먼저, 그다음 금액이 큰 것부터. */
export const byLikelihood = (a: ListedNotice, b: ListedNotice): number =>
  likelihood(b.name, b.workType) - likelihood(a.name, a.workType) || (b.amount ?? 0) - (a.amount ?? 0);

/** 지난 메일 뒤에 결론이 난 공고 전부. 같은 실행의 메일을 다시 보낼 때는 그때 넣은 것도 다시 넣는다. */
export async function listForMail(adminUserId: number, runId: number): Promise<ListedNotice[]> {
  await ensureOutcomeTable();
  await ensurePendingTables();
  const { rows } = await pool.query<Omit<ListedNotice, "amount"> & { amount: string | null }>(
    `SELECT key, COALESCE(notice_name, key) AS name, COALESCE(agency, '') AS agency, award_date AS "awardDate", amount,
            COALESCE(work_type, '') AS "workType", outcome AS kind, reason
       FROM notice_outcomes WHERE admin_user_id = $1 AND award_date >= $3 AND (mailed_run_id IS NULL OR mailed_run_id = $2)
     UNION ALL
     SELECT key, COALESCE(NULLIF(award->>'bidNtceNm', ''), key), COALESCE(award->>'dminsttNm', ''), award_date,
            NULLIF(regexp_replace(COALESCE(award->>'sucsfbidAmt', ''), '[^0-9]', '', 'g'), '')::bigint, '', 'gave_up', COALESCE(reason, '')
       FROM pending_lookups WHERE admin_user_id = $1 AND kind = 'notice' AND origin = 'daily' AND gave_up_at IS NOT NULL
        AND (mailed_run_id IS NULL OR mailed_run_id = $2)`,
    [adminUserId, runId, LIST_SINCE],
  );
  return rows.map((row) => ({ ...row, amount: row.amount === null ? null : Number(row.amount) })).sort(byLikelihood);
}

export async function markListed(adminUserId: number, keys: string[], runId: number): Promise<void> {
  for (const table of ["notice_outcomes", "pending_lookups"]) {
    await pool.query(`UPDATE ${table} SET mailed_run_id = $3 WHERE admin_user_id = $1 AND key = ANY($2) AND mailed_run_id IS NULL`, [adminUserId, keys, runId]);
  }
}

// ── 첨부가 늦게 올라오는 공고 ────────────────────────────────────────────────

/** 첨부가 없다고 처음 적은 뒤 이만큼은 하루 한 번 다시 본다. */
const NO_ATTACHMENT_DAYS = 14;

/** 첨부가 없던 공고를 다시 볼 목록에 넣는다. 저장해 둔 빈 첨부 목록은 지워야 나라장터에 다시 묻는다. */
export async function requeueNoAttachment(adminUserId: number): Promise<number> {
  await ensureOutcomeTable();
  const { rows } = await pool.query<{ key: string; source: string; award: Record<string, unknown>; awardDate: string }>(
    `SELECT key, source, award, award_date AS "awardDate" FROM notice_outcomes
      WHERE admin_user_id = $1 AND outcome = 'no_attachment' AND first_decided_at > now() - make_interval(days => $2) AND decided_at < $3`,
    [adminUserId, NO_ATTACHMENT_DAYS, new Date(`${kstToday().key}T00:00:00+09:00`)],
  );
  if (rows.length === 0) return 0;
  await pool.query("UPDATE notice_detail_cache SET detail_json = detail_json - '__atchFiles' WHERE notice_number = ANY($1)", [rows.map((row) => row.key)]);
  for (const source of new Set(rows.map((row) => row.source))) {
    await addPendingNotices(adminUserId, source, "daily", rows.filter((row) => row.source === source), "첨부가 올라왔는지 다시 봄");
  }
  logger.info({ adminUserId, notices: rows.length }, "첨부가 없던 공고를 다시 볼 목록에 넣음");
  return rows.length;
}

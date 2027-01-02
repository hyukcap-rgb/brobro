// 2027-01-02 사용자 지적("그런 공사가 필요한거였는데 그것만 빼고 검색하면 뭐냐"): 공고부터 낙찰까지 오래 걸린 공사가 낙찰
// 목록에서 통째로 빠져 있었다. 한 번만 하는 일 두 가지.
//   1. 놓쳤던 공고 자료와, 물량이 큰 공고의 원본 내역서 글을 로그로 꺼낸다(엑셀을 만들고 수량을 대조하기 위함).
//   2. 9/14부터 날짜마다 나라장터의 공사 낙찰 건수와 확인한 건수를 맞춰 보고, 빠진 것은 보관함에 넣는다.
import { gzipSync } from "node:zlib";
import { pool } from "@workspace/db";
import { extractSegments } from "./extract-runner";
import { awardNoticeNumber, buildDateRange, fetchAwardsForDate, selectCandidates } from "./daily-scan";
import { logger } from "./logger";
import { groupMissedNotices, isLongWait, loadMissedRows } from "./missed-report";
import { addPendingNotices, ensureOneOffTable } from "./pending-store";
import { resolveMatchAttachmentPath } from "./scan-storage";
import { getAppSettings } from "./settings";

const JOB = "award-audit-2027-01-02";
const CHUNK = 7000;

async function once(step: string, work: () => Promise<unknown>): Promise<void> {
  const { rows } = await pool.query("SELECT 1 FROM one_off_job_steps WHERE job = $1 AND step = $2", [JOB, step]);
  if (rows.length > 0) return;
  const result = await work();
  await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [JOB, step, JSON.stringify(result ?? null)]);
}

/** 긴 자료를 로그 여러 줄로 나눠 남긴다(로그 한 줄이 길면 한글이 중간에 깨진다). */
function dump(name: string, data: unknown): void {
  const text = gzipSync(JSON.stringify(data)).toString("base64");
  const parts = Math.ceil(text.length / CHUNK);
  for (let i = 0; i < parts; i += 1) logger.info({ name, part: i + 1, parts, data: text.slice(i * CHUNK, (i + 1) * CHUNK) }, "자료 꺼내기");
}

async function exportMissed(): Promise<unknown> {
  const rows = await loadMissedRows();
  dump("missed", rows.map((row) => ({ ...row, surroundingText: (row.surroundingText ?? "").slice(0, 600) })));
  const top = groupMissedNotices(rows).filter((notice) => notice.aside === null && isLongWait(notice)).slice(0, 14);
  const original = [];
  for (const notice of top) {
    const files = new Map(notice.rows.filter((row) => row.storedPath).map((row) => [row.storedPath!, row.fileName]));
    for (const [stored, fileName] of files) {
      try {
        const segments = await extractSegments(await resolveMatchAttachmentPath(stored));
        const lines = segments.map((segment) => segment.itemContext ?? segment.text).filter((line) => line.replace(/\s+/g, "").includes("부직포"));
        original.push({ notice: notice.rows[0]!.noticeNumber, fileName, lines: [...new Set(lines)].slice(0, 80).map((line) => line.slice(0, 260)) });
      } catch (error) {
        original.push({ notice: notice.rows[0]!.noticeNumber, fileName, error: String(error).slice(0, 200) });
      }
    }
  }
  dump("original", original);
  return { rows: rows.length, files: original.length };
}

interface DayCount {
  /** 등록일로 받은 공사 낙찰 공고 / 개찰일로만 나온 것 */
  listed: number;
  onlyByOpening: number;
  excluded: number;
  checked: number;
  /** 12/31 전에 첨부까지 받아 확인한 것 */
  checkedBefore: number;
  pending: number;
  unchecked: number;
  /** 공고 뒤 14일 넘어 낙찰된 것 / 그 가운데 확인한 것 */
  long: number;
  longChecked: number;
}

async function compareAwards(): Promise<unknown> {
  const from = "2026-09-14";
  const to = "2027-01-01";
  const { rows: admins } = await pool.query<{ id: number }>("SELECT id FROM admin_users WHERE username = 'admin'");
  const adminId = admins[0]!.id;
  const settings = await getAppSettings(adminId);
  const awards = new Map<string, Record<string, unknown>>();
  const registered = new Set<string>();
  let noWinner = 0;
  let sample: unknown = null;
  const take = (items: Record<string, unknown>[], byOpening: boolean) => {
    const { confirmed } = selectCandidates(items, (day) => day >= from && day <= to, settings);
    for (const item of confirmed) {
      const key = awardNoticeNumber(item);
      if (!key) continue;
      if (!byOpening) registered.add(key);
      if (!awards.has(key)) awards.set(key, item);
    }
    if (!byOpening) noWinner += items.filter((item) => !String(item.bidwinnrNm ?? "").trim()).length;
  };
  for (const date of buildDateRange(from, "2027-01-02")) take(await fetchAwardsForDate(date, "공사"), false);
  for (const date of buildDateRange("2026-08-10", to)) {
    const items = await fetchAwardsForDate(date, "공사", "개찰");
    if (!sample && items[0]) sample = { asked: date.key, item: items[0] };
    take(items, true);
  }
  const keys = [...awards.keys()];
  const wanted = new Set(selectCandidates([...awards.values()], () => true, settings).candidates.map(awardNoticeNumber));
  const { rows: known } = await pool.query<{ key: string; checked: boolean; pending: boolean; cached: boolean; posted: string | null }>(
    `SELECT k AS key, c.key IS NOT NULL AS checked, p.key IS NOT NULL AS pending,
            COALESCE(d.detail_json ? '__atchFiles' OR COALESCE(d.detail_json->>'ntceSpecDocUrl1', '') <> '', false) AS cached,
            left(d.detail_json->>'bidNtceDt', 10) AS posted
       FROM unnest($2::text[]) AS k
       LEFT JOIN checked_notices c ON c.admin_user_id = $1 AND c.key = k
       LEFT JOIN pending_lookups p ON p.admin_user_id = $1 AND p.key = k
       LEFT JOIN notice_detail_cache d ON d.notice_number = k`,
    [adminId, keys],
  );
  const days: Record<string, DayCount> = {};
  const unchecked: { key: string; award: Record<string, unknown>; awardDate: string }[] = [];
  const onlyByOpening: string[] = [];
  for (const row of known) {
    const award = awards.get(row.key)!;
    const day = String(award.fnlSucsfDate).slice(0, 10);
    const count = (days[day] ??= { listed: 0, onlyByOpening: 0, excluded: 0, checked: 0, checkedBefore: 0, pending: 0, unchecked: 0, long: 0, longChecked: 0 });
    if (registered.has(row.key)) count.listed += 1;
    else {
      count.onlyByOpening += 1;
      onlyByOpening.push(`${row.key} ${day} ${String(award.bidNtceNm ?? "").slice(0, 40)}`);
    }
    const long = row.posted !== null && Date.parse(day) - Date.parse(row.posted) > 14 * 86_400_000;
    if (long) count.long += 1;
    if (!wanted.has(row.key)) count.excluded += 1;
    else if (row.pending) count.pending += 1;
    else if (row.checked || row.cached) {
      if (row.checked) count.checked += 1;
      else count.checkedBefore += 1;
      if (long) count.longChecked += 1;
    } else {
      count.unchecked += 1;
      unchecked.push({ key: row.key, award, awardDate: day });
    }
  }
  const added = await addPendingNotices(adminId, "공사", "backlog", unchecked, "낙찰 건수 맞춰 보기에서 찾음");
  const total = Object.values(days).reduce((sum, day) => {
    for (const [name, value] of Object.entries(day)) sum[name] = (sum[name] ?? 0) + value;
    return sum;
  }, {} as Record<string, number>);
  const result = { total, noWinner, added, onlyByOpening: onlyByOpening.slice(0, 40), unchecked: unchecked.slice(0, 30).map((row) => `${row.key} ${row.awardDate}`) };
  logger.info({ ...result, sample }, "공사 낙찰 건수 맞춰 보기");
  for (const month of [...new Set(Object.keys(days).map((day) => day.slice(0, 7)))].sort()) {
    logger.info({ month, days: Object.entries(days).filter(([day]) => day.startsWith(month)).sort().map(([day, c]) => `${day.slice(5)} ${Object.values(c).join("/")}`) }, "공사 낙찰 건수 맞춰 보기: 날짜별(목록/개찰일로만/제외/확인/12-31 전 확인/다시 볼 것/못 봄/14일 초과/그중 확인)");
  }
  return result;
}

export function startAwardAudit(): void {
  void (async () => {
    await ensureOneOffTable();
    await once("missed-export", exportMissed);
    await once("compare", compareAwards);
  })().catch((error) => logger.error({ err: error }, "낙찰 건수 맞춰 보기 실패"));
}

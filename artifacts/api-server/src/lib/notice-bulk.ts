// 공고 상세와 첨부 목록을 하루치씩 묶어 받는다(2026-12-31).
//
// 상세 조회는 기능마다 하루 1,000번뿐인데 공고마다 한 번씩 불러, 낙찰 400건이면 400번이 들었다. 같은 기능을
// "공고게시일" 기준(inqryDiv=1)으로 부르면 한 번에 999건씩 온다. 낙찰 목록에는 게시일이 없으므로, 이미 받아 둔 공고의
// 번호와 게시일로 어느 날 올라온 공고인지 어림하고(번호는 올라온 순서대로 붙는다), 여러 건이 몰린 날만 묶어 받는다.
// 못 찾은 것은 예전처럼 한 건씩 부르므로, 묶어 받기가 실패해도 빠지는 공고는 없다.
import { pool } from "@workspace/db";
import { QuotaExceededError } from "./api-quota";
import {
  ATCH_FILES_KEY,
  attachmentFilesOf,
  BID_PUBLIC_INFO_BASE,
  fetchAttachmentFileList,
  formatServiceKey,
  lacksAttachmentList,
  normalizeItems,
  readDataGoKrPayload,
  requestBuffer,
} from "./bid-processing";
import { logger } from "./logger";

export type BulkSource = "물품" | "용역" | "공사";
const DETAIL_URL: Record<BulkSource, string> = {
  공사: `${BID_PUBLIC_INFO_BASE}/getBidPblancListInfoCnstwk02`,
  물품: `${BID_PUBLIC_INFO_BASE}/getBidPblancListInfoThng02`,
  용역: `${BID_PUBLIC_INFO_BASE}/getBidPblancListInfoServc02`,
};
const ATTACHMENT_URL = `${BID_PUBLIC_INFO_BASE}/getBidPblancListInfoAtchFileInfo02`;
const BSNS_DIV: Record<BulkSource, "1" | "3" | "5"> = { 물품: "1", 공사: "3", 용역: "5" };
export const lookupUrls = (source: BulkSource): string[] => [DETAIL_URL[source], ATTACHMENT_URL];

const PAGE_ROWS = 999;
const MAX_PAGES = 30;
/** 하루에 이만큼은 몰려 있어야 묶어 받는 편이 싸다(상세는 하루 1~2쪽, 첨부 목록은 4~8쪽). */
const MIN_DETAILS_PER_DAY = 4;
const MIN_ATTACHMENTS_PER_DAY = 10;
/** 묶어 받았는데 찾는 공고가 거의 없는 날이 이만큼 이어지면 그만둔다. */
const MAX_POOR_DAYS = 3;

const numberOf = (noticeNumber: string): number | null => {
  const match = /^R(\d{2})BK(\d{8})/.exec(noticeNumber);
  return match ? Number(match[1]) * 1e8 + Number(match[2]) : null;
};
export const noticeKey = (item: Record<string, unknown>): string =>
  `${String(item.bidNtceNo ?? "").trim()}-${String(item.bidNtceOrd ?? "0").trim().padStart(3, "0")}`;
const dayOf = (value: unknown): string | null => /^\d{4}-\d{2}-\d{2}/.exec(String(value ?? "").trim())?.[0] ?? null;

/** 번호가 가장 가까운, 이미 아는 공고의 게시일로 어림해 날짜별로 묶는다. 많이 몰린 날부터. */
export function planDays(wanted: string[], known: { noticeNumber: string; day: string }[], minPerDay: number): { day: string; notices: string[] }[] {
  const anchors = known
    .map((row) => ({ n: numberOf(row.noticeNumber), day: row.day }))
    .filter((row): row is { n: number; day: string } => row.n !== null)
    .sort((a, b) => a.n - b.n);
  if (anchors.length === 0) return [];
  const days = new Map<string, string[]>();
  for (const notice of wanted) {
    const n = numberOf(notice);
    if (n === null) continue;
    let low = 0;
    let high = anchors.length - 1;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (anchors[middle]!.n < n) low = middle + 1;
      else high = middle;
    }
    const after = anchors[low]!;
    const before = anchors[Math.max(0, low - 1)]!;
    const nearest = Math.abs(after.n - n) < Math.abs(before.n - n) ? after : before;
    days.set(nearest.day, [...(days.get(nearest.day) ?? []), notice]);
  }
  return [...days]
    .map(([day, notices]) => ({ day, notices }))
    .filter((plan) => plan.notices.length >= minPerDay)
    .sort((a, b) => b.notices.length - a.notices.length);
}

async function fetchDay(baseUrl: string, day: string, extra: string, mayCall: (url: string) => boolean): Promise<Record<string, unknown>[] | null> {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key) throw new Error("DATA_GO_KR_SERVICE_KEY가 설정되지 않았습니다.");
  const compact = day.replaceAll("-", "");
  const items: Record<string, unknown>[] = [];
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    if (!mayCall(baseUrl)) return null;
    const query = [
      `serviceKey=${formatServiceKey(key)}`,
      `pageNo=${page}`,
      `numOfRows=${PAGE_ROWS}`,
      "inqryDiv=1",
      `inqryBgnDt=${compact}0000`,
      `inqryEndDt=${compact}2359`,
      extra,
      "type=json",
    ]
      .filter(Boolean)
      .join("&");
    const payload = readDataGoKrPayload(await requestBuffer(`${baseUrl}?${query}`), "하루치 묶음 조회");
    items.push(...normalizeItems(payload));
    const body = ((payload.response as Record<string, unknown>)?.body ?? {}) as Record<string, unknown>;
    pages = Math.max(1, Math.ceil(Number(body.totalCount ?? 0) / PAGE_ROWS));
    if (pages > MAX_PAGES) throw new Error(`하루치가 너무 많음(${pages}쪽)`);
  }
  return items;
}

/**
 * 묶어 받은 첨부 목록이 한 건씩 받은 것과 같은지 업무구분마다 처음 한 번 맞춰 본다. 다르면 이 서버에서는 쓰지 않는다.
 * 찾는 공고가 그날 목록에 하나도 없으면(원래 첨부가 없는 공고들) 맞춰 볼 것이 없으므로 정하지 않고 다음에 다시 본다.
 */
const attachmentBulk = new Map<BulkSource, "ok" | "off">();

export interface PrefetchStats {
  wanted: number;
  detailDays: number;
  details: number;
  attachmentDays: number;
  attachments: number;
  stopped: string | null;
}

/**
 * 상세나 첨부 목록을 아직 못 받은 공고를 묶어 받아 저장해 둔다. 여기서 못 받은 것은 호출한 쪽이 한 건씩 받는다.
 * 실패해도 예외를 올리지 않는다.
 */
export async function prefetchNotices(
  source: BulkSource,
  noticeNumbers: string[],
  io: {
    load: (noticeNumbers: string[]) => Promise<Map<string, Record<string, unknown>>>;
    save: (noticeNumber: string, detail: Record<string, unknown>) => Promise<void>;
    known: (from: string, to: string) => Promise<{ noticeNumber: string; day: string }[]>;
    mayCall?: (url: string) => boolean;
  },
): Promise<PrefetchStats> {
  const mayCall = io.mayCall ?? (() => true);
  const wanted = [...new Set(noticeNumbers)].filter((notice) => numberOf(notice) !== null);
  const stats: PrefetchStats = { wanted: wanted.length, detailDays: 0, details: 0, attachmentDays: 0, attachments: 0, stopped: null };
  if (wanted.length < MIN_DETAILS_PER_DAY) return stats;
  const details = await io.load(wanted);
  try {
    const missing = new Set(wanted.filter((notice) => !details.has(notice)));
    if (missing.size >= MIN_DETAILS_PER_DAY) {
      const sorted = [...missing].sort();
      let poor = 0;
      for (const plan of planDays(sorted, await io.known(sorted[0]!, sorted[sorted.length - 1]!), MIN_DETAILS_PER_DAY)) {
        if (plan.notices.filter((notice) => missing.has(notice)).length < MIN_DETAILS_PER_DAY) continue;
        const items = await fetchDay(DETAIL_URL[source], plan.day, "", mayCall);
        if (!items) break;
        stats.detailDays += 1;
        let hits = 0;
        for (const item of items) {
          const notice = noticeKey(item);
          if (!missing.has(notice)) continue;
          await io.save(notice, item);
          details.set(notice, item);
          missing.delete(notice);
          hits += 1;
        }
        stats.details += hits;
        poor = hits < MIN_DETAILS_PER_DAY / 2 ? poor + 1 : 0;
        if (poor >= MAX_POOR_DAYS) {
          stats.stopped = "묶어 받은 날에 찾는 공고가 거의 없음";
          break;
        }
      }
    }
  } catch (error) {
    stats.stopped = error instanceof Error ? error.message.slice(0, 200) : String(error);
    if (!(error instanceof QuotaExceededError)) logger.warn({ err: error, source }, "공고 상세 묶어 받기 실패(한 건씩 받음)");
  }

  try {
    const byDay = new Map<string, string[]>();
    for (const notice of wanted) {
      const detail = details.get(notice);
      const day = detail && lacksAttachmentList(detail) ? dayOf(detail.bidNtceDt) : null;
      if (day) byDay.set(day, [...(byDay.get(day) ?? []), notice]);
    }
    let empty = 0;
    for (const [day, notices] of [...byDay].sort((a, b) => b[1].length - a[1].length)) {
      if (attachmentBulk.get(source) === "off" || notices.length < MIN_ATTACHMENTS_PER_DAY) break;
      const items = await fetchDay(ATTACHMENT_URL, day, `bsnsDivCd=${BSNS_DIV[source]}`, mayCall);
      if (!items) break;
      stats.attachmentDays += 1;
      const rows = new Map<string, Record<string, unknown>[]>();
      for (const item of items) {
        const notice = noticeKey(item);
        const list = rows.get(notice);
        if (list) list.push(item);
        else rows.set(notice, [item]);
      }
      const found = notices.filter((notice) => attachmentFilesOf(rows.get(notice) ?? []).length > 0);
      const sample = found[0];
      empty = sample ? 0 : empty + 1;
      if (!sample) {
        logger.info({ source, day, rows: items.length, asked: notices.length }, "첨부 목록 묶어 받기: 찾는 공고가 없음");
        if (empty >= MAX_POOR_DAYS) break;
        continue;
      }
      if (!attachmentBulk.has(source)) {
        const single = await fetchAttachmentFileList(sample.slice(0, -4), sample.slice(-3), BSNS_DIV[source]);
        const urls = (files: { url: string }[]) => files.map((file) => file.url).sort().join("\n");
        const same = urls(single) === urls(attachmentFilesOf(rows.get(sample) ?? []));
        attachmentBulk.set(source, same ? "ok" : "off");
        logger.info({ source, day, rows: items.length, asked: notices.length, found: found.length, same }, "첨부 목록 묶어 받기 확인");
        if (!same) break;
      }
      for (const notice of found) {
        const detail = details.get(notice)!;
        // 이 날 목록에 행이 없는 공고는 "첨부 없음"으로 적지 않고 남겨 한 건씩 확인한다.
        detail[ATCH_FILES_KEY] = attachmentFilesOf(rows.get(notice)!);
        await io.save(notice, detail);
        stats.attachments += 1;
      }
    }
  } catch (error) {
    stats.stopped ??= error instanceof Error ? error.message.slice(0, 200) : String(error);
    if (!(error instanceof QuotaExceededError)) logger.warn({ err: error, source }, "첨부 목록 묶어 받기 실패(한 건씩 받음)");
  }
  return stats;
}

/** 저장해 둔 상세에서 번호와 게시일을 뽑는다. 전부 읽으면 무거우므로 일부만 쓴다. */
export async function knownNoticeDays(from: string, to: string): Promise<{ noticeNumber: string; day: string }[]> {
  const { rows } = await pool.query<{ noticeNumber: string; day: string | null }>(
    `SELECT notice_number AS "noticeNumber", left(detail_json->>'bidNtceDt', 10) AS day
       FROM notice_detail_cache
      WHERE notice_number COLLATE "C" BETWEEN $1 AND $2 AND abs(hashtext(notice_number)) % 4 = 0
      LIMIT 20000`,
    [from, to],
  );
  return rows.filter((row): row is { noticeNumber: string; day: string } => dayOf(row.day) !== null);
}

export async function loadCachedDetails(noticeNumbers: string[]): Promise<Map<string, Record<string, unknown>>> {
  const { rows } = await pool.query<{ notice_number: string; detail_json: Record<string, unknown> }>(
    "SELECT notice_number, detail_json FROM notice_detail_cache WHERE notice_number = ANY($1)",
    [noticeNumbers],
  );
  return new Map(rows.map((row) => [row.notice_number, row.detail_json]));
}

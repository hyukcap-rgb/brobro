// 나라장터가 낙찰로 올린 공사 건수와 brog2b가 확인한 건수를 날마다 맞춰 본다(2027-01-02 사용자 지적: 공고부터 낙찰까지
// 오래 걸린 공사가 낙찰 목록에서 통째로 빠졌는데 석 달 넘게 아무도 몰랐다). 검색이 쓰는 목록(등록일)이 또 틀려도 드러나도록,
// 기준이 다른 목록(개찰일)도 받아 합친다. 2027-01-02에 9/14~1/1 낙찰분 37,606건으로 두 목록이 똑같음을 확인했다.
import { pool } from "@workspace/db";
import { awardNoticeNumber, buildDateRange, extractDateKey, fetchAwardsForDate, selectCandidates, type WorkSource } from "./daily-scan";
import { kstToday, shiftKstDate } from "./kr-holidays";
import { logger } from "./logger";
import { addPendingNotices, unseenKeys } from "./pending-store";
import type { AppSettingsView } from "./settings";

/** 낙찰일이 이만큼 지난 것까지 맞춰 본다. */
const AWARD_DAYS = 7;
/** 개찰한 뒤 낙찰까지 이보다 오래 걸린 건은 등록일 목록으로만 본다. */
const OPENING_DAYS = 45;
/** 확인한 공고를 빠짐없이 적기 시작한 낙찰일. 그 전 것은 2027-01-02에 따로 맞춰 봤다(못 본 것 0건). */
const RECORDED_SINCE = "2026-12-30";

export interface DayGap {
  day: string;
  awards: number;
  unseen: number;
}

/** 낙찰일마다 낙찰 건수와 못 본 건수. 못 본 것이 있는 날만 돌려준다. */
export function dayGaps(awards: { key: string; day: string }[], unseen: Set<string>): DayGap[] {
  const days = new Map<string, DayGap>();
  for (const { key, day } of awards) {
    const gap = days.get(day) ?? { day, awards: 0, unseen: 0 };
    gap.awards += 1;
    if (unseen.has(key)) gap.unseen += 1;
    days.set(day, gap);
  }
  return [...days.values()].filter((gap) => gap.unseen > 0).sort((a, b) => a.day.localeCompare(b.day));
}

export const gapAlert = (source: string, gaps: DayGap[]): string[] =>
  gaps.length === 0
    ? []
    : [
        `나라장터 ${source} 낙찰 건수와 확인한 건수가 다릅니다: ${gaps
          .map((gap) => `${Number(gap.day.slice(5, 7))}/${Number(gap.day.slice(8))} 낙찰 ${gap.awards.toLocaleString("ko-KR")}건 중 ${(gap.awards - gap.unseen).toLocaleString("ko-KR")}건 확인`)
          .join(", ")}. 못 본 공고는 오늘 자동으로 다시 봅니다.`,
      ];

/** 아침 검색이 끝난 뒤 최근 낙찰분을 맞춰 보고, 못 본 것은 다시 볼 목록에 넣고 메일에 적을 글을 돌려준다. */
export async function reconcileRecentAwards(adminUserId: number, settings: AppSettingsView, sources: WorkSource[], now = new Date()): Promise<string[]> {
  const today = kstToday(now);
  const yesterday = shiftKstDate(today, -1).key;
  const weekAgo = shiftKstDate(today, -AWARD_DAYS).key;
  const from = weekAgo > RECORDED_SINCE ? weekAgo : RECORDED_SINCE;
  const alerts: string[] = [];
  for (const source of sources) {
    const awards = new Map<string, { key: string; day: string; award: Record<string, unknown> }>();
    const take = (items: Record<string, unknown>[]) => {
      for (const award of selectCandidates(items, (day) => day >= from && day <= yesterday, settings).candidates) {
        const key = awardNoticeNumber(award);
        const day = extractDateKey(award.fnlSucsfDate);
        if (key && day && !awards.has(key)) awards.set(key, { key, day, award });
      }
    };
    for (const date of buildDateRange(from, today.key)) take(await fetchAwardsForDate(date, source));
    const listed = awards.size;
    for (const date of buildDateRange(shiftKstDate(today, -OPENING_DAYS).key, yesterday)) take(await fetchAwardsForDate(date, source, "개찰"));
    const rows = [...awards.values()];
    const unseen = await unseenKeys(adminUserId, [...awards.keys()]);
    const gaps = dayGaps(rows, unseen);
    await addPendingNotices(adminUserId, source, "daily", rows.filter((row) => unseen.has(row.key)).map((row) => ({ key: row.key, award: row.award, awardDate: row.day })), "낙찰 건수 맞춰 보기에서 찾음");
    logger.info({ adminUserId, source, from, to: yesterday, awards: rows.length, onlyByOpening: rows.length - listed, unseen: unseen.size, gaps }, "낙찰 건수 맞춰 보기: 매일");
    alerts.push(...gapAlert(source, gaps));
  }
  return alerts;
}

/**
 * 한 번만: 9/14~10/29 낙찰 공사는 고치기 전 프로그램으로만 봤다(10/30 뒤는 12/30에 다시 봤다). 아직 부직포로 나온 적이 없는
 * 것을 고친 프로그램으로 다시 읽도록 남긴다. 상세와 첨부 목록은 저장돼 있어 나라장터 조회 한도를 쓰지 않는다.
 */
export async function queueOldReads(): Promise<{ awards: number; queued: number }> {
  const { rows: admins } = await pool.query<{ id: number }>("SELECT id FROM admin_users WHERE username = 'admin'");
  const adminId = admins[0]!.id;
  const awards = new Map<string, { key: string; award: Record<string, unknown>; awardDate: string }>();
  for (const date of buildDateRange("2026-09-14", "2026-10-31")) {
    for (const award of await fetchAwardsForDate(date, "공사")) {
      const key = awardNoticeNumber(award);
      const day = extractDateKey(award.fnlSucsfDate);
      if (key && day && day >= "2026-09-14" && day <= "2026-10-29" && String(award.bidwinnrNm ?? "").trim()) awards.set(key, { key, award, awardDate: day });
    }
  }
  const unseen = await unseenKeys(adminId, [...awards.keys()]);
  const { rows: found } = await pool.query<{ key: string }>(
    "SELECT DISTINCT notice_number AS key FROM awarded_matches WHERE admin_user_id = $1 AND matched_keyword <> '사용자지정' AND notice_number = ANY($2)",
    [adminId, [...unseen]],
  );
  for (const row of found) unseen.delete(row.key);
  const queued = await addPendingNotices(adminId, "공사", "backlog", [...awards.values()].filter((row) => unseen.has(row.key)), "고친 프로그램으로 다시 읽기");
  const result = { awards: awards.size, queued };
  logger.info(result, "9/14~10/29 낙찰 공사를 고친 프로그램으로 다시 읽도록 남김");
  return result;
}

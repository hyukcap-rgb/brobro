// 나라장터가 낙찰로 올린 공고 수와 brog2b가 결론을 낸 수를 날마다 맞춰 본다(2027-01-02 사용자 지적: 공고부터 낙찰까지
// 오래 걸린 공사가 낙찰 목록에서 통째로 빠졌는데 석 달 넘게 아무도 몰랐다). 검색이 쓰는 목록(등록일)이 또 틀려도 드러나도록,
// 기준이 다른 목록(개찰일)도 받아 합친다. 2027-01-02에 9/14~1/1 낙찰분 37,606건으로 두 목록이 똑같음을 확인했다.
// 설계는 docs/missed-notice-design.md의 1번과 2번.
import { awardNoticeNumber, BELOW_MIN_BUDGET, buildDateRange, extractDateKey, fetchAwardsForDate, selectCandidates, type WorkSource } from "./daily-scan";
import { kstToday, shiftKstDate } from "./kr-holidays";
import { logger } from "./logger";
import { describeDay, loadStates, logReviewList, recordOutcome, settleDays, type DaySettlement } from "./notice-outcomes";
import { addPendingNotices } from "./pending-store";
import type { AppSettingsView } from "./settings";

/** 낙찰일이 이만큼 지난 것까지 맞춰 본다. */
const AWARD_DAYS = 7;
/** 개찰한 뒤 낙찰까지 이보다 오래 걸린 건은 등록일 목록으로만 본다. */
const OPENING_DAYS = 45;
/** 맞춰 보기를 시작한 낙찰일. 그 전 것은 2027-01-02에 따로 맞춰 봤다(못 본 것 0건). */
const RECORDED_SINCE = "2026-12-30";

export const gapAlert = (source: string, days: DaySettlement[]): string[] => {
  const gaps = days.filter((day) => day.missing > 0);
  return gaps.length === 0
    ? []
    : [
        `나라장터 ${source} 낙찰 건수와 확인한 건수가 다릅니다: ${gaps
          .map((gap) => `${Number(gap.day.slice(5, 7))}/${Number(gap.day.slice(8))} 낙찰 ${gap.received.toLocaleString("ko-KR")}건 중 ${(gap.received - gap.missing).toLocaleString("ko-KR")}건 확인`)
          .join(", ")}. 못 본 공고는 오늘 자동으로 다시 봅니다.`,
      ];
};

interface Row {
  key: string;
  day: string;
  award: Record<string, unknown>;
  /** 설정한 최소 공사 규모에 못 미쳐 보지 않는 공고. */
  tooSmall: boolean;
}
/** 마지막으로 맞춰 본 목록. 다시 보기가 끝난 뒤 나라장터를 또 부르지 않고 결론만 다시 센다. */
const lastLists = new Map<string, { adminUserId: number; source: WorkSource; rows: Row[] }>();

async function settle(adminUserId: number, rows: Row[]): Promise<DaySettlement[]> {
  const { outcomes, waiting } = await loadStates(adminUserId, rows.map((row) => row.key));
  return settleDays(rows, outcomes, waiting);
}

/** 최근 낙찰분을 맞춰 보고, 결론이 없는 공고는 다시 볼 목록에 넣는다. byOpening이면 개찰일 목록까지 받아 합친다. */
export async function reconcileRecentAwards(
  adminUserId: number,
  settings: AppSettingsView,
  sources: WorkSource[],
  byOpening: boolean,
  now = new Date(),
): Promise<{ alerts: string[]; days: { source: WorkSource; settled: DaySettlement[] }[] }> {
  const today = kstToday(now);
  const yesterday = shiftKstDate(today, -1).key;
  const weekAgo = shiftKstDate(today, -AWARD_DAYS).key;
  const from = weekAgo > RECORDED_SINCE ? weekAgo : RECORDED_SINCE;
  const alerts: string[] = [];
  const days: { source: WorkSource; settled: DaySettlement[] }[] = [];
  for (const source of sources) {
    const awards = new Map<string, Row>();
    let noNumber = 0;
    const take = (items: Record<string, unknown>[]) => {
      const { confirmed, candidates } = selectCandidates(items, (day) => day >= from && day <= yesterday, settings);
      const wanted = new Set(candidates);
      for (const award of confirmed) {
        const key = awardNoticeNumber(award);
        const day = extractDateKey(award.fnlSucsfDate)!;
        if (!key) noNumber += 1;
        // 낙찰자가 여럿인 공고는 한 건으로 센다. 그 가운데 하나라도 볼 대상이면 본다.
        else if (!awards.has(key) || (awards.get(key)!.tooSmall && wanted.has(award))) awards.set(key, { key, day, award, tooSmall: !wanted.has(award) });
      }
    };
    for (const date of buildDateRange(from, today.key)) take(await fetchAwardsForDate(date, source));
    const listed = awards.size;
    if (byOpening) for (const date of buildDateRange(shiftKstDate(today, -OPENING_DAYS).key, yesterday)) take(await fetchAwardsForDate(date, source, "개찰"));
    const rows = [...awards.values()];
    lastLists.set(`${adminUserId}:${source}`, { adminUserId, source, rows });
    const { outcomes, waiting } = await loadStates(adminUserId, rows.map((row) => row.key));
    const missing = rows.filter((row) => !outcomes.has(row.key) && !waiting.has(row.key));
    for (const row of missing.filter((row) => row.tooSmall)) {
      await recordOutcome({ adminUserId, key: row.key, source, awardDate: row.day, outcome: "excluded", reason: BELOW_MIN_BUDGET, award: row.award, detail: null, runId: null });
      outcomes.set(row.key, "excluded");
    }
    const unseen = missing.filter((row) => !row.tooSmall);
    const settled = settleDays(rows, outcomes, waiting);
    await addPendingNotices(adminUserId, source, "daily", unseen.map((row) => ({ key: row.key, award: row.award, awardDate: row.day })), "낙찰 건수 맞춰 보기에서 찾음");
    logger.info(
      { adminUserId, source, from, to: yesterday, awards: rows.length, onlyByOpening: byOpening ? rows.length - listed : null, unseen: unseen.length, noNumber, days: settled.map((day) => describeDay(source, day)) },
      "낙찰 건수 맞춰 보기: 매일",
    );
    alerts.push(...gapAlert(source, settled));
    if (noNumber > 0) alerts.push(`나라장터가 공고번호 없이 보낸 낙찰 건이 ${noNumber}건 있어 확인하지 못했습니다.`);
    days.push({ source, settled });
  }
  return { alerts, days };
}

/** 다시 보기가 끝난 뒤 결론별 합계를 로그에 남긴다. */
export async function logSettlement(): Promise<void> {
  for (const { adminUserId, source, rows } of lastLists.values()) {
    logger.info({ adminUserId, source, days: (await settle(adminUserId, rows)).map((day) => describeDay(source, day)) }, "낙찰 공고 결론별 합계");
    await logReviewList(adminUserId, rows.map((row) => row.key));
  }
}

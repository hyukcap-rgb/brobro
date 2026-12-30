// 건수 급감 알림(2026-12-30 사용자 승인). 매일 검색이 "정상 완료"로 끝나도 찾은 건수가 평소보다 크게 줄면 알린다.
//
// 기준은 2026-09-14~12-29 실제 기록으로 정했다. 부직포 공고는 영업일 하루 평균 6건쯤이고 하루만 보면 0건도 나온다
// (10/2). 그래서 하루가 아니라 최근 5영업일 합을 본다. 11월 초 급감(하루 6건 → 1~2건)은 이 기준이면 며칠 안에
// 걸리고, 그 전 두 달에는 한 번도 울리지 않는다. 주말·공휴일만 검색한 날은 아예 판정하지 않는다.
import { pool } from "@workspace/db";
import { isNonBusinessDay, type KstDate } from "./kr-holidays";

/** 매일 검색 한 번. dates는 그 검색이 본 낙찰일. */
export interface VolumeUnit {
  dates: string[];
  awards: number;
  notices: number;
}

const WINDOW = 5;
const BASE_UNITS = 40;
const MIN_BASE_UNITS = 15;
/** 최근 5영업일 합이 평소의 40% 이하. */
const DROP_RATIO = 0.4;
/** 낙찰 목록 자체가 평소(중앙값)의 35% 미만. */
const AWARD_RATIO = 0.35;

function toKstDate(key: string): KstDate {
  const [year = 0, month = 0, day = 0] = key.split("-").map(Number);
  return { key, compact: key.replace(/-/g, ""), year, month, day, weekday: new Date(`${key}T12:00:00Z`).getUTCDay() };
}
export const businessDaysOf = (dates: string[]): number => dates.filter((key) => !isNonBusinessDay(toKstDate(key))).length;

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

/** units는 오래된 것부터, 마지막이 이번 검색. 알릴 것이 없으면 빈 배열. */
export function judgeVolume(units: VolumeUnit[]): string[] {
  const current = units[units.length - 1];
  if (!current || businessDaysOf(current.dates) === 0) return [];
  const business = units.filter((unit) => businessDaysOf(unit.dates) > 0);
  const alerts: string[] = [];

  const before = business.slice(0, -1).slice(-BASE_UNITS);
  if (before.length >= MIN_BASE_UNITS) {
    const usual = median(before.map((unit) => unit.awards));
    if (usual >= 50 && current.awards < usual * AWARD_RATIO) {
      alerts.push(
        `낙찰 목록이 ${current.awards.toLocaleString("ko-KR")}건뿐입니다(평소 영업일 ${usual.toLocaleString("ko-KR")}건 안팎). 나라장터에서 목록을 덜 받았을 수 있습니다.`,
      );
    }
  }

  const recent = business.slice(-WINDOW);
  const base = business.slice(0, -WINDOW).slice(-BASE_UNITS);
  if (recent.length === WINDOW && base.length >= MIN_BASE_UNITS) {
    const perDay = sum(base.map((unit) => unit.notices)) / base.length;
    const perAward = sum(base.map((unit) => unit.notices)) / Math.max(1, sum(base.map((unit) => unit.awards)));
    // 낙찰 자체가 줄어든 때(연휴 앞뒤 등)는 기대 건수도 함께 낮춘다.
    const expectedOf = (list: VolumeUnit[]) => Math.min(perDay * list.length, perAward * sum(list.map((unit) => unit.awards)));
    const expected = expectedOf(recent);
    const found = sum(recent.map((unit) => unit.notices));
    const lastTwo = recent.slice(-2);
    if (expected >= 5 && found <= expected * DROP_RATIO) {
      alerts.push(`최근 5영업일에 부직포 공고를 ${found}건 찾았습니다. 평소라면 ${Math.round(expected)}건쯤입니다. 검색이 놓치고 있을 수 있습니다.`);
    } else if (lastTwo.every((unit) => unit.notices === 0) && expectedOf(lastTwo) >= 6) {
      alerts.push(`2영업일 연속 부직포 공고가 0건입니다. 평소라면 ${Math.round(expectedOf(lastTwo))}건쯤입니다.`);
    }
  }
  return alerts;
}

/** 이 계정의 매일 검색 기록. 공고 수는 낙찰일로 세어, 나중에 다시 검색해 찾은 것도 평소 건수에 들어간다. */
export async function loadVolumeUnits(adminUserId: number, upToRunId: number): Promise<VolumeUnit[]> {
  const { rows } = await pool.query<{ dates: string[]; awards: number; notices: number }>(
    `SELECT r.target_dates AS dates, r.awards_found AS awards,
            (SELECT count(DISTINCT m.notice_number)::int FROM awarded_matches m
              WHERE m.admin_user_id = r.admin_user_id AND m.matched_keyword <> '사용자지정'
                AND r.target_dates ? left(m.award_date, 10)) AS notices
       FROM daily_scan_runs r
      WHERE r.admin_user_id = $1 AND r.trigger_type = 'schedule' AND r.status = 'completed' AND r.id <= $2
      ORDER BY r.id DESC LIMIT 80`,
    [adminUserId, upToRunId],
  );
  return rows.reverse();
}

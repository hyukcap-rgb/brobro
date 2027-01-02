// 자동 검색을 꺼 둔 계정(2027-01-02 사용자 답: msjbro를 지금도 쓰느냐는 물음에 "안써").
// 매일 07시 자동 검색과 그 검색이 못 본 공고 다시 보기를 하지 않는다. 계정, 설정, 이미 찾은 결과, 보관함은 그대로 두고
// 로그인해서 직접 돌리는 검색도 된다. 다시 켜려면 아래 목록에서 이름을 빼면 된다.
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { getAppSettings } from "./settings";

export const AUTO_SCAN_OFF: readonly string[] = ["msjbro"];

export function splitAutoScan<T extends { username: string }>(accounts: T[]): { on: T[]; off: T[] } {
  return {
    on: accounts.filter((account) => !AUTO_SCAN_OFF.includes(account.username)),
    off: accounts.filter((account) => AUTO_SCAN_OFF.includes(account.username)),
  };
}

/** 서버가 뜰 때 계정별 검색 범위와, 꺼 둔 계정에서만 나온 결과가 얼마나 되는지 로그에 남긴다(메일 주소는 남기지 않는다). */
export async function logAutoScanScope(): Promise<void> {
  const { rows: admins } = await pool.query<{ id: number; username: string }>("SELECT id, username FROM admin_users ORDER BY id");
  for (const admin of admins) {
    const { notificationEmails: _emails, ...scope } = await getAppSettings(admin.id);
    const { rows: total } = await pool.query("SELECT count(*)::int AS matches, count(DISTINCT notice_number)::int AS notices FROM awarded_matches WHERE admin_user_id = $1", [admin.id]);
    logger.info({ username: admin.username, autoScan: !AUTO_SCAN_OFF.includes(admin.username), ...scope, ...total[0] }, "계정별 검색 범위");
  }
  const { rows } = await pool.query(
    `SELECT u.username, m.work_category AS "workCategory", m.matched_keyword AS keyword, count(DISTINCT m.notice_number)::int AS notices,
            count(DISTINCT m.notice_number) FILTER (WHERE o.notice_number IS NULL)::int AS "onlyHere",
            (array_agg(DISTINCT m.notice_name) FILTER (WHERE o.notice_number IS NULL))[1:8] AS samples
       FROM awarded_matches m
       JOIN admin_users u ON u.id = m.admin_user_id
       LEFT JOIN (SELECT DISTINCT a.notice_number FROM awarded_matches a JOIN admin_users au ON au.id = a.admin_user_id
                   WHERE NOT au.username = ANY($1)) o ON o.notice_number = m.notice_number
      WHERE u.username = ANY($1)
      GROUP BY 1, 2, 3 ORDER BY 5 DESC LIMIT 40`,
    [AUTO_SCAN_OFF],
  );
  logger.info({ results: rows }, "자동 검색을 꺼 둔 계정에서만 나온 결과");
}

// 한 번만 하는 조사(2027-01-02): 첨부에 공고문만 있는 공사의 내역서를 나라장터의 다른 기능에서 받을 수 있는지 본다.
// 결과를 로그로 확인하면 지운다.
import { pool } from "@workspace/db";
import { BID_PUBLIC_INFO_BASE, formatServiceKey, requestBuffer } from "./bid-processing";
import { logger } from "./logger";

const OPERATIONS = ["getBidPblancListInfoEorderAtchFileInfo02", "getBidPblancListInfoEorderAtchFileInfo", "getBidPblancListInfoAtchFileInfo02"];

export async function probeSpecSources(): Promise<void> {
  const key = process.env.DATA_GO_KR_SERVICE_KEY;
  if (!key) return;
  const { rows } = await pool.query<{ key: string; detail: Record<string, unknown> }>(
    `SELECT o.key, d.detail_json AS detail FROM notice_outcomes o JOIN notice_detail_cache d ON d.notice_number = o.key
      WHERE o.outcome = 'no_boq' AND o.source = '공사' ORDER BY o.amount DESC NULLS LAST LIMIT 6`,
  );
  for (const { key: notice, detail } of rows) {
    const filled = Object.fromEntries(Object.entries(detail).filter(([name, value]) => String(value ?? "").trim() !== "" && /url|file|dtl|spec|doc|Yn$/i.test(name)).map(([name, value]) => [name, String(typeof value === "object" ? JSON.stringify(value) : value).slice(0, 300)]));
    const answers: Record<string, string> = {};
    for (const operation of OPERATIONS) {
      const query = `serviceKey=${formatServiceKey(key)}&pageNo=1&numOfRows=50&inqryDiv=2&bidNtceNo=${notice.slice(0, -4)}&bidNtceOrd=${notice.slice(-3)}&type=json`;
      answers[operation] = await requestBuffer(`${BID_PUBLIC_INFO_BASE}/${operation}?${query}`).then((response) => `${response.status} ${response.body.toString("utf8").slice(0, 1500)}`, (error) => `오류 ${String(error).slice(0, 200)}`);
    }
    logger.info({ notice, filled, answers }, "내역서 받을 곳 조사");
  }
}

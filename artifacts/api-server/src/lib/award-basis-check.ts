// 일회성 확인(2026-12-31): 낙찰 목록의 조회구분별로 무엇이 오는지 재서 로그에만 남긴다. 확인 뒤 지운다.
import { pool } from "@workspace/db";
import { formatServiceKey, normalizeItems, readDataGoKrPayload, requestBuffer } from "./bid-processing";
import { awardNoticeNumber } from "./daily-scan";
import { logger } from "./logger";

async function list(div: string, day: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (let page = 1, pages = 1; page <= pages; page += 1) {
    const query = [`serviceKey=${formatServiceKey(process.env.DATA_GO_KR_SERVICE_KEY ?? "")}`, `pageNo=${page}`, "numOfRows=999", `inqryDiv=${div}`, `inqryBgnDt=${day}0000`, `inqryEndDt=${day}2359`, "type=json"].join("&");
    const payload = readDataGoKrPayload(await requestBuffer(`https://apis.data.go.kr/1230000/as/ScsbidInfoService/getScsbidListSttusCnstwk?${query}`), "확인");
    items.push(...normalizeItems(payload));
    pages = Math.ceil(Number(((payload.response as Record<string, any>).body ?? {}).totalCount ?? 0) / 999);
  }
  return items;
}
const tally = (values: string[]) => Object.fromEntries(Object.entries(values.reduce<Record<string, number>>((all, v) => ({ ...all, [v]: (all[v] ?? 0) + 1 }), {})).sort().slice(-25));
const day = (value: unknown) => String(value ?? "").slice(0, 10);

export async function checkAwardBasis(): Promise<void> {
  for (const div of ["1", "2", "3"]) {
    const items = await list(div, "20261229");
    logger.info(
      { div, count: items.length, award: tally(items.map((x) => day(x.fnlSucsfDate))), opened: tally(items.map((x) => day(x.rlOpengDt))), registered: tally(items.map((x) => day(x.rgstDt))), sample: items[0] ? Object.keys(items[0]) : [] },
      "낙찰 목록 기준 확인: 2026-12-29",
    );
  }
  const byRegistration = new Map<string, Record<string, unknown>>();
  for (const d of ["20261228", "20261229", "20261230", "20261231"]) for (const item of await list("1", d)) if (day(item.fnlSucsfDate) === "2026-12-28") byRegistration.set(awardNoticeNumber(item) ?? "", item);
  const used = new Set<string>();
  for (let i = 0; i <= 14; i += 1) {
    const d = new Date(Date.UTC(2026, 11, 28 - i)).toISOString().slice(0, 10).replaceAll("-", "");
    for (const item of await list("2", d)) if (day(item.fnlSucsfDate) === "2026-12-28") used.add(awardNoticeNumber(item) ?? "");
  }
  const missed = [...byRegistration].filter(([key]) => !used.has(key));
  const { rows } = await pool.query("SELECT notice_number, detail_json->>'bidNtceDt' AS posted FROM notice_detail_cache WHERE notice_number = ANY($1)", [missed.map(([key]) => key)]);
  logger.info(
    { byRegistration: byRegistration.size, used: used.size, usedOnly: [...used].filter((key) => !byRegistration.has(key)).length, missed: missed.length, missedPosted: tally(rows.map((r: { posted: string }) => day(r.posted))), sample: missed.slice(0, 5).map(([key, item]) => [key, item.bidNtceNm, item.sucsfbidAmt, item.rlOpengDt, item.rgstDt]), over1eok: missed.filter(([, item]) => Number(item.sucsfbidAmt) >= 1e8).length },
    "낙찰 목록 기준 확인: 12/28 낙찰분을 두 기준으로 비교",
  );
}

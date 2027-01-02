// 회귀 테스트: docs/missed-notice-design.md의 다섯 가지. 하나라도 깨지면 배포되지 않는다.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { rm } from "node:fs/promises";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { test } from "node:test";
import { gapAlert } from "../src/lib/award-reconcile";
import { awardListDays, awardNoticeNumber, fetchAwardsForDate, selectCandidates } from "../src/lib/daily-scan";
import { shiftKstDate } from "../src/lib/kr-holidays";
import { decideOutcome, describeDay, likelihood, newEvidence, settleDays, type Evidence, type ListedNotice, type Outcome } from "../src/lib/notice-outcomes";
import { buildOutcomeSection, buildOutcomeSheets } from "../src/lib/outcome-report";
import { nextWatch, type WatchState } from "../src/lib/narafile-watch";
import { MAX_SCAN_ATTEMPTS, morningState, shouldResume } from "../src/lib/scan-watch";
import { writeXlsx } from "../src/lib/xlsx-writer";

process.env.DATA_GO_KR_SERVICE_KEY = "test";
for (const name of ["HTTPS_PROXY", "https_proxy"]) delete process.env[name];

const day = (key: string) => awardListDays([key], false, key)[0]!;
const daysBetween = (from: string, to: string) => (Date.parse(to) - Date.parse(from)) / 86_400_000;

/** 나라장터 낙찰 목록처럼 답한다: 조회구분 1은 낙찰 정보 등록일, 2는 공고 올린 날, 3은 개찰일로 거른다. */
async function withNara<T>(awards: Record<string, string>[], work: () => Promise<T>, totalCount?: number): Promise<T> {
  const original = https.request;
  (https as unknown as { request: unknown }).request = (url: URL, _options: unknown, done: (response: unknown) => void) => {
    const request = new EventEmitter() as EventEmitter & Record<string, unknown>;
    request.destroy = () => undefined;
    request.end = () => {
      const field = { "1": "rgstDt", "2": "posted", "3": "opened" }[url.searchParams.get("inqryDiv") ?? ""] ?? "?";
      const range = ["inqryBgnDt", "inqryEndDt"].map((name) => url.searchParams.get(name)!.slice(0, 8));
      const items = awards.filter((award) => {
        const key = (award[field] ?? "").replaceAll("-", "");
        return key >= range[0]! && key <= range[1]!;
      });
      const body = JSON.stringify({ response: { header: { resultCode: "00" }, body: { items, totalCount: totalCount ?? items.length } } });
      const incoming = Readable.from([Buffer.from(body)]) as Readable & Record<string, unknown>;
      incoming.statusCode = 200;
      incoming.headers = {};
      setImmediate(() => done(incoming));
    };
    return request;
  };
  syncBuiltinESMExports();
  try {
    return await work();
  } finally {
    (https as unknown as { request: unknown }).request = original;
    syncBuiltinESMExports();
  }
}

// 실제로 놓쳤던 공고: 칠평천(안강지구), 10/29 게시, 12/22 낙찰. 개찰일은 시험용으로 정한 날이다.
const CHILPYEONG = { bidNtceNo: "R26BK01799597", bidNtceOrd: "000", bidNtceNm: "칠평천(안강지구)", bidwinnrNm: "업체", posted: "2026-10-29", opened: "2026-12-10", rgstDt: "2026-12-22", fnlSucsfDate: "2026-12-22", sucsfbidAmt: "5000000000" };
const SETTINGS = { minBudgetAmount: 0, secondaryKeywords: [], secondaryMinAwardAmount: null, secondaryMaxAwardAmount: null };

test("1. 공고가 올라온 지 50일 넘게 지나 낙찰된 공사도 다음 날 아침 목록에 들어온다", async () => {
  assert.ok(daysBetween(CHILPYEONG.posted, CHILPYEONG.fnlSucsfDate) > 50);
  // 공고 올린 날부터 낙찰까지 1일에서 400일까지, 어떤 경우에도 빠지면 안 된다.
  const waits = [1, 14, 15, 54, 120, 400].map((wait) => ({ ...CHILPYEONG, bidNtceNo: `R26BK${String(wait).padStart(8, "0")}`, posted: shiftKstDate(day("2026-12-22"), -wait).key }));
  const awards = [CHILPYEONG, ...waits];
  const found = await withNara(awards, async () => {
    const items = [];
    for (const date of awardListDays(["2026-12-22"], true, "2026-12-23")) items.push(...(await fetchAwardsForDate(date, "공사")));
    return selectCandidates(items, (key) => key === "2026-12-22", SETTINGS).candidates.map(awardNoticeNumber);
  });
  assert.deepEqual([...new Set(found)].sort(), awards.map(awardNoticeNumber).sort());
});

test("1. 나라장터가 말한 총건수보다 적게 받으면 성공으로 치지 않는다", async () => {
  await assert.rejects(withNara([CHILPYEONG], () => fetchAwardsForDate(day("2026-12-22"), "공사"), 2), /덜 받음.*총 2건 중 1건/);
});

const decide = (over: Partial<Evidence>) => decideOutcome({ ...newEvidence(), attachments: 2, ...over }).outcome;
test("2. 내역서를 실제로 읽었을 때만 '부직포 없음'이다", () => {
  assert.equal(decide({ boqRead: true }), "none");
  assert.equal(decide({}), "no_boq");
  assert.match(decideOutcome({ ...newEvidence(), attachments: 1, files: ["공고문.hwp", "설계도.pdf"] }).reason, /공고문\.hwp, 설계도\.pdf/);
  assert.equal(decide({ attachments: 0 }), "no_attachment");
  assert.equal(decide({ otherUnread: ["설계서.pdf"] }), "unread");
  assert.equal(decide({ boqRead: true, otherUnread: ["도면.pdf"] }), "none");
  assert.equal(decide({ boqRead: true, unread: ["내역서2.xlsx"] }), "unread");
  assert.equal(decide({ boqRead: true, suspects: ["내역서.xlsx"], excluded: ["관급자재"] }), "check");
  assert.equal(decide({ boqRead: true, excluded: ["관급자재"] }), "excluded");
  assert.equal(decide({ boqRead: true, excluded: ["일위대가(호표 번호 확인 못 함)", "총 28㎡로 1,000㎡ 이하"] }), "check", "모르는 것은 빼지 않는다");
  assert.equal(decide({ excluded: ["관급자재"], unread: ["내역서2.xlsx"] }), "unread");
  assert.equal(decide({ attachments: 0, filtered: "설정한 공종이 아님" }), "excluded");
  assert.deepEqual(decideOutcome({ ...newEvidence(), attachments: 2, found: true, unread: ["b.zip"] }), { outcome: "found", reason: "다른 파일을 못 읽음: b.zip" });
});

test("2. 받은 공고 수는 언제나 결론별 합계와 같다", () => {
  const kinds: Outcome[] = ["found", "none", "excluded", "check", "unread", "no_boq", "no_attachment"];
  const awards = Array.from({ length: 300 }, (_, i) => ({ key: `K${i}`, day: `2027-01-0${1 + (i % 3)}` }));
  const outcomes = new Map(awards.filter((_, i) => i % 10 < 7).map(({ key }, i) => [key, kinds[i % kinds.length]!]));
  const waiting = new Map(awards.filter((_, i) => i % 10 === 7 || i % 10 === 8).map(({ key }, i) => [key, i % 5 === 0]));
  const days = settleDays([...awards, awards[0]!], outcomes, waiting);
  assert.equal(days.reduce((sum, row) => sum + row.received, 0), 300, "같은 공고는 한 번만 센다");
  for (const row of days) {
    assert.equal(Object.values(row.outcomes).reduce((a, b) => a + b, 0) + row.waiting + row.gaveUp + row.missing, row.received);
    assert.ok(row.missing > 0);
  }
  assert.match(gapAlert("공사", days)[0]!, /1\/1 낙찰 100건 중 90건 확인/);
  assert.deepEqual(gapAlert("공사", settleDays(awards.slice(0, 1), new Map([["K0", "none"]]), new Map())), []);
  assert.equal(describeDay("공사", settleDays([{ key: "a", day: "2027-01-01" }, { key: "b", day: "2027-01-01" }], new Map([["a", "found"]]), new Map([["b", false]]))[0]!), "1/1 낙찰 공사 2건 = 찾음 1 + 다시 볼 차례를 기다림 1");
});

const notice = (key: string, kind: ListedNotice["kind"], name: string, amount: number, reason = ""): ListedNotice => ({ key, name, agency: "기관", awardDate: "2027-01-01", amount, workType: "", kind, reason });
test("3. 못 본 공고는 이름을 적고, 많으면 부직포가 들어갈 만한 공사부터 적고 전부는 엑셀에 넣는다", async () => {
  assert.deepEqual([likelihood("소하천 정비공사", null), likelihood("어린이집 증축", null), likelihood("청사 전기공사", null)], [2, 1, 0]);
  const rows = [
    notice("E", "no_boq", "청사 전기공사", 9e9), notice("D", "no_boq", "작은 하천 정비", 1e8), notice("C", "no_boq", "큰 도로 포장", 5e9),
    ...Array.from({ length: 12 }, (_, i) => notice(`B${i}`, "no_boq", `증축공사 ${i}`, 1e8 + i)),
    notice("U", "unread", "저수지 <보강>", 2e9, "내역서.xlsx(파일을 열지 못함)"), notice("A", "no_attachment", "공원 조성", 1e9), notice("G", "gave_up", "옹벽 보수", 1e9, "조회 실패"),
    notice("F", "found", "제방 축조", 1e9, "다른 파일을 못 읽음: 2공구.zip"), notice("N", "none", "도로 확장", 1e9), notice("X", "excluded", "수로 정비", 1e9, "관급자재"),
    notice("M", "excluded", "작은 배수로", 1e9, "총 99㎡로 1,000㎡ 이하"),
    notice("S", "excluded", "설정으로 뺀 공사", 1e9, "설정한 공종이 아님"),
  ];
  const html = buildOutcomeSection(["1/1 낙찰 공사 21건 = …"], rows);
  for (const text of ["저수지 &lt;보강&gt;", "파일을 열지 못함", "공원 조성", "옹벽 보수", "2공구.zip", "수로 정비", "첨부에 내역서가 없는 공고 15건", "외 5건", "1,000㎡ 이하라 뺀 공고 1건"]) assert.ok(html.includes(text), text);
  assert.ok(html.indexOf("큰 도로 포장") < html.indexOf("작은 하천 정비") && html.indexOf("작은 하천 정비") < html.indexOf("증축공사"));
  assert.ok(!html.includes("전기공사") && !html.includes("도로 확장") && !html.includes("설정으로 뺀 공사") && !html.includes("작은 배수로"));
  const sheets = buildOutcomeSheets(rows);
  assert.deepEqual(sheets.map((sheet) => sheet.rows.length), [19, 3, rows.length]);
  const file = await writeXlsx(sheets, "outcome_test");
  try {
    assert.match(execFileSync("unzip", ["-p", file, "xl/worksheets/sheet1.xml"], { encoding: "utf8" }), /청사 전기공사/);
  } finally {
    await rm(file, { force: true });
  }
});

test("5. 아침 검색이 안 끝나면 이어서 돌고, 09시부터는 서버 밖 확인이 실패로 본다", () => {
  const at = (time: string) => new Date(`2027-01-03T${time}:00+09:00`);
  const none = { attempts: 0, finished: false, mailed: false };
  assert.equal(shouldResume(at("06:59"), none, false), false);
  assert.equal(shouldResume(at("07:00"), none, false), false, "정각은 예약된 검색이 맡는다");
  assert.equal(shouldResume(at("07:20"), { ...none, attempts: 1 }, false), true);
  assert.equal(shouldResume(at("07:20"), { ...none, attempts: 1 }, true), false);
  assert.equal(shouldResume(at("10:00"), { ...none, attempts: MAX_SCAN_ATTEMPTS }, false), false);
  assert.equal(shouldResume(at("10:00"), { attempts: 1, finished: true, mailed: false }, false), false);
  assert.equal(morningState(at("08:59"), none).ok, true);
  assert.deepEqual(morningState(at("09:00"), { ...none, attempts: 1 }), { ok: false, state: "scan_not_finished" });
  assert.deepEqual(morningState(at("09:20"), { attempts: 1, finished: true, mailed: false }), { ok: false, state: "mail_not_sent" });
  assert.equal(morningState(at("23:00"), { attempts: 1, finished: true, mailed: true }).ok, true);
});

test("5. 나라파일 살피기: 처음 정상을 본 뒤부터, 30분 넘게 이어질 때만, 낮에만, 한 번씩 알린다", () => {
  let state: WatchState = { started: false, failingSince: null, alerted: false };
  const sent: string[] = [];
  const see = (time: string, ok: boolean) => {
    const next = nextWatch(state, ok, Date.parse(`2027-01-${time}:00+09:00`));
    state = next.state;
    if (next.send) sent.push(`${time} ${next.send}`);
  };
  for (const time of ["03T09:00", "03T12:00"]) see(time, false);
  assert.deepEqual(sent, [], "정상을 본 적이 없으면 알리지 않는다");
  for (const [time, ok] of [["03T13:00", true], ["03T13:05", false], ["03T13:30", false], ["03T13:34", true], ["03T14:00", false], ["03T14:29", false], ["03T14:30", false], ["03T18:00", false], ["03T18:05", true], ["03T18:10", true]] as const) see(time, ok);
  assert.deepEqual(sent, ["03T14:30 down", "03T18:05 up"]);
  for (const [time, ok] of [["03T23:00", false], ["04T02:00", false], ["04T07:59", false], ["04T08:00", false], ["04T22:30", true], ["05T07:00", true], ["05T08:00", true]] as const) see(time, ok);
  assert.deepEqual(sent.slice(2), ["04T08:00 down", "05T08:00 up"]);
  for (const [time, ok] of [["05T23:00", false], ["06T05:00", true], ["06T08:00", true]] as const) see(time, ok);
  assert.equal(sent.length, 4, "아침 전에 돌아온 것은 알리지 않는다");
});

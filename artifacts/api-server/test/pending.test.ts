// 회귀 테스트: 2026-12-31 사고. 밤사이 다시 검색이 "공사 상세" 하루 한도(1,000번)를 다 써서, 07시 자동 검색이 12/30
// 낙찰분 771건을 보지 못하고도 "완료"로 끝났고 다시 보지도 않았다.
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { Readable } from "node:stream";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { UNDECIDED_QUANTITY_TEXT } from "../src/lib/boq-check";
import { splitAutoScan } from "../src/lib/auto-scan";
import { isDailyLimitResponse, mayUseForBacklog, operationOf, QuotaExceededError } from "../src/lib/api-quota";
import { ATCH_FILES_KEY, isOutageError, networkPausedUntil, readDataGoKrPayload, requestBuffer } from "../src/lib/bid-processing";
import { awardListDays, awardNoticeNumber, buildDateRange, fetchAwardsForDate, lookUpNotice, selectCandidates } from "../src/lib/daily-scan";
import { buildHtml } from "../src/lib/mailer";
import { planDays, prefetchNotices } from "../src/lib/notice-bulk";
import { afterBatch, isBacklogTime } from "../src/lib/pending-lookups";
import { countsAsAttempt, OUTAGE_REASON } from "../src/lib/pending-store";
import { splitRunMessage, viewOfRun } from "../src/lib/scan-run-view";

const LIMITED = JSON.stringify({
  OpenAPI_ServiceResponse: { cmmMsgHeader: { errMsg: "LIMITED_NUMBER_OF_SERVICE_REQUESTS_EXCEEDS_ERROR", returnReasonCode: "22" } },
});
const CNSTWK = "getBidPblancListInfoCnstwk02";
const ATCH = "getBidPblancListInfoAtchFileInfo02";
process.env.DATA_GO_KR_SERVICE_KEY = "test";
for (const name of ["HTTPS_PROXY", "https_proxy"]) delete process.env[name];

/** 나라장터 대신 답하는 가짜 서버. 부른 주소를 적어 둔다. */
function fakeServer(answer: (url: URL) => { status?: number; body: string } | Error): { calls: string[]; restore: () => void } {
  const original = https.request;
  const calls: string[] = [];
  (https as unknown as { request: unknown }).request = (url: URL, _options: unknown, done: (response: unknown) => void) => {
    const request = new EventEmitter() as EventEmitter & Record<string, unknown>;
    request.destroy = () => undefined;
    request.end = () => {
      calls.push(String(url));
      const reply = answer(url);
      if (reply instanceof Error) return void setImmediate(() => request.emit("error", reply));
      const { status = 200, body } = reply;
      const incoming = Readable.from([Buffer.from(body)]) as Readable & Record<string, unknown>;
      incoming.statusCode = status;
      incoming.headers = {};
      setImmediate(() => done(incoming));
    };
    return request;
  };
  syncBuiltinESMExports();
  return {
    calls,
    restore: () => {
      (https as unknown as { request: unknown }).request = original;
      syncBuiltinESMExports();
    },
  };
}
const ok = (items: unknown[], totalCount = items.length) => JSON.stringify({ response: { header: { resultCode: "00" }, body: { items, totalCount } } });

const lookup = (over: Partial<Parameters<typeof lookUpNotice>[0]>) =>
  lookUpNotice({
    cached: null,
    fetchDetail: async () => ({ bidNtceNo: "R26BK00000001" }),
    attachList: async (detail) => {
      detail[ATCH_FILES_KEY] = [];
      return true;
    },
    save: async () => undefined,
    mayCallDetail: () => true,
    mayCallAttachments: () => true,
    ...over,
  });

test("상세나 첨부 목록을 못 받은 공고는 이유가 무엇이든 '못 봄'으로 돌려준다(조용히 넘어가지 않는다)", async () => {
  assert.equal((await lookup({})).failed, null);
  assert.equal((await lookup({ fetchDetail: async () => Promise.reject(new QuotaExceededError("한도")) })).failed, "quota");
  assert.equal((await lookup({ fetchDetail: async () => Promise.reject(new Error("연결 회로 중지")) })).failed, "detail");
  assert.equal((await lookup({ fetchDetail: async () => null })).failed, "detail");
  assert.equal((await lookup({ attachList: async () => Promise.reject(new Error("HTTP 500")) })).failed, "attachments");
  assert.equal((await lookup({ attachList: async () => Promise.reject(new QuotaExceededError("한도")) })).failed, "quota");
  assert.equal((await lookup({ mayCallDetail: () => false })).failed, "quota", "아침 검색 몫을 남기려고 안 부른 것도 못 본 것이다");
  assert.equal((await lookup({ cached: { bidNtceNo: "R26BK00000001" }, mayCallDetail: () => false })).failed, null, "이미 받은 상세는 다시 부르지 않는다");
});

test("나라장터 오류 응답을 '0건'으로 읽지 않는다", () => {
  const read = (status: number, body: string) => readDataGoKrPayload({ status, body: Buffer.from(body) }, "시험");
  assert.throws(() => read(429, LIMITED), QuotaExceededError);
  assert.throws(() => read(200, LIMITED), QuotaExceededError);
  assert.throws(() => read(500, "x"), /HTTP 500/);
  assert.throws(() => read(200, "<html>점검</html>"), /JSON이 아닌/);
  assert.throws(() => read(200, JSON.stringify({ response: { header: { resultCode: "07", resultMsg: "입력범위값 초과" } } })), /07/);
  assert.throws(() => read(200, "{}"), /알 수 없는/);
  assert.doesNotThrow(() => read(200, ok([])));
  assert.equal(isDailyLimitResponse(429, "LIMITED_NUMBER_OF_SERVICE_REQUESTS_PER_SECOND_EXCEEDS_ERROR"), false, "초당 한도는 하루 한도가 아니다");
});

test("한도가 찬 기능은 그날 더 부르지 않고, 다른 기능은 계속 부른다", async () => {
  const base = "https://apis.data.go.kr/1230000/ad/BidPublicInfoService02/";
  const server = fakeServer((url) => (url.pathname.endsWith("Test1") ? { status: 429, body: LIMITED } : { body: ok([]) }));
  try {
    assert.equal((await requestBuffer(`${base}Test1?a=1`)).status, 429);
    await assert.rejects(requestBuffer(`${base}Test1?a=2`), QuotaExceededError);
    assert.equal((await requestBuffer(`${base}Test2?a=1`)).status, 200);
    assert.equal(server.calls.length, 2);
  } finally {
    server.restore();
  }
  assert.equal(operationOf(`${base}${CNSTWK}?x=1`), CNSTWK);
  assert.equal(operationOf("https://www.g2b.go.kr/file/1"), null);
});

test("다시 보기는 07시 자동 검색 몫을 남긴다", () => {
  // 자동 검색은 공사 상세를 하루 400번 안팎 쓴다.
  assert.equal(mayUseForBacklog({ ok: 399, limited: false }, CNSTWK, false), true);
  assert.equal(mayUseForBacklog({ ok: 400, limited: false }, CNSTWK, false), false);
  assert.equal(mayUseForBacklog({ ok: 899, limited: false }, CNSTWK, true), true);
  assert.equal(mayUseForBacklog({ ok: 900, limited: false }, CNSTWK, true), false);
  assert.equal(mayUseForBacklog({ ok: 0, limited: true }, CNSTWK, true), false);
  assert.equal(mayUseForBacklog({ ok: 700, limited: false }, ATCH, false), false);

  const at = (time: string) => new Date(`2027-01-04T${time}:00+09:00`);
  assert.equal(isBacklogTime(at("00:02"), false, false), false);
  assert.equal(isBacklogTime(at("00:06"), false, false), true);
  assert.equal(isBacklogTime(at("05:30"), false, false), false, "자동 검색 전에 비켜 준다");
  assert.equal(isBacklogTime(at("07:10"), false, true), false);
  assert.equal(isBacklogTime(at("08:00"), false, false), false);
  assert.equal(isBacklogTime(at("08:00"), true, false), true);
  assert.equal(isBacklogTime(at("11:00"), false, false), true, "자동 검색이 끝났다는 표시가 없어도 언젠가는 한다");
  assert.equal(isBacklogTime(at("23:55"), true, false), false);
});

test("규모 미달은 상세를 부르기 전에 빼고, 낙찰금액이 없거나 사용자지정 범위면 남긴다", () => {
  const settings = { minBudgetAmount: 100, secondaryKeywords: [] as string[], secondaryMinAwardAmount: null, secondaryMaxAwardAmount: null };
  const award = (over: object) => ({ bidwinnrNm: "가", fnlSucsfDate: "2026-12-30", sucsfbidAmt: "100", ...over });
  const pick = (awards: object[], over = {}) =>
    selectCandidates(awards.map(award), (key) => key === "2026-12-30", { ...settings, ...over }).candidates.length;
  assert.equal(pick([{}, { sucsfbidAmt: "99" }, { sucsfbidAmt: "" }, { bidwinnrNm: "" }, { fnlSucsfDate: "2026-12-29" }]), 2);
  assert.equal(pick([{ sucsfbidAmt: "99" }], { secondaryKeywords: ["조경"], secondaryMinAwardAmount: 50 }), 1);
  assert.equal(pick([{ sucsfbidAmt: "99" }], { secondaryKeywords: ["조경"], secondaryMinAwardAmount: 1000 }), 0);
});

test("묶어 받기: 공고 수만큼이 아니라 며칠 치만 부르고, 하루치에 없던 공고는 '첨부 없음'으로 적지 않는다", async () => {
  const id = (n: number) => `R26BK${String(1_900_000 + n).padStart(8, "0")}`;
  const wanted = Array.from({ length: 40 }, (_, i) => `${id(i)}-000`);
  const known = [0, 1].map((d) => ({ noticeNumber: `${id(d * 20 + 9)}-000`, day: `2026-12-0${d + 1}` }));
  assert.deepEqual(planDays(wanted, known, 4).map((plan) => [plan.day, plan.notices.length]).sort(), [["2026-12-01", 20], ["2026-12-02", 20]]);
  assert.deepEqual(planDays(wanted, [], 4), []);

  const file = (n: number) => ({ bidNtceNo: id(n), bidNtceOrd: "000", atchSno: "1", atchFileUrl: `https://www.g2b.go.kr/f/${n}`, atchFileNm: "내역서.xlsx" });
  const server = fakeServer((url) => {
    const day = /inqryBgnDt=2026120(\d)/.exec(url.search)?.[1];
    if (url.pathname.endsWith(ATCH)) {
      const single = /bidNtceNo=R26BK(\d+)/.exec(url.search)?.[1];
      if (single) return { body: ok([file(Number(single) - 1_900_000)]) };
    }
    const from = (Number(day) - 1) * 20;
    const range = Array.from({ length: 20 }, (_, i) => from + i);
    // 7번은 상세 목록에, 9번은 첨부 목록에 없다.
    if (url.pathname.endsWith(CNSTWK)) return { body: ok(range.filter((n) => n !== 7).map((n) => ({ bidNtceNo: id(n), bidNtceOrd: "000", bidNtceDt: `2026-12-0${day} 10:00:00` }))) };
    return { body: ok(range.filter((n) => n !== 9).map(file)) };
  });
  const saved = new Map<string, Record<string, unknown>>();
  try {
    const stats = await prefetchNotices("공사", wanted, {
      load: async () => new Map(),
      save: async (notice, detail) => void saved.set(notice, detail),
      known: async () => known,
    });
    assert.deepEqual([stats.details, stats.attachments, stats.stopped], [39, 38, null]);
    assert.equal(server.calls.length, 5, "상세 이틀 + 첨부 이틀 + 맞춰 보기 한 번");
    assert.equal(saved.has(`${id(7)}-000`), false);
    assert.equal(ATCH_FILES_KEY in saved.get(`${id(9)}-000`)!, false);
    server.calls.length = 0;
    const blocked = await prefetchNotices("공사", wanted, { load: async () => new Map(), save: async () => undefined, known: async () => known, mayCall: () => false });
    assert.equal(blocked.details, 0);
    assert.equal(server.calls.length, 0);
  } finally {
    server.restore();
  }
});

test("그날 목록에 찾는 공고가 하나도 없었다고 첨부 목록 묶어 받기를 그만두지 않는다", async () => {
  // 2026-12-31: 원래 첨부가 없는 물품 18건 때문에 묶어 받기가 꺼져, 공사까지 한 건씩 받게 될 뻔했다.
  const id = (n: number) => `R26BK${String(2_100_000 + n).padStart(8, "0")}`;
  const file = (n: number) => ({ bidNtceNo: id(n), bidNtceOrd: "000", atchSno: "1", atchFileUrl: `https://www.g2b.go.kr/f/${n}`, atchFileNm: "내역서.xlsx" });
  const details = (from: number, day: string) => new Map(Array.from({ length: 12 }, (_, i) => [`${id(from + i)}-000`, { bidNtceNo: id(from + i), bidNtceOrd: "000", bidNtceDt: `${day} 10:00:00` } as Record<string, unknown>]));
  const server = fakeServer((url) => {
    const single = /bidNtceNo=R26BK(\d+)/.exec(url.search)?.[1];
    if (single) return { body: ok([file(Number(single) - 2_100_000)]) };
    return { body: ok(url.search.includes("inqryBgnDt=20261202") ? Array.from({ length: 12 }, (_, i) => file(100 + i)) : [file(999)]) };
  });
  const run = (loaded: Map<string, Record<string, unknown>>) =>
    prefetchNotices("물품", [...loaded.keys()], { load: async () => loaded, save: async () => undefined, known: async () => [] });
  try {
    assert.equal((await run(details(0, "2026-12-01"))).attachments, 0);
    assert.equal((await run(details(100, "2026-12-02"))).attachments, 12);
  } finally {
    server.restore();
  }
});

test("결과 메일: 나중에 다시 확인해 찾은 공고가 들어 있으면 알린다", () => {
  const match = { siteName: "가", noticeName: "가", demandAgency: null, bidderName: null, matchedKeyword: "부직포", quantityText: "2,000 ㎡", attachmentFileName: null };
  const html = buildHtml({ to: [], dateLabel: "12/31", matches: [match], attachments: [], lateNotices: 1 });
  assert.match(html, /이 가운데 1건은 그 전에 낙찰됐지만/);
});

test("공고가 난 지 오래된 낙찰 건도 낙찰 목록에 들어온다(낙찰 정보 등록일로 받는다)", async () => {
  // 실제 사례: 12/28에 낙찰됐지만 공고는 12/9 이전. "공고 올린 날" 최근 14일치로 받으면 나오지 않는다.
  const award = (n: string, posted: string) => ({ bidNtceNo: n, bidNtceOrd: "000", bidwinnrNm: "가", fnlSucsfDate: "2026-12-28", rgstDt: "2026-12-28 07:23:04", posted });
  const all = [award("R26BK01859874", "2026-12-09"), award("R26BK01889288", "2026-12-22")];
  const server = fakeServer((url) => {
    const day = url.searchParams.get("inqryBgnDt")!.slice(0, 8);
    const field = url.searchParams.get("inqryDiv") === "1" ? "rgstDt" : "posted";
    return { body: ok(all.filter((item) => item[field].slice(0, 10).replaceAll("-", "") === day)) };
  });
  try {
    const found = new Set<string | null>();
    for (const day of awardListDays(["2026-12-28"], false, "2026-12-29")) for (const item of await fetchAwardsForDate(day, "공사")) found.add(awardNoticeNumber(item));
    assert.deepEqual([...found].sort(), ["R26BK01859874-000", "R26BK01889288-000"]);
  } finally {
    server.restore();
  }
  const keys = (list: { key: string }[]) => list.map((day) => day.key);
  assert.deepEqual(keys(awardListDays(["2026-12-28"], false, "2026-12-31")), ["2026-12-28", "2026-12-29"]);
  assert.deepEqual(keys(awardListDays(["2026-12-28"], true, "2026-12-28")), keys(buildDateRange("2026-12-21", "2026-12-28")));
});

test("서버가 뜰 때 도는 정리가 '수량 확인 필요' 공고를 지우지 않는다", async () => {
  const sql = await readFile(path.resolve(process.env.TEST_FIXTURES ?? "test/fixtures", "../../../../lib/db/src/migrate.ts"), "utf8");
  const cleanups = sql.split("DELETE FROM awarded_matches").slice(1).filter((part) => part.slice(0, 400).includes("!~ '^[0-9]'"));
  assert.equal(cleanups.length, 1);
  assert.ok(cleanups[0]!.slice(0, 400).includes(`quantity_text <> '${UNDECIDED_QUANTITY_TEXT}'`));
});

test("실행 기록: 한도 때문에 미뤄 둔 것은 오류로 보이지 않고, 진짜 오류는 남는다", () => {
  const now = "나라장터에서 상세나 첨부 목록을 받지 못해 395건을 아직 확인하지 못했습니다(하루 호출 한도 초과). 남겨 두었다가 한도가 풀리면 자동으로 다시 봅니다. 나라장터에서 받지 못한 자료 2개 — 직접 확인해 주세요: 공고 상세(호출 한도 초과) 395건, 공사 낙찰 목록(2026-12-30 등록분)";
  const before = "공공데이터포털(data.go.kr) 일일 호출 한도 초과로 129건의 공고 상세를 확인하지 못했습니다. 보통 자정(KST) 이후 한도가 초기화되니 내일 다시 확인해 주세요.";
  const unread = "못 읽은 내역서 1개 — 직접 확인해 주세요: R26BK01859874-000 내역서.xls(암호가 걸림)";
  assert.deepEqual(splitRunMessage(now), { waitingCount: 395, errorMessage: null });
  assert.deepEqual(splitRunMessage(before), { waitingCount: 129, errorMessage: null });
  assert.deepEqual(splitRunMessage(`${now} / ${unread}`), { waitingCount: 395, errorMessage: unread });
  assert.deepEqual(splitRunMessage(`${before} ${unread}`), { waitingCount: 129, errorMessage: unread });
  assert.deepEqual(splitRunMessage(unread), { waitingCount: 0, errorMessage: unread });
  const other = "나라장터에서 받지 못한 자료 1개 — 직접 확인해 주세요: LH 목록";
  assert.deepEqual(splitRunMessage(other), { waitingCount: 0, errorMessage: other });

  const restarted = { status: "failed", errorMessage: "서버 재시작으로 스캔이 중단되었습니다.", targetDates: ["2026-12-29"] };
  assert.equal(viewOfRun(restarted, false).status, "failed", "매일 검색이 끊긴 것은 실패다");
  assert.equal(viewOfRun(restarted, true).status, "cancelled", "다시 보기는 스스로 이어 간다");
  assert.equal(viewOfRun({ status: "failed", errorMessage: before, targetDates: ["2026-12-29"] }, false).errorMessage, before);
  assert.equal(viewOfRun({ status: "completed", errorMessage: before, targetDates: ["2026-09-10"] }, false).errorMessage, before, "다시 보기로 넘기지 않은 옛 실행");
});

test("쓰지 않는 계정은 매일 자동 검색에서 빠지고, admin은 그대로 돈다", () => {
  const { on, off } = splitAutoScan([{ username: "msjbro" }, { username: "admin" }]);
  assert.deepEqual([on.map((account) => account.username), off.map((account) => account.username)], [["admin"], ["msjbro"]]);
});

// 연결 장애 상태가 남으므로 이 파일의 마지막 테스트여야 한다.
test("나라장터 연결이 끊기면 바로 쉬고, 공고별 실패 횟수에 넣지 않는다", async () => {
  // 2027-01-01 09:09: 연결이 끊긴 2분 사이에 남은 공고 전부를 한 번씩 헛시도하고 횟수를 올렸다.
  const timeout = () => Object.assign(new Error("요청 시간 제한 45000ms 초과"), { code: "ETIMEDOUT" });
  const server = fakeServer(timeout);
  const fail = (url: string) => requestBuffer(url).then(() => null, (error: unknown) => error);
  const api = `https://apis.data.go.kr/1230000/ad/BidPublicInfoService/${CNSTWK}?a=1`;
  try {
    const file = await fail("https://www.g2b.go.kr/file/1");
    assert.equal(isOutageError(file), false, "파일 하나를 못 받은 것은 그 공고의 실패다");
    assert.equal(countsAsAttempt(file, undefined, 0), true);
    const first = await fail(api);
    assert.equal(isOutageError(first), true);
    assert.equal(countsAsAttempt(first, undefined, 0), false);
    assert.equal(networkPausedUntil(), 0);
    await fail(api);
    assert.ok(networkPausedUntil() > Date.now(), "세 번 이어서 실패하면 쉰다");
    const calls = server.calls.length;
    const blocked = await lookup({ fetchDetail: async () => void (await requestBuffer(api)) as never });
    assert.equal(server.calls.length, calls, "쉬는 동안에는 부르지 않는다");
    assert.equal(blocked.failed, "detail");
    assert.equal(blocked.failed !== null && countsAsAttempt(blocked.error, undefined, 0), false);
    // 다른 조회는 되는데 이 공고만 또 멈추면 센다.
    const before = { reason: OUTAGE_REASON, lastTriedAt: new Date(1000) };
    assert.equal(countsAsAttempt(first, before, 2000), true);
    assert.equal(countsAsAttempt(first, before, 500), false);
    assert.equal(countsAsAttempt(new QuotaExceededError("한도"), before, 2000), false);
  } finally {
    server.restore();
  }
  const run = { status: "completed", yielded: false, paused: false, resolved: 300 };
  assert.equal(afterBatch(run), "done");
  assert.equal(afterBatch({ ...run, resolved: 0 }), "busy", "본 척만 하고 하나도 못 봤으면 다음 묶음으로 가지 않는다");
  assert.equal(afterBatch({ ...run, paused: true }), "busy");
  assert.equal(afterBatch({ ...run, yielded: true }), "busy");
  assert.equal(afterBatch({ ...run, status: "cancelled" }), "cancelled");
});

// 회귀 테스트: 재발 방지 장치(0건 메일·이중 확인·건수 급감 알림)와 놓친 공고 모음(2026-12-30).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { crossCheckFile, crossCheckText, rawFileHasKeyword } from "../src/lib/cross-check";
import { buildHtml, buildScanResultSubject } from "../src/lib/mailer";
import { buildReportMail, buildReportSheets, groupMissedNotices, pieceArea, reportDecision, type MissedRow } from "../src/lib/missed-report";
import type { ScanIssue } from "../src/lib/scan-issues";
import { judgeVolume } from "../src/lib/volume-alert";
import { writeXlsx } from "../src/lib/xlsx-writer";
import { HISTORY_A, HISTORY_B } from "./daily-history";

const FIXTURES = path.resolve(process.env.TEST_FIXTURES ?? "test/fixtures");
const KEYWORDS = ["부직포"];
const check = (lines: string[], over: Partial<Parameters<typeof crossCheckText>[0]> = {}) =>
  crossCheckText({
    fileName: "공내역서.xlsx",
    attachmentName: "공내역서.xlsx",
    segments: lines.map((text) => ({ text, itemContext: text })),
    keywords: KEYWORDS,
    settled: false,
    excludedReason: null,
    ...over,
  });

test("이중 확인: 표 읽기가 공종 칸을 품명으로 잘못 읽어 그럴듯한 이유로 빼도 드러난다(11/17 사고)", () => {
  const line = "A35=배수공 | B35=부직포설치 | C35=4t/m | D35=㎡ | E35=6,469";
  for (const reason of ["다른 품목의 규격 칸", "수량 없음(0 또는 빈 칸)", "수량이 적힌 품목 행이 아님", "표 머리행", null]) {
    const result = check([line], { excludedReason: reason });
    assert.equal(result.kind, "suspect", String(reason));
    assert.match(result.reason, /부직포설치.*6,469/);
  }
  // .xls 칸 주소와 PDF 줄도 같다.
  assert.equal(check(["R55C3=바닥보호용부직포 | R55C4=폭1.8m*길이10m | R55C5=개 | R55C6=20"]).kind, "suspect");
  assert.equal(check(["부직포설치      4t/m      1,250   ㎡    단산45참조"], { fileName: "설계내역서.pdf" }).kind, "suspect");
});

test("이중 확인: 정상으로 빠지는 것은 올리지 않는다", () => {
  const line = "A35=부직포설치 | D35=㎡ | E35=6,469";
  assert.equal(check([line], { settled: true }).kind, "none");
  assert.equal(check([line], { excludedReason: "관급자재" }).kind, "mention");
  assert.equal(check([line], { excludedReason: "일위대가·단가산출에만 있음" }).kind, "mention");
  assert.equal(check([line], { excludedReason: "숨김 시트·행" }).kind, "mention");
  assert.equal(check(["부직포는 1m 이상 겹쳐 깐다"], { fileName: "시방서.hwp", attachmentName: "공사시방서.hwp" }).kind, "mention");
  assert.equal(check(["A1=부직포 | B1=345 | C1=㎡", "A2=부직포 | B2=174 | C2=㎡"]).kind, "mention", "합쳐도 1,000㎡ 이하");
  assert.equal(check(["A1=부직포 | B1=745 | C1=㎡", "A2=부직포 | B2=474 | C2=㎡"]).kind, "suspect", "합치면 1,000㎡ 초과");
  assert.equal(check(["B11=일회용마스크 | C11=부직포(덴탈마스크/100장) | D11=EA | E11=30", "C37=멸균부직포거즈 | E37=EA | H37=2500"]).kind, "mention", "생활·위생용품");
  assert.equal(check(["A1=철근 | B1=5 | C1=ton"]).kind, "none");
});

test("이중 확인: 수량산출서의 수량을 일위대가로 잘못 봐도 드러난다(안평터널 4,959㎡)", () => {
  const line = "A28=1.3.3 | B28=장섬유부직포 설치 | C28=2겹,야간(4시간차단) | D28=㎡ | E28=4959.940999999999 | F28=4959.940999999999";
  const reason = "일위대가(호표 번호 확인 못 함)";
  const at = (name: string) => check([line], { fileName: name, attachmentName: name, excludedReason: reason });
  assert.equal(at("2-3. 수량산출서(호남선 백양사-안평간 안평터널(하) 궤도구조개량 기타공사)_총체(일상감사 완료).xlsb").kind, "suspect");
  assert.equal(at("내역서(총괄).xlsx").kind, "mention");
  assert.equal(at("수량산출 및 일위대가.xlsx").kind, "mention");
});

test("이중 확인: 글자 추출이 시트를 통째로 빠뜨려도 파일 안의 글자로 알아챈다", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "cross-"));
  const xlsx = await writeXlsx([{ name: "내역서", headers: ["품명", "수량"], widths: [10, 10], rows: [["부직포설치", 5000]] }], "cross_test");
  try {
    assert.equal(await rawFileHasKeyword(xlsx, KEYWORDS), true);
    assert.equal(await rawFileHasKeyword(xlsx, ["필터매트"]), false);
    assert.equal(await rawFileHasKeyword(path.join(FIXTURES, "boq.xls"), KEYWORDS), true);
    const base = { attachmentName: "내역서.xlsx", segments: [{ text: "표지" }], keywords: KEYWORDS, excludedReason: null };
    assert.equal((await crossCheckFile({ ...base, filePath: xlsx, settled: false })).kind, "suspect", "이름이 내역서인 시트를 통째로 안 읽었으면 직접 보라고 올린다");
    assert.equal((await crossCheckFile({ ...base, filePath: xlsx, settled: true })).kind, "none");
  } finally {
    await rm(xlsx, { force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("이중 확인: 읽지 않은 시트에만 있으면 시트 이름을 적고, 내역서 시트면 직접 보라고 올린다", async () => {
  const sheet = (name: string, item: string) => ({ name, headers: ["품명", "수량"], widths: [20, 10], rows: [[item, 5000]] });
  const check = async (...sheets: ReturnType<typeof sheet>[]) => {
    const filePath = await writeXlsx(sheets, "sheet_names");
    try {
      return await crossCheckFile({ filePath, attachmentName: "내역서.xlsx", segments: [{ text: "터파기" }], keywords: KEYWORDS, settled: false, excludedReason: null });
    } finally {
      await rm(filePath, { force: true });
    }
  };
  assert.deepEqual(await check(sheet("공내역서", "터파기"), sheet("단가대비표", "장섬유 부직포")), { kind: "outside", reason: "내역이 아닌 시트에만 있음: 단가대비표" });
  assert.deepEqual(await check(sheet("단가대비표", "부직포"), sheet("토목 내역서", "부 직 포")), { kind: "suspect", reason: "읽지 않은 시트에 있음: 토목 내역서" });
});

test("이중 확인: 칸에 없이 남은 글자는 넘기고, 어느 시트인지 못 읽으면 빼지 않고 올린다", async () => {
  const input = { attachmentName: "내역서.xlsx", segments: [{ text: "터파기" }], keywords: KEYWORDS, settled: false, excludedReason: null };
  const leftover = await writeXlsx([{ name: "내역서", headers: ["품명", "수량"], widths: [20, 10], rows: [["터파기", 5000]] }], "leftover");
  const broken = `${leftover}.xls`;
  try {
    execFileSync("python3", ["-c", "import sys,zipfile; zipfile.ZipFile(sys.argv[1],'a').writestr('xl/externalLinks/externalLink1.xml','<a>부직포</a>')", leftover]);
    assert.equal((await crossCheckFile({ ...input, filePath: leftover })).kind, "none");
    await writeFile(broken, "깨진 파일 부직포");
    assert.deepEqual(await crossCheckFile({ ...input, filePath: broken }), { kind: "suspect", reason: "파일 안에 글자가 있는데 어느 시트인지 읽지 못함" });
  } finally {
    await rm(leftover, { force: true });
    await rm(broken, { force: true });
  }
});

test("건수 급감: 실제 기록에서 정상이던 두 달은 조용하고, 11월 급감과 목록 누락은 알린다", () => {
  for (const history of [HISTORY_A, HISTORY_B]) {
    const alertsOn = (from: string, to: string) =>
      history.flatMap((unit, i) => {
        const day = unit.dates[unit.dates.length - 1]!;
        return day >= from && day <= to && judgeVolume(history.slice(0, i + 1)).length > 0 ? [day] : [];
      });
    assert.deepEqual(alertsOn("2026-09-14", "2026-11-04"), ["2026-10-30"], "정상 기간에는 낙찰 목록이 0건이던 날만");
    assert.ok(alertsOn("2026-11-05", "2026-11-11").length > 0, "소요량 판정 뒤 급감을 일주일 안에 알린다");
    const nonBusiness = alertsOn("2026-09-14", "2026-12-31").filter((day) => [0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay()));
    assert.deepEqual(nonBusiness, [], "주말에는 울리지 않는다");
  }
  // 공휴일(12/25)도 판정하지 않는다.
  assert.deepEqual(judgeVolume([...HISTORY_A, { dates: ["2026-12-25"], awards: 3, notices: 0 }]), []);
});

test("결과 메일: 0건이어도 내용이 있고, 못 읽은 내역서·이중 확인·경고가 보인다", () => {
  const empty = { to: ["a"], dateLabel: "12/30", matches: [], attachments: [], awardsFound: 470 };
  assert.equal(buildScanResultSubject(empty), "나라장터 검색결과_12/30일_0건");
  assert.match(buildHtml(empty), /조건에 맞는 신규 공고가 없습니다\. \(확인한 낙찰공고 470건\)/);
  assert.doesNotMatch(buildHtml(empty), /<table/);
  const issue = (kind: ScanIssue["kind"], noticeNumber: string, reason = "이유"): ScanIssue => ({ kind, noticeNumber, noticeName: `${noticeNumber} 공사`, fileName: "내역서.xlsx", reason });
  const issues = [issue("unread", "N1"), issue("suspect", "N2"), issue("excluded", "N2"), issue("mention", "N3"), issue("outside", "N4")];
  const html = buildHtml({ ...empty, issues, alerts: ["최근 5영업일에 <2건>"] });
  assert.match(html, /못 읽은 내역서\(직접 확인 필요\) 1건/);
  assert.match(html, /결과에 없는 공고\(직접 확인 필요\) 1건/);
  assert.doesNotMatch(html, /소요량이 아니라 뺀 공고/, "이중 확인에 올라온 파일은 두 번 적지 않는다");
  assert.match(html, /시방서·도면 등에 이름만 나온 공고 1건/);
  assert.match(html, /확인이 필요합니다.*&lt;2건&gt;/s);
  assert.match(buildScanResultSubject({ ...empty, alerts: ["x"] }), /^\[확인 필요\]/);
  assert.match(buildScanResultSubject({ ...empty, issues: [issue("awards", "공사 2026-12-30")] }), /^\[확인 필요\]/);
});

const row = (noticeNumber: string, quantityText: string, item: string, over: Partial<MissedRow> = {}): MissedRow => ({
  adminId: 1, username: "a", noticeNumber, noticeName: `${noticeNumber} 공사`, demandAgency: "기관", bidderName: "업체", bidderPhone: "02-000-0000",
  awardAmount: 100, awardDate: "2026-12-24", siteAddress: null, constructionDays: null, quantityText,
  surroundingText: `[소요량 판정] 내역서 1개 항목 · 이 항목: ${item} ${quantityText}\n[내역서 35행] ${item}\nC35=${item}`,
  fileName: "내역서.xlsx", knownBefore: false, titleOnlyBefore: false, ...over,
});

test("놓친 공고 모음: 1,000㎡ 넘는 새 공고만 첫 시트에, 나머지는 이유와 함께 따로", async () => {
  assert.equal(pieceArea("바닥보호용부직포 / 폭1.8m*길이10m"), 18);
  assert.equal(pieceArea("필터 / 1m(폭) x 20m(길이) x 10T(두께), 부직포"), 20);
  assert.equal(pieceArea("부직포설치 / 4.0 t/m"), null);
  const notices = groupMissedNotices([
    row("A", "6,469 ㎡", "부직포설치"), row("A", "1,155 ㎡", "부직포설치"),
    row("A", "6,469 ㎡", "부직포설치", { adminId: 2, username: "b" }),
    row("B", "20 개", "바닥보호용부직포 / 폭1.8m*길이10m"),
    row("C", "20 m", "부직포설치", { noticeName: "긴급복구공사 단가계약(1차)" }),
    row("D", "9,000 ㎡", "부직포설치", { knownBefore: true }),
    row("E", "1,171.8 ㎡", "건축물보양 / 부직포 깔기"),
    row("F", "수량 확인 필요", "부직포"),
    row("G", "2,000 ㎡", "부직포", { knownBefore: true, adminId: 2 }), row("G", "2,000 ㎡", "부직포"),
    row("H", "1,200 ㎡", "부직포설치", { fileName: "내역서.pdf" }), row("H", "1,200 ㎡", "부직포설치"),
  ]);
  const of = (id: string) => notices.find((n) => n.rows[0]!.noticeNumber === id)!;
  assert.deepEqual(notices.filter((n) => !n.aside).map((n) => [n.rows[0]!.noticeNumber, n.totalArea]), [["A", 7624], ["G", 2000], ["H", 1200], ["E", 1171.8]]);
  assert.match(of("B").aside!, /총 360㎡/);
  assert.match(of("C").aside!, /단가계약/);
  assert.match(of("D").aside!, /예전에 이미/);
  assert.match(of("F").aside!, /읽지 못함/);
  assert.deepEqual(of("A").places, ["내역서 35행"]);

  const sheets = buildReportSheets(notices);
  assert.deepEqual(sheets.map((s) => s.rows.length), [0, 4, 4]);
  const file = await writeXlsx(sheets, "report_test");
  try {
    const xml = execFileSync("unzip", ["-p", file, "xl/worksheets/sheet2.xml"], { encoding: "utf8" });
    assert.match(xml, /<v>7624<\/v>/);
    assert.match(execFileSync("unzip", ["-p", file, "xl/workbook.xml"], { encoding: "utf8" }), /오래 걸린 공사.*그 밖의 놓친 공고.*따로 확인/);
  } finally {
    await rm(file, { force: true });
  }
  const mail = buildReportMail(notices, 12);
  assert.match(mail.subject, /4건\(새로 추가 0건\) \(일부 미확인\)/);
  assert.match(mail.html, /아직 확인하지 못한 공고가 12건/);
});

test("놓친 공고 모음: 겹쳐 적힌 수량은 한 번만 세고, 오래 걸린 공사는 첫 시트에 둔다", () => {
  const long = { workCategory: "공사", postedDate: "2026-10-29", awardDate: "2026-12-22" };
  const notices = groupMissedNotices([
    // 칠평천: 설치와 관급 자재
    row("A", "18,729 ㎡", "부직포설치 / 육상(사면)", long), row("A", "18,957 ㎡", "부직포(필터매트)-관급 / 3t/m (350g/㎡)", long),
    // 구암천: 설치와 자재(할증 포함)
    row("B", "12,869 ㎡", "... 부직포 설치 / 350g/㎡", long), row("B", "14,799 ㎡", "... 필터매트(부직포) / 350g/㎡", long),
    // 성균관대-화서간: 총체와 1차
    row("C", "38,999 ㎡", "방초매트설치 / 부직포,400g/㎡", { ...long, storedPath: "C/01 설계예산서-총체-26하.xlsx" }),
    row("C", "24,662 ㎡", "방초매트설치 / 부직포,400g/㎡", { ...long, storedPath: "C/02 설계예산서-1차-26하.xlsx" }),
    // 토목과 건축은 따로 쓰는 물량
    row("D", "2,109 ㎡", "건축물보양 / 콘크리트. 부직포", { ...long, postedDate: "2026-12-20", storedPath: "D/건축.xlsx" }),
    row("D", "600 ㎡", "..부직포설치 / 2.0t/m(350g/㎡)", { ...long, postedDate: "2026-12-20", storedPath: "D/토목.xlsx" }),
  ]);
  assert.deepEqual(notices.map((n) => [n.rows[0]!.noticeNumber, n.totalArea]), [["C", 38999], ["A", 18729], ["B", 14799], ["D", 2709]]);
  assert.match(notices[1]!.notes.join(), /관급/);
  const sheets = buildReportSheets(notices);
  assert.deepEqual(sheets.map((s) => s.rows.map((r) => r[4])), [["C", "A", "B"], ["D"], []]);
  assert.equal(sheets[0]!.rows[0]![3], 54);
});

test("놓친 공고 모음 최종본: 남은 공고를 다 본 뒤 낮에, 늦어도 기한에는 보낸다", () => {
  const at = (time: string) => new Date(`2027-01-${time}:00+09:00`);
  assert.equal(reportDecision(at("03T10:00"), false, 0, false), "wait", "아직 채워 넣는 중");
  assert.equal(reportDecision(at("03T10:00"), true, 5, false), "wait");
  assert.equal(reportDecision(at("03T03:00"), true, 0, false), "wait", "밤에는 보내지 않는다");
  assert.equal(reportDecision(at("03T10:00"), true, 0, true), "wait");
  assert.equal(reportDecision(at("03T10:00"), true, 0, false), "send");
  assert.equal(reportDecision(at("08T09:30"), true, 5, false), "send");
});

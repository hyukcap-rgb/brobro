// 회귀 테스트: 내역서에 있는 부직포를 놓치지 않는가(2026-12-30 누락 사고).
//
// 실제로 놓쳤던 내역서의 "표 모양"만 본떠 만든 자료다(공고명·업체명 등 실제 내용은 넣지 않았다). 매일 스캔이 쓰는
// 것과 같은 함수(extractZipRecursively → extractSegments → checkBoqFile)를 그대로 부른다.
// 배포 빌드(build:railway)에서 먼저 돌기 때문에, 하나라도 깨지면 배포되지 않고 지금 돌고 있는 버전이 유지된다.
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { crc32 } from "node:zlib";
import { extractZipRecursively, sanitizeName } from "../src/lib/bid-processing";
import { checkBoqFile, shouldReportUnread, type BoqCheck } from "../src/lib/boq-check";
import { rowsFromPdfText } from "../src/lib/doc-rows";
import { extractSegmentsInProcess } from "../src/lib/extract-core";
import { confirmedRows } from "../src/lib/keyword-evidence";

const KEYWORDS = ["부직포"];
const FIXTURES = path.resolve(process.env.TEST_FIXTURES ?? "test/fixtures");
let dir = "";
before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "boq-test-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

// ---------- 자료 만들기(외부 라이브러리 없이) ----------
function zip(entries: { name: string | Buffer; data: string | Buffer; utf8?: boolean }[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.isBuffer(entry.name) ? entry.name : Buffer.from(entry.name);
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const flags = entry.utf8 === false ? 0 : 0x800;
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(flags, 2);
    common.writeUInt32LE(crc32(data), 10);
    common.writeUInt32LE(data.length, 14);
    common.writeUInt32LE(data.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common, name, data]);
    const tail = Buffer.alloc(14);
    tail.writeUInt32LE(offset, 10);
    centrals.push(Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2]), Buffer.from([20, 0]), common, tail, name]));
    locals.push(local);
    offset += local.length;
  }
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, central, end]);
}

type CellValue = string | number | null;
interface SheetSpec {
  name: string;
  hidden?: boolean;
  rows: CellValue[][];
}
const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** prefix "x:"를 주면 한셀이 저장한 것처럼 태그에 접두어가 붙는다. */
function workbook(sheets: SheetSpec[], prefix = ""): Buffer {
  const p = prefix;
  const sheetXml = (rows: CellValue[][]) =>
    `<${p}worksheet><${p}sheetData>${rows
      .map(
        (row, r) =>
          `<${p}row r="${r + 1}">${row
            .map((value, c) => {
              if (value === null) return "";
              const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
              return typeof value === "number"
                ? `<${p}c r="${ref}"><${p}v>${value}</${p}v></${p}c>`
                : `<${p}c r="${ref}" t="inlineStr"><${p}is><${p}t>${esc(value)}</${p}t></${p}is></${p}c>`;
            })
            .join("")}</${p}row>`,
      )
      .join("")}</${p}sheetData></${p}worksheet>`;
  return zip([
    {
      name: "xl/workbook.xml",
      data: `<${p}workbook><${p}sheets>${sheets
        .map((s, i) => `<${p}sheet name="${esc(s.name)}" sheetId="${i + 1}"${s.hidden ? ' state="hidden"' : ""} r:id="rId${i + 1}"/>`)
        .join("")}</${p}sheets></${p}workbook>`,
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      data: `<Relationships>${sheets
        .map((_, i) => `<Relationship Id="rId${i + 1}" Type="worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
        .join("")}</Relationships>`,
    },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, data: sheetXml(s.rows) })),
  ]);
}

let serial = 0;
async function save(fileName: string, data: Buffer): Promise<string> {
  const folder = path.join(dir, String((serial += 1)));
  await mkdir(folder, { recursive: true });
  const target = path.join(folder, fileName);
  await writeFile(target, data);
  return target;
}
async function check(filePath: string, attachmentName = path.basename(filePath)): Promise<BoqCheck> {
  return checkBoqFile(filePath, attachmentName, await extractSegmentsInProcess(filePath), KEYWORDS);
}
const quantities = (result: BoqCheck) => result.found.map((entry) => entry.need.quantityText);

const STANDARD_HEAD: CellValue[] = ["공종", "품명", "규격", "단위", "수량", "단가", "금액", "비고"];
const STANDARD: CellValue[][] = [
  ["물량내역서"],
  STANDARD_HEAD,
  ["1.", "토공", null, null, null],
  [null, "터파기", "보통토사", "㎥", 320],
  [null, "부직포설치", "600g/㎡", "㎡", 6469],
  [null, "부직포설치", "300g/㎡", "㎡", 1155],
];

// ---------- 놓쳤던 것: 이제 잡혀야 한다 ----------
test("공종 칸과 품명 칸이 함께 있는 표준 내역서", async () => {
  const result = await check(await save("물량내역서.xlsx", workbook([{ name: "물량내역서", rows: STANDARD }])));
  assert.deepEqual(quantities(result), ["6,469 ㎡", "1,155 ㎡"]);
});

// 2027-01-02 사용자가 사진으로 보낸 내역서(하천재해예방사업, 공고번호 R26BK01799597)의 모양. A열이 비고, 수량이 단위보다 먼저 오고,
// 머리행이 두 줄(합계 아래 단가·금액)이다. 사진에서 가려진 품명·규격·수량·단위 머리글은 표준 이름으로 채웠다.
test("수량이 단위보다 먼저 오고 머리행이 두 줄인 하천 공사 내역서", async () => {
  const rows: CellValue[][] = [
    [null, null, null, null, null, null, null, "내역서"],
    [null, "공종", "품      명", "규      격", "수  량", "단위", "합      계", null],
    [null, null, null, null, null, null, "단  가", "금  액"],
    [null, "2.", "호안공"],
    [null, "2.1", "식생호안블럭"],
    [null, null, "레미콘타설(장비사용타설)", "무근구조물", 291, "㎥"],
    [null, null, "유로폼", "6회, 간단,0~7m", 822, "㎡"],
    [null, null, "부직포설치", "육상(사면)", 5308, "㎡"],
    [null, "3.", "구조물공"],
  ];
  const book = workbook([{ name: "원가계산서", rows: [["원가계산서"], ["직접재료비", 1000]] }, { name: "내역서", rows }]);
  assert.deepEqual(quantities(await check(await save("공내역서.xlsx", book))), ["5,308 ㎡"]);
});

test("압축 파일 안의 내역서(첨부 이름은 .zip)", async () => {
  const zipPath = await save("공고자료.zip", zip([{ name: "내역/내역서.xlsx", data: workbook([{ name: "내역서", rows: STANDARD }]) }]));
  const files = (await extractZipRecursively(zipPath)).filter((file) => file.endsWith(".xlsx"));
  assert.equal(files.length, 1);
  assert.deepEqual(quantities(await check(files[0]!, "공고자료.zip")), ["6,469 ㎡", "1,155 ㎡"]);
});

test("압축 안 파일 이름이 CP949이고 아주 길어도 풀리고 확장자가 남는다", async () => {
  // "내역서"(CP949) + 긴 이름
  const name = Buffer.concat([Buffer.from([0xb3, 0xbb, 0xbf, 0xaa, 0xbc, 0xad]), Buffer.concat(Array(110).fill(Buffer.from([0xb0, 0xa1]))), Buffer.from(".xlsx")]);
  const zipPath = await save("자료.zip", zip([{ name, utf8: false, data: workbook([{ name: "내역서", rows: STANDARD }]) }]));
  const files = (await extractZipRecursively(zipPath)).filter((file) => file.endsWith(".xlsx"));
  assert.equal(files.length, 1);
  assert.match(path.basename(files[0]!), /^내역서가+\.xlsx$/);
  assert.equal((await check(files[0]!, "자료.zip")).found.length, 2);
});

test("품명은 작업 이름이고 규격 칸에 부직포가 적힌 행", async () => {
  const rows: CellValue[][] = [
    ["품명", "규격", "단위", "수량"],
    ["건축물보양", "부직포 깔기 (콘크리트보양)", "M2", 1178],
    ["토목섬유", "부직포, 400g/㎡", "M2", 2500],
    ["건축물보양 - 석재면, 테라조면", "부직포", "M2", 656],
    ["건축물보양<타일면>", "부직포 깔기및해체", "M2", 90],
    ["바닥보양 설치 및 해체", "합판4.8mm+부직포", "M2", 530],
    ["부직포설치및철거", "주거지할증", "M2", 262],
  ];
  assert.deepEqual(quantities(await check(await save("공내역서.xlsx", workbook([{ name: "공내역서", rows }])))), ["1,178 ㎡", "2,500 ㎡", "656 ㎡", "90 ㎡", "530 ㎡", "262 ㎡"]);
});

test("파일 이름에 '공고'가 있거나 시트 이름에 '단가'가 있는 진짜 내역서", async () => {
  const notice = await check(await save("공고용_도로 확장공사(1차분).xlsx", workbook([{ name: "내역서", rows: STANDARD }])));
  assert.equal(notice.found.length, 2);
  const sheet = await check(await save("내역서.xlsx", workbook([{ name: "내역서(단가포함)", rows: STANDARD }])));
  assert.equal(sheet.found.length, 2);
});

test("한셀(.cell)과 확장자가 깨진 엑셀도 내용으로 알아본다", async () => {
  const cell = await check(await save("공내역서.cell", workbook([{ name: "공내역서", rows: STANDARD }], "x:")));
  assert.equal(cell.found.length, 2);
  const broken = await check(await save("물량내역서_xlsx", workbook([{ name: "내역서", rows: STANDARD }])));
  assert.equal(broken.found.length, 2);
});

test("파일 이름을 정리해도 확장자가 남는다", () => {
  assert.equal(sanitizeName("물량내역서..xlsx"), "물량내역서.xlsx");
  const long = sanitizeName(`${"가".repeat(150)}.xlsx`);
  assert.ok(long.endsWith(".xlsx") && Buffer.byteLength(long) <= 255);
  assert.ok(!sanitizeName("../../etc/passwd").includes(".."));
});

test("구형 엑셀(.xls)", async () => {
  const target = await save("산출내역서.xls", await readFile(path.join(FIXTURES, "boq.xls")));
  assert.deepEqual(quantities(await check(target)), ["2,400 ㎡"]);
  const renamed = path.join(path.dirname(target), "산출내역서_xls");
  await copyFile(target, renamed);
  assert.deepEqual(quantities(await check(renamed)), ["2,400 ㎡"]);
});

test("xlrd가 표준출력에 경고를 찍어도 .xls를 읽는다", async () => {
  // 경고를 stdout에 찍는 가짜 xlrd를 앞세워, 결과 JSON이 오염되지 않는지 본다.
  const folder = path.join(dir, "fake-xlrd");
  await mkdir(path.join(folder, "xlrd"), { recursive: true });
  await writeFile(
    path.join(folder, "xlrd", "book.py"),
    "class Book:\n    def handle_supbook(self, data): pass\n",
  );
  await writeFile(
    path.join(folder, "xlrd", "__init__.py"),
    [
      "class _S:",
      "    name='내역서'; nrows=2; ncols=4; visibility=0; colinfo_map={}; rowinfo_map={}",
      "    _d=[['품명','규격','단위','수량'],['부직포','300g','㎡',5000.0]]",
      "    def cell_value(self,r,c):",
      "        print('*** formula/tFunc unknown'); return self._d[r][c]",
      "class _B:",
      "    def sheets(self): return [_S()]",
      "def open_workbook(*a,**k):",
      "    print('WARNING *** something odd'); return _B()",
    ].join("\n"),
  );
  const target = await save("내역서.xls", await readFile(path.join(FIXTURES, "boq.xls")));
  const previous = process.env.PYTHONPATH;
  process.env.PYTHONPATH = folder;
  try {
    const segments = await extractSegmentsInProcess(target);
    assert.ok(segments.some((segment) => segment.text === "부직포"));
  } finally {
    if (previous === undefined) delete process.env.PYTHONPATH;
    else process.env.PYTHONPATH = previous;
  }
});

test("PDF 내역서의 머리행 글자가 벌어져 있어도 수량 칸을 찾는다", () => {
  const text = [
    "                                 공사내역서",
    "        품        명                규      격          수    량   단위      단    가       금    액",
    "  터파기                      보통토사                      320    ㎥",
    "  부직포설치                   3t/m                      1,330    ㎡",
  ].join("\n");
  const rows = confirmedRows(rowsFromPdfText(text, "내역서.pdf"), "부직포");
  assert.deepEqual(rows.map((row) => [row.item, row.qty, row.unit]), [["부직포설치", 1330, "㎡"]]);
});

test("머리행의 '관급자재' 열 제목은 무시하고, '관급자재' 구분 행 아래는 계속 뺀다", async () => {
  const rows: CellValue[][] = [
    ["품명", "규격", "단위", "수량", "비고", "기계경비", "관급자재", "사급자재"],
    ["부직포설치", "600g/㎡", "㎡", 3000],
    ["3", "관급자재", null, null],
    ["부직포", "관급분", "㎡", 7777],
  ];
  assert.deepEqual(quantities(await check(await save("내역서.xlsx", workbook([{ name: "공종별내역서", rows }])))), ["3,000 ㎡"]);
});

test("비고 칸의 '관급'은 그 행에만 적용된다", async () => {
  const rows: CellValue[][] = [
    STANDARD_HEAD,
    [null, "레미콘", "25-21-12", "㎥", 80, null, null, "관급"],
    [null, "부직포설치", "600g/㎡", "㎡", 3000],
    [null, "부직포", "관급분", "㎡", 700, null, null, "관급"],
  ];
  assert.deepEqual(quantities(await check(await save("내역서.xlsx", workbook([{ name: "내역서", rows }])))), ["3,000 ㎡"]);
});

// ---------- 드러나야 하는 것: 조용히 사라지면 안 된다 ----------
test("머리행이 없어 수량 칸을 모르면 '수량 확인 필요'로 남긴다", async () => {
  const rows: CellValue[][] = [["토공사"], ["부직포설치", "600g/㎡", "㎡", 4200, 1500]];
  const result = await check(await save("내역서.xlsx", workbook([{ name: "내역서", rows }])));
  assert.equal(result.found.length, 0);
  assert.equal(result.undecided.length, 1);
});

test("자재 단가 목록(수량 칸이 없는 표)은 '수량 확인 필요'로 올리지 않는다", async () => {
  const list: CellValue[][] = [
    ["품명", "규격", "단위", "단가", "비고"],
    ["부직포", "4ton/m, 450g/㎡", "M2", 1710, "유물/26/"],
  ];
  const plain: CellValue[][] = [["부직포", "3T", "M2", 1520, "유물/126/"]];
  const boq: CellValue[][] = [["품명", "규격", "단위", "수량"], ["터파기", "보통토사", "㎥", 320]];
  const result = await check(
    await save("설계내역서.xlsx", workbook([{ name: "내역서", rows: boq }, { name: "자재조서", rows: list }, { name: "Sheet9", rows: plain }])),
  );
  assert.equal(result.found.length + result.undecided.length, 0);
  assert.ok(result.excludedReason);
});

test("단위와 수량을 바꿔 적은 행은 맞바꿔 읽고, 수량 칸이 빈 품목은 '없음'으로 뺀다", async () => {
  const rows: CellValue[][] = [
    ["품명", "규격", "단위", "수량", "합계"],
    ["건축물보양", "부직포", 1560, "㎡"],
    ["부직포설치", "1차분 물량 없음", "㎡", null, 1942],
    ["부직포", "단위에 말이 붙음", "보양면적㎡", 135],
  ];
  const result = await check(await save("내역서.xlsx", workbook([{ name: "내역서", rows }])));
  assert.deepEqual(quantities(result), ["1,560 ㎡", "135 ㎡"]);
  assert.equal(result.found[1]!.need.areaSqm, 135);
  assert.equal(result.undecided.length, 0);
});

test("못 읽은 내역서와 뺀 이유를 돌려준다", async () => {
  const empty = await check(await save("내역서.xlsx", zip([{ name: "readme.txt", data: "x" }])));
  assert.ok(empty.unreadReason);
  assert.ok(shouldReportUnread("공고자료.zip"));
  assert.ok(shouldReportUnread("산출내역서.pdf"));
  assert.ok(!shouldReportUnread("위치도.pdf"));
  assert.ok(!shouldReportUnread("내역서 작성프로그램.exe"));
  const zero = await check(
    await save("내역서.xlsx", workbook([{ name: "내역서", rows: [["품명", "규격", "단위", "수량"], ["부직포", "300g", "㎡", 0]] }])),
  );
  assert.equal(zero.found.length, 0);
  assert.ok(zero.excludedReason || zero.undecided.length);
});

// ---------- 예전처럼 계속 빠져야 하는 것 ----------
test("일위대가·단가표·숨김 시트·다른 품목의 부속 설명은 잡지 않는다", async () => {
  const price: CellValue[][] = [
    ["품명", "규격", "단위", "수량", "단가"],
    ["부직포", "300g/㎡", "㎡", 1.05, 900],
  ];
  const other: CellValue[][] = [
    ["품명", "규격", "단위", "수량"],
    ["드레인보드", "부직포 부착형, T=8", "㎡", 5000],
    ["배수판 설치", "부직포 포함", "㎡", 3000],
  ];
  const result = await check(
    await save(
      "설계내역서.xlsx",
      workbook([
        { name: "일위대가", rows: price },
        { name: "단가대비표", rows: price },
        { name: "자재단가", rows: price },
        { name: "내역서(예전)", hidden: true, rows: STANDARD },
        { name: "내역서", rows: other },
      ]),
    ),
  );
  assert.deepEqual(quantities(result), []);
  assert.equal(result.undecided.length, 0);
});

test("시방서의 언급은 잡지 않는다", async () => {
  const rows: CellValue[][] = [["부직포는 1m 이상 겹쳐 시공하여야 한다."]];
  const result = await check(await save("공사시방서.xlsx", workbook([{ name: "시방서", rows }])));
  assert.equal(result.found.length + result.undecided.length, 0);
});

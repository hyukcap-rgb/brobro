// 이중 확인(2026-12-30 사용자 승인): 표를 칸으로 읽는 판정(boq-check → doc-rows → keyword-evidence)과 따로,
// 첨부파일 글자에서 키워드를 찾아 결과와 비교한다.
//
// 11월 17일에 표 읽기가 "공종" 칸을 품명으로 잘못 읽기 시작했을 때, 부직포 행은 "다른 품목의 규격 칸" 같은
// 그럴듯한 이유로 빠졌고 몇 주 동안 아무도 몰랐다. 그래서 여기서는 표 읽기 코드를 쓰지 않고, 표 읽기가 붙인
// 이유도 칸을 어떻게 읽었는지에 달린 것은 믿지 않는다. 표 읽기가 통째로 고장 나도 이 비교는 그대로 남는다.
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { open } from "node:fs/promises";

export interface CrossCheckInput {
  filePath: string;
  attachmentName: string;
  segments: { text: string; itemContext?: string | null; section?: string | null }[];
  keywords: readonly string[];
  /** 표 읽기가 이 파일에서 하나라도 찾았거나(수량 확인 필요 포함) 못 읽었다고 이미 알렸는가. */
  settled: boolean;
  /** 표 읽기가 뺀 이유(있으면). */
  excludedReason: string | null;
}

export interface CrossCheckResult {
  /** suspect: 내역서 글자에는 수량까지 있는데 결과에 없음 / outside: 읽은 글에는 없고 파일 안에 글자만 있음 / mention: 단순 언급 / none: 글자 없음·이미 처리됨 */
  kind: "suspect" | "outside" | "mention" | "none";
  reason: string;
}

const NONE: CrossCheckResult = { kind: "none", reason: "" };
const BOQ_NAME = /내\s*역|물\s*량|수\s*량|산\s*출/;
const NOT_BOQ_NAME = /시방|양식|서식|안내|유의|작성\s*(?:요령|방법|프로그램)/;
const SPREADSHEET = new Set([".xls", ".xlsx", ".xlsm", ".xlsb", ".cell"]);
/** 칸을 어떻게 읽었는지와 상관없이 맞는 제외 이유(시트 종류·숨김·관급). 나머지 이유는 믿지 않고 다시 본다. */
const TRUSTED_REASON = /^(?:관급자재|숨김|일위대가|단가표|내역서에서 쓰지 않는 호표)/;
/**
 * 수량산출서 안의 시트를 "일위대가"로 본 것은 믿지 않는다. 그 파일에 있는 것은 단가가 아니라 그 공사의 수량이다
 * (2027-01-02 운영 기록에서 확인: 안평터널 수량산출서의 "장섬유부직포 설치 ㎡ 4,959"가 이 이유로 조용히 빠졌다).
 */
const QUANTITY_FILE = /(?:수\s*량|물\s*량)\s*(?:산\s*출|집\s*계|총\s*괄|조\s*서)/;
const PRICE_FILE = /일\s*위|단\s*가|호\s*표/;
const AREA_UNIT = /^(?:㎡|m²|m2|M2|제곱미터)$/;
const OTHER_UNIT = /^(?:㎥|m³|m3|M3|m|M|kg|KG|Kg|ton|TON|Ton|톤|t|EA|Ea|ea|개|매|장|본|롤|roll|ROLL|식|포|조|개소)$/;
const NUMBER = /^\d{1,3}(?:,\d{3})+(?:\.\d+)?$|^\d+(?:\.\d+)?$/;
/** 부직포로 만든 생활·위생용품(물품 구매 공고)과 폐기물 처리 품목. 자재로 쓰는 부직포가 아니어서 이중 확인에 올리지 않는다. */
const CONSUMER_GOODS = /마스크|행주|덧신|신발커버|팬티|거즈|멸균|가운|장갑|앞치마|물티슈|위생모|다시망|다시멸치|요질|수의|반창고|기저귀|쇼핑백|장바구니|폐부직포/;
/** 사용자 규칙: 총 1,000㎡ 이하는 찾지 않는다. */
const MIN_AREA = 1000;

const squeeze = (text: string) => text.normalize("NFC").replace(/\s+/g, "");
const cellsOf = (line: string) =>
  line
    .split(/\s*\|\s*|\t+|\s+/)
    .map((part) => part.replace(/^(?:R\d+C\d+|[A-Z]{1,3}\d+)=/, "").trim())
    .filter(Boolean);

/** 키워드 줄에 단위와 수량으로 볼 숫자가 있으면 그 줄의 단위 종류와 가장 큰 숫자. */
export function quantityInLine(line: string): { area: boolean; max: number } | null {
  const cells = cellsOf(line);
  const area = cells.some((cell) => AREA_UNIT.test(cell));
  if (!area && !cells.some((cell) => OTHER_UNIT.test(cell))) return null;
  const numbers = cells.filter((cell) => NUMBER.test(cell)).map((cell) => Number(cell.replace(/,/g, "")));
  const max = Math.max(0, ...numbers);
  return max > 0 ? { area, max } : null;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/** 파일 하나를 글자로만 확인한다. */
export function crossCheckText(input: Omit<CrossCheckInput, "filePath"> & { fileName: string }): CrossCheckResult {
  const { attachmentName, fileName, segments, settled, excludedReason } = input;
  if (settled) return NONE;
  const needles = input.keywords.map(squeeze).filter(Boolean);
  const lines = segments
    .filter((segment) => segment.section !== "관급자재")
    .map((segment) => segment.itemContext ?? segment.text)
    .filter((line) => {
      const flat = squeeze(line);
      return needles.some((needle) => flat.includes(needle));
    });
  if (lines.length === 0) return NONE;
  const names = [attachmentName, fileName];
  const isBoqLike =
    names.some((name) => BOQ_NAME.test(name) && !NOT_BOQ_NAME.test(name)) || SPREADSHEET.has(path.extname(fileName).toLowerCase());
  if (!isBoqLike) return { kind: "mention", reason: "내역서가 아닌 문서에만 언급" };
  const misreadSheet =
    /^일위대가\(/.test(excludedReason ?? "") && names.some((name) => QUANTITY_FILE.test(name)) && !names.some((name) => PRICE_FILE.test(name));
  if (excludedReason && TRUSTED_REASON.test(excludedReason) && !misreadSheet) return { kind: "mention", reason: excludedReason };
  const quantities = [...new Set(lines)].filter((line) => !CONSUMER_GOODS.test(squeeze(line))).flatMap((line) => {
    const found = quantityInLine(line);
    return found ? [{ line, ...found }] : [];
  });
  if (quantities.length === 0) return { kind: "mention", reason: excludedReason ?? "수량 없이 글자만 있음" };
  // 줄마다 가장 큰 숫자를 다 더해도 1,000㎡가 안 되면 어떻게 읽어도 사용자 규칙으로 빠질 공고다.
  if (quantities.every((q) => q.area) && quantities.reduce((sum, q) => sum + q.max, 0) <= MIN_AREA) {
    return { kind: "mention", reason: "1,000㎡ 이하" };
  }
  const biggest = quantities.reduce((a, b) => (b.max > a.max ? b : a));
  const text = clip(cellsOf(biggest.line).join(" "), 120);
  return { kind: "suspect", reason: `${text}${excludedReason ? ` (표 읽기 판정: ${excludedReason})` : ""}` };
}

/** 파일 안의 날글자에 키워드가 있는가. 글자 추출이 시트나 쪽을 통째로 빠뜨렸는지 보기 위한 것이다. */
export async function rawFileHasKeyword(filePath: string, keywords: readonly string[]): Promise<boolean> {
  const needles = keywords.flatMap((keyword) => [Buffer.from(keyword, "utf8"), Buffer.from(keyword, "utf16le")]);
  const overlap = Math.max(...needles.map((needle) => needle.length));
  let tail = Buffer.alloc(0);
  const feed = (chunk: Buffer): boolean => {
    const joined = Buffer.concat([tail, chunk]);
    tail = joined.subarray(Math.max(0, joined.length - overlap));
    return needles.some((needle) => joined.includes(needle));
  };
  const handle = await open(filePath, "r");
  let isZip = false;
  try {
    const head = Buffer.alloc(4);
    await handle.read(head, 0, 4, 0);
    isZip = head[0] === 0x50 && head[1] === 0x4b;
    if (!isZip) {
      for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) if (feed(chunk as Buffer)) return true;
      return false;
    }
  } finally {
    await handle.close().catch(() => undefined);
  }
  // xlsx·xlsm·xlsb·hwpx는 ZIP이다. 풀면서 흘려 읽어 메모리를 쓰지 않는다.
  return await new Promise<boolean>((resolve, reject) => {
    const child = spawn("unzip", ["-p", filePath], { stdio: ["ignore", "pipe", "ignore"], timeout: 120_000 });
    let found = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (!found && feed(chunk)) {
        found = true;
        child.kill();
      }
    });
    child.on("error", reject);
    child.on("close", () => resolve(found));
  });
}

export async function crossCheckFile(input: CrossCheckInput): Promise<CrossCheckResult> {
  const byText = crossCheckText({ ...input, fileName: path.basename(input.filePath) });
  if (byText.kind !== "none" || input.settled || input.excludedReason) return byText;
  // 추출한 글에는 없는데 내역서 파일 안에는 글자가 있으면, 시트를 통째로 빠뜨린 것일 수 있다.
  const ext = path.extname(input.filePath).toLowerCase();
  if (!SPREADSHEET.has(ext)) return NONE;
  if (!(await rawFileHasKeyword(input.filePath, input.keywords))) return NONE;
  const sheets = await sheetsWithKeyword(input.filePath, input.keywords).catch(() => null);
  // 어느 시트인지 못 가렸으면 빼지 않고 직접 보라고 올린다.
  if (!sheets) return { kind: "suspect", reason: "파일 안에 글자가 있는데 어느 시트인지 읽지 못함" };
  // 시트를 다 읽었는데 어느 칸에도 없으면, 다른 내역서를 고쳐 쓰며 남은 이름 정의·외부 연결·지운 글자다.
  if (sheets.length === 0) return { kind: "none", reason: "어느 시트의 칸에도 없음(이름 정의·다른 파일 연결에 남은 글자)" };
  // 이름이 내역서인 보이는 시트를 통째로 안 읽었다면 읽기가 틀렸을 수 있다.
  const missed = sheets.filter((sheet) => !sheet.hidden && BOQ_SHEET.test(sheet.name) && !PRICE_SHEET.test(sheet.name));
  if (missed.length > 0) return { kind: "suspect", reason: `읽지 않은 시트에 있음: ${missed.map((sheet) => sheet.name).slice(0, 3).join(", ")}` };
  return { kind: "outside", reason: `내역이 아닌 시트에만 있음: ${sheets.slice(0, 4).map((sheet) => `${sheet.name}${sheet.hidden ? "(숨김)" : ""}`).join(", ")}${sheets.length > 4 ? ` 외 ${sheets.length - 4}개` : ""}` };
}

const BOQ_SHEET = /내\s*역|물\s*량|수\s*량|집\s*계|산\s*출|원\s*가/;
const PRICE_SHEET = /단\s*가|일\s*위|대\s*가|호\s*표|노\s*임|자\s*재|견\s*적|중\s*기|산\s*근|비\s*교|조\s*사/;

const unzipEntry = (filePath: string, entry: string): Promise<string> =>
  new Promise((resolve, reject) =>
    execFile("unzip", ["-p", filePath, entry], { maxBuffer: 150 * 1024 * 1024, timeout: 60_000, encoding: "utf8" }, (error, stdout) => (error ? reject(error) : resolve(stdout.replace(/<(\/?)[A-Za-z]\w*:(?=[A-Za-z])/g, "<$1")))),
  );

type SheetHit = { name: string; hidden: boolean };

/** 엑셀에서 키워드가 든 칸이 있는 시트. 빈 목록이면 어느 칸에도 없는 것이고, 못 읽었으면 null. */
export async function sheetsWithKeyword(filePath: string, keywords: readonly string[]): Promise<SheetHit[] | null> {
  // 이름은 .xls인데 속은 xlsx인 파일(반대도)이 있어 확장자로 가르지 않는다.
  for (const read of [zipSheets, scriptSheets("extract-xls-rows.py"), scriptSheets("extract-xlsb-rows.py")]) {
    const sheets = await read(filePath, keywords).catch(() => null);
    if (sheets) return sheets;
  }
  return null;
}

const scriptSheets = (script: string) => async (filePath: string, keywords: readonly string[]): Promise<SheetHit[]> => {
  const stdout = await new Promise<string>((resolve, reject) =>
    execFile("python3", [path.resolve(import.meta.dirname, "..", "scripts", script), filePath], { maxBuffer: 128 * 1024 * 1024, timeout: 60_000, killSignal: "SIGKILL", encoding: "utf8" }, (error, out) => (error ? reject(error) : resolve(out))),
  );
  const sheets = JSON.parse(stdout) as { name: string; hidden: boolean; rows: { cells: [number, string][] }[] }[];
  return sheets
    .filter((sheet) => sheet.rows.some((row) => row.cells.some(([, text]) => keywords.some((keyword) => squeeze(text).includes(squeeze(keyword))))))
    .map(({ name, hidden }) => ({ name, hidden }));
};

async function zipSheets(filePath: string, keywords: readonly string[]): Promise<SheetHit[]> {
  const attribute = (tag: string, name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1] ?? "";
  const plain = (xml: string) => squeeze(xml.replace(/<rPh[\s\S]*?<\/rPh>/g, "").replace(/<[^>]+>/g, ""));
  const has = (text: string) => keywords.some((keyword) => text.includes(squeeze(keyword)));
  const targets = new Map(
    [...(await unzipEntry(filePath, "xl/_rels/workbook.xml.rels")).matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) => [attribute(tag, "Id"), attribute(tag, "Target").replace(/^\/?(?:xl\/)?/, "")]),
  );
  const shared = await unzipEntry(filePath, "xl/sharedStrings.xml").catch(() => "");
  const wanted = new Set<string>();
  shared.split(/<si\b[^>]*>/).slice(1).forEach((item, index) => {
    if (has(plain(item))) wanted.add(String(index));
  });
  const found: SheetHit[] = [];
  let read = 0;
  for (const [tag] of (await unzipEntry(filePath, "xl/workbook.xml")).matchAll(/<sheet\b[^>]*>/g)) {
    const target = targets.get(attribute(tag, "r:id"));
    if (!target) continue;
    const xml = await unzipEntry(filePath, `xl/${target}`);
    read += 1;
    let hit = false;
    for (const [, open, body] of xml.matchAll(/<c\b([^>]*[^/])>([\s\S]*?)<\/c>/g)) {
      const value = /<v>([^<]*)<\/v>/.exec(body!)?.[1] ?? "";
      hit = /\bt="s"/.test(open!) ? wanted.has(value) : has(plain(body!));
      if (hit) break;
    }
    if (hit) found.push({ name: attribute(tag, "name").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&"), hidden: /\bstate="(?:hidden|veryHidden)"/.test(tag) });
  }
  if (read === 0) throw new Error("시트를 하나도 못 읽음");
  return found;
}

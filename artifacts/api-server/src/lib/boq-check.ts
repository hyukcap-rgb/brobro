// 첨부파일 하나가 "이 공사의 내역서에 키워드와 수량이 있는가"를 판정하는 한 곳(2026-12-30).
//
// 예전에는 이 판정이 일별 스캔 코드 안에 흩어져 있어, 어느 단계에서 빠져도 로그 한 줄만 남고 화면·메일에는
// 아무 표시가 없었다. 여기로 모아 ① 매일 스캔과 ② 회귀 테스트가 똑같은 코드를 쓰게 하고, ③ 결과를
// "찾음 / 수량 확인 필요 / 이유가 있어 제외 / 못 읽음" 중 하나로 반드시 돌려준다(조용히 사라지는 경우가 없음).
import path from "node:path";
import { stat } from "node:fs/promises";
import { searchSegments, type ExtractedSegment } from "./bid-processing";
import { classifyDocument, dropUnitPriceSections, qualifyStructuredRow, type DocKind, type QualifiedRow } from "./need-qualifier";
import { fileRows, type DocRow } from "./doc-rows";
import { confirmedRows, rejectionReason, undecidedRows } from "./keyword-evidence";
import { normalizeForMatch } from "./keyword-text";

export type SearchMatch = ReturnType<typeof searchSegments>[number];

export interface FoundNeed {
  match: SearchMatch;
  need: QualifiedRow;
  matchedKeyword: string;
  row: DocRow;
}

export interface UndecidedNeed {
  match: SearchMatch;
  matchedKeyword: string;
  row: DocRow;
  why: string;
}

export interface BoqCheck {
  docKind: DocKind;
  /** 글자 검색에서 키워드가 나온 곳(일위대가 구간 제외). */
  matches: SearchMatch[];
  found: FoundNeed[];
  undecided: UndecidedNeed[];
  /** 내역서에 키워드가 있지만 뺀 이유. 찾았거나 키워드가 없으면 null. */
  excludedReason: string | null;
  /** 뺀 행의 글(나중에 판정이 맞았는지 로그로 확인할 수 있게). */
  excludedSample?: string;
  /** 표의 머리행 글(수량 칸을 못 찾은 이유를 로그에서 확인하기 위함). */
  headers?: string[];
  /** 내역서로 보이는데 읽지 못한 이유. 정상이면 null. */
  unreadReason: string | null;
}

/** 화면·메일의 수량 칸에 숫자 대신 적는 말. 숫자가 없어 정렬에서는 맨 뒤로 간다. */
export const UNDECIDED_QUANTITY_TEXT = "수량 확인 필요";

const STRUCTURED_MAX_BYTES = 40 * 1024 * 1024;

/** 파일 이름만으로 "내역서일 수 있다"고 볼 수 있는가. 못 읽었을 때 사람에게 알릴지 정하는 데 쓴다. */
export function looksLikeBoqName(...names: string[]): boolean {
  return names.some((name) => /내\s*역|물\s*량|수\s*량|산\s*출/.test(name) && !/시방|양식|서식|안내|유의|작성\s*(?:요령|방법|프로그램)/.test(name));
}

const SPREADSHEET_EXT = new Set([".xls", ".xlsx", ".xlsm", ".xlsb", ".cell"]);
const DOCUMENT_EXT = new Set([...SPREADSHEET_EXT, ".pdf", ".hwp", ".hwpx", ".zip"]);
export const isSpreadsheetName = (name: string): boolean => SPREADSHEET_EXT.has(path.extname(name).toLowerCase());

/** 글이 들어 있는 문서인가(도면·그림·실행 파일은 아니다). */
export const isReadableDocument = (name: string): boolean => {
  const ext = path.extname(name).toLowerCase();
  return DOCUMENT_EXT.has(ext) || [".7z", ".egg", ".alz", ".rar", ".doc", ".docx"].includes(ext);
};

/** 못 읽은 파일을 알려야 하는가: 엑셀·ZIP이거나 이름이 내역서인 문서. 도면·실행 파일·그림은 알리지 않는다. */
export function shouldReportUnread(...names: string[]): boolean {
  const ext = path.extname(names[names.length - 1] ?? "").toLowerCase();
  if (ext === ".zip" || SPREADSHEET_EXT.has(ext)) return true;
  if (!looksLikeBoqName(...names)) return false;
  return DOCUMENT_EXT.has(ext) || [".7z", ".egg", ".alz", ".rar", ".doc", ".docx", ""].includes(ext);
}

/** "내역서!B150"(xlsx) 또는 "내역서!R150C2"(xls)에서 행 번호. */
function rowNumberOf(location: string): number | null {
  const found = /!(?:[A-Z]{1,3}(\d+)|R(\d+)C\d+)$/.exec(location);
  return found ? Number(found[1] ?? found[2]) : null;
}

export async function checkBoqFile(
  filePath: string,
  attachmentName: string,
  segments: ExtractedSegment[],
  keywords: readonly string[],
): Promise<BoqCheck> {
  const ownName = path.basename(filePath);
  const docKind = classifyDocument(
    [attachmentName, ownName],
    segments.map((segment) => segment.itemContext ?? segment.text),
  );
  const result: BoqCheck = { docKind, matches: [], found: [], undecided: [], excludedReason: null, unreadReason: null };
  if (segments.length === 0) {
    if (shouldReportUnread(attachmentName, ownName)) {
      // 일위대가·단가표 시트만 든 엑셀은 일부러 뺀 것이라 "못 읽음"이 아니다. 표가 읽히는지로 구분한다.
      const rows = isSpreadsheetName(ownName) ? await fileRows(filePath, attachmentName || ownName).catch(() => []) : [];
      if (rows.length === 0) result.unreadReason = "글자를 하나도 읽지 못함(그림·스캔본이거나 지원하지 않는 형식)";
    }
    return result;
  }
  const all = searchSegments(segments, [...keywords]);
  if (docKind !== "boq") {
    result.matches = all;
    // 시방서·공고문의 언급은 정상적으로 빼지만, 엑셀인데 내역서인지 못 알아본 경우는 이유를 남긴다.
    if (all.length > 0 && isSpreadsheetName(ownName)) result.excludedReason = "내역서 머리행(품명·규격·단위·수량)이 없는 엑셀";
    return result;
  }
  result.matches = searchSegments(dropUnitPriceSections(segments), [...keywords]);
  if (result.matches.length === 0) {
    if (all.length > 0) result.excludedReason = "일위대가·단가산출에만 있음";
    return result;
  }

  let rows: DocRow[];
  try {
    const size = (await stat(filePath)).size;
    if (size > STRUCTURED_MAX_BYTES) {
      result.unreadReason = "파일이 너무 커서 표를 읽지 않음";
      return result;
    }
    rows = await fileRows(filePath, attachmentName || ownName);
  } catch (error) {
    result.unreadReason = `표를 읽지 못함(${error instanceof Error ? error.message.slice(0, 80) : "오류"})`;
    return result;
  }

  const squash = (text: string) => normalizeForMatch(text).replace(/\s+/g, "");
  // 글자 검색 결과와 표의 행을 시트·행 번호로 짝짓는다. 품명만으로 짝지으면 "관급자재" 구간의 같은 품명과
  // 섞여 멀쩡한 행이 관급으로 빠질 수 있었다.
  const pair = (row: DocRow, keyword: string): SearchMatch => {
    const candidates = result.matches.filter((match) => match.foundKeywords.includes(keyword));
    const sameRow = candidates.find(
      (match) =>
        row.sh && match.sheet === row.sh && rowNumberOf(match.location) === row.r,
    );
    const item = squash(row.item ?? "");
    return (
      sameRow ??
      candidates.find((match) => item && squash(match.originalText).includes(item)) ??
      candidates[0] ??
      result.matches[0]!
    );
  };

  let reason: string | null = null;
  for (const keyword of keywords) {
    for (const row of confirmedRows(rows, keyword)) {
      const need = qualifyStructuredRow(row);
      const match = pair(row, keyword);
      if (match.section === "관급자재") {
        reason ??= "관급자재";
      } else if (!need.ok) {
        reason ??= need.reason;
      } else {
        result.found.push({ match, need, matchedKeyword: keyword, row });
      }
    }
    if (result.found.some((entry) => entry.matchedKeyword === keyword)) continue;
    // 수량을 확정한 행이 하나도 없을 때만, 읽지 못한 행을 "수량 확인 필요"로 하나 남긴다.
    const open = undecidedRows(rows, keyword).find((entry) => pair(entry.row, keyword).section !== "관급자재");
    // 한글(HWP) 문서는 표의 칸이 한 줄씩 흩어져 나와 품명과 수량을 짝지을 수 없다. 내역서라고 적힌 한글 파일에
    // 키워드가 칸 하나로 적혀 있으면 표를 못 읽은 것이므로 이것도 사람이 확인하게 남긴다.
    const cellOnly =
      !open && /\.hwpx?$/i.test(ownName) && looksLikeBoqName(attachmentName, ownName) && !rows.some((row) => row.hd)
        ? rows.find((row) => row.t.length <= 40 && squash(row.t).includes(squash(keyword)) && pair(row, keyword).section !== "관급자재")
        : undefined;
    if (open) result.undecided.push({ match: pair(open.row, keyword), matchedKeyword: keyword, row: open.row, why: open.why });
    else if (cellOnly) result.undecided.push({ match: pair(cellOnly, keyword), matchedKeyword: keyword, row: cellOnly, why: "한글 문서의 표를 읽지 못함" });
    else reason ??= rejectionReason(rows, keyword);
  }
  if (result.undecided.length > 0) {
    const sheet = result.undecided[0]!.row.sh;
    result.headers = rows.filter((row) => row.hd && row.sh === sheet).slice(0, 2).map((row) => row.t.slice(0, 200));
  }
  if (result.found.length === 0 && result.undecided.length === 0) {
    result.excludedReason = reason ?? "수량이 적힌 품목 행이 아님";
    result.excludedSample = result.matches[0]!.originalText.slice(0, 300);
  }
  return result;
}

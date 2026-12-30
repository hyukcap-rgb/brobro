// 시트 여러 개짜리 엑셀을 만드는 작은 도구(머리행 굵게·고정, 열 너비, 줄바꿈, 숫자는 숫자로).
import { tmpdir } from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { command } from "./bid-processing";

export type XlsxCell = string | number | null;
export interface XlsxSheet {
  name: string;
  headers: string[];
  widths: number[];
  rows: XlsxCell[][];
}

const escapeXml = (value: string) =>
  value
    // XML에 넣을 수 없는 제어 문자(내역서 셀에 섞여 나온다)는 뺀다.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function columnName(index: number): string {
  let out = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  return out;
}

export function sheetXml(sheet: XlsxSheet): string {
  const cell = (value: XlsxCell, row: number, column: number, style: number) => {
    const ref = `${columnName(column)}${row}`;
    if (value === null || value === "") return `<c r="${ref}" s="${style}"/>`;
    if (typeof value === "number") return `<c r="${ref}" s="3"><v>${value}</v></c>`;
    return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(value.slice(0, 32_000))}</t></is></c>`;
  };
  const rows = [sheet.headers as XlsxCell[], ...sheet.rows]
    .map((row, r) => `<row r="${r + 1}">${row.map((value, c) => cell(value, r + 1, c, r === 0 ? 1 : 2)).join("")}</row>`)
    .join("");
  const cols = sheet.widths.map((width, i) => `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`).join("");
  const last = `${columnName(sheet.headers.length - 1)}${sheet.rows.length + 1}`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${rows}</sheetData><autoFilter ref="A1:${last}"/></worksheet>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="10"/><name val="맑은 고딕"/></font><font><b/><sz val="10"/><name val="맑은 고딕"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8EEF7"/></patternFill></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf><xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment vertical="top"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

export async function writeXlsx(sheets: XlsxSheet[], fileStem: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "xlsx-"));
  try {
    await mkdir(path.join(dir, "_rels"), { recursive: true });
    await mkdir(path.join(dir, "xl", "_rels"), { recursive: true });
    await mkdir(path.join(dir, "xl", "worksheets"), { recursive: true });
    const each = (make: (sheet: XlsxSheet, n: number) => string) => sheets.map((sheet, i) => make(sheet, i + 1)).join("");
    const head = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
    const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const main = "application/vnd.openxmlformats-officedocument.spreadsheetml";
    await writeFile(
      path.join(dir, "[Content_Types].xml"),
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${main}.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="${main}.styles+xml"/>${each((_, n) => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="${main}.worksheet+xml"/>`)}</Types>`,
    );
    await writeFile(
      path.join(dir, "_rels", ".rels"),
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    );
    await writeFile(
      path.join(dir, "xl", "workbook.xml"),
      `${head}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="${rel}"><sheets>${each((sheet, n) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${n}" r:id="rId${n}"/>`)}</sheets></workbook>`,
    );
    await writeFile(
      path.join(dir, "xl", "_rels", "workbook.xml.rels"),
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${each((_, n) => `<Relationship Id="rId${n}" Type="${rel}/worksheet" Target="worksheets/sheet${n}.xml"/>`)}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    );
    await writeFile(path.join(dir, "xl", "styles.xml"), STYLES);
    for (const [i, sheet] of sheets.entries()) await writeFile(path.join(dir, "xl", "worksheets", `sheet${i + 1}.xml`), sheetXml(sheet));
    const output = path.join(tmpdir(), `${fileStem.replace(/[\\/]/g, "_")}_${Date.now()}.xlsx`);
    await command("zip", ["-qr", output, "."], dir);
    return output;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

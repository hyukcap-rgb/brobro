// 놓쳤던 부직포 공고 모음(2026-12-30 사용자 요청: "지금까지 놓친 부직포를 내일 모두 모아서 하나의 파일로 만들어서
// 내 메일로 보내"). 12/31 11:31에 113건을 보냈지만, 하루 호출 한도 때문에 못 본 공고가 남아 있었다. 남은 공고를 다 본 뒤
// (pending-lookups.ts) 처음 것까지 합친 최종본을 사이트 운영자 본인에게 한 번만 보낸다. 결과 메일 수신 목록으로는 보내지
// 않는다.
import { rm } from "node:fs/promises";
import { pool } from "@workspace/db";
import { UNDECIDED_QUANTITY_TEXT } from "./boq-check";
import { logger } from "./logger";
import { sendMailToOwner } from "./mailer";
import { SEED_JOB, seedFinished } from "./pending-lookups";
import { ensureOneOffTable, pendingCounts, recheckBacklog } from "./pending-store";
import { writeXlsx, type XlsxCell, type XlsxSheet } from "./xlsx-writer";

/** 누락분 다시 검색을 시작한 시각. 이 뒤에 다시 검색이 만든 결과만 모은다. */
const JOB_STARTED_AT = "2026-12-30T05:33:00Z";
const FIRST_REPORT_JOB = "missed-report-2026-12-31";
const REPORT_JOB = "missed-report-final";
/** 그때까지 다 못 보면 남은 건수를 적어 보낸다. */
const SEND_ANYWAY = new Date("2027-01-08T09:30:00+09:00");
const CHECK_MS = 5 * 60 * 1000;
const MIN_AREA = 1000;

export interface MissedRow {
  adminId: number;
  username: string;
  noticeNumber: string;
  noticeName: string | null;
  demandAgency: string | null;
  bidderName: string | null;
  bidderPhone: string | null;
  awardAmount: number | null;
  awardDate: string | null;
  /** 공고가 올라온 날. */
  postedDate?: string | null;
  workCategory?: string | null;
  storedPath?: string | null;
  siteAddress: string | null;
  constructionDays: number | null;
  quantityText: string | null;
  surroundingText: string | null;
  fileName: string | null;
  /** 다시 검색 전에 이 계정에 이미 부직포로 나와 있었는가. */
  knownBefore: boolean;
  /** 다시 검색 전에 제목 키워드("사용자지정")로만 나와 있었는가. */
  titleOnlyBefore: boolean;
  /** 12/31에 보낸 첫 모음에 없던 결과인가. */
  addedLater: boolean;
}

export interface MissedNotice {
  rows: MissedRow[];
  totalArea: number;
  /** 넓이로 바꿀 수 없는 수량("20 m"). */
  otherQuantities: string[];
  items: string[];
  places: string[];
  /** 총량을 셀 때 겹쳐 적힌 것을 뺐거나, 사람이 내역서를 확인해야 하는 이유. */
  notes: string[];
  /** 모음(첫 시트)에서 빼고 "따로 확인" 시트에 넣는 이유. 없으면 놓친 공고다. */
  aside: string | null;
}

const squeeze = (text: string) => text.replace(/\s+/g, "");
const AREA = /^([\d,]+(?:\.\d+)?)\s*(?:보양면적)?(?:㎡|m²|m2|M2)$/;

/** "폭1.8m*길이10m", "1m(폭) x 20m(길이)"처럼 적힌 한 장의 넓이. 없으면 null. */
export function pieceArea(spec: string): number | null {
  const text = squeeze(spec);
  const width = /폭([\d.]+)m/i.exec(text) ?? /([\d.]+)m\(폭\)/i.exec(text);
  const length = /길이([\d.]+)m/i.exec(text) ?? /([\d.]+)m\(길이\)/i.exec(text);
  const area = Number(width?.[1]) * Number(length?.[1]);
  return Number.isFinite(area) && area > 0 ? area : null;
}

const itemOf = (row: MissedRow) => /이 항목: (.*)/.exec(row.surroundingText ?? "")?.[1]?.trim() ?? "";
const placeOf = (row: MissedRow) => /^\[(?!소요량 판정)([^\]]*행)\]/m.exec(row.surroundingText ?? "")?.[1] ?? "";

const fileOf = (row: MissedRow) => (row.storedPath ?? row.fileName ?? "").replace(/^[^/]*\//, "");
const PHASE = /\d차/;
const WHOLE = /총체|총괄|총차|전체/;
/** 전체분과 1차분 내역서가 함께 있으면 1차분은 전체분에 이미 들어 있다. */
function dropPhaseFiles(rows: MissedRow[]): MissedRow[] {
  const isWhole = (row: MissedRow) => WHOLE.test(fileOf(row));
  const isPhase = (row: MissedRow) => PHASE.test(fileOf(row)) && !isWhole(row);
  return rows.some(isWhole) ? rows.filter((row) => !isPhase(row)) : rows;
}

/** 하천 공사 내역서는 같은 부직포를 "설치"(품)와 자재로 두 번 적는 일이 많다. 보양·설치 및 철거·시트는 따로 쓰는 물량이다. */
function rowKind(row: MissedRow): "설치" | "자재" | "관급" | "그 밖" {
  const name = squeeze(itemOf(row).split(" / ")[0]!);
  if (/관급/.test(name)) return "관급";
  if (/보양|양생|철거|시트|배수판/.test(name)) return "그 밖";
  return /설치|부설|포설|깔기/.test(name) ? "설치" : "자재";
}

/** 같은 공고의 행(두 계정에서 똑같이 나온 것은 한 번)을 모아 총량을 내고 놓친 공고인지 정한다. */
export function summarizeNotice(all: MissedRow[]): MissedNotice {
  // 두 계정이 같은 내역서를 읽었으면 한 계정 것만 센다(이번에 처음 나온 계정을 먼저). 같은 내역서를 엑셀과 PDF로
  // 함께 올린 공고도 있어 품명·규격·수량이 같은 항목은 한 번만 센다.
  const owner = (all.find((row) => !row.knownBefore) ?? all[0]!).adminId;
  const own = all.filter((row) => row.adminId === owner);
  const counted = dropPhaseFiles(own);
  const notes: string[] = [];
  if (counted.length < own.length) notes.push("전체분과 1차분 내역서가 함께 있어 전체분만 셈");
  const rows = [
    ...new Map(counted.map((row) => [squeeze(`${itemOf(row)}|${row.quantityText ?? ""}`), row])).values(),
  ];
  const areas = { 설치: 0, 자재: 0, 관급: 0, "그 밖": 0 };
  const otherQuantities: string[] = [];
  let undecided = false;
  for (const row of rows) {
    const quantity = (row.quantityText ?? "").trim();
    if (!quantity || quantity === UNDECIDED_QUANTITY_TEXT) {
      undecided = true;
      continue;
    }
    const area = AREA.exec(quantity);
    if (area) {
      areas[rowKind(row)] += Number(area[1]!.replace(/,/g, ""));
      continue;
    }
    const count = Number(/^[\d,.]+/.exec(quantity)?.[0]?.replace(/,/g, "") ?? NaN);
    const piece = /(?:개|EA|매|장|롤|ROLL)$/i.test(quantity) ? pieceArea(itemOf(row)) : null;
    if (piece && Number.isFinite(count)) areas[rowKind(row)] += piece * count;
    else otherQuantities.push(quantity);
  }
  const text = (value: number) => `${Math.round(value).toLocaleString("ko-KR")}㎡`;
  const totalArea = Math.round((areas["그 밖"] + Math.max(areas.설치, areas.자재)) * 100) / 100;
  if (areas.설치 > 0 && areas.자재 > 0) notes.push(`설치 ${text(areas.설치)}와 자재 ${text(areas.자재)}가 따로 적혀 있어 큰 쪽만 셈`);
  if (areas.관급 > 0) notes.push(`부직포 자재 ${text(areas.관급)}는 관급으로 적혀 있어 뺌`);
  const files = [...new Set(rows.map(fileOf))];
  if (files.length > 1) notes.push(`내역서 ${files.length}개를 더한 값`);
  if (totalArea > 0 && otherQuantities.length > 0) notes.push(`㎡가 아닌 수량은 총량에서 빠짐(${otherQuantities.join(", ")})`);
  if (totalArea > 0 && undecided) notes.push("수량을 읽지 못한 줄이 있음(내역서 확인 필요)");
  const items = [...new Set(rows.map(itemOf).filter(Boolean))];
  const name = rows[0]!.noticeName ?? "";
  const aside = all.every((row) => row.knownBefore)
    ? "예전에 이미 부직포로 나온 공고(이번에 다른 수량을 더 찾음)"
    : !rows.some((row) => squeeze(`${itemOf(row)} ${row.surroundingText ?? ""}`).includes("부직포"))
      ? "품명에 부직포가 없음"
      : totalArea > MIN_AREA
        ? null
        : undecided
          ? "수량 칸을 읽지 못함(내역서 확인 필요)"
          : /단가\s*계약/.test(name)
            ? "단가계약이라 적힌 수량이 실제 물량이 아님"
            : otherQuantities.length > 0
              ? `㎡로 바꿀 수 없는 수량(${otherQuantities.join(", ")})`
              : `총 ${Math.round(totalArea).toLocaleString("ko-KR")}㎡로 1,000㎡ 이하`;
  return { rows: all, totalArea, otherQuantities, items, places: [...new Set(rows.map(placeOf).filter(Boolean))], notes, aside };
}

/** 공고가 올라온 뒤 낙찰까지 걸린 날. */
export function waitDays(notice: MissedNotice): number | null {
  const { postedDate, awardDate } = notice.rows[0]!;
  const days = Math.round((Date.parse((awardDate ?? "").slice(0, 10)) - Date.parse((postedDate ?? "").slice(0, 10))) / 86_400_000);
  return Number.isFinite(days) ? days : null;
}

/** 공고부터 낙찰까지 14일이 넘어, 예전에는 낙찰 목록에서 아예 빠졌던 공사. */
export const isLongWait = (notice: MissedNotice): boolean => notice.rows[0]!.workCategory === "공사" && (waitDays(notice) ?? 0) > 14;

export function groupMissedNotices(rows: MissedRow[]): MissedNotice[] {
  const groups = new Map<string, MissedRow[]>();
  for (const row of rows) groups.set(row.noticeNumber, [...(groups.get(row.noticeNumber) ?? []), row]);
  return [...groups.values()].map(summarizeNotice).sort((a, b) => b.totalArea - a.totalArea);
}

export function buildReportSheets(notices: MissedNotice[]): XlsxSheet[] {
  const columns: [string, number, (notice: MissedNotice, index: number) => XlsxCell][] = [
    ["번호", 6, (_, index) => index + 1],
    ["낙찰일", 12, (n) => (n.rows[0]!.awardDate ?? "").slice(0, 10)],
    ["공고일", 12, (n) => n.rows[0]!.postedDate ?? ""],
    ["공고부터 낙찰까지(일)", 12, (n) => waitDays(n)],
    ["공고번호", 20, (n) => n.rows[0]!.noticeNumber],
    ["공고명", 46, (n) => n.rows[0]!.noticeName ?? ""],
    ["발주기관", 26, (n) => n.rows[0]!.demandAgency ?? ""],
    ["낙찰금액(원)", 16, (n) => n.rows[0]!.awardAmount],
    ["낙찰업체", 22, (n) => n.rows[0]!.bidderName ?? ""],
    ["낙찰업체 전화", 16, (n) => n.rows.find((row) => row.bidderPhone)?.bidderPhone ?? ""],
    ["부직포 규격과 수량", 50, (n) => n.items.join("\n")],
    ["부직포 총 물량(㎡)", 14, (n) => (n.totalArea > 0 ? n.totalArea : null)],
    ["수량 확인", 36, (n) => n.notes.join("\n")],
    ["현장 주소", 32, (n) => n.rows.find((row) => row.siteAddress)?.siteAddress ?? ""],
    ["공사기간(일)", 11, (n) => n.rows.find((row) => row.constructionDays)?.constructionDays ?? null],
    ["내역서 파일", 34, (n) => [...new Set(n.rows.map((row) => row.fileName ?? "").filter(Boolean))].join("\n")],
    ["내역서 위치", 22, (n) => n.places.join("\n")],
    ["전에는", 18, (n) => (n.rows.every((row) => row.knownBefore) ? "부직포로 나옴" : n.rows.some((row) => row.titleOnlyBefore) ? "제목 키워드로만 나옴" : "안 나옴")],
    ["12/31 모음에", 14, (n) => (n.rows.every((row) => row.addedLater) ? "없었음(새로 추가)" : "있었음")],
    ["검색 계정", 12, (n) => [...new Set(n.rows.map((row) => row.username))].join(", ")],
  ];
  const sheet = (name: string, list: MissedNotice[], extra: typeof columns = []): XlsxSheet => {
    const used = [...columns.slice(0, 1), ...extra, ...columns.slice(1)];
    return {
      name,
      headers: used.map(([header]) => header),
      widths: used.map(([, width]) => width),
      rows: list.map((notice, index) => used.map(([, , value]) => value(notice, index))),
    };
  };
  const main = notices.filter((notice) => notice.aside === null);
  return [
    sheet("오래 걸린 공사", main.filter(isLongWait)),
    sheet("그 밖의 놓친 공고", main.filter((notice) => !isLongWait(notice))),
    sheet("따로 확인", notices.filter((notice) => notice.aside !== null), [["따로 둔 이유", 36, (n) => n.aside ?? ""]]),
  ];
}

export async function loadMissedRows(): Promise<MissedRow[]> {
  const { rows } = await pool.query<MissedRow & { awardAmount: string | number | null }>(
    `SELECT m.admin_user_id AS "adminId", u.username, m.notice_number AS "noticeNumber", m.notice_name AS "noticeName",
            m.demand_agency AS "demandAgency", m.bidder_name AS "bidderName", m.bidder_phone AS "bidderPhone",
            m.award_amount AS "awardAmount", m.award_date AS "awardDate", m.work_category AS "workCategory",
            m.attachment_stored_path AS "storedPath",
            (SELECT left(d.detail_json->>'bidNtceDt', 10) FROM notice_detail_cache d WHERE d.notice_number = m.notice_number) AS "postedDate", m.site_address AS "siteAddress",
            m.construction_days AS "constructionDays", m.quantity_text AS "quantityText",
            m.surrounding_text AS "surroundingText", m.attachment_file_name AS "fileName",
            EXISTS (SELECT 1 FROM awarded_matches o WHERE o.admin_user_id = m.admin_user_id AND o.notice_number = m.notice_number AND o.created_at < $1
                       AND o.matched_keyword <> '사용자지정') AS "knownBefore",
            EXISTS (SELECT 1 FROM awarded_matches o WHERE o.admin_user_id = m.admin_user_id AND o.notice_number = m.notice_number AND o.created_at < $1
                       AND o.matched_keyword = '사용자지정') AS "titleOnlyBefore",
            m.created_at > COALESCE((SELECT finished_at FROM one_off_job_steps WHERE job = $2 AND step = 'mail'), 'infinity')
              AND NOT EXISTS (SELECT 1 FROM one_off_job_steps s WHERE s.job = $3 AND s.step = 'restore:' || m.notice_number) AS "addedLater"
       FROM awarded_matches m
       JOIN daily_scan_runs r ON r.id = m.scan_run_id
       JOIN admin_users u ON u.id = m.admin_user_id
      WHERE m.created_at >= $1 AND r.trigger_type = 'range' AND m.matched_keyword <> '사용자지정'
        AND left(m.award_date, 10) <= '2026-12-29'
      ORDER BY m.id`,
    [JOB_STARTED_AT, FIRST_REPORT_JOB, SEED_JOB],
  );
  return rows.map((row) => ({ ...row, awardAmount: row.awardAmount === null ? null : Number(row.awardAmount) }));
}

const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function buildReportMail(notices: MissedNotice[], left: number): { subject: string; html: string } {
  const main = notices.filter((notice) => notice.aside === null);
  const added = main.filter((notice) => notice.rows.every((row) => row.addedLater));
  const aside = notices.length - main.length;
  const area = Math.round(main.reduce((sum, notice) => sum + notice.totalArea, 0)).toLocaleString("ko-KR");
  const top = added
    .slice(0, 10)
    .map((n) => `<li>${escapeHtml(n.rows[0]!.noticeName ?? "")} · ${Math.round(n.totalArea).toLocaleString("ko-KR")}㎡ · ${escapeHtml(n.rows[0]!.bidderName ?? "-")}</li>`)
    .join("");
  return {
    subject: `brog2b가 놓쳤던 부직포 공고 모음 최종 ${main.length}건(새로 추가 ${added.length}건)${left > 0 ? " (일부 미확인)" : ""}`,
    html: `<div style="font-family:sans-serif;font-size:14px;color:#222;">
      <p>brog2b가 놓쳤던 부직포 공고 <b>${main.length}건</b>(총 ${area}㎡)을 엑셀 하나로 모은 최종본입니다. 12/31에 보낸 모음에 없던 공고가 <b>${added.length}건</b> 들어 있습니다.</p>
      ${left > 0 ? `<p style="color:#a11;"><b>아직 확인하지 못한 공고가 ${left.toLocaleString("ko-KR")}건 있습니다.</b> 나라장터에서 상세나 첨부 목록을 받지 못했습니다.</p>` : ""}
      <p>2026년 9월 14일부터 12월 29일까지 낙찰된 공사를 고친 프로그램으로 다시 확인했습니다. 총 1,000㎡가 넘고 전에 부직포로 나온 적이 없는 공고만 모았습니다. 공고가 올라온 뒤 낙찰까지 14일 넘게 걸려 예전에는 목록에서 빠졌던 공사 <b>${main.filter(isLongWait).length}건</b>을 첫 시트에 따로 두었습니다.</p>
      ${top ? `<p style="margin-bottom:4px;">새로 추가된 공고 가운데 수량이 큰 ${Math.min(10, added.length)}건입니다.</p><ol style="margin-top:0;">${top}</ol>` : ""}
      ${aside > 0 ? `<p>1,000㎡ 이하로 계산되거나 수량이 확실하지 않은 ${aside}건은 "따로 확인" 시트에 이유와 함께 넣었습니다.</p>` : ""}
    </div>`,
  };
}

async function sendReport(left: number): Promise<void> {
  // 보내기 전에 자리를 먼저 잡아, 서버가 다시 떠도 두 번 가지 않게 한다.
  const claimed = await pool.query(
    "INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, 'mail', $2) ON CONFLICT (job, step) DO NOTHING",
    [REPORT_JOB, JSON.stringify({ status: "sending" })],
  );
  if (!claimed.rowCount) return;
  const record = (result: unknown) =>
    pool.query("UPDATE one_off_job_steps SET result = $2, finished_at = now() WHERE job = $1 AND step = 'mail'", [REPORT_JOB, JSON.stringify(result)]);
  let file: string | null = null;
  let handedOver = false;
  try {
    const notices = groupMissedNotices(await loadMissedRows());
    const sheets = buildReportSheets(notices);
    file = await writeXlsx(sheets, "missed_report_final");
    const mail = buildReportMail(notices, left);
    handedOver = true;
    const sent = await sendMailToOwner({ ...mail, attachments: [{ filename: "brog2b_놓친_부직포_공고_모음_최종.xlsx", path: file }] });
    const result = { status: "sent", long: sheets[0]!.rows.length, others: sheets[1]!.rows.length, aside: sheets[2]!.rows.length, left, ...sent };
    await record(result);
    logger.info(result, "놓친 부직포 모음 최종 메일: 발송 완료");
  } catch (error) {
    const command = (error as { command?: string }).command ?? "";
    // 서버가 받기 전에 끊긴 것이 분명할 때만 다시 보낸다. 본문을 넘긴 뒤의 오류는 이미 갔을 수 있어 멈춘다.
    const retry = !handedOver || /^(?:CONN|EHLO|HELO|STARTTLS|AUTH|MAIL FROM|RCPT TO)/i.test(command);
    logger.error({ err: error, retry }, "놓친 부직포 모음 최종 메일: 발송 실패");
    if (retry) await pool.query("DELETE FROM one_off_job_steps WHERE job = $1 AND step = 'mail'", [REPORT_JOB]);
    else await record({ status: "unknown", error: String(error).slice(0, 300) });
  } finally {
    if (file) await rm(file, { force: true });
  }
}

/** 지금 보낼 때인가. 남은 것을 다 봤거나 기한이 지났을 때, 낮에만 보낸다. */
export function reportDecision(now: Date, seeded: boolean, left: number, dailyScanRunning: boolean): "wait" | "send" {
  const kstHour = (now.getUTCHours() + 9) % 24;
  if (kstHour < 9 || kstHour >= 21 || dailyScanRunning) return "wait";
  return (seeded && left === 0) || now >= SEND_ANYWAY ? "send" : "wait";
}

async function tick(): Promise<boolean> {
  await ensureOneOffTable();
  const { rows: done } = await pool.query<{ result: { status?: string } }>(
    "SELECT result FROM one_off_job_steps WHERE job = $1 AND step = 'mail'",
    [REPORT_JOB],
  );
  if (done.length > 0) {
    if (done[0]!.result?.status !== "sent") logger.error(done[0]!.result, "놓친 부직포 모음 최종 메일: 보냈는지 알 수 없음(메일함 확인 필요)");
    return true;
  }
  const { rows: running } = await pool.query("SELECT 1 FROM daily_scan_runs WHERE status = 'running' AND trigger_type = 'schedule' LIMIT 1");
  const { backlog } = await pendingCounts();
  if (reportDecision(new Date(), await seedFinished(), backlog, running.length > 0) === "send") await sendReport(backlog);
  return false;
}

export function startMissedReport(): void {
  if (!recheckBacklog()) {
    logger.info("놓친 부직포 모음 최종 메일: 꺼 둠(옛 누락분 다시 보기를 멈춤)");
    return;
  }
  const run = async () => {
    let finished = false;
    try {
      finished = await tick();
    } catch (error) {
      logger.error({ err: error }, "놓친 부직포 모음 최종 메일: 확인 실패(5분 뒤 다시)");
    }
    if (!finished) setTimeout(() => void run(), CHECK_MS).unref();
  };
  // 시작할 때 지금까지 모인 것을 로그에 남겨, 보내기 전에 내용을 확인할 수 있게 한다.
  void ensureOneOffTable()
    .then(loadMissedRows)
    .then((rows) => {
      const notices = groupMissedNotices(rows);
      const line = (n: MissedNotice) => `${n.rows[0]!.noticeNumber} ${n.rows[0]!.noticeName} (낙찰 ${(n.rows[0]!.awardDate ?? "").slice(0, 10)}, ${[...new Set(n.rows.map((row) => row.username))].join("·")}): ${n.totalArea}㎡ = ${[...new Set(n.rows.map((row) => row.quantityText ?? ""))].slice(0, 12).join(" + ")}${n.aside ? ` [${n.aside}]` : ""}`;
      logger.info(
        {
          missed: notices.filter((n) => !n.aside).length,
          aside: notices.filter((n) => n.aside).length,
          added: notices.filter((n) => !n.aside && n.rows.every((row) => row.addedLater)).map(line),
        },
        "놓친 부직포 모음: 지금까지",
      );
    })
    .catch((error) => logger.error({ err: error }, "놓친 부직포 모음: 집계 실패"));
  void run();
}

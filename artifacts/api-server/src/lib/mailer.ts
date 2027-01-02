import { stat } from "node:fs/promises";
import nodemailer from "nodemailer";
import { logger } from "./logger";
import type { ScanIssue } from "./scan-issues";

// 요구사항(2026-09-12 사용자 요청: "설정에서 매일 검색 결과를 이메일로 자동
// 전송될 수 있는 주소를 넣는곳을 만들어줘... 만약 검색 결과가 있으면 해당
// 키워드가 있던 첨부파일도 함께 보내줘"): 매일 07시 자동 스캔이 끝났을 때
// 결과 요약 메일을 발송한다. 발신 계정은 구글(Gmail) 계정 하나를 쓰기로
// 했다 — 일반 로그인 비밀번호가 아니라 구글 계정의 "앱 비밀번호"(2단계 인증이
// 켜져 있어야 발급 가능)를 MAIL_APP_PASSWORD로 Railway 환경변수에 넣어야
// 실제 발송이 된다. 두 환경변수가 없으면(로컬 개발 등) 조용히 건너뛴다 —
// 스캔 자체는 메일 발송 여부와 무관하게 항상 정상 동작해야 하기 때문이다.
const MAIL_USER = process.env.MAIL_USER;
const MAIL_APP_PASSWORD = process.env.MAIL_APP_PASSWORD;

let cachedTransporter: ReturnType<typeof nodemailer.createTransport> | null = null;

function getTransporter() {
  if (!MAIL_USER || !MAIL_APP_PASSWORD) return null;
  if (!cachedTransporter) {
    cachedTransporter = nodemailer.createTransport({
      service: "gmail",
      auth: { user: MAIL_USER, pass: MAIL_APP_PASSWORD },
    });
  }
  return cachedTransporter;
}

export interface ScanResultEmailMatch {
  siteName: string | null;
  noticeName: string | null;
  demandAgency: string | null;
  bidderName: string | null;
  matchedKeyword: string;
  quantityText: string | null;
  attachmentFileName: string | null;
}

export interface ScanResultEmailAttachment {
  filename: string;
  path: string;
}

// Gmail은 메일 1통 25MB 제한이고 첨부는 base64로 약 1.37배 커진다. 본문/헤더
// 여유까지 두고 원본 기준 합계 17MB까지만 첨부한다(2026-11-04: 첨부가 많은 날
// 메일 전체가 반려되던 문제 대응). 넘치는 파일은 빼고 본문에 목록만 남긴다.
const MAX_ATTACHMENT_TOTAL_BYTES = Number(process.env.MAIL_MAX_ATTACHMENT_MB ?? 17) * 1024 * 1024;

async function fitAttachments(
  attachments: ScanResultEmailAttachment[],
): Promise<{ included: ScanResultEmailAttachment[]; skipped: string[] }> {
  const included: ScanResultEmailAttachment[] = [];
  const skipped: string[] = [];
  let total = 0;
  // 순서 유지: 호출부가 엑셀을 맨 앞에 넣으므로 엑셀이 항상 먼저 들어간다.
  for (const attachment of attachments) {
    let size = 0;
    try {
      size = (await stat(attachment.path)).size;
    } catch {
      skipped.push(attachment.filename);
      continue;
    }
    if (total + size > MAX_ATTACHMENT_TOTAL_BYTES) {
      skipped.push(attachment.filename);
      continue;
    }
    total += size;
    included.push(attachment);
  }
  return { included, skipped };
}

function describeMailError(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const e = error as { message?: string; code?: string; responseCode?: number; command?: string };
  return [e.code, e.responseCode, e.command, e.message].filter(Boolean).join(" / ");
}

export interface ScanResultEmailParams {
  to: string[];
  /** "9/12" 형식(월/일, 0 없음) — 검색 대상 날짜(낙찰일 기준). */
  dateLabel: string;
  matches: ScanResultEmailMatch[];
  attachments: ScanResultEmailAttachment[];
  /** 못 읽은 내역서, 키워드가 있지만 뺀 공고(표 아래에 이유와 함께 적는다). */
  issues?: ScanIssue[];
  /** 결론별 합계와 직접 볼 공고(outcome-report.ts). 있으면 issues 목록 대신 적는다. */
  outcomes?: string;
  /** 이번에 확인한 낙찰공고 수(0건일 때 "정말 없음"인지 알 수 있게 적는다). */
  awardsFound?: number;
  /** 맨 위에 눈에 띄게 적을 경고(건수 급감, 검색 실패). */
  alerts?: string[];
  /** 이번 날짜보다 먼저 낙찰됐지만 늦게 올라왔거나 그때 못 본 공고 수(matches에 들어 있다). */
  lateNotices?: number;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const TABLE_HEADERS = ["현장명(공고명)", "발주기관", "낙찰자", "매칭 키워드", "수량", "첨부파일"];

// 요구사항(2026-09-24 사용자 요청: "엑셀다운로드, 메일발송에도 하나의
// 공고에 여러개의 키워드라면 그냥 하나의 공고와 여러개 키워드 몇개가
// 나왔는지만 표현해줘"): 호출부(daily-scan.ts)가 이제 매칭을 공고 단위로
// 묶어서 넘기므로(매칭키워드 칸에 "외N건" 포함), 여기 params.matches는
// "매칭 건수"가 아니라 "공고 건수"다 — 안내 문구도 그에 맞춘다.
// 2026-12-30: 결과 표에 안 나온 것도 이유와 함께 알린다. 못 읽은 내역서(사람이 확인해야 함)와,
// 내역서에 키워드가 있지만 규칙에 따라 뺀 공고(1,000㎡ 이하 등)를 표 아래에 적는다.
const MAX_ISSUE_LINES = 30;
function buildIssueSection(issues: ScanIssue[] = []): string {
  const section = (title: string, list: ScanIssue[]) => {
    if (list.length === 0) return "";
    const lines = list
      .slice(0, MAX_ISSUE_LINES)
      .map((issue) => `${escapeHtml(issue.noticeName)} (${escapeHtml(issue.noticeNumber)}) · ${escapeHtml(issue.fileName)} · ${escapeHtml(issue.reason)}`)
      .join("<br>");
    const more = list.length > MAX_ISSUE_LINES ? `<br>외 ${list.length - MAX_ISSUE_LINES}건` : "";
    return `<p style="margin-top:14px;font-size:13px;"><b>${title} ${list.length}건</b><br>${lines}${more}</p>`;
  };
  const of = (kind: ScanIssue["kind"]) => issues.filter((issue) => issue.kind === kind);
  const suspects = of("suspect");
  // 이중 확인에 올라온 파일은 "뺀 공고"에 또 적지 않는다.
  const listed = new Set(suspects.map((issue) => `${issue.noticeNumber}|${issue.fileName}`));
  const noticeCount = (list: ScanIssue[]) => new Set(list.map((issue) => issue.noticeNumber)).size;
  const counts = [
    [noticeCount(of("mention")), "시방서·도면 등에 이름만 나온 공고"],
    [noticeCount(of("outside")), "엑셀의 숨김 시트·단가표 등에만 글자가 있는 공고"],
  ]
    .filter(([n]) => Number(n) > 0)
    .map(([n, label]) => `${label} ${n}건`)
    .join(", ");
  return (
    section("이중 확인: 내역서 글자에는 있는데 결과에 없는 공고(직접 확인 필요)", suspects) +
    section("못 읽은 내역서(직접 확인 필요)", of("unread")) +
    section("내역서에 키워드가 있지만 1,000㎡ 이하라 뺀 공고", of("small")) +
    section(
      "내역서에 키워드가 있지만 소요량이 아니라 뺀 공고",
      of("excluded").filter((issue) => !listed.has(`${issue.noticeNumber}|${issue.fileName}`)),
    ) +
    (counts ? `<p style="margin-top:14px;font-size:13px;color:#555;">목록에서 생략: ${counts}</p>` : "")
  );
}

function buildAlertBox(params: ScanResultEmailParams): string {
  const awards = (params.issues ?? []).filter((issue) => issue.kind === "awards");
  const lines = [
    ...(params.alerts ?? []),
    ...(awards.length > 0
      ? [`나라장터에서 받지 못한 자료가 있어 일부 공고를 확인하지 못했습니다: ${awards.slice(0, 5).map((issue) => issue.reason).join(", ")}`]
      : []),
  ];
  if (lines.length === 0) return "";
  return `<div style="margin:12px 0;padding:10px 14px;border:2px solid #c62828;background:#fdecea;color:#8e1b1b;"><b>확인이 필요합니다</b><br>${lines.map(escapeHtml).join("<br>")}</div>`;
}

export function buildScanResultSubject(params: ScanResultEmailParams): string {
  const warned = buildAlertBox(params) !== "";
  return `${warned ? "[확인 필요] " : ""}나라장터 검색결과_${params.dateLabel}일_${params.matches.length}건`;
}

export function buildHtml(params: ScanResultEmailParams, skipped: string[] = []): string {
  const rows = params.matches
    .map((match) => {
      const cells = [
        match.siteName ?? match.noticeName ?? "-",
        match.demandAgency ?? "-",
        match.bidderName ?? "-",
        match.matchedKeyword,
        match.quantityText ?? "-",
        match.attachmentFileName ?? "-",
      ];
      return `<tr>${cells
        .map((cell) => `<td style="padding:6px 10px;border:1px solid #ddd;">${escapeHtml(cell)}</td>`)
        .join("")}</tr>`;
    })
    .join("");
  const headerCells = TABLE_HEADERS.map(
    (header) => `<th style="padding:6px 10px;border:1px solid #ddd;text-align:left;background:#f5f5f5;">${header}</th>`,
  ).join("");
  return `
    <div style="font-family:sans-serif;font-size:14px;color:#222;">
      ${buildAlertBox(params)}
      <p>${
        params.matches.length > 0
          ? `${params.dateLabel}일 나라장터 낙찰공고 자동 검색에서 ${params.matches.length}건의 신규 공고를 찾았습니다.`
          : `${params.dateLabel}일 나라장터 낙찰공고 자동 검색에서 조건에 맞는 신규 공고가 없습니다.`
      }${params.awardsFound !== undefined ? ` (확인한 낙찰공고 ${params.awardsFound.toLocaleString("ko-KR")}건)` : ""}</p>
      ${params.lateNotices ? `<p>이 가운데 ${params.lateNotices}건은 그 전에 낙찰됐지만 낙찰 정보가 늦게 올라왔거나 그때 확인하지 못했던 공고입니다.</p>` : ""}
      ${
        params.matches.length > 0
          ? `<table style="border-collapse:collapse;margin-top:12px;"><thead><tr>${headerCells}</tr></thead><tbody>${rows}</tbody></table>`
          : ""
      }
      ${params.attachments.length > 0 ? `<p style="margin-top:12px;">첨부파일 ${params.attachments.length}건을 함께 보냅니다.</p>` : ""}
      ${skipped.length > 0 ? `<p style="margin-top:8px;color:#a15c00;">메일 용량 제한(25MB)으로 아래 ${skipped.length}개 파일은 첨부하지 못했습니다. 사이트에서 내려받아 주세요.<br>${skipped.map(escapeHtml).join("<br>")}</p>` : ""}
      ${params.outcomes ?? buildIssueSection(params.issues)}
      <p style="margin-top:16px;color:#777;font-size:12px;">이 메일은 나라장터 공고 검색 시스템에서 자동 발송되었습니다. 받는 주소는 설정 화면에서 추가/삭제할 수 있습니다.</p>
    </div>`;
}

// 요구사항(2026-09-14 사용자 요청: "테스트 메일 보내줘"): 실제 매칭 결과와
// 무관하게, 발신 계정(Gmail)의 앱 비밀번호가 유효한지 바로 확인할 수 있도록
// 간단한 테스트 메일을 보낸다. SEND_TEST_EMAIL_TO 환경변수가 설정된 동안만
// 서버 기동 시 1회 호출된다 — 확인 후에는 그 변수를 지워서 재기동마다 다시
// 보내지지 않도록 한다.
export async function sendTestEmail(to: string): Promise<void> {
  const transporter = getTransporter();
  if (!transporter) {
    logger.warn(
      "테스트 메일 발송 건너뜀: MAIL_USER/MAIL_APP_PASSWORD 환경변수가 설정되어 있지 않습니다.",
    );
    return;
  }
  try {
    const info = await transporter.sendMail({
      from: MAIL_USER,
      to,
      subject: `나라장터 검색 시스템 - 테스트 메일 ${new Date().toISOString()}`,
      html: "<p>이 메일은 메일 발송 설정(Gmail 앱 비밀번호)이 정상 동작하는지 확인하기 위한 테스트 메일입니다.</p>",
    });
    // 요구사항(2026-09-14 사용자 요청: "안왔는데" - 발송 성공 로그는 떴는데 실제
    // 수신함에 안 보인다는 리포트): sendMail이 에러 없이 끝났다고 실제 수신함에
    // 들어갔다는 보장은 아니다(스팸함으로 분류되거나, Gmail이 조용히 반려하는
    // 경우가 있음). 진단을 위해 SMTP 응답 전체(수신 accepted/반려 rejected,
    // 실제 발신 계정, message-id, 서버 응답 코드)를 남긴다.
    logger.info(
      {
        to,
        from: MAIL_USER,
        messageId: info.messageId,
        accepted: info.accepted,
        rejected: info.rejected,
        pending: (info as { pending?: unknown[] }).pending,
        response: info.response,
        envelope: info.envelope,
      },
      "테스트 메일 발송 완료",
    );
  } catch (error) {
    logger.error({ err: error }, "테스트 메일 발송 실패");
  }
}

// 요구사항(2026-09-16 사용자 요청: "메일을 받으니 함께받는 사람들 목록이 다
// 나오네. 각자 메일을 보내서 받는사람이 누구인지 모르게 해줘"): 예전에는
// 모든 수신 주소를 한 통의 메일 To 칸에 콤마로 나열해서 보냈기 때문에, 받는
// 사람 각자가 다른 수신자 주소를 전부 볼 수 있었다. 이제는 수신자마다 메일을
// 따로(1건씩) 보내 To 칸에 본인 주소만 보이도록 한다. 한 명에게 보내다 실패해도
// 나머지 수신자에게는 계속 보낸다.
/** 보낸 사람 수를 돌려준다. */
export async function sendScanResultEmail(params: ScanResultEmailParams): Promise<number> {
  if (params.to.length === 0) return 0;
  const transporter = getTransporter();
  if (!transporter) {
    logger.warn(
      "일일 검색결과 메일 발송 건너뜀: MAIL_USER/MAIL_APP_PASSWORD 환경변수가 설정되어 있지 않습니다.",
    );
    return 0;
  }
  let delivered = 0;
  const subject = buildScanResultSubject(params);
  const { included, skipped } = await fitAttachments(params.attachments);
  const html = buildHtml({ ...params, attachments: included }, skipped);
  // 첨부 포함 발송이 실패하면 첫 번째 첨부(엑셀)만 붙여 한 번 더 보낸다 —
  // 첨부 때문에 결과 메일 자체를 못 받는 일이 없도록.
  const fallbackAttachments = included.slice(0, 1);
  const fallbackSkipped = [...included.slice(1).map((a) => a.filename), ...skipped];
  for (const recipient of params.to) {
    try {
      await transporter.sendMail({ from: MAIL_USER, to: recipient, subject, html, attachments: included });
      delivered += 1;
      logger.info(
        { to: recipient, matches: params.matches.length, attached: included.length, skipped: skipped.length },
        "일일 검색결과 메일 발송 완료",
      );
    } catch (error) {
      logger.error({ err: error, to: recipient }, `일일 검색결과 메일 발송 실패: ${describeMailError(error)}`);
      try {
        await transporter.sendMail({
          from: MAIL_USER,
          to: recipient,
          subject,
          html: buildHtml({ ...params, attachments: fallbackAttachments }, fallbackSkipped),
          attachments: fallbackAttachments,
        });
        delivered += 1;
        logger.info({ to: recipient }, "일일 검색결과 메일 발송 완료(첨부 축소 재발송)");
      } catch (retryError) {
        logger.error(
          { err: retryError, to: recipient },
          `일일 검색결과 메일 재발송 실패: ${describeMailError(retryError)}`,
        );
      }
    }
  }
  return delivered;
}

/**
 * 결과 메일 수신 목록이 아니라 발신 계정의 주인(사이트 운영자 본인)에게만 한 통 보낸다.
 * 받는 사람은 MAIL_USER 하나로 고정돼 있어 다른 사람에게 갈 수 없다. 실패하면 던진다(호출한 쪽이 기록).
 */
export async function sendMailToOwner(mail: {
  subject: string;
  html: string;
  attachments: ScanResultEmailAttachment[];
}): Promise<{ messageId: string; accepted: number }> {
  const transporter = getTransporter();
  if (!transporter || !MAIL_USER) throw Object.assign(new Error("메일 발신 계정이 설정되어 있지 않습니다."), { command: "CONN" });
  const info = await transporter.sendMail({ from: MAIL_USER, to: MAIL_USER, ...mail });
  return { messageId: info.messageId, accepted: info.accepted.length };
}

// 스캔에서 "못 읽은 내역서"와 "키워드가 있지만 뺀 공고"를 모아 화면(실행 기록)과 결과 메일에 보여준다.
// 2026-12-30: 부직포가 내역서에 있는데도 로그에만 이유를 남기고 사라져, 사용자가 직접 발견할 때까지 몇 주 동안
// 아무도 몰랐다. 이제 결과에 안 나온 이유가 항상 어딘가에 보인다.
import { pool } from "@workspace/db";
import { logger } from "./logger";

export interface ScanIssue {
  /**
   * unread: 내역서로 보이는데 못 읽음 / excluded: 키워드는 있지만 수량 근거가 아님 / small: 총 1,000㎡ 이하 /
   * suspect: 글자 검색(cross-check.ts)에는 수량까지 있는데 결과에 없음 / outside: 파일 안 다른 시트에 글자만 있음 /
   * mention: 내역서가 아닌 문서에만 언급(건수만 센다) / awards: 나라장터에서 낙찰 목록·상세·첨부 목록을 못 받음
   */
  kind: "unread" | "excluded" | "small" | "suspect" | "outside" | "mention" | "awards";
  noticeNumber: string;
  noticeName: string;
  fileName: string;
  reason: string;
}

const issuesByRun = new Map<number, ScanIssue[]>();
const KEEP_RUNS = 20;

export function clearScanIssues(runId: number): void {
  issuesByRun.set(runId, []);
  while (issuesByRun.size > KEEP_RUNS) issuesByRun.delete(issuesByRun.keys().next().value!);
}

export function addScanIssue(runId: number, issue: ScanIssue): void {
  const list = issuesByRun.get(runId) ?? [];
  if (!issuesByRun.has(runId)) issuesByRun.set(runId, list);
  const same = (other: ScanIssue) =>
    other.kind === issue.kind && other.noticeNumber === issue.noticeNumber && other.fileName === issue.fileName;
  if (!list.some(same)) list.push(issue);
}

export function takeScanIssues(runId: number): ScanIssue[] {
  return [...(issuesByRun.get(runId) ?? [])];
}

const shorten = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

// 메모리에만 두면 서버가 다시 뜰 때 사라져, 나중에 메일을 다시 보내거나 확인할 때 빠진 이유를 알 수 없다.
let tableReady: Promise<unknown> | null = null;
function ensureTable(): Promise<unknown> {
  tableReady ??= pool
    .query(
      `CREATE TABLE IF NOT EXISTS scan_run_issues (
         run_id INTEGER PRIMARY KEY, issues JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
    )
    .catch((error) => {
      tableReady = null;
      throw error;
    });
  return tableReady;
}

export async function saveScanIssues(runId: number): Promise<void> {
  try {
    await ensureTable();
    await pool.query(
      `INSERT INTO scan_run_issues (run_id, issues) VALUES ($1, $2)
       ON CONFLICT (run_id) DO UPDATE SET issues = excluded.issues, created_at = now()`,
      [runId, JSON.stringify(takeScanIssues(runId))],
    );
  } catch (error) {
    logger.warn({ err: error, runId }, "검색에서 빠진 이유 저장 실패(메일에는 메모리의 기록을 씀)");
  }
}

export async function loadScanIssues(runId: number): Promise<ScanIssue[]> {
  if (issuesByRun.has(runId)) return takeScanIssues(runId);
  try {
    await ensureTable();
    const { rows } = await pool.query<{ issues: ScanIssue[] }>("SELECT issues FROM scan_run_issues WHERE run_id = $1", [runId]);
    return rows[0]?.issues ?? [];
  } catch (error) {
    logger.warn({ err: error, runId }, "검색에서 빠진 이유 불러오기 실패");
    return [];
  }
}

/** 실행 기록 "오류" 칸에 넣을 글. 사람이 확인할 것이 있을 때만 만든다(정상 제외는 오류가 아니다). */
export function describeIssuesForRun(runId: number): string | null {
  const issues = takeScanIssues(runId);
  const part = (kind: ScanIssue["kind"], title: string, line: (issue: ScanIssue) => string): string | null => {
    const list = issues.filter((issue) => issue.kind === kind);
    if (list.length === 0) return null;
    return `${title} ${list.length}개 — 직접 확인해 주세요: ${list.slice(0, 5).map(line).join(", ")}${list.length > 5 ? ` 외 ${list.length - 5}개` : ""}`;
  };
  return (
    [
      part("awards", "나라장터에서 받지 못한 자료", (issue) => issue.reason),
      part("unread", "못 읽은 내역서", (issue) => `${issue.noticeNumber} ${shorten(issue.fileName, 40)}(${issue.reason})`),
      part("suspect", "이중 확인에서 나온 파일", (issue) => `${issue.noticeNumber} ${shorten(issue.fileName, 40)}`),
    ]
      .filter(Boolean)
      .join(" / ") || null
  );
}

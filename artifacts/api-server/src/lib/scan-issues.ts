// 스캔에서 "못 읽은 내역서"와 "키워드가 있지만 뺀 공고"를 모아 화면(실행 기록)과 결과 메일에 보여준다.
// 2026-12-30: 부직포가 내역서에 있는데도 로그에만 이유를 남기고 사라져, 사용자가 직접 발견할 때까지 몇 주 동안
// 아무도 몰랐다. 이제 결과에 안 나온 이유가 항상 어딘가에 보인다.
export interface ScanIssue {
  /** unread: 내역서로 보이는데 못 읽음 / excluded: 키워드는 있지만 수량 근거가 아님 / small: 총 1,000㎡ 이하 */
  kind: "unread" | "excluded" | "small";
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

/** 실행 기록 "오류" 칸에 넣을 한 줄. 못 읽은 내역서가 있을 때만 만든다(정상 제외는 오류가 아니다). */
export function describeIssuesForRun(runId: number): string | null {
  const unread = takeScanIssues(runId).filter((issue) => issue.kind === "unread");
  if (unread.length === 0) return null;
  const shown = unread
    .slice(0, 5)
    .map((issue) => `${issue.noticeNumber} ${shorten(issue.fileName, 40)}(${issue.reason})`)
    .join(", ");
  const more = unread.length > 5 ? ` 외 ${unread.length - 5}개` : "";
  return `못 읽은 내역서 ${unread.length}개 — 직접 확인해 주세요: ${shown}${more}`;
}

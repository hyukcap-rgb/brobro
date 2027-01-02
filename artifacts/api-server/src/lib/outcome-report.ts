// 결론을 메일 본문과 엑셀로 적는다(docs/missed-notice-design.md의 3번). 메일에는 위에서부터 몇 건만, 엑셀에는 전부.
import { byLikelihood, OUTCOME_LABEL, type ListedNotice } from "./notice-outcomes";
import type { XlsxSheet } from "./xlsx-writer";

const MAX_LINES = 10;
const escapeHtml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const won = (amount: number | null) => (amount === null ? "금액 모름" : amount >= 1e8 ? `${(amount / 1e8).toFixed(1)}억 원` : `${Math.round(amount / 1e4).toLocaleString("ko-KR")}만 원`);

const labelOf = (row: ListedNotice) =>
  row.kind === "gave_up" ? "여러 번 시도해도 나라장터에서 못 받음" : row.kind === "found" ? "찾았지만 다른 파일을 못 읽음" : OUTCOME_LABEL[row.kind];

/** 사람이 봐야 하는 공고. "없음"으로 넘기지 않고 이름을 적는다. */
export const needsReview = (row: ListedNotice): boolean =>
  ["check", "unread", "no_boq", "no_attachment", "gave_up"].includes(row.kind) || (row.kind === "found" && row.reason !== "");

const GROUPS: { title: string; kinds: ListedNotice["kind"][] }[] = [
  { title: "내역서 글자에는 부직포가 있는데 결과에 없는 공고", kinds: ["check"] },
  { title: "못 읽은 파일이 있는 공고", kinds: ["unread", "found"] },
  { title: "여러 번 시도해도 나라장터에서 받지 못한 공고", kinds: ["gave_up"] },
  { title: "첨부가 없는 공고(14일 동안 하루 한 번 다시 봄)", kinds: ["no_attachment"] },
  { title: "첨부에 내역서가 없는 공고", kinds: ["no_boq"] },
];

/** 메일 본문: 날마다 받은 건수와 결론 합계, 그 아래 직접 볼 공고와 뺀 공고. */
export function buildOutcomeSection(days: string[], rows: ListedNotice[]): string {
  const line = (row: ListedNotice) =>
    escapeHtml([`${row.name} (${row.key})`, row.agency, won(row.amount), row.reason.slice(0, 160)].filter(Boolean).join(" · "));
  const section = (title: string, list: ListedNotice[]) =>
    list.length === 0
      ? ""
      : `<p style="margin-top:14px;font-size:13px;"><b>${title} ${list.length.toLocaleString("ko-KR")}건</b><br>${list.slice(0, MAX_LINES).map(line).join("<br>")}${
          list.length > MAX_LINES ? `<br>외 ${(list.length - MAX_LINES).toLocaleString("ko-KR")}건은 "공고별 결론" 엑셀에 있습니다.` : ""
        }</p>`;
  const sorted = [...rows].sort(byLikelihood);
  const review = sorted.filter(needsReview);
  const excluded = sorted.filter((row) => row.kind === "excluded" && !row.reason.includes("설정한"));
  const small = (row: ListedNotice) => /^총 [\d,]+㎡로 1,000㎡ 이하$/.test(row.reason);
  return (
    (days.length > 0 ? `<p style="margin-top:14px;font-size:13px;"><b>받은 공고와 결론</b><br>${days.map(escapeHtml).join("<br>")}</p>` : "") +
    GROUPS.map(({ title, kinds }) => section(title, review.filter((row) => kinds.includes(row.kind)))).join("") +
    // 설정(금액, 공종)에 걸린 것은 키워드를 보지 않은 것이라 엑셀에만 적고, 1,000㎡ 이하는 건수만 적는다.
    section("내역서에 키워드가 있지만 소요량이 아니라고 보고 뺀 공고", excluded.filter((row) => !small(row))) +
    (excluded.some(small) ? `<p style="margin-top:14px;font-size:13px;">총 1,000㎡ 이하라 뺀 공고 ${excluded.filter(small).length.toLocaleString("ko-KR")}건은 엑셀에 있습니다.</p>` : "")
  );
}

export function buildOutcomeSheets(rows: ListedNotice[]): XlsxSheet[] {
  const sheet = (name: string, list: ListedNotice[]): XlsxSheet => ({
    name,
    headers: ["결론", "이유", "공고명", "발주기관", "낙찰금액", "공종", "낙찰일", "공고번호"],
    widths: [24, 50, 50, 26, 16, 18, 12, 22],
    rows: list.map((row) => [labelOf(row), row.reason, row.name, row.agency, row.amount, row.workType, row.awardDate, row.key]),
  });
  const sorted = [...rows].sort(byLikelihood);
  return [sheet("직접 볼 공고", sorted.filter(needsReview)), sheet("뺀 공고", sorted.filter((row) => row.kind === "excluded")), sheet("전체", sorted)];
}

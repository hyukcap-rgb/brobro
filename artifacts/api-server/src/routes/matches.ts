import path from "node:path";
import { Router, type IRouter } from "express";
import { DownloadMatchAttachmentParams, ExportMatchesXlsxQueryParams, ListMatchesQueryParams } from "@workspace/api-zod";
import { buildMatchesXlsx, dedupeSecondaryMatches, listAwardedMatches, sendDownload } from "../lib/matches-store";
import { resolveMatchAttachmentPath } from "../lib/scan-storage";
import { searchBusinessContactOnPortal, searchBusinessContactOnWeb } from "../lib/bid-processing";
import { db, awardedMatchesTable } from "@workspace/db";
import { and, eq } from "drizzle-orm";

// 요구사항(전화번호 검색, 2026-09-09 사용자 리포트: "전화번호를 검색해서
// 보여줘"): daily-scan.ts를 고쳐도 이미 저장된 기존 리드는 소급 갱신되지
// 않는다(같은 공고/키워드/첨부파일 조합은 onConflictDoNothing으로 재삽입되지
// 않음). 그래서 사용자가 화면에서 직접 "다시 찾기"를 눌러 그 자리에서
// 재검색할 수 있는 버튼을 붙였다 — 아래가 그 버튼이 호출하는 API.
function isUsablePhone(value: string | null | undefined): boolean {
  return Boolean(value && !value.includes("*"));
}

const router: IRouter = Router();

function serializeMatch(match: Awaited<ReturnType<typeof listAwardedMatches>>[number]) {
  return {
    ...match,
    createdAt: match.createdAt.toISOString(),
    // 요구사항(2026-09-10 사용자 요청 2: "서버에 저장된 파일을 열어볼 수 있도록
    // 링크를 만들어줘"): 화면에서 다운로드 링크를 보여줄지 판단할 수 있도록
    // 보관기간(5개월) 경과 삭제 여부도 함께 내려준다.
    attachmentDeletedAt: match.attachmentDeletedAt ? match.attachmentDeletedAt.toISOString() : null,
  };
}

// 누적 엑셀은 지난 결과 전체다. 예전 상한 5,000행은 누적이 4,533행이 된 2027-01-02에 없앴다(넘으면 오래된 것부터 말없이 빠진다).
const EXPORT_LIMIT = 1_000_000;

const parseRunIds = (text?: string): number[] | undefined =>
  text
    ?.split(",")
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);

router.get("/matches", async (req, res) => {
  const params = ListMatchesQueryParams.safeParse(req.query);
  const scanRunIds = params.success ? parseRunIds(params.data.scanRunIds) : undefined;
  const limit = scanRunIds?.length ? EXPORT_LIMIT : params.success ? params.data.limit : undefined;
  const matches = await listAwardedMatches(req.session.userId!, limit, scanRunIds);
  res.json({ matches: matches.map(serializeMatch) });
});

// 요구사항(2026-09-18 사용자 지적: "조건2번째로 검색된 이곳에서 같은곳이
// 3개야. 같은곳이 없도록 해야지"): 이미 저장된 "사용자지정" 중복 행을 한 번에
// 정리하기 위한 관리자 전용 API. 화면 버튼은 만들지 않고 필요할 때 직접
// 호출한다(위 deleteAllJobs 등과 동일한 패턴).
router.delete("/matches/duplicates", async (req, res) => {
  try {
    const result = await dedupeSecondaryMatches(req.session.userId!);
    res.json(result);
  } catch (error) {
    req.log.error({ err: error }, "Could not dedupe secondary matches");
    res.status(500).json({ error: "중복 정리에 실패했습니다." });
  }
});

// 요구사항(2026-09-10 사용자 요청: "csv 다운로드는 없어도 돼. 헷갈려"): 엑셀
// 다운로드 하나만 남기고 CSV 다운로드는 제거한다.
// 요구사항(2026-09-23 사용자 요청: "내가 원하는 날짜의 매칭건수를 여러개
// 선택해서 다운로드 받을 수 있도록 수정해줘"): scanRunIds 쿼리(쉼표로 구분한
// 실행 기록 id 목록)가 있으면 그 실행들에서 나온 매칭만 담은 엑셀을 내려주고,
// 없으면(기존 동작 그대로) 계정의 전체 누적 매칭을 내려준다.
router.get("/matches/export.xlsx", async (req, res) => {
  const params = ExportMatchesXlsxQueryParams.safeParse(req.query);
  const scanRunIds = params.success ? parseRunIds(params.data.scanRunIds) : undefined;
  try {
    const matches = await listAwardedMatches(req.session.userId!, EXPORT_LIMIT, scanRunIds);
    const xlsxPath = await buildMatchesXlsx(matches);
    res.type("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const fileName = scanRunIds?.length ? "선택한_낙찰검색결과.xlsx" : "누적_낙찰검색결과.xlsx";
    sendDownload(res, xlsxPath, fileName);
  } catch (error) {
    res.status(500).json({ error: error instanceof Error ? error.message : "엑셀 파일을 만들지 못했습니다." });
  }
});

router.post("/matches/:id/refresh-contact", async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(404).json({ error: "리드를 찾을 수 없습니다." });
    return;
  }
  const [match] = await db
    .select()
    .from(awardedMatchesTable)
    .where(and(eq(awardedMatchesTable.id, id), eq(awardedMatchesTable.adminUserId, req.session.userId!)))
    .limit(1);
  if (!match) {
    res.status(404).json({ error: "리드를 찾을 수 없습니다." });
    return;
  }
  if (!match.bidderName) {
    res.status(400).json({ error: "낙찰자명이 없어 검색할 수 없습니다." });
    return;
  }
  // 요구사항(2026-10-17 사용자 요청: "앞으로도 낙찰자 주소는 찾지마"): 전화번호만
  // 다시 찾는다. 사업장 주소는 찾지도 저장하지도 않는다.
  if (isUsablePhone(match.bidderPhone)) {
    res.json({ updated: false, reason: "이미 유효한 연락처가 있습니다.", bidderPhone: match.bidderPhone });
    return;
  }
  const patch: { bidderPhone?: string; contactSource: string } = { contactSource: "portal" };
  const found = await searchBusinessContactOnPortal(match.bidderName, null);
  if (found?.phone) patch.bidderPhone = found.phone;

  // 요구사항(전화번호 검색 보완, 2026-09-09): 네이버 지역검색에서 못 찾으면
  // 더 넓게 색인된 네이버 웹문서/블로그 검색으로 한 번 더 시도한다.
  if (!patch.bidderPhone) {
    const fromWeb = await searchBusinessContactOnWeb(match.bidderName, null);
    if (fromWeb?.phone) {
      patch.bidderPhone = fromWeb.phone;
      patch.contactSource = "web";
    }
  }

  if (!patch.bidderPhone) {
    res.json({ updated: false, reason: "네이버 검색에서 연락처를 찾지 못했습니다." });
    return;
  }
  const [updated] = await db
    .update(awardedMatchesTable)
    .set(patch)
    .where(eq(awardedMatchesTable.id, id))
    .returning();
  res.json({ updated: true, bidderPhone: updated.bidderPhone, contactSource: updated.contactSource });
});

router.get("/matches/:id/attachment", async (req, res) => {
  const params = DownloadMatchAttachmentParams.safeParse(req.params);
  if (!params.success) {
    res.status(404).json({ error: "파일을 찾을 수 없습니다." });
    return;
  }
  const [match] = await db
    .select()
    .from(awardedMatchesTable)
    .where(
      and(eq(awardedMatchesTable.id, params.data.id), eq(awardedMatchesTable.adminUserId, req.session.userId!)),
    )
    .limit(1);
  if (!match?.attachmentStoredPath) {
    res.status(404).json({ error: "저장된 첨부파일이 없습니다." });
    return;
  }
  // 요구사항(첨부파일 보관, 2026-09-09): 5개월 보관기간이 지나 자동삭제된 경우
  // resolveMatchAttachmentPath가 던지는 일반 "파일을 찾을 수 없습니다" 대신
  // 사유를 명확히 안내한다.
  if (match.attachmentDeletedAt) {
    res.status(410).json({ error: "보관기간(5개월)이 지나 첨부파일이 자동 삭제되었습니다." });
    return;
  }
  try {
    const filePath = await resolveMatchAttachmentPath(match.attachmentStoredPath);
    // 요구사항(2026-09-11 사용자 요청: "첨부파일을 클릭하면 파일 이름이
    // 이상해. 나라장터에 올라온 파일명 그대로 다운로드 시켜줘"): res.sendFile만
    // 쓰면 Content-Disposition이 없어, 파일 확장자로 열 수 없는 형식(예: hwp)의
    // 경우 브라우저가 URL 경로("attachment")를 저장 파일명으로 써버려 확장자
    // 까지 사라진다("이상한 파일"로 보이는 원인). 나라장터 원본 파일명
    // (match.attachmentFileName)을 그대로 저장 파일명으로 지정하되, PDF 등
    // 미리보기 가능한 형식은 계속 새 탭에서 바로 열리도록 inline을 쓴다.
    const downloadName = match.attachmentFileName || path.basename(filePath);
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(downloadName)}`);
    res.sendFile(filePath);
  } catch (error) {
    res.status(404).json({ error: error instanceof Error ? error.message : "파일을 찾을 수 없습니다." });
  }
});

export default router;

// 실행 기록을 화면에 보낼 때, "하루 조회 한도 때문에 못 봤지만 서버가 스스로 다시 보는 것"과 사람이 봐야 할 오류를
// 나눈다(2026-12-31 사용자 리포트: "지금 싸이트에 용량 제한으로 빨간색 글자가 다 떠있어"). 한도 안내가 실행마다 빨간
// 글씨로 붙어 오류처럼 보였다. 남은 건수는 목록 위에 한 번만 보여 주고, 진짜 오류만 빨간 글씨로 남긴다.
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { ensurePendingTables, pendingCounts } from "./pending-store";
import { SEED_FROM } from "./pending-lookups";
import { getAppSettings } from "./settings";

/** 서버를 다시 띄우면 돌던 실행이 이 글과 함께 "실패"로 남는다(daily-scan.ts recoverOrphanedScanRuns). */
const RESTARTED = "서버 재시작으로 스캔이 중단되었습니다.";

// 저장된 글에서 "나중에 다시 볼 것"을 알리는 부분. 12/30까지의 옛 문구도 있다.
const WAITING_SENTENCES = [
  /나라장터에서 상세나 첨부 목록을 받지 못해 ([\d,]+)건을 아직 확인하지 못했습니다(?:\(하루 호출 한도 초과\))?\. 남겨 두었다가 한도가 풀리면 자동으로 다시 봅니다\.\s*/,
  /공공데이터포털\(data\.go\.kr\) 일일 호출 한도 초과로 ([\d,]+)건의 공고 상세를 확인하지 못했습니다\. 보통 자정\(KST\) 이후 한도가 초기화되니 내일 다시 확인해 주세요\.\s*/,
];
const NOT_RECEIVED = /나라장터에서 받지 못한 자료 \d+개 — 직접 확인해 주세요: (.*?)(?= \/ |$)/s;
const QUEUED_ITEM = /^(?:공고 상세\((?:호출 한도 초과|조회 실패)\) [\d,]+건|공고의 첨부 목록 [\d,]+건|(?:공사|용역|물품) 낙찰 목록\(.*\))$/;

/** 저장된 오류 글을 다시 볼 건수와 사람이 볼 글로 나눈다. */
export function splitRunMessage(message: string | null): { waitingCount: number; errorMessage: string | null } {
  let rest = message ?? "";
  let waitingCount = 0;
  for (const sentence of WAITING_SENTENCES) {
    const found = sentence.exec(rest);
    if (!found) continue;
    waitingCount += Number(found[1]!.replace(/,/g, ""));
    rest = rest.replace(found[0], "");
  }
  const part = NOT_RECEIVED.exec(rest);
  // 다시 보기로 넘긴 것뿐이면 지운다. 하나라도 모르는 것이 섞여 있으면 그대로 둔다.
  if (part && part[1]!.split(", ").every((item) => QUEUED_ITEM.test(item.trim()))) {
    rest = rest.replace(part[0], "").replace(/^\s*\/\s*/, "");
  }
  return { waitingCount, errorMessage: rest.trim() || null };
}

export interface RunView {
  status: string;
  errorMessage: string | null;
  /** 이 실행이 못 봐서 자동으로 다시 보기로 넘긴 건수. */
  waitingCount: number;
  /** 서버가 스스로 돌린 "못 본 공고 다시 보기"인가. */
  recheck: boolean;
}

export function viewOfRun(run: { status: string; errorMessage: string | null; targetDates: string[] }, recheck: boolean): RunView {
  // 다시 보기는 서버를 새로 띄우면 멈췄다가 남은 것부터 스스로 이어 가므로 실패가 아니다.
  if (recheck && run.status === "failed" && run.errorMessage === RESTARTED) {
    return { status: "cancelled", errorMessage: "서버를 새로 띄우면서 멈췄고, 남은 공고는 이어서 다시 봅니다.", waitingCount: 0, recheck };
  }
  // 다시 보기로 넘긴 것은 SEED_FROM 뒤의 낙찰분뿐이다. 그 전 실행의 안내는 그대로 둔다.
  if (run.status !== "completed" || run.targetDates.some((date) => date < SEED_FROM)) {
    return { status: run.status, errorMessage: run.errorMessage, waitingCount: 0, recheck };
  }
  return { status: run.status, ...splitRunMessage(run.errorMessage), recheck };
}

export async function recheckRunIds(runIds: number[]): Promise<Set<number>> {
  if (runIds.length === 0) return new Set();
  try {
    await ensurePendingTables();
    const { rows } = await pool.query<{ run_id: number }>("SELECT run_id FROM pending_recheck_runs WHERE run_id = ANY($1)", [runIds]);
    return new Set(rows.map((row) => row.run_id));
  } catch (error) {
    logger.warn({ err: error }, "다시 보기 실행 구분 실패(보통 실행으로 보여 줌)");
    return new Set();
  }
}

/** 지금 이 계정에서 다시 볼 차례를 기다리는 건수와, 여러 번 실패해 그만둔 건수. */
export async function pendingSummary(adminUserId: number): Promise<{ waiting: number; gaveUp: number }> {
  try {
    const { daily, backlog, gaveUp } = await pendingCounts(adminUserId);
    return { waiting: daily + backlog, gaveUp };
  } catch (error) {
    logger.warn({ err: error, adminUserId }, "다시 볼 공고 수 불러오기 실패");
    return { waiting: 0, gaveUp: 0 };
  }
}

/** 서버가 뜰 때 계정별 최근 10건이 화면에 어떻게 보일지 로그에 남긴다(로그인하지 않고도 표시를 확인하기 위함). */
export async function logRunViews(): Promise<void> {
  const { rows } = await pool.query<{ id: number; admin: number; status: string; errorMessage: string | null; targetDates: string[] }>(
    `SELECT * FROM (SELECT id, admin_user_id AS admin, status, error_message AS "errorMessage", target_dates AS "targetDates",
                           row_number() OVER (PARTITION BY admin_user_id ORDER BY id DESC) AS n FROM daily_scan_runs) r WHERE n <= 10 ORDER BY admin, id DESC`,
  );
  const recheck = await recheckRunIds(rows.map((row) => row.id));
  for (const admin of new Set(rows.map((row) => row.admin))) {
    const runs = rows
      .filter((row) => row.admin === admin)
      .map((row) => {
        const view = viewOfRun(row, recheck.has(row.id));
        return { id: row.id, before: row.errorMessage?.slice(0, 80) ?? null, status: view.status, waiting: view.waitingCount, error: view.errorMessage?.slice(0, 80) ?? null, recheck: view.recheck };
      });
    const mailRecipients = (await getAppSettings(admin)).notificationEmails.length;
    logger.info({ adminUserId: admin, mailRecipients, pending: await pendingSummary(admin), runs }, "실행 기록 표시: 최근 10건");
  }
}

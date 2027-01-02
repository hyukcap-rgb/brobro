import cron from "node-cron";
import { and, desc, eq } from "drizzle-orm";
import { db, adminUsersTable, dailyScanRunsTable } from "@workspace/db";
import { runDailyScan, ScanAlreadyRunningError } from "./daily-scan";
import { runAttachmentCleanup } from "./attachment-cleanup";
import { cleanupOldJobs } from "./bid-processing";
import { logger } from "./logger";
import { splitAutoScan } from "./auto-scan";
import { KST_TIME_ZONE, kstToday } from "./kr-holidays";
import { getDailyScanProgress, markDailyScanFinished, markDailyScanStarted } from "./api-quota";
import { sendMailToOwner } from "./mailer";
import { shouldResume } from "./scan-watch";

let started = false;
let attachmentCleanupStarted = false;
let running = false;

// 요구사항(2026-09-18 사용자 요청: "admin 과 msjbro 는 별도의 독립적인 id
// 야. msjbro에는 admin 의 모든 정보를 공유하지않아... 두 아이디로 입력은
// 서로 영향을 미치지 않아"): 매일 07시 자동 스캔도 계정마다 독립적으로
// 돈다 — 계정마다 키워드/예산 등 설정이 다를 수 있으므로 각자의 설정으로
// 따로 실행해야 한다. data.go.kr 일일 호출 한도가 계정 수만큼 늘어나는
// 트레이드오프가 있지만(사용자 확인), 그래도 동시에 몰아서 부르지 않도록
// Promise.all이 아니라 순서대로(한 계정씩 끝난 뒤 다음 계정) 실행한다 —
// 한 계정의 실패/한도초과가 다른 계정의 실행 자체를 막지는 않는다.
async function runDailyScanForAllAdmins(): Promise<void> {
  if (running) return;
  running = true;
  // API 키 공유(2026-10-19): 일일 검색의 시작/끝을 남겨 narafile(2순위)이
  // brog2b가 끝난 뒤에만 남은 호출량을 쓰도록 한다. 계정 모두를 돈 뒤에
  // 끝났다고 표시하며, 한 계정이 실패해도 finally에서 표시한다.
  await markDailyScanStarted().catch((error) => logger.warn({ err: error }, "일일 검색 시작 표시 실패(무시)"));
  try {
    await runDailyScanForAllAdminsInner();
  } finally {
    running = false;
    await markDailyScanFinished().catch((error) => logger.warn({ err: error }, "일일 검색 완료 표시 실패(무시)"));
  }
}

/** 이 계정의 오늘 아침 검색이 이미 끝났는가. 이어서 돌 때 메일을 두 번 보내지 않기 위함. */
async function finishedToday(adminUserId: number): Promise<boolean> {
  const [last] = await db
    .select({ startedAt: dailyScanRunsTable.startedAt })
    .from(dailyScanRunsTable)
    .where(and(eq(dailyScanRunsTable.adminUserId, adminUserId), eq(dailyScanRunsTable.triggerType, "schedule"), eq(dailyScanRunsTable.status, "completed")))
    .orderBy(desc(dailyScanRunsTable.startedAt))
    .limit(1);
  return last !== undefined && last.startedAt >= new Date(`${kstToday().key}T00:00:00+09:00`);
}

async function resumeIfNeeded(why: string): Promise<void> {
  const progress = await getDailyScanProgress();
  if (!shouldResume(new Date(), progress, running)) return;
  logger.warn({ why, ...progress }, "아침 검색이 끝나지 않아 이어서 돌림");
  await runDailyScanForAllAdmins();
}

/** 서버가 뜨고 2분 뒤 한 번, 그리고 매일 09시에 아침 검색이 끝났는지 본다. 안 끝났으면 사이트 주인에게 알린다. */
export function startScanWatch(): void {
  setTimeout(() => void resumeIfNeeded("서버가 다시 뜸").catch((error) => logger.error({ err: error }, "아침 검색 이어서 돌리기 실패")), 2 * 60_000).unref();
  cron.schedule(
    "0 9 * * *",
    () => {
      void (async () => {
        const progress = await getDailyScanProgress();
        logger.info(progress, "아침 검색 점검(09:00)");
        if (progress.finished && progress.mailed) return;
        const what = progress.finished ? "검색은 끝났지만 결과 메일이 나가지 않았습니다." : running ? "검색이 아직 돌고 있습니다. 끝나면 결과 메일이 갑니다." : "검색이 끝나지 않아 지금 다시 돌립니다.";
        await sendMailToOwner({ subject: "[확인 필요] brog2b 아침 검색이 9시까지 끝나지 않음", html: `<p>${what}</p>`, attachments: [] }).catch((error) =>
          logger.error({ err: error }, "아침 검색 지연 메일 발송 실패"),
        );
        await resumeIfNeeded("09시까지 안 끝남");
      })().catch((error) => logger.error({ err: error }, "아침 검색 점검 실패"));
    },
    { timezone: KST_TIME_ZONE },
  );
}

async function runDailyScanForAllAdminsInner(): Promise<void> {
  const admins = await db.select({ id: adminUsersTable.id, username: adminUsersTable.username }).from(adminUsersTable);
  const { on, off } = splitAutoScan(admins);
  for (const admin of off) logger.info({ username: admin.username }, "일별 낙찰 공고 스캔 안 함 (자동 검색을 꺼 둔 계정, 스케줄)");
  for (const admin of on) {
    if (await finishedToday(admin.id)) {
      logger.info({ username: admin.username }, "일별 낙찰 공고 스캔 건너뜀 (오늘 아침 검색을 이미 마침)");
      continue;
    }
    logger.info({ username: admin.username }, "일별 낙찰 공고 스캔 시작 (스케줄)");
    try {
      await runDailyScan(admin.id, "schedule");
    } catch (error) {
      // 요구사항(2026-09-11): 수동 실행과 겹쳐서 거절된 것은 오류가 아니라
      // 정상적인 동시실행 방지 동작이므로 error가 아닌 info로 남긴다.
      if (error instanceof ScanAlreadyRunningError) {
        logger.info({ username: admin.username }, "일별 낙찰 공고 스캔 건너뜀 (이미 다른 스캔이 진행 중, 스케줄)");
        continue;
      }
      logger.error({ err: error, username: admin.username }, "일별 낙찰 공고 스캔 실패 (스케줄)");
    }
  }
}

// 요구사항: 매일 오전 7시(KST)에 자동 실행.
export function startDailyScanScheduler(): void {
  if (started) return;
  started = true;
  cron.schedule(
    "0 7 * * *",
    () => {
      runDailyScanForAllAdmins().catch((error) => {
        logger.error({ err: error }, "일별 낙찰 공고 스캔 실패 (스케줄, 계정 목록 조회 단계)");
      });
    },
    { timezone: KST_TIME_ZONE },
  );
  logger.info({ timezone: KST_TIME_ZONE }, "일별 낙찰 공고 스캔 스케줄러 등록 완료 (매일 07:00, 계정별 순차 실행)");
}
// 요구사항(첨부파일 보관, 2026-09-09): 매일 오전 4시(KST, 본 스캔 07:00 이전)에
// 보관기간(5개월) 지난 첨부파일을 자동 삭제한다.
export function startAttachmentCleanupScheduler(): void {
  if (attachmentCleanupStarted) return;
  attachmentCleanupStarted = true;
  cron.schedule(
    "0 4 * * *",
    () => {
      logger.info("첨부파일 보관기간 만료 자동삭제 시작 (스케줄)");
      runAttachmentCleanup().catch((error) => {
        logger.error({ err: error }, "첨부파일 보관기간 만료 자동삭제 실패 (스케줄)");
      });
      cleanupOldJobs().catch((error) => {
        logger.error({ err: error }, "수동 검색 작업 보관기간 만료 정리 실패 (스케줄)");
      });
    },
    { timezone: KST_TIME_ZONE },
  );
  logger.info({ timezone: KST_TIME_ZONE }, "첨부파일 자동삭제 스케줄러 등록 완료 (매일 04:00)");
}

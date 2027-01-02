// 2027-01-02 사용자 지적("그런 공사가 필요한거였는데 그것만 빼고 검색하면 뭐냐"): 공고부터 낙찰까지 오래 걸린 공사가 낙찰
// 목록에서 통째로 빠져 있었다. 한 번만 하는 일 두 가지.
//   1. 고치기 전 프로그램으로만 본 공고를 다시 읽도록 남긴다(award-reconcile.ts).
//   2. 놓쳤던 공고의 원본 내역서에서 부직포가 적힌 줄을 로그로 꺼낸다(엑셀의 수량을 원본과 대조하기 위함).
import { gzipSync } from "node:zlib";
import { pool } from "@workspace/db";
import { queueOldReads } from "./award-reconcile";
import { extractSegments } from "./extract-runner";
import { logger } from "./logger";
import { lateFoundMatches, listAwardedMatches } from "./matches-store";
import { groupMissedNotices, loadMissedRows } from "./missed-report";
import { ensureOneOffTable } from "./pending-store";
import { resolveMatchAttachmentPath } from "./scan-storage";

const JOB = "award-audit-2027-01-02";
const CHUNK = 7000;

async function once(step: string, work: () => Promise<unknown>): Promise<void> {
  const { rows } = await pool.query("SELECT 1 FROM one_off_job_steps WHERE job = $1 AND step = $2", [JOB, step]);
  if (rows.length > 0) return;
  const result = await work();
  await pool.query("INSERT INTO one_off_job_steps (job, step, result) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [JOB, step, JSON.stringify(result ?? null)]);
}

/** 긴 자료를 로그 여러 줄로 나눠 남긴다(로그 한 줄이 길면 한글이 중간에 깨진다). */
function dump(name: string, data: unknown): void {
  const text = gzipSync(JSON.stringify(data)).toString("base64");
  const parts = Math.ceil(text.length / CHUNK);
  for (let i = 0; i < parts; i += 1) logger.info({ name, part: i + 1, parts, data: text.slice(i * CHUNK, (i + 1) * CHUNK) }, "자료 꺼내기");
}

/** 놓친 공고마다 원본 내역서에서 부직포·필터매트가 적힌 줄을 그대로 꺼낸다(수량 대조용). */
async function exportOriginals(): Promise<unknown> {
  const notices = groupMissedNotices(await loadMissedRows()).filter((notice) => notice.aside === null);
  const original = [];
  for (const notice of notices) {
    const files = new Map(notice.rows.filter((row) => row.storedPath).map((row) => [row.storedPath!, row.fileName]));
    for (const [stored, fileName] of files) {
      const entry = { notice: notice.rows[0]!.noticeNumber, stored, fileName };
      try {
        const segments = await extractSegments(await resolveMatchAttachmentPath(stored));
        const lines = segments.map((segment) => segment.itemContext ?? segment.text).filter((line) => /부직포|필터매트|필터메트|토목섬유/.test(line.replace(/\s+/g, "")));
        original.push({ ...entry, lines: [...new Set(lines)].slice(0, 120).map((line) => line.slice(0, 170)) });
      } catch (error) {
        original.push({ ...entry, error: String(error).slice(0, 200) });
      }
    }
  }
  dump("original-all", original);
  return { notices: notices.length, files: original.length };
}

/** 12/22 낙찰분을 처음 본 매일 검색을 골랐을 때 칠평천(안강지구)이 화면 목록과 엑셀에 나오는지 확인한다. */
async function checkLateFound(): Promise<unknown> {
  const { rows } = await pool.query<{ id: number; adminId: number; targets: string[]; found: number }>(
    `SELECT r.id, r.admin_user_id AS "adminId", r.target_dates AS targets, r.matches_found AS found FROM daily_scan_runs r JOIN admin_users u ON u.id = r.admin_user_id
      WHERE u.username = 'admin' AND r.trigger_type = 'schedule' AND r.started_at >= '2026-12-01' ORDER BY r.id`,
  );
  const late = new Map((await lateFoundMatches(rows[0]!.adminId, rows.map((row) => row.id))).map((row) => [row.runId, row.notices]));
  const runs = [];
  for (const run of rows) {
    const shown = await listAwardedMatches(run.adminId, 1_000_000, [run.id]);
    runs.push({ id: run.id, targets: run.targets, found: run.found, late: late.get(run.id) ?? 0, rows: shown.length, chilpyeong: shown.some((row) => row.noticeNumber === "R26BK01799597-000") });
  }
  logger.info({ runs }, "날짜를 골라 받은 결과: 늦게 찾은 공고 확인");
  return { runs: runs.length };
}

export function startAwardAudit(): void {
  void (async () => {
    await ensureOneOffTable();
    await once("late-found", checkLateFound);
    await once("queue-old-reads", queueOldReads);
    await once("original-all", exportOriginals);
  })().catch((error) => logger.error({ err: error }, "낙찰 건수 맞춰 보기 실패"));
}

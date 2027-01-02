// 아침 검색이 제때 끝났는지 지켜본다(docs/missed-notice-design.md의 5번).
//
// ① 서버가 도중에 다시 떴거나 07시에 꺼져 있었으면 켜진 뒤 스스로 이어서 돈다.
// ② 09시까지 끝나지 않으면 사이트 주인에게만 메일을 보낸다.
// ③ 서버가 꺼져 있으면 스스로 알릴 수 없으므로, 서버 밖(.github/workflows/morning-check.yml)에서 morningState를 읽는다.

/** 이 시각까지 아침 검색과 메일이 끝나야 한다(KST, 분). 평소 07:30 전에 끝난다. */
export const DEADLINE_MINUTES = 9 * 60;
/** 하루에 이만큼 시작해도 끝나지 않으면 더 돌리지 않고 알리기만 한다(같은 파일에서 계속 죽는 경우). */
export const MAX_SCAN_ATTEMPTS = 4;

export interface ScanProgress {
  attempts: number;
  finished: boolean;
  mailed: boolean;
}

export function kstMinutes(now: Date): number {
  const kst = new Date(now.getTime() + 9 * 3600_000);
  return kst.getUTCHours() * 60 + kst.getUTCMinutes();
}

/** 서버가 뜬 뒤 아침 검색을 이어서 돌려야 하는가. 07시 정각은 예약된 검색이 맡는다. */
export const shouldResume = (now: Date, progress: ScanProgress, running: boolean): boolean =>
  !running && !progress.finished && kstMinutes(now) > 7 * 60 && progress.attempts < MAX_SCAN_ATTEMPTS;

/** 서버 밖에서 읽는 상태. 09시 전에는 서버가 답하는 것만 본다. */
export function morningState(now: Date, progress: ScanProgress): { ok: boolean; state: "waiting" | "done" | "scan_not_finished" | "mail_not_sent" } {
  if (kstMinutes(now) < DEADLINE_MINUTES) return { ok: true, state: "waiting" };
  if (!progress.finished) return { ok: false, state: "scan_not_finished" };
  return progress.mailed ? { ok: true, state: "done" } : { ok: false, state: "mail_not_sent" };
}

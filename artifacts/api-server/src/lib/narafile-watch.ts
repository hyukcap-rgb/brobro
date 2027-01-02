// 나라파일 수집이 멈췄는지 밖에서 살핀다(2027-01-02). 나라파일 서버가 꺼지면 스스로 알릴 수 없기 때문이다.
// 처음으로 정상 답을 받은 뒤부터 살피고, 30분 넘게 이어질 때만 사이트 주인에게 한 번 알린다. 밤(22~08시)에는 보내지 않고
// 아침까지 이어지면 그때 보낸다. 다시 정상이 되면 한 번 알린다.
import { pool } from "@workspace/db";
import { logger } from "./logger";
import { sendMailToOwner } from "./mailer";
import { kstMinutes } from "./scan-watch";

const URL_TO_CHECK = "https://narafile.com/api/healthz/collector";
const NAME = "narafile-collector";
const CHECK_MS = 5 * 60_000;
const MIN_DOWN_MS = 30 * 60_000;

export interface WatchState {
  /** 한 번이라도 정상이었는가. 그 전에는 알리지 않는다. */
  started: boolean;
  /** 이때부터 계속 실패(ms). */
  failingSince: number | null;
  /** 멈췄다고 알렸는가. */
  alerted: boolean;
}

export function nextWatch(state: WatchState, ok: boolean, now: number): { state: WatchState; send: "down" | "up" | null } {
  const minutes = kstMinutes(new Date(now));
  const daytime = minutes >= 8 * 60 && minutes < 22 * 60;
  if (ok) {
    const next = { started: true, failingSince: null, alerted: state.alerted };
    return state.alerted && daytime ? { state: { ...next, alerted: false }, send: "up" } : { state: next, send: null };
  }
  if (!state.started) return { state, send: null };
  const failingSince = state.failingSince ?? now;
  const due = !state.alerted && daytime && now - failingSince >= MIN_DOWN_MS;
  return { state: { started: true, failingSince, alerted: state.alerted || due }, send: due ? "down" : null };
}

async function checkOnce(): Promise<void> {
  const ok = await fetch(URL_TO_CHECK, { signal: AbortSignal.timeout(20_000) }).then((response) => response.status === 200, () => false);
  await pool.query("CREATE TABLE IF NOT EXISTS site_watch (name TEXT PRIMARY KEY, state JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())");
  const { rows } = await pool.query<{ state: WatchState }>("SELECT state FROM site_watch WHERE name = $1", [NAME]);
  const before = rows[0]?.state ?? { started: false, failingSince: null, alerted: false };
  const { state, send } = nextWatch(before, ok, Date.now());
  if (send) {
    const since = before.failingSince ? new Date(before.failingSince + 9 * 3600_000).toISOString().slice(5, 16).replace("T", " ") : "";
    // 메일이 실패하면 상태를 적지 않아 다음 확인 때 다시 보낸다.
    await sendMailToOwner(
      send === "down"
        ? { subject: "[확인 필요] 나라파일 수집이 멈춤", html: `<p>나라파일 수집 확인이 ${since}부터 계속 실패합니다. 나라파일 서버가 켜져 있는지 확인해 주세요. 다시 정상이 되면 한 번 더 알려 드립니다.</p>`, attachments: [] }
        : { subject: "나라파일 수집이 다시 정상", html: "<p>나라파일 수집이 다시 정상으로 돌아왔습니다.</p>", attachments: [] },
    );
  }
  if (before.started !== state.started || (before.failingSince === null) !== (state.failingSince === null) || send) logger.info({ ok, send, ...state }, "나라파일 수집 살피기");
  await pool.query("INSERT INTO site_watch (name, state) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET state = excluded.state, updated_at = now()", [NAME, JSON.stringify(state)]);
}

export function startNarafileWatch(): void {
  const loop = async () => {
    await checkOnce().catch((error) => logger.warn({ err: error }, "나라파일 수집 살피기 실패(5분 뒤 다시)"));
    setTimeout(() => void loop(), CHECK_MS).unref();
  };
  setTimeout(() => void loop(), 60_000).unref();
}

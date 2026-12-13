// 흐르는 트래픽의 **다시 보기** — 끝난 XLog 로 «모든 요청» 을 흐르게 한다 (순수 로직)
//
// 액티브 조회(2초)는 그 순간 돌고 있는 것만 잡는다. 수백 ms 짜리 요청은 조회 사이에 끝나서,
// 45 TPS 에서도 화면에 점이 서너 개뿐이었다 — «지금 일이 흐르고 있다» 가 안 보였다(검토 문서 3.1).
//
// 끝난 XLog 는 시작(`end_time − elapsed`)과 끝을 다 안다. 그래서 **조금 늦게(REPLAY_DELAY_MS) 다시 튼다**:
// 그 늦은 시계로 시작 시각이 되면 왼쪽에서 들어오고, 도는 동안 위로 뜨고, 끝 시각이 되면 오른쪽으로 나간다.
// 늦게 트는 까닭 — XLog 는 끝난 뒤에야 오므로(에이전트→콜렉터→여기 1~2초) 제때 틀면 이미 끝난 것만 남는다.
//
// 오래 도는 것은 지금처럼 액티브 조회가 맡는다(늦지 않다). 같은 트랜잭션이 둘로 그려지지 않게
// **액티브에서 본 txid 는 다시 보기에서 뺀다.**

import { ENTER_MS, LEAVE_MS, type FlowDot, holdX } from './flowModel';
import { stepOf } from './activeModel';
import type { XLogColumns } from '../xlog/types/xlog';

/** 늦게 트는 만큼. XLog 가 끝나고 이 화면에 닿기까지보다 길어야 한다 */
export const REPLAY_DELAY_MS = 2_500;
/** 한꺼번에 들고 있을 상한 — 550 TPS 에서 화면에 떠 있는 것이 천 개 남짓이다 */
export const REPLAY_MAX = 3_000;
/** 늦게 닿아 중간에 끼어드는 것은 이만큼에 걸쳐 나타나게 */
const FADE_IN_MS = 300;

/** 다시 보기 점 — 눌러서 열 행이 없다(이미 끝났다). 에러면 빨갛게 */
export type ReplayDot = Omit<FlowDot, 'row'> & { error: boolean };

/** 다시 틀 트랜잭션 하나 */
export interface Replay {
  key: string;
  /** 시작 시각 — end − elapsed */
  start: number;
  end: number;
  error: boolean;
  /** 받은 시각 — 늦게 와서 중간에 끼면 서서히 나타나게 */
  arrivedAt: number;
}

/**
 * 받은 묶음을 들인다.
 *
 * · 고른 서버 것만 (`picked` 가 비었으면 전부 — 액티브 목록과 같은 규칙)
 * · 액티브에서 본 것은 뺀다 — 이미 그려져 있다
 * · 늦은 시계로도 이미 다 빠져나갔을 것은 버린다 — 그릴 기회가 없다
 */
export function ingestReplays(
  prev: readonly Replay[],
  cols: XLogColumns,
  picked: ReadonlySet<number>,
  seenActive: ReadonlySet<string>,
  now: number,
): Replay[] {
  const view = now - REPLAY_DELAY_MS;
  const out = prev.slice();
  // 스트림이 다시 열리면 최근 것이 또 온다 — 이미 든 것은 다시 넣지 않는다(겹쳐 그려져 «지나가는 중» 만 부푼다)
  const held = new Set(prev.map(r => r.key));
  const n = cols.end_time.length;
  for (let i = 0; i < n; i++) {
    if (picked.size > 0 && !picked.has(cols.obj_hash[i])) continue;
    const key = cols.txid[i];
    if (seenActive.has(key) || held.has(key)) continue;
    held.add(key);
    const end = cols.end_time[i];
    if (end + LEAVE_MS < view) continue;
    out.push({ key, start: end - Math.max(0, cols.elapsed[i]), end, error: cols.error[i] !== 0, arrivedAt: now });
  }
  // 넘치면 오래된 것(앞)부터 버린다
  return out.length > REPLAY_MAX ? out.slice(out.length - REPLAY_MAX) : out;
}

/** 다 빠져나간 것을 버린다 */
export function pruneReplays(list: readonly Replay[], now: number): Replay[] {
  const view = now - REPLAY_DELAY_MS;
  return list.filter(r => r.end + LEAVE_MS >= view);
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function ease(t: number): number {
  return t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
}

/** 다시 보기 점 하나 — 늦은 시계(`now − 지연`)로 어디쯤인가. 아직 시작 전이면 null */
export function replayDot(r: Replay, now: number, yMax: number): ReplayDot | null {
  const view = now - REPLAY_DELAY_MS;
  if (view < r.start) return null;
  const home = holdX(r.key);
  const ranTo = Math.min(view, r.end);
  const ran = ranTo - r.start;
  const enterP = clamp01(ran / ENTER_MS);
  const enterX = -0.1 + (home + 0.1) * ease(enterP);
  const fade = clamp01((now - r.arrivedAt) / FADE_IN_MS);

  let tx = enterX;
  let alpha = clamp01(0.3 + enterP * 1.4);
  let phase: FlowDot['phase'] = enterP < 1 ? 'entering' : 'holding';
  if (view >= r.end) {
    // 끝났다 — **들어오던 자리에서** 오른쪽으로 나간다. 짧은 요청은 들어오다 말고 나가는데, 그게 사실이다
    const p = clamp01((view - r.end) / LEAVE_MS);
    tx = enterX + (1.12 - enterX) * ease(p);
    alpha = Math.min(alpha, 1 - clamp01(p * 1.2));
    phase = 'leaving';
  }
  return {
    key: r.key,
    tx,
    ty: Math.min(1, ran / yMax),
    step: stepOf(ran),
    phase,
    alpha: alpha * fade,
    error: r.error,
  };
}

/** 늦은 시계로 지금 돌고 있는 것 중 가장 오래 걸린 값 — 축 상한의 근거 */
export function replayNeeded(list: readonly Replay[], now: number): number {
  const view = now - REPLAY_DELAY_MS;
  let max = 0;
  for (const r of list) {
    if (view < r.start) continue;
    const ran = Math.min(view, r.end) - r.start;
    if (ran > max) max = ran;
  }
  return max;
}

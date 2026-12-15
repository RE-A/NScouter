// 죽은 서버를 **이 PC 화면에서만** 숨긴다
//
// 콜렉터는 내려간 서버를 스스로 지우지 않아(F-60) ECS 에서는 재배포마다 목록이 는다.
// 예전에는 콜렉터에서 지웠는데(`OBJECT_REMOVE_INACTIVE`), 그건 콜렉터 전역이라
// 같은 콜렉터를 보는 **다른 사람 화면에서도** 사라졌다. 여기서는 콜렉터를 건드리지 않는다.
//
// 숨기는 길은 둘이다.
//   - 자동: 죽은 지 `hideMin` 분이 지나면
//   - 손으로: 목록 머리의 `숨기기 N` — 지금 죽어 있는 것 전부. **그때의 마지막 신호 시각**을 적어 둔다
// 같은 이름으로 다시 살아나면(신호 시각이 적어 둔 것보다 늦으면) 저절로 다시 보인다.

import type { AgentObject } from '../types/xlog';

/** 손으로 숨긴 것: 해시 → 숨길 때의 마지막 신호 시각(`wakeup`) */
export type HiddenMap = ReadonlyMap<number, number>;

/** 고를 수 있는 자동 숨김(분). **0 은 안 숨김** */
export const HIDE_MINUTES = [0, 30, 60, 360] as const;
/** 설정이 없을 때 — 남의 화면을 안 건드리므로 켜 둔다 */
export const DEFAULT_HIDE_MIN = 60;

/** 목록에 없는 값은 기본값으로 — 설정 파일은 사람이 여는 곳이다 */
export function clampHideMin(v: unknown): number {
  if (v === undefined || v === null) return DEFAULT_HIDE_MIN;
  const n = typeof v === 'number' ? v : Number(v);
  return HIDE_MINUTES.includes(n as (typeof HIDE_MINUTES)[number]) ? n : DEFAULT_HIDE_MIN;
}

/**
 * 이 서버를 목록에서 숨기나.
 *
 * @param now 콜렉터 시계(`serverNow`) — `wakeup` 이 콜렉터 시각이다
 * @param keep 숨기지 않을 것 (골라 둔 것 — 과거 구간에서 고른 죽은 Task 가 목록에서 사라지면 못 푼다)
 */
export function isHidden(
  a: AgentObject,
  hidden: HiddenMap,
  now: number,
  hideMin: number,
  keep?: ReadonlySet<number>,
): boolean {
  if (a.alive || keep?.has(a.obj_hash)) return false;
  const at = hidden.get(a.obj_hash);
  // 숨긴 뒤 다시 신호가 왔으면(살았다 또 죽었으면) 숨긴 것이 아니다
  if (at !== undefined && a.wakeup <= at) return true;
  return hideMin > 0 && a.wakeup > 0 && now - a.wakeup >= hideMin * 60_000;
}

/** 지금 죽어 있는 것을 전부 숨긴 것으로 적는다 */
export function hideDead(hidden: HiddenMap, agents: readonly AgentObject[]): Map<number, number> {
  const next = new Map(hidden);
  for (const a of agents) if (!a.alive) next.set(a.obj_hash, a.wakeup);
  return next;
}

/**
 * 더 들고 있을 이유가 없는 것을 버린다 — 목록에서 사라졌거나(콜렉터에서 지워짐) 다시 살아난 것.
 * 바뀐 것이 없으면 **같은 것**을 돌려준다(저장·다시 그리기를 안 하게)
 */
export function pruneHidden(hidden: HiddenMap, agents: readonly AgentObject[]): HiddenMap {
  if (hidden.size === 0) return hidden;
  const byHash = new Map(agents.map(a => [a.obj_hash, a]));
  let changed = false;
  const next = new Map<number, number>();
  for (const [h, at] of hidden) {
    const a = byHash.get(h);
    if (!a || a.alive || a.wakeup > at) { changed = true; continue; }
    next.set(h, at);
  }
  return changed ? next : hidden;
}

const KEY_PREFIX = 'nscouter.hiddenInactive.';

/** 껐다 켜도 남게 — 콜렉터마다 따로. 못 읽으면(사생활 모드 등) 빈 것으로 */
export function loadHidden(scope: string): HiddenMap {
  try {
    const raw = localStorage.getItem(KEY_PREFIX + scope);
    if (!raw) return new Map();
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return new Map();
    const out = new Map<number, number>();
    for (const e of arr) {
      if (Array.isArray(e) && typeof e[0] === 'number' && typeof e[1] === 'number') out.set(e[0], e[1]);
    }
    return out;
  } catch {
    return new Map();
  }
}

export function saveHidden(scope: string, hidden: HiddenMap): void {
  try {
    if (hidden.size === 0) localStorage.removeItem(KEY_PREFIX + scope);
    else localStorage.setItem(KEY_PREFIX + scope, JSON.stringify([...hidden]));
  } catch {
    // 못 남기면 이번 실행 동안만 숨는다
  }
}

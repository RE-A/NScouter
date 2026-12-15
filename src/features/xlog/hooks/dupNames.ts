// **이름이 겹친 서버 찾기** — Task 여러 개가 같은 obj_name 을 쓰는가.
//
// 이름이 같으면 콜렉터에게는 한 대다(`docs/duplicate-objname-guide.md`). 카운터는 서로 덮어쓰고
// Active·스레드·덤프는 매번 그중 한 대에만 간다 — 화면은 그것을 «1대 몫» 으로 조용히 보여 준다.
// 측정(검토 문서 4.1): 같은 이름 3대의 TPS 카운터가 14~15, 이름을 나눈 3대는 합계 43~46.
//
// 화면이 할 수 있는 것은 **알아채고 말하는 것**뿐이다. 근거는 둘:
//
//   1. **주소가 왔다 갔다 한다.** 명단의 `address` 는 마지막 하트비트를 보낸 에이전트 것이라, 같은 이름의
//      Task 가 여럿이면 10초마다 받는 명단에서 주소가 A→B→A 로 바뀐다. 재배포로 한 번 바뀌는 것(A→B)과
//      가르려고 **되돌아온 적이 있어야** 겹침으로 본다.
//      Task 마다 주소가 다른 환경(awsvpc·Fargate)에서만 잡힌다 — host 네트워크면 주소까지 같아 못 잡는다.
//   2. **콜렉터의 `MAYBE_OBJ_DUP` 알림.** 콜렉터도 주소·종류·버전이 바뀐 횟수를 세어 20번마다 이 알림을 낸다
//      (`scouter.server.core.AgentManager.alertTooManyChange`). 알림에 objHash 가 없어(0) 글에 든 이름으로 찾는다.
//
// **순수 함수다.** 상태를 받아 새 상태를 돌려준다.

import type { AgentObject } from '../types/xlog';

/** 이 시간보다 오래된 주소 기록은 버린다 — 오래전 재배포가 겹침으로 남지 않게 */
export const DUP_WINDOW_MS = 10 * 60_000;

interface Seen {
  /** 바뀐 차례대로의 주소와 그때 시각. 같은 주소가 이어지면 하나로 센다 */
  trail: { address: string; at: number }[];
  /** `MAYBE_OBJ_DUP` 알림을 받은 마지막 시각 */
  alertAt?: number;
}

export type DupState = ReadonlyMap<number, Seen>;

export const EMPTY_DUP: DupState = new Map();

/** 받은 명단을 들인다 — 주소가 앞과 다를 때만 자국을 남긴다 */
export function observeAddresses(state: DupState, list: readonly AgentObject[], now: number): DupState {
  const next = new Map<number, Seen>();
  for (const [h, s] of state) {
    const trail = s.trail.filter(e => now - e.at <= DUP_WINDOW_MS);
    const alertAt = s.alertAt !== undefined && now - s.alertAt <= DUP_WINDOW_MS ? s.alertAt : undefined;
    if (trail.length > 0 || alertAt !== undefined) next.set(h, { trail, ...(alertAt !== undefined ? { alertAt } : {}) });
  }
  for (const a of list) {
    if (!a.alive || a.address.trim() === '') continue;
    const s = next.get(a.obj_hash) ?? { trail: [] };
    const last = s.trail[s.trail.length - 1];
    if (last?.address !== a.address) next.set(a.obj_hash, { ...s, trail: [...s.trail, { address: a.address, at: now }] });
    else if (!next.has(a.obj_hash)) next.set(a.obj_hash, s);
  }
  return next;
}

/** 콜렉터의 `MAYBE_OBJ_DUP` 알림 — 글에 이름이 든 서버를 겹침으로 적는다 */
export function observeDupAlert(
  state: DupState,
  message: string,
  list: readonly AgentObject[],
  now: number,
): DupState {
  // 긴 이름부터 — `/vm/safs` 가 `/vm/safs-batch` 글에 걸리지 않게
  const hit = [...list].sort((a, b) => b.obj_name.length - a.obj_name.length).find(a => message.includes(a.obj_name));
  if (!hit) return state;
  const next = new Map(state);
  const s = next.get(hit.obj_hash) ?? { trail: [] };
  next.set(hit.obj_hash, { ...s, alertAt: now });
  return next;
}

/** 이름이 겹쳤다고 보는 서버와 그 근거 — 본 주소들 */
export interface DupSuspect {
  addresses: string[];
  /** 콜렉터 알림으로 안 것인가 */
  byAlert: boolean;
}

/** 겹침으로 보는 서버들. 주소가 **되돌아온 적**이 있거나 콜렉터가 알렸으면 */
export function dupSuspects(state: DupState): Map<number, DupSuspect> {
  const out = new Map<number, DupSuspect>();
  for (const [h, s] of state) {
    const addresses = [...new Set(s.trail.map(e => e.address))];
    // A→B→A: 바뀐 횟수가 서로 다른 주소 수보다 많으면 어딘가로 되돌아온 것이다
    const flapping = addresses.length >= 2 && s.trail.length > addresses.length;
    if (flapping || s.alertAt !== undefined) out.set(h, { addresses, byAlert: s.alertAt !== undefined });
  }
  return out;
}

/** 콜렉터 겹침 알림인가 */
export function isDupAlert(title: string): boolean {
  return title.trim() === 'MAYBE_OBJ_DUP';
}

// 최근 최고치 붙들기 (순수 로직) — EQ 막대 위 얇은 선.
//
// 막대는 2초마다 바뀐다. 한 번 치솟았다 내려온 것은 다음 조회면 흔적이 없어, 잠깐 눈을 뗀 사이의 몰림을 못 본다.
// 오디오 이퀄라이저처럼 **최근 30초의 최고치를 선으로 남긴다**(검토 A2).

/** 붙들 길이 */
export const PEAK_HOLD_MS = 30_000;

/** 키 → (시각, 값) 기록. 창 안의 것만 든다 */
export type PeakLog = ReadonlyMap<number, readonly { at: number; v: number }[]>;

/** 지금 값들을 기록에 더하고 창 밖을 버린다. 이번에 없는 키는 지운다(빠진 서버의 선이 남지 않게) */
export function recordPeaks(prev: PeakLog, current: ReadonlyMap<number, number>, now: number): Map<number, { at: number; v: number }[]> {
  const next = new Map<number, { at: number; v: number }[]>();
  for (const [k, v] of current) {
    const kept = (prev.get(k) ?? []).filter(s => s.at > now - PEAK_HOLD_MS);
    kept.push({ at: now, v });
    next.set(k, kept);
  }
  return next;
}

/** 키마다 창 안의 최고치 */
export function peaksOf(log: PeakLog): Map<number, number> {
  const out = new Map<number, number>();
  for (const [k, list] of log) {
    let m = 0;
    for (const s of list) if (s.v > m) m = s.v;
    out.set(k, m);
  }
  return out;
}

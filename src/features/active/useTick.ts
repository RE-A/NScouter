// 폴링 사이에도 **시간이 흐르게** — 일정 간격으로 지금 시각을 준다.
//
// 액티브 조회는 2초마다다. 그 사이 «가장 오래된 것 2.8초» 가 멈춰 있으면 화면이 죽은 것처럼 보이고,
// 3초를 넘기는 순간(색이 바뀌는 순간)을 다음 조회까지 놓친다. 흐름 차트(`flowModel.elapsedNow`)는
// 이미 이렇게 센다 — 숫자도 같은 규칙으로 흐르게 한다(검토 A4).

import { useEffect, useState } from 'react';

/** `enabled` 인 동안 `ms` 마다 지금 시각(PC 시계)을 다시 준다 */
export function useTick(ms: number, enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms, enabled]);
  return now;
}

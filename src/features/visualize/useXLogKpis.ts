// KPI 의 TPS · 응답 · 에러율을 **XLog 로 센다** (검토 E3).
//
// 카운터는 콜렉터가 이름(objHash)으로 덮어쓰므로, Task 여럿이 같은 이름이면 한 대 몫만 남는다.
// XLog 는 Task 마다 다 오므로 이름이 같아도 합이 맞다 — 서비스 판(`serviceModel`)과 같은 셈을 쓴다.
// 카운터 표본처럼 2초마다 한 점씩 쌓는다(스파크라인·추세가 같은 모양을 읽게).

import { useEffect, useRef, useState } from 'react';
import { onXLogData } from '../xlog/api/scouterApi';
import { subscribe } from '../xlog/api/subscribe';
import { serverNow } from '../xlog/utils/serverClock';
import { MAX_COUNTER_SAMPLES } from '../xlog/types/counter';
import { emptyStore, ingest, prune, serviceStat } from '../service/serviceModel';
import type { KpiSample } from './useKpiSamples';

export type XLogKpiId = 'tps' | 'elapsed' | 'error';
export type XLogKpis = Record<XLogKpiId, KpiSample>;

/** 카운터 스트림과 같은 박자 */
const TICK_MS = 2_000;

function empty(): XLogKpis {
  return { tps: { value: null, samples: [] }, elapsed: { value: null, samples: [] }, error: { value: null, samples: [] } };
}

function push(prev: KpiSample, v: number | null): KpiSample {
  // 건이 없던 때는 버린다 — 응답·에러율은 «0» 이 아니라 «잴 것이 없었다» 다
  if (v === null) return { ...prev, value: null };
  const samples = [...prev.samples, v];
  if (samples.length > MAX_COUNTER_SAMPLES) samples.shift();
  return { value: v, samples };
}

/** @param enabled 이 출처를 쓰고 있을 때만 — 안 쓰면 듣지도 세지도 않는다 */
export function useXLogKpis(enabled: boolean, picked: ReadonlySet<number>): XLogKpis {
  const [kpis, setKpis] = useState<XLogKpis>(empty);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;

  useEffect(() => {
    if (!enabled) {
      setKpis(empty());
      return;
    }
    const store = emptyStore();
    const off = subscribe(onXLogData(cols => void ingest(store, cols, pickedRef.current)));
    const id = setInterval(() => {
      const now = serverNow();
      prune(store, now, pickedRef.current);
      const s = serviceStat(store, now);
      setKpis(prev => ({
        // TPS 는 건이 없으면 0 이 맞다 — 받고 있는데 아무도 안 온 것이다
        tps: push(prev.tps, s.tps),
        elapsed: push(prev.elapsed, s.avg),
        error: push(prev.error, s.errorPct),
      }));
    }, TICK_MS);
    return () => {
      off();
      clearInterval(id);
    };
  }, [enabled]);

  return kpis;
}

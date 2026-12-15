// KPI 를 XLog 로 셀 때 — 고른 서버 것만 2초마다 한 점씩
import { listen } from '@tauri-apps/api/event';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useXLogKpis } from './useXLogKpis';
import type { XLogColumns } from '../xlog/types/xlog';
import { STAT_WINDOW_MS } from '../service/serviceModel';

type Handler = (e: { payload: XLogColumns }) => void;
let handlers: Handler[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  handlers = [];
  vi.mocked(listen).mockImplementation(((event: string, cb: Handler) => {
    if (event === 'xlog-data') handlers.push(cb);
    return Promise.resolve(() => {});
  }) as unknown as typeof listen);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

function cols(rows: { obj: number; elapsed: number; error?: boolean }[]): XLogColumns {
  const n = rows.length;
  const z = () => new Array<number>(n).fill(0);
  const b = () => new Array<string>(n).fill('');
  return {
    txid: rows.map((_, i) => `t${i}`), gxid: b(), caller: b(),
    end_time: rows.map(() => Date.now() - 100), elapsed: rows.map(r => r.elapsed),
    obj_hash: rows.map(r => r.obj), service: z(), error: rows.map(r => (r.error ? 1 : 0)),
    x_type: z(), cpu: z(), sql_count: z(), sql_time: z(), apicall_count: z(), apicall_time: z(),
    ipaddr: b(), kbytes: z(), thread_name_hash: z(),
  };
}

describe('useXLogKpis', () => {
  it('고른 서버 것만 세어 TPS·평균 응답·에러율을 낸다', async () => {
    const { result } = renderHook(() => useXLogKpis(true, new Set([1, 2])));
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      for (const h of handlers) h({ payload: cols([{ obj: 1, elapsed: 100 }, { obj: 2, elapsed: 300, error: true }, { obj: 3, elapsed: 9_000 }]) });
    });
    act(() => {
      vi.advanceTimersByTime(2_000);
    });
    expect(result.current.tps.value).toBeCloseTo(2 / (STAT_WINDOW_MS / 1000));
    expect(result.current.elapsed.value).toBe(200);
    expect(result.current.error.value).toBe(50);
    expect(result.current.tps.samples).toHaveLength(1);
  });

  it('꺼져 있으면 듣지 않는다', () => {
    renderHook(() => useXLogKpis(false, new Set([1])));
    expect(handlers).toHaveLength(0);
  });
});

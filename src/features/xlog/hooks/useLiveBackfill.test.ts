// 실시간 왼쪽 채우기 훅의 계약
//
// 여기서 지키려는 것:
//   · 붙자마자 던지지 않는다 — 스트림의 첫 묶음을 기다렸다가 그 왼쪽만 받는다
//   · 받은 것은 **실시간 저장소**에 들어간다 (창이 흐르면 같이 지워져야 한다)
//   · 받을 것이 없으면 조회를 던지지 않는다
//   · 대상이 바뀌면 이전 조회는 버린다

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLiveBackfill, BACKFILL_DELAY_MS } from './useLiveBackfill';
import { XLogDataStore } from '../store/XLogDataStore';
import type { XLogPack } from '../types/xlog';

const calls = vi.hoisted(() => ({ list: [] as { stime: number; etime: number; objHashes: number[] }[] }));

// 메우기는 앱 전체 줄(`loadBackfill`)로 묻는다 — 줄 세우기는 pastXLog 쪽 시험이 본다
vi.mock('../api/pastXLog', () => ({
  loadBackfill: async (
    q: { stime: number; etime: number; objHashes: number[] },
    onProgress: (rows: XLogPack[], p: unknown) => void,
  ) => {
    calls.list.push({ stime: q.stime, etime: q.etime, objHashes: q.objHashes });
    onProgress([pack(q.stime + 1)], { pages: 1, loaded: 1, done: true, truncated: false, elapsedMs: 1 });
  },
}));

function pack(endTime: number): XLogPack {
  return {
    txid: `t${endTime}`,
    gxid: '0',
    caller: '0',
    end_time: endTime,
    elapsed: 10,
    obj_hash: 1,
    service: 0,
    error: 0,
    x_type: 0,
    cpu: 0,
    sql_count: 0,
    sql_time: 0,
    api_call_count: 0,
    api_call_time: 0,
    ipaddr: [127, 0, 0, 1],
    alloc_kbytes: 0,
    thread_name_hash: 0,
  } as unknown as XLogPack;
}

const MIN = 60_000;

describe('useLiveBackfill', () => {
  beforeEach(() => {
    calls.list = [];
    vi.useFakeTimers();
    // **시각을 박아 둔다.** `planBackfill` 은 하루를 넘지 않으려고 구간 시작을
    // 그날 자정으로 자른다(콜렉터가 날짜별로 담기 때문, F-18). 실제 시각에 기대면
    // **자정 직후에만** 창이 통째로 잘려 이 테스트가 깨진다 — 실제로 그렇게 드러났다.
    vi.setSystemTime(new Date(2026, 8, 6, 12, 0, 0));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('대기 시간 전에는 아무것도 던지지 않는다', () => {
    const store = new XLogDataStore();
    renderHook(() => useLiveBackfill(store, 30 * MIN, [1], true));
    act(() => { vi.advanceTimersByTime(BACKFILL_DELAY_MS - 1); });
    expect(calls.list).toHaveLength(0);
  });

  it('스트림이 받아 둔 것 왼쪽만 받아 같은 저장소에 담는다', async () => {
    const store = new XLogDataStore();
    const now = Date.now();
    store.addBatch([{ ...packToS(now - 5 * MIN) }]);

    renderHook(() => useLiveBackfill(store, 30 * MIN, [1], true));
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });

    expect(calls.list).toHaveLength(1);
    expect(calls.list[0].etime).toBe(now - 5 * MIN);
    expect(store.size).toBe(2);
  });

  it('끊겨 있으면 받지 않는다', async () => {
    const store = new XLogDataStore();
    renderHook(() => useLiveBackfill(store, 30 * MIN, [1], false));
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list).toHaveLength(0);
  });

  it('대상이 없으면 받지 않는다', async () => {
    const store = new XLogDataStore();
    renderHook(() => useLiveBackfill(store, 30 * MIN, [], true));
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list).toHaveLength(0);
  });

  it('새로 고른 서버만 창 전체를 받는다 — 보던 서버는 다시 받지 않는다', async () => {
    const store = new XLogDataStore();
    const now = Date.now();
    store.addBatch([packToS(now - 30 * MIN)]);

    const { rerender } = renderHook(
      ({ hs }: { hs: number[] }) => useLiveBackfill(store, 30 * MIN, hs, true),
      { initialProps: { hs: [1] } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    calls.list = [];

    rerender({ hs: [1, 2] });
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list).toHaveLength(1);
    expect(calls.list[0].objHashes).toEqual([2]);
  });

  it('같은 이름의 서버로 갈아타면 새 서버의 창을 다시 채운다', async () => {
    // objHash 는 이름에서 만들어져, 개발·운영 콜렉터가 같은 서비스 이름이면 해시가 같다.
    // 연결 번호를 안 보면 «이미 채웠다» 로 보고 새 서버의 왼쪽이 빈 채로 남는다.
    const store = new XLogDataStore();
    store.addBatch([packToS(Date.now() - 30 * MIN)]);

    const { rerender } = renderHook(
      ({ epoch }: { epoch: number }) => useLiveBackfill(store, 30 * MIN, [1], true, epoch),
      { initialProps: { epoch: 1 } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    calls.list = [];

    // 갈아탄다 — 저장소는 비워졌고(useConnectionReset), 끊김은 같은 렌더에 묶여 안 보였다.
    store.clear();
    rerender({ epoch: 2 });
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list.length).toBeGreaterThan(0);
    expect(calls.list[0].objHashes).toEqual([1]);
  });

  it('과거 모드를 다녀와도 갖고 있는 구간은 다시 받지 않는다', async () => {
    const store = new XLogDataStore();
    const now = Date.now();
    store.addBatch([packToS(now - 30 * MIN)]);

    const { rerender } = renderHook(
      ({ on }: { on: boolean }) => useLiveBackfill(store, 30 * MIN, [1], on),
      { initialProps: { on: true } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    calls.list = [];

    rerender({ on: false });
    rerender({ on: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list).toHaveLength(0);
  });

  it('한 번 채운 뒤에는 같은 구간을 다시 받지 않는다', async () => {
    const store = new XLogDataStore();
    const { rerender } = renderHook(
      ({ ms }: { ms: number }) => useLiveBackfill(store, ms, [1], true),
      { initialProps: { ms: 30 * MIN } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list).toHaveLength(1);

    // 창을 **좁히면** 받을 것이 없다
    rerender({ ms: 5 * MIN });
    await act(async () => { await vi.advanceTimersByTimeAsync(BACKFILL_DELAY_MS); });
    expect(calls.list).toHaveLength(1);
  });
});

function packToS(endTime: number) {
  return {
    txid: `s${endTime}`,
    gxid: '0',
    caller: '0',
    endTime,
    elapsed: 10,
    objHash: 1,
    service: 0,
    error: 0,
    xType: 0,
    cpu: 0,
    sqlCount: 0,
    sqlTime: 0,
    apiCallCount: 0,
    apiCallTime: 0,
    ipAddr: '127.0.0.1',
    allocKBytes: 0,
    threadNameHash: 0,
  };
}

// 과거 XLog 페이지 반복
//
// 서버 계약(F-28) 때문에 세 가지가 동시에 필요하다:
//   - 페이지 경계에서 같은 시각의 트랜잭션이 **다시 온다** → 중복 제거
//   - 커서가 전진하지 않으면 같은 페이지가 계속 온다 → 정체 감지
//   - hasMore 가 계속 true 면 영원히 돈다 → 상한
// 셋 다 없으면 앱이 멈추거나 데이터가 중복된다.

import { invoke } from '@tauri-apps/api/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BACKFILL_PARALLEL, loadBackfill, loadPastXLogs, MAX_PAGES, MIN_SLICE_MS, PAGE_COUNT, PAST_PARALLEL, planSlices } from './pastXLog';
import type { XLogPack } from '../types/xlog';

/** txid 만 다른 최소 XLogPack */
const xlog = (txid: string): XLogPack =>
  ({ txid, end_time: 0, obj_hash: 1, service: 0, elapsed: 0, error: 0 }) as unknown as XLogPack;

const page = (txids: string[], hasMore: boolean, lastTime: number) => ({
  xlogs: txids.map(xlog),
  cursor: { has_more: hasMore, last_txid: 0, last_xlog_time: lastTime },
});

const QUERY = { objHashes: [1], date: '20260816', stime: 0, etime: 1000 };

/** 수집된 (행, 진행상황) */
async function run(signal?: AbortSignal) {
  const rows: string[] = [];
  const progress: Array<{ pages: number; loaded: number; done: boolean; truncated: boolean }> = [];
  await loadPastXLogs(
    QUERY,
    (r, p) => {
      rows.push(...r.map(x => x.txid));
      progress.push(p);
    },
    signal,
  );
  return { rows, progress, last: progress[progress.length - 1] };
}

// **중괄호로 감싼다.** `() => mock.mockReset()` 는 mock 자신을 돌려주고, Vitest 는 돌려받은 함수를
// 정리 훅으로 여겨 테스트가 끝날 때 인자 없이 한 번 부른다 — 인자를 읽는 가짜 구현이 거기서 깨진다
beforeEach(() => {
  vi.mocked(invoke).mockReset();
});

describe('loadPastXLogs', () => {
  it('한 페이지로 끝나면 한 번만 부른다', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(page(['a', 'b'], false, 10));
    const { rows, last } = await run();
    expect(rows).toEqual(['a', 'b']);
    expect(last.done).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('hasMore 면 커서를 넘겨 이어서 부른다', async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce(page(['a', 'b'], true, 10))
      .mockResolvedValueOnce(page(['c'], false, 20));
    const { rows, last } = await run();
    expect(rows).toEqual(['a', 'b', 'c']);
    expect(last.pages).toBe(2);
    expect(last.loaded).toBe(3);

    // 2회차 요청에 1회차 커서가 실려야 한다.
    const second = vi.mocked(invoke).mock.calls[1][1] as { cursor: { last_xlog_time: number } };
    expect(second.cursor.last_xlog_time).toBe(10);
  });

  // 이게 F-28 의 핵심이다. 경계 시각이 같은 건이 다시 온다.
  it('페이지 경계에서 다시 온 txid 를 거른다', async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce(page(['a', 'b', 'c'], true, 10))
      .mockResolvedValueOnce(page(['b', 'c', 'd'], false, 20));
    const { rows, last } = await run();
    expect(rows).toEqual(['a', 'b', 'c', 'd']);
    expect(last.loaded).toBe(4);
  });

  // 커서가 그대로면 다음 페이지도 같은 내용이다 — 돌면 앱이 멈춘다.
  it('커서가 전진하지 않으면 멈춘다', async () => {
    vi.mocked(invoke)
      .mockResolvedValueOnce(page(['a'], true, 10))
      .mockResolvedValueOnce(page(['b'], true, 10)); // 같은 시각
    const { last } = await run();
    expect(last.done).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  // 서버가 hasMore 를 계속 주면 영원히 돈다.
  it('상한에 걸리면 멈추고 잘렸다고 알린다', async () => {
    let t = 0;
    vi.mocked(invoke).mockImplementation(async () => page(['x' + t], true, ++t));
    const { last } = await run();
    expect(last.truncated).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(MAX_PAGES);
  });

  // 사용자가 구간을 바꾸면 이전 조회 결과가 섞이면 안 된다.
  it('중단 신호가 오면 더 부르지 않는다', async () => {
    const ac = new AbortController();
    vi.mocked(invoke).mockImplementation(async () => {
      ac.abort();
      return page(['a'], true, 1);
    });
    await run(ac.signal);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('첫 요청에는 커서가 없다', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(page([], false, 0));
    await run();
    const first = vi.mocked(invoke).mock.calls[0][1] as { cursor: unknown; pageCount: number };
    expect(first.cursor).toBeNull();
    expect(first.pageCount).toBe(PAGE_COUNT);
  });
});

describe('loadPastXLogs — 조각으로 나눠 동시에', () => {
  it('구간을 조각으로 고르게 나누고 빈틈·겹침 없이 잇는다', () => {
    const sl = planSlices(0, 60 * MIN_SLICE_MS);
    expect(sl.length).toBe(PAST_PARALLEL);
    expect(sl[0][0]).toBe(0);
    expect(sl[sl.length - 1][1]).toBe(60 * MIN_SLICE_MS);
    for (let i = 1; i < sl.length; i++) expect(sl[i][0]).toBe(sl[i - 1][1]);
    // 짧은 구간은 한 번에
    expect(planSlices(0, 30_000)).toEqual([[0, 30_000]]);
  });

  it('조각마다 따로 묻고, 한꺼번에 날아간다', async () => {
    let inflight = 0;
    let peak = 0;
    vi.mocked(invoke).mockImplementation(async (_cmd, args) => {
      inflight++;
      peak = Math.max(peak, inflight);
      await new Promise(r => setTimeout(r, 1));
      inflight--;
      const a = args as { stime: number };
      return page(['t' + a.stime], false, a.stime);
    });
    const rows: string[] = [];
    let last = { done: false, truncated: false };
    await loadPastXLogs({ ...QUERY, stime: 0, etime: 10 * MIN_SLICE_MS }, (r, p) => {
      rows.push(...r.map(x => x.txid));
      last = p;
    });
    expect(invoke).toHaveBeenCalledTimes(PAST_PARALLEL);
    expect(peak).toBe(PAST_PARALLEL);
    expect(rows.length).toBe(PAST_PARALLEL);
    expect(last.done).toBe(true);
  });

  it('조각 경계에서 두 번 온 트랜잭션은 한 번만 담는다', async () => {
    vi.mocked(invoke).mockImplementation(async () => page(['same', 'x'], false, 1));
    const rows: string[] = [];
    await loadPastXLogs({ ...QUERY, stime: 0, etime: 4 * MIN_SLICE_MS }, r => rows.push(...r.map(x => x.txid)));
    expect(rows.sort()).toEqual(['same', 'x']);
  });

  it('상한은 조각을 합쳐 센다', async () => {
    let t = 0;
    vi.mocked(invoke).mockImplementation(async () => page(['y' + t], true, ++t));
    let last = { truncated: false };
    await loadPastXLogs({ ...QUERY, stime: 0, etime: 60 * MIN_SLICE_MS }, (_r, p) => { last = p; });
    expect(last.truncated).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(MAX_PAGES);
  });
});

describe('loadBackfill — 판 메우기 줄', () => {
  it('앱 전체에서 한 번에 하나씩, 조각은 BACKFILL_PARALLEL 개', async () => {
    // 동시에 몇 개가 떠 있나 잰다 — 판 열 개가 한꺼번에 메우기를 시작해도 콜렉터로는 조금씩만 간다
    let inFlight = 0;
    let peak = 0;
    vi.mocked(invoke).mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight -= 1;
      return page(['x' + Math.random()], false, 1);
    });
    const span = { objHashes: [1], date: '20260816', stime: 0, etime: 10 * MIN_SLICE_MS };
    await Promise.all(Array.from({ length: 5 }, () => loadBackfill(span, () => {})));
    expect(peak).toBe(BACKFILL_PARALLEL);
    expect(invoke).toHaveBeenCalledTimes(5 * BACKFILL_PARALLEL);
  });

  it('차례를 기다리는 동안 중단되면 묻지 않는다', async () => {
    vi.mocked(invoke).mockResolvedValue(page(['a'], false, 1));
    const ac = new AbortController();
    const first = loadBackfill(QUERY, () => {});
    const second = loadBackfill(QUERY, () => {}, ac.signal);
    ac.abort();
    await Promise.all([first, second]);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('다 받으면 걸린 시간을 알린다', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(page(['a'], false, 10));
    const { last } = await run();
    expect(typeof (last as { elapsedMs?: number }).elapsedMs).toBe('number');
  });
});

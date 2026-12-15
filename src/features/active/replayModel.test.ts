// 다시 보기 — 조회 사이에 끝난 짧은 요청도 흐름에 보이는가
import { describe, expect, it } from 'vitest';
import { LEAVE_MS } from './flowModel';
import type { XLogColumns } from '../xlog/types/xlog';
import {
  REPLAY_DELAY_MS,
  REPLAY_MAX,
  ingestReplays,
  pruneReplays,
  replayDot,
  replayNeeded,
  type Replay,
} from './replayModel';

function cols(rows: { txid: string; end: number; elapsed: number; obj?: number; error?: number }[]): XLogColumns {
  const n = rows.length;
  const zeros = () => new Array<number>(n).fill(0);
  const blanks = () => new Array<string>(n).fill('');
  return {
    txid: rows.map(r => r.txid),
    gxid: blanks(),
    caller: blanks(),
    end_time: rows.map(r => r.end),
    elapsed: rows.map(r => r.elapsed),
    obj_hash: rows.map(r => r.obj ?? 1),
    service: zeros(),
    error: rows.map(r => r.error ?? 0),
    x_type: zeros(),
    cpu: zeros(),
    sql_count: zeros(),
    sql_time: zeros(),
    apicall_count: zeros(),
    apicall_time: zeros(),
    ipaddr: blanks(),
    kbytes: zeros(),
    thread_name_hash: zeros(),
  };
}

const NOW = 1_000_000;
const NONE = new Set<string>();

describe('ingestReplays', () => {
  it('고른 서버 것만, 비었으면 전부', () => {
    const c = cols([
      { txid: 'a', end: NOW, elapsed: 100, obj: 1 },
      { txid: 'b', end: NOW, elapsed: 100, obj: 2 },
    ]);
    expect(ingestReplays([], c, new Set([2]), NONE, NOW).map(r => r.key)).toEqual(['b']);
    expect(ingestReplays([], c, new Set(), NONE, NOW).map(r => r.key)).toEqual(['a', 'b']);
  });

  it('액티브에서 본 txid 는 뺀다 — 둘로 그리지 않는다', () => {
    const c = cols([{ txid: 'a', end: NOW, elapsed: 100 }, { txid: 'b', end: NOW, elapsed: 100 }]);
    expect(ingestReplays([], c, new Set(), new Set(['a']), NOW).map(r => r.key)).toEqual(['b']);
  });

  it('늦은 시계로도 이미 다 빠져나간 것은 버린다', () => {
    const old = NOW - REPLAY_DELAY_MS - LEAVE_MS - 1;
    const c = cols([{ txid: 'old', end: old, elapsed: 10 }, { txid: 'new', end: NOW, elapsed: 10 }]);
    expect(ingestReplays([], c, new Set(), NONE, NOW).map(r => r.key)).toEqual(['new']);
  });

  it('이미 든 것이 또 와도 한 번만', () => {
    const c = cols([{ txid: 'a', end: NOW, elapsed: 100 }]);
    const once = ingestReplays([], c, new Set(), NONE, NOW);
    expect(ingestReplays(once, c, new Set(), NONE, NOW)).toHaveLength(1);
  });

  it('시작은 끝 − 경과, 에러 표시', () => {
    const [r] = ingestReplays([], cols([{ txid: 'a', end: NOW, elapsed: 300, error: 5 }]), new Set(), NONE, NOW);
    expect(r).toMatchObject({ start: NOW - 300, end: NOW, error: true, arrivedAt: NOW });
  });

  it('상한을 넘으면 오래된 것부터 버린다', () => {
    const prev: Replay[] = Array.from({ length: REPLAY_MAX }, (_, i) => ({
      key: `p${i}`, start: NOW, end: NOW, error: false, arrivedAt: NOW,
    }));
    const out = ingestReplays(prev, cols([{ txid: 'z', end: NOW, elapsed: 1 }]), new Set(), NONE, NOW);
    expect(out).toHaveLength(REPLAY_MAX);
    expect(out[0].key).toBe('p1');
    expect(out[out.length - 1].key).toBe('z');
  });
});

describe('replayDot', () => {
  const r: Replay = { key: 'k', start: NOW, end: NOW + 2_000, error: false, arrivedAt: 0 };

  it('늦은 시계로 시작 전이면 안 그린다', () => {
    expect(replayDot(r, NOW + REPLAY_DELAY_MS - 1, 3_000)).toBeNull();
  });

  it('도는 동안 들어오고 위로 뜬다', () => {
    const early = replayDot(r, NOW + REPLAY_DELAY_MS + 100, 3_000);
    const later = replayDot(r, NOW + REPLAY_DELAY_MS + 1_500, 3_000);
    expect(early?.phase).toBe('entering');
    expect(later?.phase).toBe('holding');
    expect(later!.tx).toBeGreaterThan(early!.tx);
    expect(later!.ty).toBeCloseTo(0.5);
  });

  it('끝 시각이 지나면 오른쪽으로 나간다 — 높이는 끝난 경과에 멈춘다', () => {
    const d = replayDot(r, NOW + 2_000 + REPLAY_DELAY_MS + LEAVE_MS, 4_000);
    expect(d?.phase).toBe('leaving');
    expect(d!.tx).toBeGreaterThan(1);
    expect(d!.ty).toBeCloseTo(0.5);
  });

  it('늦게 닿아 끼어든 것은 서서히 나타난다', () => {
    const now = NOW + REPLAY_DELAY_MS + 1_000;
    const fresh = replayDot({ ...r, arrivedAt: now }, now, 3_000);
    expect(fresh?.alpha).toBe(0);
  });
});

describe('pruneReplays · replayNeeded', () => {
  it('다 빠져나간 것만 버리고, 축 상한은 지금 도는 것 중 가장 긴 것', () => {
    const view = NOW + REPLAY_DELAY_MS;
    const list: Replay[] = [
      { key: 'gone', start: NOW - 5_000, end: NOW - LEAVE_MS - 1, error: false, arrivedAt: 0 },
      { key: 'long', start: NOW - 4_000, end: NOW + 10_000, error: false, arrivedAt: 0 },
      { key: 'later', start: NOW + 1, end: NOW + 2, error: false, arrivedAt: 0 },
    ];
    expect(pruneReplays(list, view).map(r => r.key)).toEqual(['long', 'later']);
    expect(replayNeeded(pruneReplays(list, view), view)).toBe(4_000);
  });
});

// 서비스 판 — 서비스 전체는 Task 를 합쳐 맞게 세는가, 튀는 Task 를 골라내는가
import { describe, expect, it } from 'vitest';
import type { XLogColumns } from '../xlog/types/xlog';
import {
  BUCKET_MS,
  STAT_WINDOW_MS,
  TREND_MS,
  emptyStore,
  ingest,
  outliers,
  prune,
  serviceStat,
  spread,
  taskLabels,
  taskStat,
  trend,
  type TaskValues,
} from './serviceModel';

function cols(rows: { obj: number; end: number; elapsed: number; error?: boolean }[]): XLogColumns {
  const n = rows.length;
  const zeros = () => new Array<number>(n).fill(0);
  const blanks = () => new Array<string>(n).fill('');
  return {
    txid: rows.map((_, i) => `t${i}`),
    gxid: blanks(),
    caller: blanks(),
    end_time: rows.map(r => r.end),
    elapsed: rows.map(r => r.elapsed),
    obj_hash: rows.map(r => r.obj),
    service: zeros(),
    error: rows.map(r => (r.error ? 1 : 0)),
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

const NOW = 10_000_000;
const TASKS = new Set([1, 2]);

describe('ingest · 지금 값', () => {
  it('이 판의 Task 것만 들이고, 서비스 전체는 Task 를 합친다', () => {
    const st = emptyStore();
    const n = ingest(
      st,
      cols([
        { obj: 1, end: NOW - 1_000, elapsed: 100 },
        { obj: 2, end: NOW - 1_000, elapsed: 300, error: true },
        { obj: 9, end: NOW - 1_000, elapsed: 5_000 },
      ]),
      TASKS,
    );
    expect(n).toBe(2);
    const all = serviceStat(st, NOW);
    expect(all.count).toBe(2);
    expect(all.tps).toBeCloseTo(2 / (STAT_WINDOW_MS / 1000));
    expect(all.avg).toBe(200);
    expect(all.errorPct).toBe(50);
    expect(taskStat(st, 1, NOW).avg).toBe(100);
    expect(taskStat(st, 3, NOW).avg).toBeNull();
  });

  it('p90 은 정렬한 값의 90번째', () => {
    const st = emptyStore();
    ingest(st, cols(Array.from({ length: 10 }, (_, i) => ({ obj: 1, end: NOW - 10, elapsed: (i + 1) * 100 }))), TASKS);
    expect(serviceStat(st, NOW).p90).toBe(900);
  });

  it('창 밖의 것은 세지 않고, prune 이 버린다 — 판에서 빠진 Task 도', () => {
    const st = emptyStore();
    ingest(st, cols([{ obj: 1, end: NOW - STAT_WINDOW_MS - 1, elapsed: 1 }, { obj: 2, end: NOW - 1, elapsed: 1 }]), TASKS);
    expect(serviceStat(st, NOW).count).toBe(1);
    prune(st, NOW, new Set([1]));
    expect(st.samples.has(1)).toBe(false); // 창 밖
    expect(st.samples.has(2)).toBe(false); // 판에서 빠짐
    expect(st.buckets.has(2)).toBe(false);
    expect(st.buckets.has(1)).toBe(true); // 추세는 5분 들고 있다
  });
});

describe('같은 txid', () => {
  it('스트림이 다시 열려 같은 것이 또 와도 한 번만 센다', () => {
    const st = emptyStore();
    const c = cols([{ obj: 1, end: NOW - 10, elapsed: 100 }, { obj: 2, end: NOW - 10, elapsed: 100 }]);
    ingest(st, c, TASKS);
    expect(ingest(st, c, TASKS)).toBe(0);
    expect(serviceStat(st, NOW).count).toBe(2);
    const tr = trend(st, NOW); // NOW - 10 은 바로 앞 칸이다
    expect(tr[tr.length - 1].tps).toBeCloseTo(2 / (BUCKET_MS / 1000));
  });

  it('추세 밖으로 나간 txid 는 잊는다', () => {
    const st = emptyStore();
    ingest(st, cols([{ obj: 1, end: NOW - TREND_MS - 1, elapsed: 1 }]), TASKS);
    prune(st, NOW, TASKS);
    expect(st.seen.size).toBe(0);
  });
});

describe('trend', () => {
  it('차지 않은 마지막 칸은 빼고, 빈 칸은 0 으로 — Task 를 주면 그 Task 만', () => {
    const st = emptyStore();
    const cur = Math.floor(NOW / BUCKET_MS) * BUCKET_MS;
    ingest(
      st,
      cols([
        { obj: 1, end: cur - BUCKET_MS + 1, elapsed: 100 },
        { obj: 2, end: cur - BUCKET_MS + 2, elapsed: 300 },
        { obj: 1, end: cur + 1, elapsed: 100 }, // 아직 차지 않은 칸
      ]),
      TASKS,
    );
    const all = trend(st, NOW);
    expect(all).toHaveLength(TREND_MS / BUCKET_MS);
    const last = all[all.length - 1];
    expect(last.at).toBe(cur - BUCKET_MS);
    expect(last.tps).toBeCloseTo(2 / (BUCKET_MS / 1000));
    expect(last.avg).toBe(200);
    expect(all[0].tps).toBe(0);
    expect(all[0].avg).toBeNull();
    expect(trend(st, NOW, 2)[all.length - 1].avg).toBe(300);
  });
});

describe('outliers', () => {
  const base: TaskValues = { tps: 15, avg: 200, p90: 480, errorPct: 1, active: 3, heap: 40, gcTime: 10 };

  it('자기를 뺀 중간값과 견줘 배수와 차이를 둘 다 넘으면 튄다', () => {
    const rows = new Map<number, TaskValues>([
      [1, base],
      [2, { ...base, heap: 42 }],
      [3, { ...base, p90: 1_500, heap: 62 }],
    ]);
    const odd = outliers(rows);
    expect(odd.has(1)).toBe(false);
    expect(odd.has(2)).toBe(false);
    const m = odd.get(3)!.map(o => o.metric);
    expect(m).toContain('p90');
    expect(m).toContain('heap');
    // 많이 튄 것부터
    expect(odd.get(3)![0].metric).toBe('p90');
  });

  it('배수만 넘고 차이가 작으면 튀지 않는다 — 2ms 와 5ms', () => {
    const rows = new Map<number, TaskValues>([
      [1, { ...base, avg: 2 }],
      [2, { ...base, avg: 2 }],
      [3, { ...base, avg: 5 }],
    ]);
    expect(outliers(rows).size).toBe(0);
  });

  it('TPS 는 낮은 쪽이 튄다 — 요청이 안 가는 Task', () => {
    const rows = new Map<number, TaskValues>([
      [1, base],
      [2, base],
      [3, { ...base, tps: 2 }],
    ]);
    const o = outliers(rows).get(3)!;
    expect(o[0].metric).toBe('tps');
    expect(o[0].times).toBeCloseTo(7.5);
  });

  it('견줄 Task 가 둘 미만이면 말하지 않는다', () => {
    const rows = new Map<number, TaskValues>([
      [1, base],
      [2, { ...base, p90: 9_000 }],
    ]);
    expect(outliers(rows).size).toBe(0);
  });
});

describe('spread', () => {
  it('없는 값은 빼고 최소~최대', () => {
    expect(spread([null, 40, 62, 41])).toEqual({ min: 40, max: 62 });
    expect(spread([null])).toBeNull();
  });
});

describe('taskLabels', () => {
  it('모두에 같은 마디는 뺀다 — 호스트 이름으로 가른 Task', () => {
    const l = taskLabels(new Map([[1, '/ip-10-0-0-1/order'], [2, '/ip-10-0-0-2/order']]));
    expect([...l.values()]).toEqual(['ip-10-0-0-1', 'ip-10-0-0-2']);
  });
  it('obj_name 으로 가른 Task 는 끝 마디', () => {
    const l = taskLabels(new Map([[1, '/vm/order-a'], [2, '/vm/order-b']]));
    expect([...l.values()]).toEqual(['order-a', 'order-b']);
  });
  it('하나뿐이면 끝 마디, 깊이가 다르면 다 남긴다', () => {
    expect(taskLabels(new Map([[1, '/vm/order']])).get(1)).toBe('order');
    const l = taskLabels(new Map([[1, '/a/order'], [2, '/b/c/order']]));
    expect([...l.values()]).toEqual(['a/order', 'b/c/order']);
  });
});

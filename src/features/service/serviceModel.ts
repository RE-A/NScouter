// 서비스 판 — **서비스 하나를 한 화면에** (순수 로직)
//
// ECS 처럼 같은 서버가 Task 여럿으로 갈려 있으면 두 질문이 번갈아 온다.
//   «서비스 전체로는 어떤가»  — Task 를 합친 TPS·응답·에러
//   «어느 Task 가 튀는가»     — 한 줄 한 Task, 남들과 견줘 튀는 칸
//
// **서비스 줄은 XLog 로 센다.** 카운터는 콜렉터가 이름(objHash)으로 덮어쓰므로, Task 들이 이름이 같으면
// 한 대 몫만 남는다(검토 문서 4.1). XLog 는 Task 마다 다 오므로 이름이 같아도 합계가 맞다.
// Task 줄의 Active·Heap·GC 는 XLog 에 없어 카운터로 받는다 — 이름이 같으면 한 줄로 뭉친다.
//
// 시간은 **콜렉터 시계**다(XLog 끝난 시각이 콜렉터 시계).

import type { XLogColumns } from '../xlog/types/xlog';

/** 지금 값을 셀 창 — 짧으면 TPS 가 출렁이고, 길면 방금 튄 것이 묻힌다 */
export const STAT_WINDOW_MS = 30_000;
/** 추세 칸 하나 */
export const BUCKET_MS = 10_000;
/** 추세를 들고 있을 길이 */
export const TREND_MS = 5 * 60_000;

/** 끝난 트랜잭션 하나 — 창 안의 값만 든다 */
interface Sample {
  end: number;
  elapsed: number;
  error: boolean;
}

/** 추세 칸 하나 — p90 은 칸마다 못 접으므로 건수·합·에러만 */
export interface Bucket {
  at: number;
  count: number;
  errors: number;
  sumElapsed: number;
}

export interface ServiceStore {
  /** objHash → 창 안의 끝난 것들(끝난 시각 순으로 들어온다고 가정하지 않는다) */
  samples: Map<number, Sample[]>;
  /** objHash → 칸 시각 → 칸 */
  buckets: Map<number, Map<number, Bucket>>;
  /**
   * 이미 센 txid → 끝난 시각. **같은 것을 두 번 세지 않는다** — 판을 열고 닫아 스트림이 다시 열리면
   * 콜렉터가 최근 것을 처음부터 다시 보낸다. 안 거르면 그때마다 TPS 가 두 배로 뛴다(실측 43 → 77).
   */
  seen: Map<string, number>;
}

export function emptyStore(): ServiceStore {
  return { samples: new Map(), buckets: new Map(), seen: new Map() };
}

/** 받은 묶음 중 이 판의 Task 것만 들인다. **고친다**(판마다 하나라 복사하지 않는다) */
export function ingest(store: ServiceStore, cols: XLogColumns, tasks: ReadonlySet<number>): number {
  let n = 0;
  for (let i = 0; i < cols.end_time.length; i++) {
    const h = cols.obj_hash[i];
    if (!tasks.has(h)) continue;
    const txid = cols.txid[i];
    if (store.seen.has(txid)) continue;
    const end = cols.end_time[i];
    store.seen.set(txid, end);
    const elapsed = Math.max(0, cols.elapsed[i]);
    const error = cols.error[i] !== 0;
    let list = store.samples.get(h);
    if (!list) store.samples.set(h, (list = []));
    list.push({ end, elapsed, error });

    let bs = store.buckets.get(h);
    if (!bs) store.buckets.set(h, (bs = new Map()));
    const at = Math.floor(end / BUCKET_MS) * BUCKET_MS;
    const b = bs.get(at);
    if (b) {
      b.count++;
      b.sumElapsed += elapsed;
      if (error) b.errors++;
    } else {
      bs.set(at, { at, count: 1, errors: error ? 1 : 0, sumElapsed: elapsed });
    }
    n++;
  }
  return n;
}

/** 창·추세 밖을 버리고, 판에서 빠진 Task 도 버린다 */
export function prune(store: ServiceStore, now: number, tasks: ReadonlySet<number>): void {
  for (const [h, list] of store.samples) {
    if (!tasks.has(h)) {
      store.samples.delete(h);
      continue;
    }
    const kept = list.filter(s => s.end > now - STAT_WINDOW_MS);
    if (kept.length === 0) store.samples.delete(h);
    else if (kept.length !== list.length) store.samples.set(h, kept);
  }
  for (const [h, bs] of store.buckets) {
    if (!tasks.has(h)) {
      store.buckets.delete(h);
      continue;
    }
    for (const at of bs.keys()) if (at < now - TREND_MS) bs.delete(at);
    if (bs.size === 0) store.buckets.delete(h);
  }
  // 추세 밖으로 나간 것은 다시 와도 칸이 없어 안 센다 — 그만큼만 기억한다
  for (const [txid, end] of store.seen) if (end < now - TREND_MS) store.seen.delete(txid);
}

/** 창 안의 지금 값 */
export interface XStat {
  count: number;
  tps: number;
  /** ms. 건이 없으면 null */
  avg: number | null;
  p90: number | null;
  /** % */
  errorPct: number | null;
}

const NO_STAT: XStat = { count: 0, tps: 0, avg: null, p90: null, errorPct: null };

/** 끝난 것들을 지금 값으로 접는다 */
export function foldStat(lists: readonly (readonly Sample[])[], now: number): XStat {
  const from = now - STAT_WINDOW_MS;
  const els: number[] = [];
  let errors = 0;
  let sum = 0;
  for (const list of lists) {
    for (const s of list) {
      if (s.end <= from || s.end > now) continue;
      els.push(s.elapsed);
      sum += s.elapsed;
      if (s.error) errors++;
    }
  }
  if (els.length === 0) return NO_STAT;
  els.sort((a, b) => a - b);
  const p90 = els[Math.min(els.length - 1, Math.ceil(els.length * 0.9) - 1)];
  return {
    count: els.length,
    tps: els.length / (STAT_WINDOW_MS / 1000),
    avg: sum / els.length,
    p90,
    errorPct: (errors / els.length) * 100,
  };
}

export function serviceStat(store: ServiceStore, now: number): XStat {
  return foldStat([...store.samples.values()], now);
}

export function taskStat(store: ServiceStore, h: number, now: number): XStat {
  const list = store.samples.get(h);
  return list ? foldStat([list], now) : NO_STAT;
}

/** 추세 한 점 — 칸 하나를 TPS·평균 응답·에러율로 */
export interface TrendPoint {
  at: number;
  tps: number;
  avg: number | null;
  errorPct: number | null;
}

/**
 * 추세. `h` 를 주면 그 Task 만, 안 주면 서비스 전체.
 *
 * **아직 차지 않은 마지막 칸은 뺀다** — 10초 칸에 3초 치만 들어 있으면 TPS 가 3분의 1로 떨어진 것처럼 그려진다.
 * 건이 없던 칸은 0 으로 채운다 — 비워 두면 선이 끊긴 자리와 «아무것도 안 왔다» 를 못 가른다.
 */
export function trend(store: ServiceStore, now: number, h?: number): TrendPoint[] {
  const last = Math.floor(now / BUCKET_MS) * BUCKET_MS - BUCKET_MS;
  const first = last - TREND_MS + BUCKET_MS;
  const sources = h === undefined ? [...store.buckets.values()] : [store.buckets.get(h) ?? new Map<number, Bucket>()];
  const out: TrendPoint[] = [];
  for (let at = first; at <= last; at += BUCKET_MS) {
    let count = 0;
    let errors = 0;
    let sum = 0;
    for (const bs of sources) {
      const b = bs.get(at);
      if (!b) continue;
      count += b.count;
      errors += b.errors;
      sum += b.sumElapsed;
    }
    out.push({
      at,
      tps: count / (BUCKET_MS / 1000),
      avg: count > 0 ? sum / count : null,
      errorPct: count > 0 ? (errors / count) * 100 : null,
    });
  }
  return out;
}

// ─── 튀는 Task ────────────────────────────────────────────

export type TaskMetric = 'tps' | 'avg' | 'p90' | 'errorPct' | 'active' | 'heap' | 'gcTime';

/** 한 Task 의 지금 값들. 없는 값은 null */
export type TaskValues = Record<TaskMetric, number | null>;

/**
 * 튀었다고 말할 기준 — **배수와 차이를 둘 다** 넘어야 한다.
 * 배수만 보면 2ms 와 5ms 가 «2.5배» 가 되고, 차이만 보면 큰 서비스에서 늘 튄다.
 * TPS 는 **낮은 쪽**이 튀는 것이다(그 Task 로 요청이 안 가고 있다).
 */
const RULES: Record<TaskMetric, { ratio: number; diff: number; low?: boolean }> = {
  tps: { ratio: 2, diff: 1, low: true },
  avg: { ratio: 1.5, diff: 100 },
  p90: { ratio: 1.5, diff: 200 },
  errorPct: { ratio: 2, diff: 1 },
  active: { ratio: 2, diff: 3 },
  heap: { ratio: 1.3, diff: 15 },
  gcTime: { ratio: 2, diff: 100 },
};

export interface Outlier {
  metric: TaskMetric;
  value: number;
  /** 견준 값 — 다른 Task 들의 중간값 */
  typical: number;
  /** value / typical. TPS 처럼 낮은 쪽이면 typical / value */
  times: number;
}

function median(xs: number[]): number {
  const s = xs.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/**
 * Task 마다 튀는 지표.
 *
 * **자기를 뺀 나머지의 중간값**과 견준다 — 셋 중 하나가 튀면 평균은 그 하나에 끌려가 «덜 튄다» 고 나온다.
 * 견줄 Task 가 둘 미만이면 아무것도 말하지 않는다(한 대뿐이면 견줄 것이 없다).
 */
export function outliers(rows: ReadonlyMap<number, TaskValues>): Map<number, Outlier[]> {
  const out = new Map<number, Outlier[]>();
  const metrics = Object.keys(RULES) as TaskMetric[];
  for (const [h, vals] of rows) {
    const found: Outlier[] = [];
    for (const m of metrics) {
      const v = vals[m];
      if (v === null) continue;
      const others: number[] = [];
      for (const [o, ov] of rows) {
        if (o === h) continue;
        const x = ov[m];
        if (x !== null) others.push(x);
      }
      if (others.length < 2) continue;
      const typ = median(others);
      const r = RULES[m];
      if (r.low) {
        if (typ - v >= r.diff && (v <= 0 || typ / v >= r.ratio)) {
          found.push({ metric: m, value: v, typical: typ, times: v <= 0 ? Infinity : typ / v });
        }
      } else if (v - typ >= r.diff && (typ <= 0 || v / typ >= r.ratio)) {
        found.push({ metric: m, value: v, typical: typ, times: typ <= 0 ? Infinity : v / typ });
      }
    }
    if (found.length > 0) {
      // 많이 튄 것부터
      found.sort((a, b) => b.times - a.times);
      out.set(h, found);
    }
  }
  return out;
}

/** 값들의 범위 — 서비스 줄의 «Task 최소~최대» */
export function spread(values: readonly (number | null)[]): { min: number; max: number } | null {
  let min = Infinity;
  let max = -Infinity;
  for (const v of values) {
    if (v === null) continue;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return min === Infinity ? null : { min, max };
}

/**
 * Task 줄에 적을 이름 — **모두에 같은 마디는 뺀다.**
 *
 * 권장대로 호스트 이름으로 Task 를 가르면 `/ip-10-0-0-1/order`·`/ip-10-0-0-2/order` 가 된다. 끝 마디만 적으면
 * 셋 다 `order` 라 못 가른다. 같은 자리에 같은 마디는 서비스 이름일 뿐이라 빼고 남는 것을 적는다.
 * 하나뿐이거나 다 같으면 끝 마디.
 */
export function taskLabels(names: ReadonlyMap<number, string>): Map<number, string> {
  const parts = new Map([...names].map(([h, n]) => [h, n.split('/').filter(Boolean)] as const));
  const out = new Map<number, string>();
  const lists = [...parts.values()];
  const width = Math.max(0, ...lists.map(p => p.length));
  const common = new Set<number>();
  if (lists.length > 1) {
    for (let i = 0; i < width; i++) {
      const v = lists[0][i];
      if (v !== undefined && lists.every(p => p.length === lists[0].length && p[i] === v)) common.add(i);
    }
  }
  for (const [h, p] of parts) {
    const kept = lists.length > 1 ? p.filter((_, i) => !common.has(i)) : [];
    out.set(h, kept.length > 0 ? kept.join('/') : (p[p.length - 1] ?? names.get(h) ?? String(h)));
  }
  return out;
}

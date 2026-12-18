// 기간 통계 — 과거와 견주지 않고 넓은 기간(최대 31일)을 서비스별로 센다
//
// 엔진(Rust)은 기간을 **날마다 고른 요일·시각의 창**으로 펼쳐 그 창만 훑는다(`period_ranges`). 결과의
// 서비스마다 «현재» 쪽에 기간 전체 요약(1시간 추이 포함)이, `days` 에 날마다의 요약이 온다.
// 여기서는 화면이 쓰는 계산만 한다: 빠른 기간, 시각 거르기 글, 시간대별·요일별 패턴, 표 정렬, CSV.

import { csvCell } from '../xlog/components/summaryCsv';
import type { DaySummary, RangeCoverage, SeriesPoint, ServiceStats, StatsRange, StatsRequest, StatsSummary } from './statsApi';

export const DAY = 24 * 3600 * 1000;
export const HOUR = 3600 * 1000;
/** 기간 통계의 최대 길이 — Rust `MAX_PERIOD_MS` */
export const MAX_PERIOD_DAYS = 31;
export const WEEKDAYS_ALL = [0, 1, 2, 3, 4, 5, 6];
export const WEEKDAYS_WORK = [1, 2, 3, 4, 5];
export const WEEKDAYS_END = [0, 6];

/** 그 시각이 든 날의 자정(화면 시간대) */
export function dayStart(ms: number, tz: number): number {
  return Math.floor((ms + tz) / DAY) * DAY - tz;
}

/** 0 = 일요일 … 6 = 토요일 (화면 시간대) — Rust 와 같은 셈 */
export function weekdayOf(ms: number, tz: number): number {
  return (((Math.floor((ms + tz) / DAY) + 4) % 7) + 7) % 7;
}

/** 지난 n 일 — 오늘 자정까지(오늘은 아직 덜 찼다) */
export function lastDays(now: number, tz: number, n: number): StatsRange {
  const end = dayStart(now, tz);
  return { stime: end - n * DAY, etime: end };
}

/** 지난달 1일 ~ 이번 달 1일 */
export function lastMonth(now: number, tz: number): StatsRange {
  const d = new Date(now + tz);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return { stime: Date.UTC(y, m - 1, 1) - tz, etime: Date.UTC(y, m, 1) - tz };
}

/** 이번 달 1일 ~ 오늘 자정 (1일이면 빈 구간) */
export function thisMonth(now: number, tz: number): StatsRange {
  const d = new Date(now + tz);
  return { stime: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - tz, etime: dayStart(now, tz) };
}

/** 시각 거르기 — 같으면 하루 전체 */
export function allDay(from: number, to: number): boolean {
  return from === to || (from === 0 && to === 24);
}

/** 기간에서 실제로 훑을 창들 — Rust `period_ranges` 와 같다 (폼에서 «들어가는 시간» 을 미리 보인다) */
export function periodWindows(r: StatsRange, tz: number, weekdays: readonly number[], from: number, to: number): StatsRange[] {
  if (!(r.etime > r.stime)) return [];
  const [f, e] = allDay(from, to) ? [0, 24] : [from, to];
  const out: StatsRange[] = [];
  for (let day = dayStart(r.stime, tz); day < r.etime; day += DAY) {
    if (weekdays.length > 0 && !weekdays.includes(weekdayOf(day, tz))) continue;
    const w = { stime: Math.max(day + f * HOUR, r.stime), etime: Math.min(day + e * HOUR, r.etime) };
    if (w.etime > w.stime) out.push(w);
  }
  return out;
}

/** `월~금 · 09–18시` 같은 글. 매일·하루 전체면 빈 글 */
export function timeFilterText(weekdays: readonly number[], from: number, to: number, tr: (s: string) => string = x => x): string {
  const parts: string[] = [];
  const set = [...new Set(weekdays)].sort((a, b) => a - b);
  if (set.length > 0 && set.length < 7) {
    const same = (a: readonly number[]) => a.length === set.length && a.every((v, i) => v === set[i]);
    parts.push(same(WEEKDAYS_WORK) ? tr('평일') : same(WEEKDAYS_END) ? tr('주말') : set.map(d => weekdayName(d, tr)).join('·'));
  }
  if (!allDay(from, to)) parts.push(`${String(from).padStart(2, '0')}–${String(to).padStart(2, '0')}${tr('시')}`);
  return parts.join(' · ');
}

/** 짧은 요일 이름 — 한국어는 `월`, 영어는 `Mon`. 사전 키를 `월요일` 로 두는 것은 `일`(날 수)과 겹치지 않게 */
export function weekdayName(d: number, tr: (s: string) => string = x => x): string {
  return tr(['일요일', '월요일', '화요일', '수요일', '목요일', '금요일', '토요일'][d] ?? '?').replace(/요일$/, '');
}

/** 결과의 날 순번 → 그날 창 (라벨용). 순번은 남은 날끼리 0부터 */
export function dayWindows(ranges: readonly RangeCoverage[]): StatsRange[] {
  const out: StatsRange[] = [];
  for (const r of ranges) {
    if (r.kind !== 'period') continue;
    out[r.day ?? 0] ??= { stime: r.stime, etime: r.etime };
  }
  return out;
}

/** `12/07 (월)` */
export function dayLabel(ms: number, tz: number, tr: (s: string) => string = x => x): string {
  const d = new Date(ms + tz);
  return `${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')} (${weekdayName(weekdayOf(ms, tz), tr)})`;
}

/** 시간대·요일 패턴 한 칸 — 그 시각(요일)에 든 1시간 칸들을 모은 것 */
export interface PatternCell {
  /** 그 칸이 든 1시간 칸 수 (건수가 0 인 칸은 추이에 안 온다 — 들어간 날 수로 나눈다) */
  count: number;
  errors: number;
  /** 건수 가중 평균 응답시간 */
  avg: number | null;
  /** 시간당 평균 건수 — 들어간 날 수로 나눈 값 */
  perHour: number;
  /** 이 칸에 들어간 시간(시간 단위). 0 이면 거르기로 빠진 칸 */
  hours: number;
}

/**
 * 0~23시 패턴 — 1시간 추이를 시각별로 모은다. `windows` 는 실제로 훑은 창들(그 시각이 며칠 들어갔나를 센다).
 * 건수가 0 이었던 칸은 추이에 오지 않으니 «건수 ÷ 들어간 날 수» 로 시간당 평균을 낸다
 */
export function hourPattern(series: readonly SeriesPoint[], windows: readonly StatsRange[], tz: number): PatternCell[] {
  const cells = Array.from({ length: 24 }, () => ({ count: 0, errors: 0, sum: 0, hours: 0 }));
  for (const w of windows) {
    // 창이 덮은 시각마다 «한 시간 들어감» — 창은 정시 경계다(시작·끝 자투리는 비율로)
    for (let t = w.stime; t < w.etime; ) {
      const next = Math.min(w.etime, dayStart(t, tz) + (Math.floor((t - dayStart(t, tz)) / HOUR) + 1) * HOUR);
      cells[localHour(t, tz)].hours += (next - t) / HOUR;
      t = next;
    }
  }
  for (const p of series) {
    const c = cells[localHour(p.t, tz)];
    c.count += p.count;
    c.errors += p.errors;
    c.sum += p.avg_ms * p.count;
  }
  return cells.map(toCell);
}

function toCell(c: { count: number; errors: number; sum: number; hours: number }): PatternCell {
  return { count: c.count, errors: c.errors, avg: c.count > 0 ? c.sum / c.count : null, perHour: c.hours > 0 ? c.count / c.hours : 0, hours: c.hours };
}

/** 요일 패턴 (0 = 일요일) — `hourPattern` 과 같은 셈을 요일로 */
export function weekdayPattern(series: readonly SeriesPoint[], windows: readonly StatsRange[], tz: number): PatternCell[] {
  const cells = Array.from({ length: 7 }, () => ({ count: 0, errors: 0, sum: 0, hours: 0 }));
  for (const w of windows) cells[weekdayOf(w.stime, tz)].hours += (w.etime - w.stime) / HOUR;
  for (const p of series) {
    const c = cells[weekdayOf(p.t, tz)];
    c.count += p.count;
    c.errors += p.errors;
    c.sum += p.avg_ms * p.count;
  }
  return cells.map(toCell);
}

function localHour(ms: number, tz: number): number {
  return Math.floor((((ms + tz) % DAY) + DAY) % DAY / HOUR);
}

// ─── 표 ──────────────────────────────────────────────────────

export type PeriodCol = 'service' | 'share' | 'count' | 'tps' | 'peak' | 'avg' | 'p50' | 'p90' | 'p99' | 'max' | 'err' | 'errors';
export const PERIOD_COLS: PeriodCol[] = ['service', 'share', 'count', 'tps', 'peak', 'avg', 'p50', 'p90', 'p99', 'max', 'err', 'errors'];

export interface PeriodSort {
  col: PeriodCol;
  dir: 'asc' | 'desc';
}

/** 기본은 «시간 비중» — 건수 × 평균, 서버 시간을 가장 많이 먹은 서비스부터 */
export const DEFAULT_PERIOD_SORT: PeriodSort = { col: 'share', dir: 'desc' };

/** 서비스가 먹은 시간 합(ms) — 건수 × 평균 */
export function busyMs(s: StatsSummary | null): number {
  return s ? s.count * s.avg_ms : 0;
}

export function periodValue(row: ServiceStats, col: Exclude<PeriodCol, 'service'>, totalBusy: number): number {
  const s = row.current;
  if (!s) return 0;
  switch (col) {
    case 'share':
      return totalBusy > 0 ? busyMs(s) / totalBusy : 0;
    case 'count':
      return s.count;
    case 'tps':
      return s.tps;
    case 'peak':
      return s.peak_tps ?? 0;
    case 'avg':
      return s.avg_ms;
    case 'p50':
      return s.p50_ms;
    case 'p90':
      return s.p90_ms;
    case 'p99':
      return s.p99_ms;
    case 'max':
      return s.max_ms;
    case 'err':
      return s.error_rate;
    case 'errors':
      return s.errors;
  }
}

export function sortPeriod(rows: readonly ServiceStats[], sort: PeriodSort, totalBusy: number): ServiceStats[] {
  const k = sort.dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const d =
      sort.col === 'service'
        ? a.service.localeCompare(b.service)
        : periodValue(a, sort.col, totalBusy) - periodValue(b, sort.col, totalBusy);
    return d !== 0 ? d * k : a.service.localeCompare(b.service);
  });
}

/** 같은 열이면 방향을, 다른 열이면 그 열로(서비스는 오름, 나머지는 내림부터) */
export function nextPeriodSort(prev: PeriodSort, col: PeriodCol): PeriodSort {
  if (prev.col === col) return { col, dir: prev.dir === 'asc' ? 'desc' : 'asc' };
  return { col, dir: col === 'service' ? 'asc' : 'desc' };
}

/** 모든 서비스를 합친 값 — 건수·에러 합, 평균은 건수 가중. 백분위는 합칠 수 없어 내지 않는다 */
export function periodTotals(rows: readonly ServiceStats[], secs: number): { count: number; errors: number; avg: number; tps: number; busy: number } {
  let count = 0;
  let errors = 0;
  let busy = 0;
  for (const r of rows) {
    if (!r.current) continue;
    count += r.current.count;
    errors += r.current.errors;
    busy += busyMs(r.current);
  }
  return { count, errors, avg: count > 0 ? busy / count : 0, tps: secs > 0 ? count / secs : 0, busy };
}

/** 실제로 받은 시간(초) — 못 받은 조각을 뺀다 (Rust `covered_secs` 와 같은 셈) */
export function coveredSecs(ranges: readonly RangeCoverage[]): number {
  let total = 0;
  for (const c of ranges) {
    if (c.kind !== 'period') continue;
    const miss = c.missing
      .map(([s, e]) => [Math.max(s, c.stime), Math.min(e, c.etime)] as const)
      .filter(([s, e]) => e > s)
      .sort((a, b) => a[0] - b[0]);
    let gone = 0;
    let end = -Infinity;
    for (const [s0, e] of miss) {
      const s = Math.max(s0, end);
      if (e > s) {
        gone += e - s;
        end = e;
      }
    }
    total += Math.max(0, c.etime - c.stime - gone) / 1000;
  }
  return total;
}

/** 날마다 모든 서비스를 합친 것 — 건수·에러·평균(건수 가중)·TPS. 백분위는 합칠 수 없다 */
export function dailyTotals(rows: readonly ServiceStats[]): DaySummary[] {
  const n = Math.max(0, ...rows.map(r => r.days?.length ?? 0));
  return Array.from({ length: n }, (_, i) => {
    let count = 0;
    let errors = 0;
    let sum = 0;
    let tps = 0;
    for (const r of rows) {
      const d = r.days?.[i];
      if (!d) continue;
      count += d.count;
      errors += d.errors;
      sum += d.avg_ms * d.count;
      tps += d.tps;
    }
    return { count, errors, error_rate: count > 0 ? errors / count : 0, tps, avg_ms: count > 0 ? sum / count : 0, p50_ms: 0, p90_ms: 0, p99_ms: 0, max_ms: 0 };
  });
}

// ─── CSV ─────────────────────────────────────────────────────

type Cell = string | number | null;
const r1 = (v: number) => Math.round(v * 10) / 10;
const r3 = (v: number) => Math.round(v * 1000) / 1000;

const HEAD = ['서비스', '시간 비중(%)', '건수', '평균 TPS', '피크 1시간 TPS', '평균(ms)', 'p50(ms)', 'p90(ms)', 'p99(ms)', '최대(ms)', '에러율(%)', '에러', 'SQL(ms)', 'API(ms)'];

/** 서비스 한 줄 — 넘겨준 줄 순서 그대로 (화면 그대로 CSV 면 표의 정렬·거르기를 따른다) */
export function periodCsv(rows: readonly ServiceStats[], totalBusy: number): string {
  const lines = [HEAD.map(csvCell).join(',')];
  for (const r of rows) {
    const s = r.current;
    if (!s) continue;
    const cells: Cell[] = [
      r.service,
      totalBusy > 0 ? r3((busyMs(s) / totalBusy) * 100) : null,
      s.count,
      r3(s.tps),
      r3(s.peak_tps ?? 0),
      r1(s.avg_ms),
      s.p50_ms,
      s.p90_ms,
      s.p99_ms,
      s.max_ms,
      r3(s.error_rate * 100),
      s.errors,
      r1(s.sql_ms_avg),
      r1(s.api_ms_avg),
    ];
    lines.push(cells.map(csvCell).join(','));
  }
  return lines.join('\r\n');
}

/** 서비스 하나의 일별 — 날짜 한 줄 */
export function periodDaysCsv(days: readonly DaySummary[], windows: readonly StatsRange[], tz: number): string {
  const head = ['날짜', '건수', 'TPS', '평균(ms)', 'p50(ms)', 'p90(ms)', 'p99(ms)', '최대(ms)', '에러율(%)', '에러'];
  const lines = [head.map(csvCell).join(',')];
  days.forEach((d, i) => {
    const w = windows[i];
    const date = w ? new Date(w.stime + tz).toISOString().slice(0, 10) : `#${i + 1}`;
    lines.push([date, d.count, r3(d.tps), r1(d.avg_ms), d.p50_ms, d.p90_ms, d.p99_ms, d.max_ms, r3(d.error_rate * 100), d.errors].map(csvCell).join(','));
  });
  return lines.join('\r\n');
}

/** 요청이 기간 통계인가 */
export function isPeriod(r: Pick<StatsRequest, 'mode'> | null | undefined): boolean {
  return r?.mode === 'period';
}

/** 응답시간 분포 — 결과에 든 1% 폭 칸 그대로(칸의 위쪽 끝 ms)와 누적 % */
export function periodDistCsv(dist: readonly [number, number][]): string {
  const total = dist.reduce((n, [, c]) => n + c, 0);
  const lines = [['응답시간(ms 이하)', '건수', '누적(%)'].map(csvCell).join(',')];
  let acc = 0;
  for (const [ms, c] of [...dist].sort((a, b) => a[0] - b[0])) {
    acc += c;
    lines.push([ms, c, total > 0 ? r1((acc / total) * 100) : null].map(csvCell).join(','));
  }
  return lines.join('\r\n');
}

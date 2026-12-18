import { describe, expect, it } from 'vitest';
import type { RangeCoverage, ServiceStats, StatsSummary } from './statsApi';
import {
  coveredSecs,
  dailyTotals,
  DAY,
  dayWindows,
  DEFAULT_PERIOD_SORT,
  HOUR,
  hourPattern,
  lastDays,
  lastMonth,
  nextPeriodSort,
  periodCsv,
  periodTotals,
  periodWindows,
  sortPeriod,
  thisMonth,
  timeFilterText,
  weekdayName,
  weekdayOf,
  weekdayPattern,
} from './periodModel';

const KST = 9 * HOUR;
/** 2026-12-07(월) 00:00 KST */
const MON = Date.UTC(2026, 11, 7) - KST;

function summary(over: Partial<StatsSummary>): StatsSummary {
  return {
    count: 0, errors: 0, error_rate: 0, tps: 0, avg_ms: 0, p50_ms: 0, p90_ms: 0, p95_ms: 0, p99_ms: 0, max_ms: 0,
    sql_count_avg: 0, sql_ms_avg: 0, api_count_avg: 0, api_ms_avg: 0, cpu_ms_avg: 0, series: [], dist: [], slowest: [], errored: [],
    ...over,
  };
}

function row(service: string, over: Partial<StatsSummary>, days: ServiceStats['days'] = []): ServiceStats {
  return { service, current: summary(over), baseline: null, days };
}

describe('기간 통계 — 기간과 창', () => {
  it('요일은 화면 시간대로 센다 (Rust 와 같은 셈)', () => {
    expect(weekdayOf(MON, KST)).toBe(1);
    expect(weekdayOf(MON - 1, KST)).toBe(0);
    expect(weekdayName(1)).toBe('월');
    expect(weekdayName(0, k => ({ 일요일: 'Sun' })[k] ?? k)).toBe('Sun');
  });

  it('빠른 기간 — 지난 n 일은 오늘 자정까지, 지난달은 1일부터 1일까지', () => {
    const now = MON + 3 * DAY + 10 * HOUR; // 목 10시
    expect(lastDays(now, KST, 7)).toEqual({ stime: MON + 3 * DAY - 7 * DAY, etime: MON + 3 * DAY });
    expect(lastMonth(now, KST)).toEqual({ stime: Date.UTC(2026, 10, 1) - KST, etime: Date.UTC(2026, 11, 1) - KST });
    expect(thisMonth(now, KST)).toEqual({ stime: Date.UTC(2026, 11, 1) - KST, etime: MON + 3 * DAY });
    // 1월이면 지난해 12월
    expect(lastMonth(Date.UTC(2027, 0, 15) - KST, KST)).toEqual({ stime: Date.UTC(2026, 11, 1) - KST, etime: Date.UTC(2027, 0, 1) - KST });
  });

  it('창은 날마다 고른 요일·시각만 — 기간 끝에서 자른다', () => {
    const r = { stime: MON + 12 * HOUR, etime: MON + 7 * DAY + 12 * HOUR };
    const w = periodWindows(r, KST, [1, 2, 3, 4, 5], 9, 18);
    expect(w).toHaveLength(6);
    expect(w[0]).toEqual({ stime: MON + 12 * HOUR, etime: MON + 18 * HOUR });
    expect(w[5]).toEqual({ stime: MON + 7 * DAY + 9 * HOUR, etime: MON + 7 * DAY + 12 * HOUR });
    expect(periodWindows({ stime: MON, etime: MON + 2 * DAY }, KST, [], 0, 24)).toHaveLength(2);
    expect(periodWindows({ stime: MON, etime: MON + 2 * DAY }, KST, [], 5, 5), '같으면 하루 전체').toEqual(
      periodWindows({ stime: MON, etime: MON + 2 * DAY }, KST, [], 0, 24),
    );
    expect(periodWindows({ stime: MON, etime: MON + 5 * DAY }, KST, [0, 6], 0, 24)).toEqual([]);
  });

  it('거르기 글 — 평일·주말은 이름으로, 매일·하루 전체는 빈 글', () => {
    expect(timeFilterText([1, 2, 3, 4, 5], 9, 18)).toBe('평일 · 09–18시');
    expect(timeFilterText([6, 0], 0, 24)).toBe('주말');
    expect(timeFilterText([1, 3], 0, 0)).toBe('월·수');
    expect(timeFilterText([], 0, 24)).toBe('');
    expect(timeFilterText([0, 1, 2, 3, 4, 5, 6], 0, 0)).toBe('');
  });
});

describe('기간 통계 — 결과', () => {
  const cov = (day: number, stime: number, etime: number, missing: [number, number][] = []): RangeCoverage => ({
    kind: 'period', day, stime, etime, servers: [], slices: 1, slices_done: 1, missing, scanned: 0,
  });

  it('날 순번 → 그날 창, 받은 시간은 못 받은 조각을 뺀다', () => {
    const ranges = [cov(0, MON, MON + HOUR), cov(1, MON + DAY, MON + DAY + HOUR, [[MON + DAY, MON + DAY + 600_000]])];
    expect(dayWindows(ranges)).toEqual([{ stime: MON, etime: MON + HOUR }, { stime: MON + DAY, etime: MON + DAY + HOUR }]);
    expect(coveredSecs(ranges)).toBe(3600 + 3000);
  });

  it('시간대별 패턴은 들어간 날 수로 나누고, 거른 시각은 0시간이다', () => {
    const wins = [
      { stime: MON + 9 * HOUR, etime: MON + 11 * HOUR },
      { stime: MON + DAY + 9 * HOUR, etime: MON + DAY + 11 * HOUR },
    ];
    const series = [
      { t: MON + 9 * HOUR, count: 10, errors: 1, avg_ms: 100, max_ms: 0 },
      { t: MON + DAY + 9 * HOUR, count: 30, errors: 0, avg_ms: 200, max_ms: 0 },
      { t: MON + DAY + 10 * HOUR, count: 4, errors: 0, avg_ms: 50, max_ms: 0 },
    ];
    const h = hourPattern(series, wins, KST);
    expect(h[9]).toMatchObject({ count: 40, errors: 1, perHour: 20, hours: 2 });
    expect(h[9].avg).toBeCloseTo((10 * 100 + 30 * 200) / 40);
    expect(h[10]).toMatchObject({ count: 4, perHour: 2, hours: 2 });
    expect(h[8]).toMatchObject({ hours: 0, perHour: 0, avg: null });
    const w = weekdayPattern(series, wins, KST);
    expect(w[1]).toMatchObject({ count: 10, perHour: 5, hours: 2 });
    expect(w[2]).toMatchObject({ count: 34, perHour: 17, hours: 2 });
    expect(w[0].hours).toBe(0);
  });

  it('표는 기본으로 시간 비중(건수 × 평균) 순, 합계 평균은 건수 가중', () => {
    const rows = [row('/a', { count: 1000, avg_ms: 10 }), row('/b', { count: 10, avg_ms: 5000, errors: 2 }), row('/c', { count: 100, avg_ms: 50 })];
    const tot = periodTotals(rows, 100);
    expect(tot).toMatchObject({ count: 1110, errors: 2, busy: 10_000 + 50_000 + 5_000 });
    expect(tot.avg).toBeCloseTo(65_000 / 1110);
    expect(tot.tps).toBeCloseTo(11.1);
    expect(sortPeriod(rows, DEFAULT_PERIOD_SORT, tot.busy).map(r => r.service)).toEqual(['/b', '/a', '/c']);
    expect(sortPeriod(rows, { col: 'count', dir: 'desc' }, tot.busy).map(r => r.service)).toEqual(['/a', '/c', '/b']);
    expect(nextPeriodSort(DEFAULT_PERIOD_SORT, 'share')).toEqual({ col: 'share', dir: 'asc' });
    expect(nextPeriodSort(DEFAULT_PERIOD_SORT, 'service')).toEqual({ col: 'service', dir: 'asc' });
  });

  it('일별 합계는 날마다 더한다 (평균은 건수 가중)', () => {
    const d = (count: number, avg: number, tps: number) => ({ count, errors: 0, error_rate: 0, tps, avg_ms: avg, p50_ms: 0, p90_ms: 0, p99_ms: 0, max_ms: 0 });
    const out = dailyTotals([row('/a', {}, [d(10, 100, 1), d(0, 0, 0)]), row('/b', {}, [d(30, 200, 3)])]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ count: 40, tps: 4, avg_ms: 175 });
    expect(out[1].count).toBe(0);
  });

  it('요약 CSV — 서비스 한 줄, 시간 비중은 %', () => {
    const csv = periodCsv([row('/a', { count: 3, avg_ms: 10, tps: 0.5, peak_tps: 2, errors: 1, error_rate: 1 / 3 })], 60);
    const [head, line] = csv.split('\r\n');
    expect(head.startsWith('서비스,시간 비중(%),건수,평균 TPS,피크 1시간 TPS')).toBe(true);
    expect(line).toBe('/a,50,3,0.5,2,10,0,0,0,0,33.333,1,0,0');
  });
});

describe('기간 통계 — HTML 보고서', () => {
  it('조건·합계·일별·서비스 표를 한 장에, 이름은 이스케이프한다', async () => {
    const { periodReport } = await import('./periodReport');
    const d = (count: number) => ({ count, errors: 0, error_rate: 0, tps: 1, avg_ms: 10, p50_ms: 0, p90_ms: 0, p99_ms: 0, max_ms: 0 });
    const html = periodReport(
      {
        id: '1', status: 'done', message: null, collectors: ['A'], started_at: 0, finished_at: 0,
        raw_path: null, raw_rows: 0, raw_error: null, raw_files: 0, folded: 0,
        request: {
          title: '한 주', groups: ['shop'], servers: [], task_patterns: [], current: { stime: MON, etime: MON + 2 * DAY }, baselines: [],
          services: [], service_include: [], service_exclude: [], ip_include: [], ip_exclude: [], tz_offset_ms: KST, raw: false,
          mode: 'period', weekdays: [1, 2, 3, 4, 5], hour_from: 9, hour_to: 18,
        },
        ranges: [0, 1].map(i => ({ kind: 'period' as const, day: i, stime: MON + i * DAY + 9 * HOUR, etime: MON + i * DAY + 18 * HOUR, servers: ['/h/a'], slices: 1, slices_done: 1, missing: [], scanned: 1 })),
        services: [row('/a<b>', { count: 10, avg_ms: 5 }, [d(4), d(6)])],
      },
      x => x,
    );
    expect(html).toContain('평일 · 09–18시');
    expect(html).toContain('2일 · 18시간');
    expect(html).toContain('&lt;b&gt;');
    expect(html).toContain('일별 합계');
    expect(html).not.toContain('<b>/a');
  });
});

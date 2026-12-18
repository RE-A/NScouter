// 기간 통계 — 서비스 하나 펼쳐 보기: 일별 추이·시간대별 패턴·응답시간 분포·일별 표·느린/에러 트랜잭션
//
// 결과(Rust)에는 1시간 추이와 날마다의 요약이 있다. 시간대별·요일별 패턴은 1시간 추이를 화면 시각으로 모아 만든다.

import { memo, useEffect, useMemo, useState } from 'react';
import { t } from '../../i18n';
import { Button } from '../../components/Button';
import { CANVAS } from '../../styles/tokens';
import { saveCsvExport } from '../xlog/api/scouterApi';
import { toFileStamp } from '../xlog/utils/xlogDate';
import type { DaySummary, Sample, ServiceStats, StatsRange } from './statsApi';
import { statsService } from './statsApi';
import { Chart, type Plot } from './StatsCharts';
import { cdf } from './statsSeries';
import { termHelp } from './statsGlossary';
import { dayLabel, hourPattern, periodDaysCsv, periodDistCsv, weekdayName, weekdayPattern } from './periodModel';

interface PeriodDetailProps {
  jobId: string;
  service: string;
  /** 날 순번 → 그날 창 */
  dayWindows: StatsRange[];
  /** 실제로 훑은 창 전부 — 시간대·요일 패턴의 «들어간 시간» */
  windows: StatsRange[];
  tz: number;
  onOpenTxid: (txid: string, date: string) => void;
  onSaved: (path: string) => void;
  onError: (msg: string) => void;
}

const int = (v: number) => Math.round(v).toLocaleString();

export const PeriodDetail = memo(function PeriodDetail({ jobId, service, dayWindows, windows, tz, onOpenTxid, onSaved, onError }: PeriodDetailProps) {
  const [data, setData] = useState<ServiceStats | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    statsService(jobId, service)
      .then(d => alive && setData(d))
      .catch(e => alive && setError(String(e)));
    return () => {
      alive = false;
    };
  }, [jobId, service]);

  const s = data?.current ?? null;
  const days = useMemo(() => data?.days ?? [], [data]);

  const plots = useMemo(() => {
    if (!s) return null;
    const first = dayWindows[0];
    const last = dayWindows[dayWindows.length - 1];
    const xl = first ? dayLabel(first.stime, tz, t) : '';
    const xr = last ? dayLabel(last.stime, tz, t) : '';
    const n = days.length;
    const x = (i: number) => (n <= 1 ? 0.5 : i / (n - 1));
    const has = (d: DaySummary) => d.count > 0;
    const dayCount: Plot = {
      lines: [{ pts: days.map((d, i) => [x(i), d.count]), color: CANVAS.accent, dots: true }],
      yMax: Math.max(1, ...days.map(d => d.count)) * 1.1,
      yFmt: int,
      xLeft: xl,
      xRight: xr,
    };
    const dayMs: Plot = {
      lines: [
        { pts: days.map((d, i) => [x(i), has(d) ? d.p90_ms : null]), color: CANVAS.textMuted, dash: true, dots: true },
        { pts: days.map((d, i) => [x(i), has(d) ? d.avg_ms : null]), color: CANVAS.accent, dots: true },
      ],
      yMax: Math.max(1, ...days.filter(has).map(d => Math.max(d.p90_ms, d.avg_ms))) * 1.1,
      yFmt: int,
      xLeft: xl,
      xRight: xr,
    };
    const hours = hourPattern(s.series, windows, tz);
    const hx = (i: number) => i / 23;
    const hourCount: Plot = {
      // 거르기로 빠진 시각은 끊는다 — 0 으로 그리면 «그 시각엔 호출이 없다» 로 읽힌다
      lines: [{ pts: hours.map((h, i) => [hx(i), h.hours > 0 ? h.perHour : null]), color: CANVAS.accent, dots: true }],
      yMax: Math.max(1, ...hours.map(h => h.perHour)) * 1.1,
      yFmt: int,
      xLeft: '00',
      xRight: '23',
    };
    const hourMs: Plot = {
      lines: [{ pts: hours.map((h, i) => [hx(i), h.avg]), color: CANVAS.accent, dots: true }],
      yMax: Math.max(1, ...hours.map(h => h.avg ?? 0)) * 1.1,
      yFmt: int,
      xLeft: '00',
      xRight: '23',
    };
    const cc = cdf(s.dist);
    const top = Math.max(2, ...cc.map(p => p[0]));
    const lx = (ms: number) => Math.log(Math.max(1, ms)) / Math.log(top);
    const dist: Plot = {
      lines: [{ pts: cc.map(([ms, f]) => [lx(ms), f * 100]), color: CANVAS.accent, dots: true }],
      yMax: 100,
      yFmt: v => `${Math.round(v)}%`,
      xLeft: '1ms',
      xRight: `${int(top)}ms`,
    };
    return { dayCount, dayMs, hourCount, hourMs, dist };
  }, [s, days, dayWindows, windows, tz]);

  const weekdays = useMemo(() => (s ? weekdayPattern(s.series, windows, tz) : []), [s, windows, tz]);
  const usedWeekdays = weekdays.map((w, i) => [i, w] as const).filter(([, w]) => w.hours > 0);

  const exportDays = () => {
    saveCsvExport({ name: `stats-days-${service}`, stamp: toFileStamp(Date.now()), csv: periodDaysCsv(days, dayWindows, tz) })
      .then(onSaved)
      .catch(e => onError(String(e)));
  };
  const exportDist = () => {
    if (!s) return;
    saveCsvExport({ name: `stats-dist-${service}`, stamp: toFileStamp(Date.now()), csv: periodDistCsv(s.dist) })
      .then(onSaved)
      .catch(e => onError(String(e)));
  };

  if (error) return <p className="text-small text-danger">{error}</p>;
  if (!data) return <p className="text-small text-fg-dim">{t('불러오는 중…')}</p>;
  if (!s || !plots) return <p className="text-small text-fg-dim">{t('보일 서비스가 없습니다')}</p>;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" onClick={exportDays} title={t('날짜 한 줄에 건수·TPS·평균·백분위·에러율')}>
          {t('일별 CSV')}
        </Button>
        <Button size="sm" onClick={exportDist} title={t('응답시간 칸마다 건수와 누적 % — 결과에 든 분포 그대로')}>
          {t('분포 CSV')}
        </Button>
      </div>
      <div className="flex flex-wrap gap-3">
        <Chart title={t('일별 건수')} plot={plots.dayCount} help={termHelp('count')} />
        <Chart title={t('일별 응답시간(ms) — 실선 평균 · 점선 p90')} plot={plots.dayMs} help={termHelp('p90')} />
      </div>
      <div className="flex flex-wrap gap-3">
        <Chart
          title={t('시간대별 시간당 건수')}
          plot={plots.hourCount}
          help={t('그 시각(0~23시)에 든 건수를 들어간 날 수로 나눈 값입니다. 피크 시간이 언제인지 봅니다.')}
        />
        <Chart title={t('시간대별 평균 응답시간(ms)')} plot={plots.hourMs} help={termHelp('avg')} />
        <Chart
          title={t('응답시간 누적 분포')}
          plot={plots.dist}
          help={t('가로는 응답시간(로그 눈금), 세로는 그 시간 안에 끝난 비율입니다. 50% 선이 중앙값, 90% 선이 p90 입니다.')}
        />
      </div>
      {days.length > 0 && <DaysTable days={days} dayWindows={dayWindows} tz={tz} />}
      <div className="flex flex-wrap items-start gap-x-10 gap-y-3">
        <table className="st-card tnum w-[20rem] border-separate border-spacing-x-3 border-spacing-y-0 p-2 text-body">
          <tbody>
            {(
              [
                [t('평균 TPS'), s.tps.toFixed(2), termHelp('tps')],
                [t('피크 1시간 TPS'), (s.peak_tps ?? 0).toFixed(2), t('가장 붐빈 1시간 칸의 TPS')],
                [t('최대(ms)'), int(s.max_ms), termHelp('max')],
                [t('SQL 시간(ms, 건당)'), int(s.sql_ms_avg), termHelp('sql')],
                [t('API 시간(ms, 건당)'), int(s.api_ms_avg), termHelp('api')],
                [t('CPU(ms, 건당)'), int(s.cpu_ms_avg), termHelp('cpu')],
              ] as const
            ).map(([label, v, help]) => (
              <tr key={label}>
                <td className="py-1 text-small text-fg-dim" title={help}>
                  <span className="st-help">{label}</span>
                </td>
                <td className="text-right text-fg">{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {usedWeekdays.length > 1 && (
          <table className="st-card tnum w-auto border-collapse p-2 text-small">
            <thead className="text-micro text-fg-dim">
              <tr>
                <th className="px-2 py-1 text-left font-normal">{t('요일')}</th>
                <th className="px-2 py-1 text-right font-normal">{t('시간당 건수')}</th>
                <th className="px-2 py-1 text-right font-normal">{t('평균(ms)')}</th>
                <th className="px-2 py-1 text-right font-normal">{t('에러율')}</th>
              </tr>
            </thead>
            <tbody>
              {usedWeekdays.map(([d, w]) => (
                <tr key={d} className="border-t border-line/60">
                  <td className="px-2 py-1 text-fg-dim">{weekdayName(d, t)}</td>
                  <td className="px-2 py-1 text-right text-fg">{int(w.perHour)}</td>
                  <td className="px-2 py-1 text-right text-fg-muted">{w.avg === null ? '–' : int(w.avg)}</td>
                  <td className="px-2 py-1 text-right text-fg-muted">{w.count > 0 ? `${((w.errors / w.count) * 100).toFixed(2)}%` : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {s.slowest.length + s.errored.length > 0 && (
          <div className="flex w-72 flex-col gap-3">
            <Samples title={t('가장 느린 것')} list={s.slowest} onOpen={onOpenTxid} tz={tz} />
            <Samples title={t('최근 에러')} list={s.errored} onOpen={onOpenTxid} tz={tz} />
            <p className="text-micro text-fg-faint">{t('누르면 XLog 탭에서 프로파일을 엽니다')}</p>
          </div>
        )}
      </div>
    </div>
  );
});

type DayCol = { label: string; get: (d: DaySummary) => number; fmt: (v: number) => string; worse: boolean; help: string };

function dayCols(): DayCol[] {
  return [
    { label: t('건수'), get: d => d.count, fmt: int, worse: false, help: termHelp('count') },
    { label: 'TPS', get: d => d.tps, fmt: v => v.toFixed(2), worse: false, help: termHelp('tps') },
    { label: t('평균(ms)'), get: d => d.avg_ms, fmt: int, worse: true, help: termHelp('avg') },
    { label: 'p50(ms)', get: d => d.p50_ms, fmt: int, worse: true, help: termHelp('p50') },
    { label: 'p90(ms)', get: d => d.p90_ms, fmt: int, worse: true, help: termHelp('p90') },
    { label: 'p99(ms)', get: d => d.p99_ms, fmt: int, worse: true, help: termHelp('p99') },
    { label: t('최대(ms)'), get: d => d.max_ms, fmt: int, worse: true, help: termHelp('max') },
    { label: t('에러율'), get: d => d.error_rate, fmt: v => `${(v * 100).toFixed(2)}%`, worse: true, help: termHelp('err') },
  ];
}

/** 일별 — 날마다의 값. 응답시간·에러율이 가장 나빴던 날은 진하게 */
function DaysTable({ days, dayWindows, tz }: { days: DaySummary[]; dayWindows: StatsRange[]; tz: number }) {
  const cols = dayCols();
  const live = days.filter(d => d.count > 0);
  const worst = cols.map(c => (c.worse && live.length > 1 ? Math.max(...live.map(c.get)) : null));
  return (
    <div className="st-card w-fit max-w-full overflow-auto p-2">
      <div className="mb-1.5 px-1 text-small text-fg-muted">
        {t('일별')}
        <span className="ml-2 text-micro text-fg-faint">{t('응답시간·에러율이 가장 나빴던 날은 진하게')}</span>
      </div>
      <table className="tnum w-auto border-collapse text-small">
        <thead className="text-micro text-fg-dim">
          <tr>
            <th className="px-2 py-1 text-left font-normal" />
            {cols.map(c => (
              <th key={c.label} className="px-2 py-1 text-right font-normal" title={c.help}>
                <span className="st-help-soft">{c.label}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map((d, i) => (
            <tr key={i} className="border-b border-line/60">
              <td className="whitespace-nowrap px-2 py-1 text-fg-dim">{dayWindows[i] ? dayLabel(dayWindows[i].stime, tz, t) : `#${i + 1}`}</td>
              {cols.map((c, ci) => {
                const v = c.get(d);
                const bad = d.count > 0 && worst[ci] !== null && v === worst[ci];
                return (
                  <td key={c.label} className={`px-2 py-1 text-right ${d.count === 0 && ci > 0 ? 'text-fg-faint' : bad ? 'font-semibold text-warn' : 'text-fg-muted'}`}>
                    {d.count === 0 && ci > 0 ? '–' : c.fmt(v)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Samples({ title, list, onOpen, tz }: { title: string; list: Sample[]; onOpen: (txid: string, date: string) => void; tz: number }) {
  if (list.length === 0) return null;
  return (
    <div>
      <div className="mb-1 text-small text-fg-dim">{title}</div>
      {list.map(s => (
        <button
          key={s.txid}
          type="button"
          onClick={() => onOpen(s.txid, s.date)}
          className="btn-ghost flex w-full justify-between px-1.5 py-0.5 text-small"
        >
          <span className="tnum text-fg-muted">
            {dayLabel(s.end_time, tz, t).slice(0, 5)} {new Date(s.end_time).toLocaleTimeString()}
          </span>
          <span className={`tnum ${s.error ? 'text-danger' : 'text-fg'}`}>{s.elapsed.toLocaleString()} ms</span>
        </button>
      ))}
    </div>
  );
}

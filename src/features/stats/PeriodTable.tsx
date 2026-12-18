// 기간 통계 표 — 서비스 한 줄에 건수·TPS·응답시간 백분위·에러율 (견주는 칸 없이)
//
// 기본 정렬은 «시간 비중»(건수 × 평균) — 서버 시간을 가장 많이 먹은 서비스가 위로 온다. 수백 줄이라 DOM 표로 충분하다.

import { Fragment, memo, useMemo, useState, type ReactNode } from 'react';
import { t } from '../../i18n';
import { Button } from '../../components/Button';
import type { ServiceStats } from './statsApi';
import { ServiceName } from './StatsTable';
import { termHelp } from './statsGlossary';
import { DEFAULT_PERIOD_SORT, nextPeriodSort, PERIOD_COLS, periodTotals, periodValue, sortPeriod, type PeriodCol, type PeriodSort } from './periodModel';

interface PeriodTableProps {
  rows: ServiceStats[];
  /** 실제로 받은 시간(초) — 전체 TPS */
  secs: number;
  selected: string | null;
  onSelect: (service: string | null) => void;
  detail: (service: string) => ReactNode;
  /** 지금 보이는 줄(거르기·정렬 그대로)을 내보낸다 */
  onExportView: (rows: ServiceStats[], totalBusy: number) => void;
}

// 머리글(이름 + ⓘ + 정렬 표시)이 잘리지 않는 너비. 서비스 칸은 남는 폭을 다 가져간다(최소 이만큼)
const WIDTH: Record<PeriodCol, number> = {
  service: 280,
  share: 112,
  count: 100,
  tps: 108,
  peak: 108,
  avg: 104,
  p50: 104,
  p90: 104,
  p99: 104,
  max: 104,
  err: 92,
  errors: 112,
};

const int = (v: number) => Math.round(v).toLocaleString();

function fmt(col: Exclude<PeriodCol, 'service'>, v: number): string {
  switch (col) {
    case 'share':
      return `${(v * 100).toFixed(1)}%`;
    case 'tps':
    case 'peak':
      return v < 10 ? v.toFixed(2) : v.toFixed(1);
    case 'err':
      return `${(v * 100).toFixed(2)}%`;
    default:
      return int(v);
  }
}

function head(col: PeriodCol): { label: string; help: string } {
  switch (col) {
    case 'service':
      return { label: t('서비스'), help: '' };
    case 'share':
      return { label: t('시간 비중'), help: t('시간 비중 — 이 서비스가 먹은 시간(건수 × 평균)이 전체에서 차지하는 몫. 줄이면 효과가 큰 서비스부터 위로 옵니다') };
    case 'count':
      return { label: t('건수'), help: termHelp('count') };
    case 'tps':
      return { label: t('평균 TPS'), help: termHelp('tps') };
    case 'peak':
      return { label: t('피크 TPS'), help: t('피크 TPS — 가장 붐빈 1시간 칸의 TPS') };
    case 'avg':
      return { label: t('평균(ms)'), help: termHelp('avg') };
    case 'p50':
      return { label: 'p50(ms)', help: termHelp('p50') };
    case 'p90':
      return { label: 'p90(ms)', help: termHelp('p90') };
    case 'p99':
      return { label: 'p99(ms)', help: termHelp('p99') };
    case 'max':
      return { label: t('최대(ms)'), help: termHelp('max') };
    case 'err':
      return { label: t('에러율'), help: termHelp('err') };
    case 'errors':
      return { label: t('에러 건수'), help: t('에러 건수 — 기간 안에 에러로 끝난 건수') };
  }
}

export const PeriodTable = memo(function PeriodTable({ rows, secs, selected, onSelect, detail, onExportView }: PeriodTableProps) {
  const [sort, setSort] = useState<PeriodSort>(DEFAULT_PERIOD_SORT);
  const [query, setQuery] = useState('');
  const totals = useMemo(() => periodTotals(rows, secs), [rows, secs]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortPeriod(
      rows.filter(r => r.current !== null && (q === '' || r.service.toLowerCase().includes(q))),
      sort,
      totals.busy,
    );
  }, [rows, query, sort, totals.busy]);
  const totalWidth = PERIOD_COLS.reduce((n, c) => n + WIDTH[c], 0);

  const kpi = (label: string, value: string, help?: string, tone = 'text-fg') => (
    <div className="st-kpi" title={help}>
      <span className="text-micro text-fg-dim">{label}</span>
      <span className={`tnum text-title font-semibold leading-none ${tone}`}>{value}</span>
    </div>
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
      <div className="flex flex-wrap items-end gap-2">
        {kpi(t('서비스'), rows.length.toLocaleString())}
        {kpi(t('건수'), totals.count.toLocaleString(), termHelp('count'))}
        {kpi(t('평균 TPS'), totals.tps.toFixed(2), t('모든 서비스를 합친 건수 ÷ 실제로 받은 시간'))}
        {kpi(t('평균(ms)'), int(totals.avg), t('모든 서비스를 합친 평균 — 건수로 가중'))}
        {kpi(
          t('에러율'),
          totals.count > 0 ? `${((totals.errors / totals.count) * 100).toFixed(2)}%` : '–',
          `${t('에러 건수')} ${totals.errors.toLocaleString()}`,
          totals.errors > 0 ? 'text-danger' : 'text-fg',
        )}
        <span className="flex-1" />
        <input
          type="text"
          value={query}
          spellCheck={false}
          placeholder={t('서비스 거르기')}
          onChange={e => setQuery(e.target.value)}
          className="search-field w-56 rounded py-0.5 pr-2 text-small"
        />
        <Button size="sm" onClick={() => onExportView(shown, totals.busy)} disabled={shown.length === 0} title={t('지금 표에 보이는 줄 그대로 — 거르기·정렬을 따른다')}>
          {t('화면 그대로 CSV')}
        </Button>
      </div>
      <div className="st-card min-h-0 flex-1 overflow-auto">
        <table className="w-full table-fixed border-collapse" style={{ minWidth: totalWidth }}>
          <colgroup>
            {PERIOD_COLS.map(c => (
              <col key={c} style={c === 'service' ? undefined : { width: WIDTH[c] }} />
            ))}
          </colgroup>
          <thead className="sticky top-0 z-10 bg-overlay text-small text-fg-dim shadow-[0_1px_0_var(--border-strong)]">
            <tr>
              {PERIOD_COLS.map(c => {
                const on = sort.col === c;
                const h = head(c);
                return (
                  <th key={c} className={`px-2 py-1.5 font-normal ${c === 'service' ? 'px-3 text-left' : 'text-right'}`}>
                    <button
                      type="button"
                      onClick={() => setSort(prev => nextPeriodSort(prev, c))}
                      className={`inline-flex max-w-full items-center gap-0.5 truncate hover:text-fg ${on ? 'text-fg' : ''} ${c === 'service' ? '' : 'justify-end'}`}
                      aria-sort={on ? (sort.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                      title={h.help ? `${h.help}\n\n${t('누르면 이 열로 줄 세웁니다 (다시 누르면 반대로)')}` : t('누르면 이 열로 줄 세웁니다 (다시 누르면 반대로)')}
                    >
                      <span className={h.help ? 'st-help' : ''}>{h.label}</span>
                      <span className={`text-micro ${on ? 'text-accent-bright' : 'text-transparent'}`}>{on && sort.dir === 'asc' ? '▲' : '▼'}</span>
                    </button>
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map(r => {
              const on = r.service === selected;
              return (
                <Fragment key={r.service}>
                  <tr
                    onClick={() => onSelect(on ? null : r.service)}
                    aria-expanded={on}
                    className={`cursor-pointer border-t border-line text-body transition-colors ${
                      on ? 'bg-accent/12 shadow-[inset_3px_0_0_var(--accent)]' : 'hover:bg-hover/70'
                    }`}
                  >
                    {PERIOD_COLS.map(c =>
                      c === 'service' ? (
                        <td key={c} className="overflow-hidden px-3 py-1.5">
                          <ServiceName name={r.service} />
                        </td>
                      ) : (
                        <td
                          key={c}
                          className={`tnum truncate px-2 py-1.5 text-right ${
                            c === 'err' && (r.current?.errors ?? 0) > 0 ? 'text-danger' : c === 'share' || c === 'count' ? 'font-medium text-fg' : 'text-fg-muted'
                          }`}
                        >
                          {fmt(c, periodValue(r, c, totals.busy))}
                        </td>
                      ),
                    )}
                  </tr>
                  {on && (
                    <tr className="bg-surface">
                      <td colSpan={PERIOD_COLS.length} className="px-4 py-4 shadow-[inset_3px_0_0_var(--accent)]">
                        {detail(r.service)}
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
          </tbody>
        </table>
        {shown.length === 0 && <p className="p-3 text-small text-fg-dim">{t('보일 서비스가 없습니다')}</p>}
      </div>
    </div>
  );
});

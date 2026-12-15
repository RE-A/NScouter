// 서비스 판 — 위에 **서비스 전체**, 아래에 **Task 한 줄씩** (`serviceModel.ts` 머리말).
//
// 줄을 누르면 그 Task 의 Active 판이 옆에 열린다 — «어느 Task 가 튀나» 에서 «그 Task 에서 무엇이 도나» 로
// 한 번에 들어간다. 스레드·덤프는 Active 판에서 연다.

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { CANVAS, SERIES } from '../../styles/tokens';
import { t } from '../../i18n';
import { onCounterData, onXLogData } from '../xlog/api/scouterApi';
import { subscribe } from '../xlog/api/subscribe';
import { serverNow } from '../xlog/utils/serverClock';
import { foldKpi, kpiByCounter } from '../visualize/kpi';
import type { CounterUpdate } from '../xlog/types/counter';
import {
  BUCKET_MS,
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
  type Outlier,
  type TaskMetric,
  type TaskValues,
  type TrendPoint,
  type XStat,
} from './serviceModel';

/** 카운터로만 아는 Task 값 */
interface TaskCounters {
  active: number | null;
  heap: number | null;
  gcTime: number | null;
}

const HEAP = kpiByCounter('HeapTotUsage');

/**
 * Task 마다 Active·Heap·GC.
 *
 * **새로 묻지 않는다** — App 이 보이는 서비스 판의 서버를 카운터 스트림에 넣어 2초마다 받고 있다.
 * 흘러오는 것 중 셋만 주워 담는다(`usePoolCounters` 와 같은 방식).
 */
function useTaskCounters(enabled: boolean, tasks: ReadonlySet<number>): Map<number, TaskCounters> {
  const [state, setState] = useState<Map<number, TaskCounters>>(new Map());
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;

  useEffect(() => {
    if (!enabled) {
      setState(new Map());
      return;
    }
    return subscribe(
      onCounterData((u: CounterUpdate) => {
        const field: keyof TaskCounters | null =
          u.counter === 'ActiveService' ? 'active' : u.counter === 'HeapTotUsage' ? 'heap' : u.counter === 'GcTime' ? 'gcTime' : null;
        if (field === null) return;
        setState(prev => {
          const next = new Map(prev);
          let changed = false;
          for (const row of u.values) {
            if (!tasksRef.current.has(row.obj_hash)) continue;
            const v = field === 'heap' ? (HEAP ? foldKpi(HEAP, [row]) : null) : row.value;
            const was = next.get(row.obj_hash) ?? { active: null, heap: null, gcTime: null };
            if (was[field] === v) continue;
            next.set(row.obj_hash, { ...was, [field]: v });
            changed = true;
          }
          return changed ? next : prev;
        });
      }),
    );
  }, [enabled]);

  // 판에서 빠진 Task 는 그 자리에서 지운다 — 남아 있으면 죽은 Task 가 «아직 있다» 로 읽힌다
  const key = [...tasks].sort((a, b) => a - b).join(',');
  useEffect(() => {
    setState(prev => {
      const kept = new Map([...prev].filter(([h]) => tasks.has(h)));
      return kept.size === prev.size ? prev : kept;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return state;
}

/** 다시 셀 주기. XLog 는 0.5초마다 오지만 숫자가 그만큼 바뀌면 못 읽는다 */
const TICK_MS = 1_000;

type TrendKind = 'tps' | 'avg' | 'errorPct';

interface ServicePanelProps {
  enabled: boolean;
  /** 이 판의 Task 들(서비스 이름으로 고른 것을 지금 명단으로 푼 해시) */
  tasks: ReadonlySet<number>;
  /** objHash → 전체 이름 */
  agentMap: ReadonlyMap<number, string>;
  /** 판 머리에 적을 서비스 이름. 서비스로 고르지 않았으면 null */
  service: string | null;
  /** 이 Task 를 옆 판으로 열기 */
  onOpenTask: (objHash: number, kind: 'active' | 'xlog') => void;
  /** 이름이 겹친 것으로 보이는 Task (E2) — 한 줄이 여러 Task 다 */
  dupHashes?: ReadonlySet<number>;
}

export const ServicePanel = memo(function ServicePanel({
  enabled,
  tasks,
  agentMap,
  service,
  onOpenTask,
  dupHashes,
}: ServicePanelProps) {
  const storeRef = useRef(emptyStore());
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const [now, setNow] = useState(() => serverNow());
  const [trendKind, setTrendKind] = useState<TrendKind>('tps');
  const [perTask, setPerTask] = useState(false);
  const counters = useTaskCounters(enabled, tasks);
  /** 받기 시작한 시각(콜렉터 시계) — 이 칸부터 추세가 찬다 */
  const [openedAt, setOpenedAt] = useState(() => serverNow());

  useEffect(() => {
    if (!enabled) {
      storeRef.current = emptyStore();
      return;
    }
    // 첫 칸은 열린 순간 이후라 덜 찼다 — 다음 칸부터
    setOpenedAt(Math.ceil(serverNow() / BUCKET_MS) * BUCKET_MS);
    const off = subscribe(onXLogData(cols => void ingest(storeRef.current, cols, tasksRef.current)));
    const id = setInterval(() => {
      const n = serverNow();
      prune(storeRef.current, n, tasksRef.current);
      setNow(n);
    }, TICK_MS);
    return () => {
      off();
      clearInterval(id);
    };
  }, [enabled]);

  const order = useMemo(
    () => [...tasks].sort((a, b) => (agentMap.get(a) ?? '').localeCompare(agentMap.get(b) ?? '')),
    [tasks, agentMap],
  );
  const labels = useMemo(
    () => taskLabels(new Map(order.map(h => [h, agentMap.get(h) ?? String(h)]))),
    [order, agentMap],
  );

  const total = serviceStat(storeRef.current, now);
  const rows = new Map<number, TaskValues & { stat: XStat }>();
  for (const h of order) {
    const st = taskStat(storeRef.current, h, now);
    const c = counters.get(h);
    rows.set(h, {
      stat: st,
      tps: st.count > 0 || c ? st.tps : null,
      avg: st.avg,
      p90: st.p90,
      errorPct: st.errorPct,
      active: c?.active ?? null,
      heap: c?.heap ?? null,
      gcTime: c?.gcTime ?? null,
    });
  }
  const odd = outliers(rows);
  const activeSum = [...rows.values()].reduce<number | null>((s, r) => (r.active === null ? s : (s ?? 0) + r.active), null);
  const heapSpread = spread([...rows.values()].map(r => r.heap));

  // **판을 연 뒤만 그린다.** 그 전 칸은 받은 적이 없어 0 인데, 그리면 «방금 트래픽이 0에서 솟았다» 로 읽힌다
  const since = (p: TrendPoint) => p.at >= openedAt;
  const series = trend(storeRef.current, now).filter(since);
  const taskSeries = perTask ? order.map(h => trend(storeRef.current, now, h).filter(since)) : [];

  return (
    <div className="flex h-full flex-col gap-3 overflow-auto p-3">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="text-sm font-semibold text-fg">{service ?? t('고른 서버')}</h2>
        <span className="text-micro text-fg-muted">
          Task <span className="font-mono tabular-nums text-fg">{tasks.size}</span>
        </span>
        {dupHashes && [...tasks].some(h => dupHashes.has(h)) && (
          <span className="text-micro text-warn">
            {t('⚠ 이름이 겹친 Task 는 한 줄로 보입니다 — 위 서비스 합계는 XLog 로 세어 맞습니다')}
          </span>
        )}
        <span className="flex-1" />
        <span className="text-micro text-fg-faint">{t('최근 30초 · XLog 기준')}</span>
      </header>

      {/* 판 너비로 칸 수를 정한다 — 화면 폭 기준(sm·lg)이면 나눈 판에서 칸이 글자 한 자 폭으로 찌그러진다 */}
      <section className="grid grid-cols-[repeat(auto-fill,minmax(6.5rem,1fr))] gap-2" aria-label={t('서비스 전체')}>
        <Tile label="TPS" value={fmt(total.tps, 1)} />
        <Tile label={t('평균 응답')} value={fmtMs(total.avg)} />
        <Tile label="p90" value={fmtMs(total.p90)} />
        <Tile label={t('에러율')} value={total.errorPct === null ? '—' : `${total.errorPct.toFixed(2)}%`} tone={total.errorPct !== null && total.errorPct >= 1 ? 'danger' : undefined} />
        <Tile label={t('진행 중')} value={activeSum === null ? '—' : String(activeSum)} />
        <Tile label="Heap" value={heapSpread === null ? '—' : heapSpread.min === heapSpread.max ? `${heapSpread.max.toFixed(0)}%` : `${heapSpread.min.toFixed(0)}~${heapSpread.max.toFixed(0)}%`} />
      </section>

      <section className="rounded border border-line bg-raised px-3 py-2">
        <div className="mb-1 flex flex-wrap items-center gap-2">
          <span className="text-micro tracking-wide text-fg-dim uppercase">{t('최근 5분')}</span>
          <div className="flex gap-0.5">
            {(['tps', 'avg', 'errorPct'] as const).map(k => (
              <button
                key={k}
                type="button"
                onClick={() => setTrendKind(k)}
                className={`rounded px-1.5 py-0.5 text-micro ${trendKind === k ? 'bg-accent/15 text-accent-bright' : 'text-fg-muted hover:text-fg'}`}
              >
                {k === 'tps' ? 'TPS' : k === 'avg' ? t('평균 응답') : t('에러율')}
              </button>
            ))}
          </div>
          <span className="flex-1" />
          <label className="flex items-center gap-1 text-micro text-fg-muted">
            <input type="checkbox" checked={perTask} onChange={e => setPerTask(e.target.checked)} />
            {t('Task 별 선')}
          </label>
        </div>
        <TrendChart total={series} tasks={taskSeries} kind={trendKind} now={now} />
      </section>

      <section className="overflow-x-auto rounded border border-line bg-raised">
        <table className="w-full text-xs whitespace-nowrap">
          <thead className="text-micro text-fg-dim">
            <tr className="border-b border-line">
              <th className="px-2 py-1 text-left font-normal">Task</th>
              {COLS.map(c => (
                <th key={c.metric} className="px-2 py-1 text-right font-normal">{c.label()}</th>
              ))}
              <th className="px-2 py-1 text-left font-normal">{t('튀는 것')}</th>
              <th className="px-2 py-1" />
            </tr>
          </thead>
          <tbody>
            {order.map((h, i) => {
              const r = rows.get(h);
              if (!r) return null;
              const flags = odd.get(h) ?? [];
              const flagged = new Set(flags.map(f => f.metric));
              const full = agentMap.get(h) ?? String(h);
              return (
                <tr
                  key={h}
                  className={`cursor-pointer border-b border-line/50 hover:bg-surface ${flags.length > 0 ? 'bg-warn/5' : ''}`}
                  onClick={() => onOpenTask(h, 'active')}
                  title={`${full} — ${t('눌러서 이 Task 의 Active 판 열기')}`}
                >
                  <td className="max-w-[16rem] truncate px-2 py-1">
                    <span className="mr-1.5 inline-block h-2 w-2 rounded-full" style={{ background: SERIES[i % SERIES.length] }} />
                    {labels.get(h) ?? full}
                    {dupHashes?.has(h) && <span className="ml-1 text-warn">⚠</span>}
                  </td>
                  {COLS.map(c => (
                    <td
                      key={c.metric}
                      className={`px-2 py-1 text-right font-mono tabular-nums ${flagged.has(c.metric) ? 'font-semibold text-warn' : 'text-fg'}`}
                    >
                      {c.show(r[c.metric])}
                    </td>
                  ))}
                  <td className="px-2 py-1 text-micro text-warn">{flags.slice(0, 2).map(describe).join(' · ')}</td>
                  <td className="whitespace-nowrap px-2 py-1 text-right">
                    <button
                      type="button"
                      className="rounded px-1 text-micro text-fg-muted hover:text-accent-bright"
                      onClick={e => {
                        e.stopPropagation();
                        onOpenTask(h, 'xlog');
                      }}
                    >
                      XLog
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {tasks.size === 1 && (
          <p className="px-2 py-1.5 text-micro text-fg-faint">
            {t('Task 가 하나뿐이라 견줄 것이 없습니다. 이름이 같은 Task 여럿이 한 줄로 뭉쳐 있을 수 있습니다 — 사용자 가이드 «같은 이름을 여러 인스턴스가 쓸 때»')}
          </p>
        )}
      </section>
    </div>
  );
});

const COLS: { metric: TaskMetric; label: () => string; show: (v: number | null) => string }[] = [
  { metric: 'tps', label: () => 'TPS', show: v => fmt(v, 1) },
  { metric: 'avg', label: () => t('평균'), show: fmtMs },
  { metric: 'p90', label: () => 'p90', show: fmtMs },
  { metric: 'errorPct', label: () => t('에러'), show: v => (v === null ? '—' : `${v.toFixed(1)}%`) },
  { metric: 'active', label: () => t('진행'), show: v => fmt(v, 0) },
  { metric: 'heap', label: () => 'Heap', show: v => (v === null ? '—' : `${v.toFixed(0)}%`) },
  { metric: 'gcTime', label: () => 'GC ms', show: v => fmt(v, 0) },
];

const METRIC_LABEL: Record<TaskMetric, string> = {
  tps: 'TPS',
  avg: '평균 응답',
  p90: 'p90',
  errorPct: '에러율',
  active: '진행 중',
  heap: 'Heap',
  gcTime: 'GC',
};

/** «p90 남들의 2.3배» · «TPS 남들의 1/3» */
function describe(o: Outlier): string {
  const name = t(METRIC_LABEL[o.metric]);
  if (o.metric === 'tps') {
    return Number.isFinite(o.times) ? `${name} ${t('남들의')} 1/${o.times.toFixed(1)}` : `${name} 0`;
  }
  return Number.isFinite(o.times) ? `${name} ${t('남들의')} ${o.times.toFixed(1)}${t('배')}` : `${name} ${t('혼자 높음')}`;
}

function fmt(v: number | null, digits: number): string {
  return v === null ? '—' : v.toFixed(digits);
}

function fmtMs(v: number | null): string {
  if (v === null) return '—';
  return v >= 1_000 ? `${(v / 1_000).toFixed(2)}${t('초')}` : `${Math.round(v)}ms`;
}

function Tile({ label, value, tone }: { label: string; value: string; tone?: 'danger' }) {
  return (
    <div className="rounded border border-line bg-raised px-3 py-2">
      <div className="text-micro text-fg-dim">{label}</div>
      <div className={`font-mono text-lg tabular-nums ${tone === 'danger' ? 'text-danger' : 'text-fg'}`}>{value}</div>
    </div>
  );
}

/**
 * 추세 — 서비스 전체 한 선(굵게), 고르면 Task 마다 얇은 선.
 * 점이 300개 남짓이라 매 초 다시 그려도 된다.
 */
const TrendChart = memo(function TrendChart({
  total,
  tasks,
  kind,
  now,
}: {
  total: readonly TrendPoint[];
  tasks: readonly (readonly TrendPoint[])[];
  kind: TrendKind;
  now: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [maxLabel, setMaxLabel] = useState('');

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (w === 0 || h === 0) return;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = CANVAS.bgBase;
    ctx.fillRect(0, 0, w, h);

    const val = (p: TrendPoint) => p[kind];
    const first = Math.floor(now / BUCKET_MS) * BUCKET_MS - TREND_MS;
    let max = 0;
    for (const s of [total, ...tasks]) for (const p of s) max = Math.max(max, val(p) ?? 0);
    if (max <= 0) max = 1;
    max *= 1.1;
    setMaxLabel(kind === 'tps' ? max.toFixed(1) : kind === 'avg' ? fmtMs(max) : `${max.toFixed(1)}%`);

    ctx.strokeStyle = CANVAS.border;
    ctx.lineWidth = 1;
    for (const f of [0.5, 1]) {
      const y = Math.round(h - f * (h / 1.1)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    const line = (s: readonly TrendPoint[], color: string, width: number) => {
      if (s.length < 2) return;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.beginPath();
      let pen = false;
      s.forEach(p => {
        const v = val(p);
        if (v === null) {
          pen = false;
          return;
        }
        // **시각으로 놓는다** — 판을 연 지 1분이면 오른쪽 1/5 에만 선이 있어야 «5분» 이 거짓말을 안 한다
        const x = ((p.at - first) / (TREND_MS - BUCKET_MS)) * w;
        const y = h - (v / max) * h;
        if (pen) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
        pen = true;
      });
      ctx.stroke();
    };
    tasks.forEach((s, i) => line(s, SERIES[i % SERIES.length], 1));
    line(total, kind === 'errorPct' ? CANVAS.error : CANVAS.textMuted, 2);
  }, [total, tasks, kind, now]);

  return (
    <div className="relative">
      <canvas ref={ref} style={{ height: 110, width: '100%', display: 'block' }} />
      <span className="absolute top-0.5 left-1 text-micro text-fg-faint">{maxLabel}</span>
    </div>
  );
});

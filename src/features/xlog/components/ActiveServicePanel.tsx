// 액티브 서비스 · 오늘 누적
//
// 카운터 차트가 "지난 몇 분의 추세"라면 이건 **지금 이 순간**이다.
// 소요 시간 단계로 나눠 쌓는다 — 총 10건이어도 전부 3초 이상이면 장애고,
// 100건이어도 전부 1초 미만이면 그냥 바쁜 것이다. 합계로는 둘이 구별되지 않는다.

import { memo, useEffect, useMemo, useState } from 'react';
import { useObjTypeStats } from '../hooks/useObjTypeStats';
import {
  barFillPct,
  eqMaxValue,
  speedSegments,
  speedTotal,
  todayTotal,
  worstStep,
  type SpeedStep,
} from './activeSpeed';
import { sparklinePoints, toPolyline } from './sparkline';
import { ActiveServiceList } from './ActiveServiceList';
import { toDateString } from '../utils/xlogDate';
import { SectionHeader } from '../../../components/SectionHeader';
import { t } from '../../../i18n';
import { Button } from '../../../components/Button';
import type { ActiveSpeed } from '../api/scouterApi';
import { peaksOf, recordPeaks, type PeakLog } from './peakHold';

interface ActiveServicePanelProps {
  /**
   * javaee 종류들. **여럿일 수 있다** — 커스텀 종류(`monitoring_group_type`)를 쓰면
   * 시스템마다 종류가 다르다. 하나만 물으면 나머지 시스템이 막대에서 빠진다.
   */
  objTypes: readonly string[];
  enabled: boolean;
  agentMap: Map<number, string>;
  /**
   * 고른 서버 — 있으면 **이 서버들만** 그린다. 값은 종류 단위로 받으므로(콜렉터가 종류로만 답한다) 받은 뒤 거른다.
   * 거르지 않으면 `order-api` 만 골라도 같은 종류의 `order-batch` · `cart` … 가 함께 나와, 서버가 많은 곳에서 오해를 샀다
   */
  picked?: ReadonlySet<number>;
}

/** 단계별 색과 이름. 느릴수록 경고색으로 간다 */
const STEP: Record<SpeedStep, { cls: string; label: string }> = {
  1: { cls: 'bg-accent', label: '1초 미만' },
  2: { cls: 'bg-warn', label: '1~3초' },
  3: { cls: 'bg-danger', label: '3초 이상' },
};

const TONE: Record<SpeedStep | 0, string> = {
  0: 'text-fg-faint',
  1: 'text-fg',
  2: 'text-warn',
  3: 'text-danger',
};

export const ActiveServicePanel = memo(function ActiveServicePanel({
  objTypes,
  enabled,
  agentMap,
  picked,
}: ActiveServicePanelProps) {
  /**
   * 보고 있는 날. 빈 문자열이면 오늘이다.
   *
   * 콜렉터는 하루치(5분 × 288)를 날짜로 갖고 있다. 오늘만 볼 수 있으면
   * «어제 이 시간엔 어땠나» 를 답할 수 없다 — 장애 뒤에 가장 먼저 묻는 것이다.
   * 오늘을 고르면 커맨드도 오늘 것으로 돌아간다(실측상 값은 같다).
   */
  const [day, setDay] = useState('');
  const today = toDateString(Date.now());
  const isToday = day === '' || day === today;
  const stats = useObjTypeStats(objTypes, enabled, isToday ? undefined : day);

  /** 서버마다 최근 30초 최고치 — 막대 위 얇은 선(`peakHold.ts`). 받을 때마다 한 번 기록한다 */
  const [peakLog, setPeakLog] = useState<PeakLog>(() => new Map());
  useEffect(() => {
    const cur = new Map(stats.perObject.map(a => [a.obj_hash, speedTotal(a)] as const));
    setPeakLog(prev => recordPeaks(prev, cur, Date.now()));
  }, [stats.perObject]);
  const peaks = useMemo(() => peaksOf(peakLog), [peakLog]);

  if (!enabled) return null;

  const perObject = picked ? stats.perObject.filter(a => picked.has(a.obj_hash)) : stats.perObject;
  // 종류의 일부만 골랐으면 «전체» 는 고른 서버의 합이다. TPS 는 콜렉터가 종류 합계로만 주므로 이때는 비운다
  const partial = picked !== undefined && perObject.length < stats.perObject.length;
  const group: ActiveSpeed | null = partial
    ? perObject.reduce(
        (acc, a) => ({ ...acc, act1: acc.act1 + a.act1, act2: acc.act2 + a.act2, act3: acc.act3 + a.act3 }),
        { obj_hash: 0, act1: 0, act2: 0, act3: 0, tps: 0 },
      )
    : stats.group;
  const todayCalls = todayTotal(stats.todayCount);
  // 오브젝트별 막대의 공통 눈금. **가장 바쁜 오브젝트**에 맞춘다 —
  // 합계에 맞추면 오브젝트가 늘수록 모든 막대가 짧아져 아무것도 안 보인다.
  const eqScale = eqMaxValue(Math.max(0, ...perObject.map(speedTotal)));

  return (
    <section className="mb-4">
      <SectionHeader
        title={t('액티브 서비스')}
        subtitle={`${objTypes.join(' · ')}${partial ? ` · ${t('고른')} ${perObject.length}${t('대')}` : ''} · ${t('지금 이 순간')}`}
      />

      {stats.error && (
        <p className="mb-2 rounded border-l-2 border-danger bg-danger/10 px-2 py-1.5 text-small text-danger">
          {stats.error}
        </p>
      )}

      <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(260px,1fr))]">
        {/* 타입 전체 */}
        <div className="rounded border border-line bg-surface p-3">
          <div className="flex items-baseline justify-between">
            <span className="text-micro tracking-wide text-fg-dim uppercase">{partial ? t('고른 서버') : t('전체')}</span>
            {partial ? (
              <span className="tnum font-mono text-micro text-fg-faint" title={t('TPS 는 콜렉터가 종류 전체 합계로만 줍니다 — 일부 서버만 고르면 적지 않습니다')}>
                TPS —
              </span>
            ) : (
              <span className="tnum font-mono text-micro text-fg-dim">
                TPS <span className="text-fg-muted">{(group?.tps ?? 0).toFixed(1)}</span>
              </span>
            )}
          </div>

          <div className="tnum mt-1 font-mono">
            <span className={`text-title ${TONE[group ? worstStep(group) : 0]}`}>
              {group ? speedTotal(group) : 0}
            </span>
            <span className="ml-1 text-micro text-fg-faint">{t('건')}</span>
          </div>

          <SpeedBar speed={group} />

          {/* 범례는 색이 무엇을 뜻하는지 한 번만 말한다 */}
          <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5">
            {([1, 2, 3] as SpeedStep[]).map(s => (
              <span key={s} className="flex items-center gap-1 text-micro text-fg-dim">
                <span className={`h-1.5 w-1.5 rounded-full ${STEP[s].cls}`} />
                {t(STEP[s].label)}
                <span className="tnum font-mono text-fg-muted">
                  {group ? group[`act${s}` as 'act1' | 'act2' | 'act3'] : 0}
                </span>
              </span>
            ))}
          </div>
        </div>

        {/* 오브젝트별 — 어느 서버에 몰렸는지.
            막대는 **오브젝트를 통틀어 하나의 자**로 잰다 (ASIS EQView). */}
        <div className="rounded border border-line bg-surface p-3">
          <span className="text-micro tracking-wide text-fg-dim uppercase">{t('오브젝트별')}</span>
          {perObject.length === 0 ? (
            <p className="mt-2 text-small text-fg-faint">{t('받은 값이 없습니다')}</p>
          ) : (
            <>
              <ul className="mt-1.5 space-y-1.5">
                {perObject.map(a => (
                  <li key={a.obj_hash}>
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-micro text-fg-muted">
                        {agentMap.get(a.obj_hash) ?? `0x${(a.obj_hash >>> 0).toString(16)}`}
                      </span>
                      <span className={`tnum font-mono text-small ${TONE[worstStep(a)]}`}>
                        {speedTotal(a)}
                      </span>
                    </div>
                    <SpeedBar speed={a} scale={eqScale} peak={peaks.get(a.obj_hash)} />
                  </li>
                ))}
              </ul>
              {/* 자를 적어 두지 않으면 "막대가 반쯤 찼다"가 몇 건인지 알 수 없다 */}
              <div className="mt-1.5 text-right text-micro text-fg-faint">{t('눈금')} {eqScale}{t('건')}</div>
            </>
          )}
        </div>

        {/* 하루 누적 — 5분 단위라 따로 느리게 받는다 */}
        <div className="rounded border border-line bg-surface p-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-micro tracking-wide text-fg-dim uppercase">
              {isToday ? t('오늘') : day}
            </span>
            <div className="flex items-center gap-1">
              <input
                type="date"
                value={isToday ? '' : `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}`}
                max={`${today.slice(0, 4)}-${today.slice(4, 6)}-${today.slice(6, 8)}`}
                onChange={e => setDay(e.target.value.split('-').join(''))}
                title={t('그날 하루의 누적을 봅니다')}
                className="rounded border border-line-control bg-input px-1 py-0.5 text-micro text-fg"
              />
              {!isToday && (
                <Button
                  size="xs"
                  onClick={() => setDay('')}
                >
                  {t('오늘')}
                </Button>
              )}
            </div>
          </div>

          <div className="mt-1 flex items-baseline gap-4">
            <div>
              <div className="tnum font-mono text-title text-fg">
                {Math.round(todayCalls).toLocaleString()}
              </div>
              <div className="text-micro text-fg-faint">{t('서비스 호출')}</div>
            </div>
            <div>
              {/* 지난 날에는 **화면에서** 숫자를 지운다. 훅이 null 을 주기는 하지만,
                  거기에만 기대면 값이 한 박자 늦게 바뀔 때 어제 카드에 오늘 숫자가 뜬다 */}
              <div className="tnum font-mono text-base text-fg-muted">
                {!isToday || stats.visitors === null ? '—' : stats.visitors.toLocaleString()}
              </div>
              {/* 방문자에는 날짜가 없다(VISITOR_REALTIME_TOTAL). 지난 날에는
                  숫자를 지우고 이유를 적는다 — 비워 두면 «0명» 으로 읽힌다 */}
              <div
                className="text-micro text-fg-faint"
                title={
                  isToday && objTypes.length > 1
                    ? t('종류마다 센 고유 사용자 수를 더했습니다. 같은 사용자가 여러 시스템을 거쳤다면 두 번 세어집니다.')
                    : undefined
                }
              >
                {!isToday
                  ? t('방문자는 오늘만')
                  : objTypes.length > 1
                    ? t('방문자 (종류별 합)')
                    : t('방문자')}
              </div>
            </div>
          </div>

          <TodaySpark series={stats.todayCount} />
        </div>
      </div>

      {/* 막대가 "몇 건"이라면 목록은 "무엇이". 기본은 접어 둔다 —
          에이전트에 스레드 스택을 뜨게 하는 요청이라 공짜가 아니다. */}
      <div className="mt-2">
        <ActiveServiceList objTypes={objTypes} agentMap={agentMap} picked={picked} />
      </div>
    </section>
  );
});

/** 단계별로 쌓은 가로 막대 */
/**
 * 액티브 서비스 막대.
 *
 * 안쪽은 단계별 색으로 나뉘고(무엇이 느린가), 전체 길이는 `scale` 로 정해진다(얼마나 많은가).
 * `scale` 을 주지 않으면 칸을 꽉 채운다 — 합계 막대처럼 비교 대상이 없는 자리다.
 *
 * **오브젝트별 막대에는 반드시 같은 `scale` 을 넘겨야 한다.** 각자 100%로 채우면
 * 1건인 서버와 50건인 서버가 똑같아 보여 "어디에 몰렸나"를 못 읽는다 (ASIS EQView).
 */
function SpeedBar({
  speed,
  scale,
  peak,
}: {
  speed: { act1: number; act2: number; act3: number } | null;
  scale?: number;
  /** 최근 최고치. 지금 값보다 높을 때만 선을 긋는다 */
  peak?: number;
}) {
  const segments = speed ? speedSegments({ obj_hash: 0, tps: 0, ...speed }) : [];
  const total = speed ? speed.act1 + speed.act2 + speed.act3 : 0;
  const fill = scale === undefined ? 100 : barFillPct(total, scale);

  const peakPct = scale !== undefined && peak !== undefined && peak > total ? barFillPct(peak, scale) : null;

  return (
    <div className="relative mt-1.5 h-1.5 overflow-hidden rounded-sm bg-line/40">
      {/* **미끄러지게** — 2초마다 툭 바뀌면 변화가 «깜빡임» 으로 읽힌다. 길이가 자라고 주는 것이 보여야 «몰리는 중» 이 읽힌다 */}
      <div className="flex h-full transition-[width] duration-300 ease-out" style={{ width: `${fill}%` }}>
        {segments.map(s => (
          <div
            key={s.step}
            className={`${STEP[s.step].cls} transition-[width] duration-300 ease-out`}
            style={{ width: `${s.pct}%` }}
            title={`${t(STEP[s.step].label)} ${s.count}${t('건')}`}
          />
        ))}
      </div>
      {peakPct !== null && (
        <div
          className="absolute inset-y-0 w-0.5 bg-fg-muted transition-[left] duration-300"
          style={{ left: `calc(${peakPct}% - 2px)` }}
          title={`${t('최근 30초 최고')} ${peak}${t('건')}`}
        />
      )}
    </div>
  );
}

/**
 * 오늘 누적 곡선. 오브젝트를 합쳐 하나로 그린다 —
 * 여기서 알고 싶은 건 "오늘 얼마나 들어왔나"이지 서버별 분포가 아니다.
 */
function TodaySpark({ series }: { series: { times: number[]; values: (number | null)[] }[] }) {
  const W = 240;
  const H = 28;

  if (series.length === 0) return <div className="mt-2 h-7" />;

  // 시각이 같은 지점끼리 더한다. 길이가 다를 수 있으므로 가장 긴 것을 기준으로 둔다.
  //
  // **어느 오브젝트에도 값이 없는 슬롯은 null 이다.** 0 으로 두면 수집이 없던 시간대가
  // 바닥에 붙어 «그때 아무도 안 왔다» 로 읽힌다 — 그건 에이전트가 없던 것과 다른 말이다.
  const len = Math.max(...series.map(s => s.values.length));
  const summed = Array.from({ length: len }, (_, i) => {
    let sum: number | null = null;
    for (const s of series) {
      const v = s.values[i];
      if (v === null || v === undefined) continue;
      sum = (sum ?? 0) + v;
    }
    return sum;
  });

  const points = sparklinePoints(summed, W, H);
  if (points.length < 2) return <div className="mt-2 h-7" />;

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      preserveAspectRatio="none"
      className="mt-2 h-7 w-full"
      aria-hidden
    >
      <polyline
        points={toPolyline(points)}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.2}
        vectorEffect="non-scaling-stroke"
        className="text-accent-bright"
      />
    </svg>
  );
}

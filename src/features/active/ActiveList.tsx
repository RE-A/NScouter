// 실행 중인 트랜잭션 — 느린 것부터.
//
// **막대를 쓰는 이유.** 숫자만 늘어놓으면 «12,400 / 4,100 / 980» 을 눈으로 견줘야
// 하는데, 장애 중에는 그 한 박자가 아깝다. 가장 오래된 것을 가득 찬 막대로 두고
// 나머지를 그 비율로 그리면 «하나만 튀는가, 다 같이 밀렸는가» 가 즉시 읽힌다.
// 둘은 원인이 다르다 — 앞은 특정 쿼리, 뒤는 자원 고갈이다.
//
// 줄마다 **무엇을 붙들고 있는지**를 두 번째 줄에 둔다. 서비스명만으로는 대책이
// 안 나온다. 「/shop/checkout 이 12초」 는 증상이고, 「그 12초 중 3초째 이 쿼리」 가
// 손댈 자리다.

import { memo } from 'react';
import type { ActiveService } from '../xlog/types/object';
import {
  elapsedPct,
  formatElapsed,
  heldMs,
  liveElapsed,
  resourceOf,
  rowKey,
  stepOf,
  type Hold,
  type SpeedStep,
} from './activeModel';
import { t } from '../../i18n';
import { useTick } from './useTick';

/** 막대·글자색. 게이지와 같은 세 단계다 */
const STEP: Record<SpeedStep, { bar: string; text: string }> = {
  1: { bar: 'bg-accent', text: 'text-fg-muted' },
  2: { bar: 'bg-warn', text: 'text-warn' },
  3: { bar: 'bg-danger', text: 'text-danger' },
};

/** 스레드가 무엇을 하고 있나. 자바 스레드 상태를 그대로 쓴다 */
const STAT_TONE: Record<string, string> = {
  RUNNABLE: 'text-ok',
  BLOCKED: 'text-danger',
  WAITING: 'text-warn',
  TIMED_WAITING: 'text-warn',
};

interface ActiveListProps {
  rows: readonly ActiveService[];
  /**
   * 이번에 못 닿아 **직전 값**을 보여주고 있는 서버.
   *
   * 그 행의 경과는 지난 갱신 때 값이다. 흐리게 두고 붙들고 있은 시간은 적지 않는다 —
   * 지금도 붙들고 있는지 모른다.
   */
  stale: ReadonlySet<number>;
  /**
   * 서버는 답했는데 **그 줄만** 빠져서 이어 붙인 행 (`rowKey`).
   *
   * `stale` 과 흐리게 두는 이유가 같지만 원인이 다르다 — 저쪽은 서버를 못 믿는 것이고
   * 이쪽은 그 서버가 여러 인스턴스로 나뉘어 번갈아 답하는 것이다.
   */
  carriedRows: ReadonlySet<string>;
  holds: ReadonlyMap<string, Hold>;
  /** 마지막으로 받은 시각. 붙들고 있은 시간을 이 시각 기준으로 잰다 */
  at: number | null;
  /** 막대의 100% 기준. 걸러낸 뒤에도 **전체 최댓값**을 쓴다 (기준이 흔들리면 못 견준다) */
  maxElapsed: number;
  serverName: (objHash: number) => string;
  /** 줄을 누르면 — 스택 트레이스 */
  onPick: (row: ActiveService) => void;
  /** 쿼리·호출 줄을 누르면 — 전문과 바인드 값 */
  onPickQuery: (row: ActiveService) => void;
}

export const ActiveList = memo(function ActiveList({
  rows,
  stale,
  carriedRows,
  holds,
  at,
  maxElapsed,
  serverName,
  onPick,
  onPickQuery,
}: ActiveListProps) {
  // 0.5초마다 — 줄이 수십 개라 게이지보다 성기게
  const now = useTick(500, rows.length > 0 && at !== null);
  if (rows.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-body text-fg-faint">
        {t('지금 실행 중인 트랜잭션이 없습니다.')}
      </p>
    );
  }

  return (
    <ol className="divide-y divide-line/40">
      {rows.map(row => {
        const res = resourceOf(row);
        // 어느 쪽이든 «이번에 받은 값이 아니다» 라 다루는 법이 같다
        const old = stale.has(row.obj_hash) || carriedRows.has(rowKey(row));
        // 이번에 받은 행만 흘러간다 — 흐린 행은 지금도 도는지 모른다
        const elapsed = old ? row.elapsed : liveElapsed(row.elapsed, at, now);
        const step = stepOf(elapsed);
        const held = at === null || old ? null : heldMs(holds, row, at);
        const server = serverName(row.obj_hash);

        return (
          <li key={rowKey(row)} className={old ? 'opacity-50' : undefined}>
            {/* 줄 전체는 버튼이 아니라 **버튼처럼 동작하는 칸**이다 — 안에 쿼리 상세 버튼이
                따로 있어야 하는데, 버튼 안에 버튼은 둘 수 없다. */}
            <div
              // txid 가 없으면 스택을 물을 수 없다. 눌러도 빈 창이면 고장으로 읽힌다.
              role="button"
              tabIndex={row.txid ? 0 : -1}
              aria-disabled={row.txid === null}
              onClick={row.txid ? () => onPick(row) : undefined}
              onKeyDown={
                row.txid
                  ? e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onPick(row);
                      }
                    }
                  : undefined
              }
              title={row.txid ? t('스택 트레이스 보기') : t('이 행은 상세를 물을 수 없습니다')}
              className={`flex w-full items-start gap-3 px-3 py-2 text-left ${
                row.txid ? 'cursor-pointer hover:bg-hover/60' : 'cursor-default'
              }`}
            >
              {/* 막대 + 경과. 가장 오래된 것이 가득 찬다 */}
              <span className="flex w-[124px] shrink-0 flex-col gap-1 pt-0.5">
                <span className={`text-right font-mono text-base tabular-nums ${STEP[step].text}`}>
                  {formatElapsed(elapsed)}
                </span>
                <span className="flex h-1.5 overflow-hidden rounded-full bg-base">
                  <span
                    className={`${STEP[step].bar} transition-[width] duration-300`}
                    style={{ width: `${elapsedPct(elapsed, liveElapsed(maxElapsed, at, now))}%` }}
                  />
                </span>
              </span>

              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-body text-fg" title={row.service}>
                  {row.service}
                </span>

                {/* 지금 붙들고 있는 것. 대책이 나오는 자리다 */}
                {res.kind === 'cpu' ? (
                  <span className="text-micro text-fg-faint">
                    {t('기다리는 대상 없음 — 제 코드 실행 중')}
                  </span>
                ) : (
                  <span className="flex min-w-0 items-baseline gap-1.5">
                    {/* 잘린 한 줄로는 조건을 못 읽는다. 눌러서 전문·바인드 값을 본다 */}
                    <button
                      type="button"
                      onClick={e => {
                        // 줄 클릭(스택 열기)까지 번지면 창이 둘 뜬다.
                        e.stopPropagation();
                        onPickQuery(row);
                      }}
                      title={res.kind === 'sql' ? t('쿼리 상세 보기') : t('외부 호출 상세 보기')}
                      className="flex min-w-0 flex-1 items-baseline gap-1.5 rounded px-1 -mx-1 text-left hover:bg-hover"
                    >
                      <span
                        className={`shrink-0 font-mono text-micro ${
                          res.kind === 'sql' ? 'text-[var(--cat-sql)]' : 'text-[var(--cat-api)]'
                        }`}
                      >
                        {res.kind === 'sql' ? 'SQL' : 'API'}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-micro text-fg-muted">
                        {res.label}
                      </span>
                      <span className="shrink-0 text-micro text-accent-bright">{t('상세')}</span>
                    </button>
                    {/* «3초째 같은 쿼리» — 방금 넘어온 것과 계속 매달린 것을 가른다 */}
                    {held !== null && (
                      <span className="shrink-0 font-mono text-micro tabular-nums text-fg-dim">
                        {formatElapsed(held)}
                        {t('째')}
                      </span>
                    )}
                  </span>
                )}

                <span className="flex flex-wrap items-baseline gap-x-2 text-micro text-fg-faint">
                  <span className="truncate" title={server}>
                    {server}
                  </span>
                  {old && (
                    <span className="text-warn" title={t('이번 갱신에 이 서버에 닿지 못해 직전 값을 보여줍니다')}>
                      {t('지난 값')}
                    </span>
                  )}
                  <span aria-hidden>·</span>
                  <span className="truncate font-mono" title={row.name}>
                    {row.name}
                  </span>
                  {row.ip !== '' && (
                    <>
                      <span aria-hidden>·</span>
                      <span className="font-mono">{row.ip}</span>
                    </>
                  )}
                </span>
              </span>

              <span className="flex w-[104px] shrink-0 flex-col items-end gap-0.5 pt-0.5">
                <span className={`font-mono text-micro ${STAT_TONE[row.stat] ?? 'text-fg-faint'}`}>
                  {row.stat}
                </span>
                {/* CPU 시간. 「멈춘 것」 과 「도는 것」 을 가른다 — 둘 다 elapsed 는 길다 */}
                <span className="font-mono text-micro tabular-nums text-fg-faint">
                  cpu {row.cpu.toLocaleString()}ms
                </span>
              </span>
            </div>
          </li>
        );
      })}
    </ol>
  );
});

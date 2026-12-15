// Active 탭 — **지금 안 끝나고 있는 것.**
//
// 다른 탭과 무엇이 다른가:
//   XLog      끝난 것을 점으로 (사후)
//   Visualize 지난 몇 시간의 모양 (추세)
//   Counter   서버가 견디는가 (지표)
//   **Active  지금 이 순간 무엇이 걸려 있는가 (현장)**
//
// 여기 있던 것이 전에도 있기는 했다 — 에이전트 우클릭의 모달, 그리고 Counter 탭
// 안의 접힌 패널. 둘 다 «찾아야 보이는» 자리라 장애 중에 쓰이지 않았다.
// 화면을 옮기는 것만으로는 부족해서 셋을 더했다: 리소스로 접어 보기,
// 같은 것을 붙들고 있은 시간, 그리고 전체를 한눈에 세우는 게이지.
//
// **이 화면의 성격을 화면 안에 적어 둔다.** 순간 스냅샷이라 빠른 쿼리는 거의 안
// 잡힌다. 적어 두지 않으면 «왜 대부분 비어 있냐» 가 된다.
// 바인드 값은 목록 응답에는 없고 스레드 상세에는 있다 — 쿼리 상세 창이 그걸 묻는다.

import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ActiveService } from '../xlog/types/object';
import { ThreadDetailDialog } from '../xlog/components/ThreadDetailDialog';
import { ActiveGauge } from './ActiveGauge';
import { ActiveList } from './ActiveList';
import { PoolStrip } from './PoolStrip';
import { QueryDetailDialog } from './QueryDetailDialog';
import { ResourceGroups } from './ResourceGroups';
import { FlowChart } from './FlowChart';
import { useTps } from './useTps';
import {
  groupByResource,
  matchesRow,
  resourceOf,
  rowKey,
  sortRows,
  stepCounts,
} from './activeModel';
import { buildPools } from './poolModel';
import { DEFAULT_POLL_MS, POLL_MS, useActiveServices, type PollMs } from './useActiveServices';
import { usePoolCounters } from './usePoolCounters';
import { t } from '../../i18n';

interface ActiveTabProps {
  /** 접속돼 있고 이 탭을 보고 있는가 */
  enabled: boolean;
  /**
   * 고른 javaee 오브젝트들의 objType. 액티브는 objHash 로는 못 묻는다 (F-34).
   *
   * **여럿일 수 있다.** 하나만 물으면 다른 타입에 붙은 서비스가 영영 안 뜬다.
   */
  javaeeTypes: readonly string[];
  /** 왼쪽에서 고른 서버. 여기 없는 서버의 것은 보여주지 않는다 */
  picked: ReadonlySet<number>;
  /**
   * 고른 것 중 **답이 와야 할** WAS.
   *
   * 콜렉터는 살아 있다고 보는 오브젝트에만 묻는다. 하트비트가 끊긴 것으로 보이면
   * 빈 팩조차 안 보내서, 응답만으로는 «한가하다» 와 «묻지도 않았다» 가 구별되지 않는다.
   * 여기 견줘서 후자를 찾는다.
   */
  expectedHashes: readonly number[];
  agentMap: Map<number, string>;
  /**
   * 볼 커넥션 풀(datasource) 오브젝트.
   *
   * **고른 WAS 아래 풀을 App 이 찾아 넣어 준다** — 풀을 보려고 왼쪽에서 풀까지
   * 따로 고를 필요가 없다. 값은 이미 도는 카운터 스트림에서 줍는다(스트림 대상에도
   * 같이 들어간다).
   */
  poolHashes: readonly number[];
  /** 콜렉터에 datasource 오브젝트가 하나라도 있는가 — 비었을 때의 안내가 갈린다 */
  anyDatasource: boolean;
  /** 접속할 때마다 올라가는 번호. 바뀌면 이전 서버의 행을 버린다 */
  connectionEpoch?: number;
  /** F5 — 값이 바뀌면 주기를 기다리지 않고 지금 한 번 더 묻는다 */
  refreshSignal?: number;
}

/** 주기 고르개에 적을 글자. `0` 은 멈춤 */
function pollLabel(ms: PollMs): string {
  return ms === 0 ? t('멈춤') : `${ms / 1000}${t('초')}`;
}

export const ActiveTab = memo(function ActiveTab({
  enabled,
  javaeeTypes,
  picked,
  expectedHashes,
  agentMap,
  poolHashes,
  anyDatasource,
  connectionEpoch = 0,
  refreshSignal = 0,
}: ActiveTabProps) {
  const [period, setPeriod] = useState<PollMs>(DEFAULT_POLL_MS);
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<string | null>(null);
  const [detail, setDetail] = useState<ActiveService | null>(null);
  /** 쿼리 상세를 연 줄 */
  const [queryOf, setQueryOf] = useState<ActiveService | null>(null);

  const feed = useActiveServices(javaeeTypes, expectedHashes, enabled, period, connectionEpoch);
  const poolCounters = usePoolCounters(enabled);
  const tps = useTps(enabled, picked);

  /**
   * F5 를 누르면 지금 한 번 더 받는다.
   *
   * **처음 마운트될 때는 부르지 않는다** — 훅이 이미 첫 조회를 하고 있어서,
   * 여기서 또 부르면 열자마자 두 번 묻는다(에이전트에 부담이 가는 요청이다).
   */
  const lastRefresh = useRef(refreshSignal);
  const refresh = feed.refresh;
  useEffect(() => {
    if (lastRefresh.current === refreshSignal) return;
    lastRefresh.current = refreshSignal;
    refresh();
  }, [refreshSignal, refresh]);

  const serverName = useCallback(
    (objHash: number) => agentMap.get(objHash) ?? `#${objHash}`,
    [agentMap],
  );

  /** 고른 서버의 것만. 안 고른 서버가 섞이면 «내가 안 보는 서버» 의 장애를 본다 */
  const mine = useMemo(
    () => (picked.size === 0 ? feed.rows : feed.rows.filter(r => picked.has(r.obj_hash))),
    [feed.rows, picked],
  );

  const pools = useMemo(
    () =>
      buildPools(
        poolHashes.map(h => ({ objHash: h, objName: agentMap.get(h) ?? `#${h}` })),
        poolCounters,
      ),
    [poolHashes, agentMap, poolCounters],
  );

  /**
   * 고른 서버 중 못 받은 것을 이유별로.
   *
   * **둘을 합쳐 적으면 안 된다.** 고치는 방법이 다르다 — 앞은 에이전트 연결(세션)이고,
   * 뒤는 하트비트다.
   */
  const missedMine = useMemo(() => {
    const mineOnly = [...feed.missed].filter(([h]) => picked.size === 0 || picked.has(h));
    return {
      empty: mineOnly.filter(([, kind]) => kind === 'empty').map(([h]) => h),
      silent: mineOnly.filter(([, kind]) => kind === 'silent').map(([h]) => h),
      stale: mineOnly.filter(([h]) => feed.stale.has(h)).length,
    };
  }, [feed.missed, feed.stale, picked]);

  const counts = useMemo(() => stepCounts(mine), [mine]);

  /**
   * 그림에 «실행 중» 으로 그릴 것.
   *
   * **못 닿은 서버의 행은 뺀다.** 점은 매 프레임 자라는데, 지금 돌고 있는지 모르는 것을
   * 자라게 두면 연결이 끊긴 동안에도 «계속 일하는 중» 이라고 말하게 된다.
   *
   * **행 단위로 이어 붙인 것은 뺴지 않는다.** 그건 서버가 멀쩡히 답한 경우라
   * «돌고 있다» 가 확인된 것이다(운영 로그에서 txid 로 확인). 여기서 빼면 점이
   * 오른쪽으로 날아가 «끝났다» 가 되고, 몇 틱 뒤 왼쪽에서 새 점으로 다시 들어온다 —
   * 그게 바로 고치려던 깜빡임이다.
   */
  const liveNow = useMemo(
    () => (feed.stale.size === 0 ? mine : mine.filter(r => !feed.stale.has(r.obj_hash))),
    [mine, feed.stale],
  );

  const groups = useMemo(() => groupByResource(mine), [mine]);
  const sorted = useMemo(() => sortRows(mine), [mine]);
  const oldest = sorted[0] ?? null;

  /** 찾기와 묶음은 **목록만** 줄인다. 게이지와 묶음 목록은 전체를 유지한다 —
   *  걸러낸 뒤의 수를 전체인 줄 알면 «다 끝났네» 가 된다. */
  const shown = useMemo(
    () =>
      sorted.filter(
        r => matchesRow(r, query) && (group === null || resourceOf(r).key === group),
      ),
    [sorted, query, group],
  );

  const filtering = query.trim() !== '' || group !== null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* 툴바 */}
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder={t('서비스·쿼리·호출·스레드·IP 로 찾기')}
          className="search-field h-7 w-[280px] rounded pr-2 text-body"
        />

        <div className="flex items-center gap-1">
          <span className="text-micro text-fg-dim">{t('갱신')}</span>
          {POLL_MS.map(ms => (
            <button
              key={ms}
              onClick={() => setPeriod(ms)}
              aria-pressed={period === ms}
              className="btn-ghost px-1.5 py-0.5 font-mono text-micro"
            >
              {pollLabel(ms)}
            </button>
          ))}
          <button
            onClick={feed.refresh}
            className="btn ml-1 px-1.5 py-0.5 text-micro"
          >
            {t('지금 받기')}
          </button>
        </div>

        <div className="flex-1" />

        {/* 언제 것인가. 멈춰 두면 화면은 그대로인데 세상은 아니다 */}
        <span className="flex items-center gap-1.5 text-micro text-fg-faint">
          <span
            className={`size-1.5 rounded-full ${
              feed.loading ? 'bg-accent' : period === 0 ? 'bg-fg-faint' : 'bg-ok'
            }`}
            aria-hidden
          />
          {feed.at === null
            ? t('아직 받지 않았습니다')
            : `${t('마지막 갱신')} ${new Date(feed.at).toLocaleTimeString()}`}
        </span>
      </div>

      {feed.error && (
        <p className="border-b border-line bg-danger/10 px-3 py-1.5 text-micro text-danger">
          {feed.error}
        </p>
      )}
      {/* 조용히 적게 보여주면 «지금 한가하다» 로 오해한다. **누가·왜** 빠졌는지까지 적는다 —
          수만 적으면 어느 서버를 믿고 봐야 할지 모르고, 이유를 안 적으면 어디를 고칠지 모른다. */}
      {missedMine.empty.length > 0 && (
        <p
          className="border-b border-line px-3 py-1.5 text-micro text-warn"
          title={t('콜렉터가 이 서버의 에이전트 연결을 제때 얻지 못했습니다. 콜렉터 로그의 S501 을 확인하세요.')}
        >
          {t('연결을 못 얻어 못 물어본 서버')}: {missedMine.empty.map(serverName).join(', ')}
        </p>
      )}
      {missedMine.silent.length > 0 && (
        <p
          className="border-b border-line px-3 py-1.5 text-micro text-warn"
          title={t('콜렉터가 이 서버를 «비활성» 으로 보고 조회 대상에서 뺐습니다. 하트비트(UDP)가 object_deadtime_ms(기본 8초) 안에 오지 않으면 그렇게 됩니다.')}
        >
          {t('콜렉터가 비활성으로 보는 서버')}: {missedMine.silent.map(serverName).join(', ')}
        </p>
      )}
      {missedMine.stale > 0 && (
        <p className="border-b border-line px-3 py-1.5 text-micro text-fg-faint">
          {t('못 받은 서버는 직전 값을 흐리게 이어 보여줍니다')}
        </p>
      )}

      <section aria-label={t('액티브 현황')} className="px-3 pt-3">
        <ActiveGauge
          counts={counts}
          oldest={oldest}
          oldestServer={oldest === null ? '' : serverName(oldest.obj_hash)}
          at={oldest !== null && (feed.stale.has(oldest.obj_hash) || feed.carriedRows.has(rowKey(oldest))) ? null : feed.at}
        />
      </section>

      {/* 흐름 — 게이지 바로 아래다. 게이지가 «지금 몇 건» 이라면 이건 «그게 쌓이는 중인가,
          빠지는 중인가» 다. 둘이 붙어 있어야 지금 수가 많은 것인지 아닌지 읽힌다. */}
      <section className="px-3 pt-3">
        {/* **접속이 바뀌면 다시 세운다.** 흐름 차트는 «무엇이 사라졌나» 로 완료를 아는데,
            추적표를 들고 가면 이전 서버의 점이 새 서버에서 끝난 것처럼 빠져나간다. */}
        <FlowChart
          key={connectionEpoch}
          live={liveNow}
          polledAt={feed.at}
          tps={tps}
          onPickLive={setDetail}
          picked={picked}
        />
      </section>

      {/* 풀 줄 — 자리가 뜻이다. 위(게이지)가 «얼마나», 아래(목록)가 «무엇 때문에» 고,
          그 사이에 «자원이 남아 있나» 가 놓인다. */}
      <section aria-label={t('커넥션 풀')} className="shrink-0 px-3 pt-3">
        <PoolStrip pools={pools} anyDatasource={anyDatasource} />
      </section>

      {/* 본문 — 왼쪽은 접은 것, 오른쪽은 편 것 */}
      <div className="mt-3 flex min-h-0 flex-1 gap-3 px-3 pb-3">
        <aside
          aria-label={t('무엇을 기다리나')}
          className="flex w-[260px] shrink-0 flex-col rounded border border-line bg-surface"
        >
          <ResourceGroups
            groups={groups}
            selected={group}
            onSelect={setGroup}
            total={counts.total}
          />
        </aside>

        <section
          aria-label={t('실행 중인 트랜잭션')}
          className="flex min-w-0 flex-1 flex-col rounded border border-line bg-surface"
        >
          <div className="flex items-baseline justify-between border-b border-line px-3 py-2">
            <span className="text-micro tracking-wide text-fg-dim uppercase">
              {t('실행 중인 트랜잭션')}
            </span>
            <span className="text-micro text-fg-faint">
              {filtering
                ? `${shown.length} / ${counts.total}${t('건')}`
                : `${counts.total}${t('건')}`}
            </span>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            <ActiveList
              rows={shown}
              stale={feed.stale}
              carriedRows={feed.carriedRows}
              holds={feed.holds}
              at={feed.at}
              maxElapsed={counts.maxElapsed}
              serverName={serverName}
              onPick={setDetail}
              onPickQuery={setQueryOf}
            />
          </div>

          {/* 이 화면이 무엇을 못 보여주는지. 빼면 «왜 대부분 비어 있냐» 가 된다 */}
          <p className="border-t border-line px-3 py-1.5 text-micro text-fg-faint">
            {t('순간 스냅샷입니다 — 짧게 끝나는 쿼리는 잡히지 않습니다. 쿼리의 바인드 값은 «상세» 에서 봅니다.')}
          </p>
        </section>
      </div>

      {queryOf && (
        <QueryDetailDialog
          row={queryOf}
          rows={mine}
          serverName={serverName}
          onOpenStack={r => {
            setQueryOf(null);
            setDetail(r);
          }}
          onClose={() => setQueryOf(null)}
        />
      )}

      {detail?.txid && (
        <ThreadDetailDialog
          objHash={detail.obj_hash}
          threadId={detail.id}
          txid={detail.txid}
          service={detail.service}
          objName={serverName(detail.obj_hash)}
          onClose={() => setDetail(null)}
        />
      )}
    </div>
  );
});

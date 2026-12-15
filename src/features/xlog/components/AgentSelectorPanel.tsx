// src/features/xlog/components/AgentSelectorPanel.tsx

import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { getObjectList } from '../api/scouterApi';
import type { AgentObject } from '../types/xlog';
import { agentRowState, groupCheck, toggleGroupPick } from './agentFilter';
import { displayNames, groupAgents, type GroupBy } from './agentTree';
import { shouldShowTypes, typeCounts, typeLabel, typeTone } from './objectTypes';
import { ContextMenu, type MenuItem } from '../../../components/ContextMenu';
import { panelMenuItems } from './panelMenu';
import type { GroupSelection } from '../hooks/groupSelection';
import type { PanelKind } from '../hooks/xlogTabs';
import { ObjectInspector, type InspectKind } from './ObjectInspector';
import { ConfigSettingsDialog } from '../../config/ConfigSettingsDialog';
import { isDatasourceObjectType, isJavaeeObjectType, learnFamiliesFromObjects } from '../types/counter';
import type { DupSuspect } from '../hooks/dupNames';
import { t } from '../../../i18n';
import { getAgentColor } from '../utils/colorPalette';
import { useViewOptions } from '../hooks/useViewOptions';
import { useThemeEpoch } from '../../../styles/useThemeEpoch';
import { Button } from '../../../components/Button';
import { hideDead, isHidden, loadHidden, pruneHidden, saveHidden, type HiddenMap } from './hiddenInactive';
import { serverNow } from '../utils/serverClock';

interface AgentSelectorPanelProps {
  isConnected: boolean;
  selectedHashes: Set<number>;
  onSelectionChange: (hashes: Set<number>) => void;
  /**
   * 통째로 고른 **서비스 이름**들. 없으면 예전처럼 해시만 다뢬다.
   *
   * 해시가 아니라 이름을 드는 이유는 `groupSelection.ts` 참고 —
   * ECS 에서 Task 는 계속 갈린다.
   */
  selectedServices?: ReadonlySet<string>;
  onToggleService?: (name: string) => void;
  /** 펼쳐서 낱개를 누를 때. 그룹이 켜져 있으면 그걸 푸는 일까지 한다 */
  onPickTask?: (agent: AgentObject) => void;
  /**
   * 이 대상으로 판을 연다 — 오른쪽 클릭 «XLog 열기 · EQ 열기 · 카운터 …». 판은 대상 고정이다.
   * 없으면 메뉴에 이 항목들을 안 단다
   */
  onOpenPanel?: (target: GroupSelection, kind: PanelKind, counter?: string) => void;
  /** 고른 서비스(없으면 고른 서버)마다 XLog 판을 하나씩 열고 격자로 정렬한다 */
  onOpenEach?: () => void;
  /** 에이전트를 두 번 눌렀다 — 그것만 보기(원본의 더블클릭). 다시 두 번 누르면 되돌린다 */
  onSoloAgent?: (agent: AgentObject) => void;
  /**
   * 죽은 서버를 **이 PC 화면에서만** 숨길 때 무엇별로 기억하나(콜렉터 server_id). 없으면 숨기기 버튼을 안 그린다.
   * 콜렉터에서 지우지 않는다 — 같은 콜렉터를 보는 다른 사람 화면은 그대로다(`hiddenInactive.ts`)
   */
  hideScope?: string;
  /**
   * 지금 판이 과거 구간을 보는가. 그러면 **아무것도 숨기지 않는다** — 그때 돌던 서버는 지금 내려가 있을 수 있고,
   * 숨기면 트리에서 체크할 수가 없어 그 서버의 과거를 못 본다
   */
  pastMode?: boolean;
  onAgentsLoaded?: (agents: AgentObject[]) => void;
  /** 무엇으로 묶을지. 껐다 켜도 남는다 */
  groupBy: GroupBy;
  onGroupByChange: (by: GroupBy) => void;
  /**
   * 이름이 겹친 것으로 보이는 서버 — Task 여럿이 같은 obj_name 을 쓴다(`dupNames.ts`). 줄에 ⚠ 를 단다.
   * 그 서버의 카운터·Active 는 그중 1대 몫이라, 목록에서부터 알아야 한다
   */
  dupNames?: ReadonlyMap<number, DupSuspect>;
  /** 판이 여럿일 때 이 트리가 고치는 판의 이름. 없으면 줄을 안 그린다 */
  editing?: string;
}

export const AgentSelectorPanel = memo(function AgentSelectorPanel({
  isConnected,
  selectedHashes,
  onSelectionChange,
  selectedServices,
  onToggleService,
  onPickTask,
  onOpenPanel,
  onOpenEach,
  onSoloAgent,
  hideScope,
  pastMode = false,
  onAgentsLoaded,
  groupBy,
  onGroupByChange,
  dupNames,
  editing,
}: AgentSelectorPanelProps) {
  // 색 칸은 getAgentColor 를 그릴 때 읽는다. 서버 색의 기준이 바뀌면(서비스로 묶기 —
  // App 의 setAgentColorKey) 다시 그려야 칸이 XLog 점과 같은 색이 된다.
  useThemeEpoch();
  /** 콜렉터가 준 그대로. 목록에 그리는 것은 숨긴 것을 뺀 `agents` 다 */
  const [allAgents, setAgents] = useState<AgentObject[]>([]);
  const [loading, setLoading] = useState(false);
  /** 목록 안 검색어 */
  const [query, setQuery] = useState('');
  /** 접어 둔 묶음 이름들 */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  /**
   * XLog 를 안 만드는 종류(커넥션 풀·호스트)를 **처음 한 번 접어 둔다.**
   *
   * 서버 목록은 XLog 를 고르는 자리인데, WAS 넷 사이에 HikariPool 넷·호스트 하나가 같은 무게로
   * 깔려 정작 고를 것이 아래로 밀렸다. 고르기는 건드리지 않는다 — 접기만 한다. 사람이 펼치면 그대로 둔다.
   */
  const autoCollapsed = React.useRef(false);
  /**
   * 보기로 켜 둔 종류들. **비어 있으면 «거를 것이 없다»** 다 (`agentTree.matchesType`).
   *
   * 서버 고르기(`selectedHashes`)와 **다른 축**이다. 저쪽은 «무엇을 그릴지» 고,
   * 이건 «목록에서 무엇을 볼지» 다 — 종류를 걸러도 이미 고른 서버는 그대로 그려진다.
   * 둘을 묶으면 datasource 를 목록에서 잠깐 치우려다 차트가 비어 버린다.
   */
  const [pickedTypes, setPickedTypes] = useState<ReadonlySet<string>>(new Set());
  const { hideInactiveMin } = useViewOptions();
  /** 손으로 숨긴 것 — 콜렉터마다 따로 남는다 */
  const [hidden, setHidden] = useState<HiddenMap>(() => (hideScope ? loadHidden(hideScope) : new Map()));
  const [showHidden, setShowHidden] = useState(false);
  useEffect(() => {
    setHidden(hideScope ? loadHidden(hideScope) : new Map());
  }, [hideScope]);
  // 목록에서 사라졌거나 다시 산 것은 잊는다. **빈 목록으로는 안 한다** — 끊긴 사이에 다 잊으면 다시 붙을 때 쏟아진다
  useEffect(() => {
    if (!hideScope || allAgents.length === 0) return;
    setHidden(prev => {
      const next = pruneHidden(prev, allAgents);
      if (next !== prev) saveHidden(hideScope, next);
      return next;
    });
  }, [allAgents, hideScope]);
  /** 목록에 그릴 것 — 숨긴 것을 뺀다. 골라 둔 것은 안 숨긴다(과거 구간에서 고른 죽은 Task) */
  const agents = useMemo(() => {
    if (!hideScope || showHidden || pastMode) return allAgents;
    const now = serverNow();
    return allAgents.filter(a => !isHidden(a, hidden, now, hideInactiveMin, selectedHashes));
  }, [allAgents, hidden, hideInactiveMin, selectedHashes, showHidden, hideScope, pastMode]);
  const hiddenCount = allAgents.length - agents.length;

  useEffect(() => {
    if (!isConnected) { setAgents([]); return; }
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        const list = await getObjectList();
        if (!cancelled) {
          // 접속한 뒤에 새 종류의 에이전트가 붙을 수 있다. 그 종류가 WAS 인지 호스트인지
          // 배워 둔다 — 안 그러면 다음 접속까지 메뉴·색·카운터 대상에서 빠진다.
          learnFamiliesFromObjects(list);
          setAgents(list);
          onAgentsLoaded?.(list);
        }
      } catch { /* 무시 */ } finally {
        if (!cancelled) setLoading(false);
      }
    };
    load();
    const timer = setInterval(load, 10_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [isConnected, onAgentsLoaded]);

  const handleToggle = useCallback((hash: number) => {
    // 서비스 묶기를 쓰는 중이면 «그룹을 풀고 낱개로» 까지 다뤄야 한다(`pickTask`).
    // 그냥 해시만 뒤집으면 그룹이 다음 갱신에 다시 채워 «꺼도 그대로» 가 된다.
    const agent = onPickTask ? agents.find(a => a.obj_hash === hash) : undefined;
    if (onPickTask && agent) { onPickTask(agent); return; }
    const next = new Set(selectedHashes);
    if (next.has(hash)) next.delete(hash); else next.add(hash);
    onSelectionChange(next);
  }, [selectedHashes, onSelectionChange, onPickTask, agents]);

  /** 고른 것을 전부 푼다. **«전부 표시» 가 아니라 «아무것도 안 봄» 이다** (agentFilter.ts) */
  const handleClearFilter = useCallback(() => onSelectionChange(new Set()), [onSelectionChange]);

  /** 묶음을 통째로. 100대짜리 목록에서 한 대씩 누르게 두지 않는다 */
  const handleToggleGroup = useCallback(
    (hashes: readonly number[]) => onSelectionChange(toggleGroupPick(selectedHashes, hashes)),
    [selectedHashes, onSelectionChange],
  );

  const filtering = selectedHashes.size > 0;
  const aliveCount = agents.filter(a => a.alive).length;
  /** 겹치는 짧은 이름은 부모를 붙여 가른다 (displayNames). 묶음과 무관하게 전체에서 본다 */
  const labels = useMemo(() => displayNames(agents), [agents]);
  /** 지금 죽어 있는 것을 이 PC 화면에서 숨긴다 — 콜렉터에는 아무것도 안 보낸다 */
  const handleHideDead = useCallback(() => {
    if (!hideScope) return;
    setShowHidden(false);
    setHidden(prev => {
      const next = hideDead(prev, agents);
      saveHidden(hideScope, next);
      return next;
    });
  }, [agents, hideScope]);

  /**
   * 종류가 둘 이상일 때만 종류를 말한다.
   *
   * 전부 tomcat 인 환경에서 줄마다 `tomcat` 을 붙이면 정보가 아니라 여백을 먹는 글자다
   * — 칩도 배지도 그때는 통째로 없앤다.
   */
  const kinds = useMemo(() => typeCounts(agents), [agents]);
  const multiType = useMemo(() => shouldShowTypes(agents), [agents]);

  // **설정의 묶기 규칙을 쓴다.** 예전에는 빠뜨려 기본 규칙으로 묶었다 — 규칙을 바꾼 사이트에서는
  // 목록의 묶음과 실제로 조회되는 대상(App 이 설정 규칙으로 푼다)이 달랐다.
  const { groupRule } = useViewOptions();
  const groups = useMemo(
    () =>
      groupAgents(
        agents,
        query,
        groupBy,
        multiType ? pickedTypes : undefined,
        groupRule,
        selectedServices ?? new Set(),
      ),
    [agents, query, groupBy, multiType, pickedTypes, groupRule, selectedServices],
  );
  /**
   * «고른 것만» — 서버가 수십 대면 고른 것이 어디 있는지 목록을 훑어야 했다. 켜면 고른 서버(와 고른 서비스의 빈 마디)만 남는다.
   * 고른 것이 없으면 의미가 없어 꺼진 것과 같다
   */
  const [onlyPicked, setOnlyPicked] = useState(false);
  const pickedOnly = onlyPicked && selectedHashes.size > 0;
  const listed = useMemo(
    () =>
      pickedOnly
        ? groups
            .map(g => ({ ...g, agents: g.agents.filter(a => selectedHashes.has(a.obj_hash)) }))
            .filter(g => g.agents.length > 0 || (selectedServices?.has(g.type) ?? false))
        : groups,
    [pickedOnly, groups, selectedHashes, selectedServices],
  );
  const shown = groups.reduce((n, g) => n + g.agents.length, 0);
  const typeFiltering = multiType && pickedTypes.size > 0;

  const toggleType = useCallback((type: string) => {
    setPickedTypes(prev => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }, []);

  /**
   * 줄마다 종류를 적을 것인가.
   *
   * 타입으로 묶었을 때는 **묶음 머리가 이미 그 말을 하고 있다.** 같은 말을 두 번 적으면
   * 줄이 길어질 뿐이라, 그때는 배지를 접는다. 그룹(호스트)으로 묶었을 때가 원래
   * 종류를 알 데가 없던 자리다 — `/order-app` 아래 WAS 와 커넥션 풀이 섞여 있다.
   */
  const showBadge = multiType && groupBy !== 'type';
  /** 검색 중에는 접힘을 무시한다 — 찾은 걸 숨기면 검색이 아니다 */
  const searching = query.trim() !== '';

  useEffect(() => {
    if (autoCollapsed.current || groupBy !== 'type' || agents.length === 0) return;
    autoCollapsed.current = true;
    const quiet = new Set(agents.map(a => a.obj_type).filter(ty => !isJavaeeObjectType(ty)));
    if (quiet.size > 0) setCollapsed(prev => new Set([...prev, ...quiet]));
  }, [agents, groupBy]);

  const toggleGroup = useCallback((type: string) => {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }, []);

  /**
   * 죽은 것을 펼쳐 둔 묶음.
   *
   * **죽은 것은 기본으로 접는다.** ECS 에서는 재배포마다 죽은 Task 가 한 줄씩 쌓여(F-60)
   * 정리를 안 하면 살아 있는 Task 가 죽은 줄 사이에 묻힌다. 접어도 «죽은 N개» 줄과
   * 묶음 머리의 `살아 있는 수/전체` 는 남으므로 «하나가 내려갔다» 는 신호는 사라지지 않는다.
   */
  const [deadOpen, setDeadOpen] = useState<ReadonlySet<string>>(new Set());
  const toggleDead = useCallback((type: string) => {
    setDeadOpen(prev => {
      const next = new Set(prev);
      if (!next.delete(type)) next.add(type);
      return next;
    });
  }, []);
  /**
   * 이 줄을 보이나. 검색 중이거나 펼쳤으면 전부, 아니면 살아 있는 것과 **골라 둔 것**
   * (과거 구간을 볼 때 죽은 Task 도 고르기에 들어간다 — 고른 것이 안 보이면 안 된다).
   */
  const showAgent = (a: AgentObject, group: string): boolean =>
    searching || deadOpen.has(group) || a.alive || selectedHashes.has(a.obj_hash);
  const deadCount = (g: { agents: AgentObject[] }): number => g.agents.filter(a => !a.alive).length;
  const hiddenDead = (g: { type: string; agents: AgentObject[] }): number =>
    g.agents.filter(a => !showAgent(a, g.type)).length;

  /** 우클릭한 에이전트와 메뉴 위치 */
  const [menu, setMenu] = useState<{ agent: AgentObject; x: number; y: number } | null>(null);
  /** 열려 있는 조회 창 */
  const [inspect, setInspect] = useState<{ agent: AgentObject; kind: InspectKind } | null>(null);
  /**
   * 설정 창을 연 에이전트.
   *
   * 설정은 조회 창(`ObjectInspector`)이 아니라 **따로 된 설정 창**이다 — 구역·설명이 붙은
   * 편집 화면이라 조회 창의 폭으로는 안 들어가고, 콜렉터 설정과 같은 창을 쓴다.
   */
  const [configOf, setConfigOf] = useState<AgentObject | null>(null);

  const handleContextMenu = useCallback((e: React.MouseEvent, agent: AgentObject) => {
    e.preventDefault();
    setMenu({ agent, x: e.clientX, y: e.clientY });
  }, []);
  /** 묶음 머리 오른쪽 클릭 — 그 묶음으로 판 열기 */
  const [groupMenu, setGroupMenu] = useState<{ items: MenuItem[]; x: number; y: number } | null>(null);
  /** 고른 것 각각 XLog — 여러 곳에서 같은 항목 */
  const eachItem: MenuItem[] = onOpenEach
    ? [{ label: t('고른 것 각각 XLog 로 열기 (격자)'), onSelect: onOpenEach, divider: true }]
    : [];

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-raised">
      {/* 헤더
          "SERVICES" 레이블은 패널 타이틀바와 글자까지 같은 중복이었다.
          그 자리에 실제로 모르는 값 — 살아 있는 개수 — 를 놓는다. */}
      {/* **좁으면 두 줄로 접는다** — 한 줄에 우겨 넣으면 오른쪽 `n대 선택 ✕` 가 잘려, 몇 대를 골랐는지와 푸는 단추를 함께 잃었다(검토 U4) */}
      {editing && (
        // 판이 여럿이면 이 트리가 **어느 판**을 고치는지 적는다 — 위 툴바의 «고치는 판» 과 같은 말(검토 U3)
        <div
          className="flex shrink-0 items-center gap-1 truncate border-b border-line bg-accent/5 px-2.5 py-1 text-micro text-fg-dim"
          title={t('왼쪽 트리는 지금 판의 고르기를 보여 주고 고칩니다. 다른 판을 고치려면 그 판을 누르세요')}
        >
          {t('고치는 판')} <span className="truncate font-semibold text-accent-bright">{editing}</span>
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-y-1 border-b border-line px-2.5 py-1.5">
        <span className="text-micro text-fg-dim">
          {isConnected ? (
            <>
              <span title={t('살아 있는 서버 / 전체')}>
                <span className="tnum font-mono text-fg-muted">{aliveCount}</span>
                <span className="text-fg-faint">/{agents.length}</span>
              </span>
            </>
          ) : (
            '—'
          )}
          {loading && <span className="ml-1 animate-pulse text-accent-bright">•</span>}
          {/* 죽은 것이 없으면 **그리지 않는다.** 누를 이유가 없는 버튼은 자리만 먹는다.
              콜렉터는 죽은 오브젝트를 스스로 안 지운다(F-60) — ECS 에서는 재배포마다 쌓인다. */}
          {isConnected && hideScope && !pastMode && agents.length > aliveCount && (
            <button
              type="button"
              onClick={handleHideDead}
              title={t('내려간 서버를 이 PC 화면에서만 숨깁니다. 콜렉터와 다른 사람 화면은 그대로이고, 같은 이름으로 다시 뜨면 다시 보입니다')}
              className="btn-ghost ml-2 px-1.5 py-0 text-micro"
            >
              {/* 머리글이 한 줄에 들도록 짧게 — 무엇을 하는지는 풍선 도움말이 말한다 */}
              {`${t('숨기기')} ${agents.length - aliveCount}`}
            </button>
          )}
          {/* 숨긴 것이 있다고 말한다 — 말없이 빠지면 «서버가 사라졌다» 로 읽힌다. 누르면 잠시 다 보인다 */}
          {isConnected && hideScope && !pastMode && (hiddenCount > 0 || showHidden) && (
            <button
              type="button"
              onClick={() => setShowHidden(v => !v)}
              aria-pressed={showHidden}
              title={showHidden
                ? t('숨긴 서버를 다시 숨깁니다')
                : t('내려간 지 오래됐거나 숨기기로 숨긴 서버입니다. 누르면 잠시 함께 보입니다')}
              className="btn-ghost ml-1 px-1.5 py-0 text-micro text-fg-faint"
            >
              {showHidden ? t('숨긴 것 접기') : `${t('숨김')} ${hiddenCount}`}
            </button>
          )}
        </span>
        {/* **«전부» 라는 상태는 없다.** 고른 것이 곧 보는 것이라, 여기 적히는 수가
            화면에 그려지는 서버 수와 같다. 0 이면 화면도 비어 있다. */}
        {filtering ? (
          <span className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => setOnlyPicked(v => !v)}
              aria-pressed={onlyPicked}
              title={t('목록에 고른 서버만 남깁니다 — 서버가 많을 때 무엇을 골랐는지 봅니다')}
              className={`rounded px-1.5 py-0.5 text-micro ${onlyPicked ? 'bg-accent/15 text-fg' : 'text-fg-dim hover:bg-hover hover:text-fg'}`}
            >
              {t('고른 것만')}
            </button>
            <Button
              variant="ghost"
              size="xs"
              onClick={handleClearFilter}
              title={t('고른 서버를 모두 풉니다')}
              className="text-accent-bright"
            >
              <span className="tnum font-mono">{selectedHashes.size}</span>
              {t('대 선택')} ✕
            </Button>
          </span>
        ) : (
          <span className="px-1.5 text-micro text-fg-faint">{t('고른 서버 없음')}</span>
        )}
      </div>

      {/* 찾기 — 오브젝트가 백 개를 넘으면 눈으로 훑는 건 방법이 못 된다 */}
      {isConnected && agents.length > 0 && (
        <div className="shrink-0 border-b border-line px-2 py-1.5">
          {/* **두 기준은 서로를 대신하지 못한다.** 타입은 «무엇인가», 그룹은 «어디에
              속하는가» 다. 운영에서는 obj_type 에 시스템 이름을 넣어 쓰기도 해서
              겹치기도 하지만, 그때도 그룹 쪽이 한 겹 더 잘게 나눈다. */}
          {/* 종류 거르기 — **묶기와 다른 축이다.** 묶기는 «어떻게 쌓을지» 고
              이건 «무엇을 볼지» 다. 그룹으로 묶어 놓고 WAS 만 보는 일이 실제로 잦다.
              종류가 하나뿐인 환경에서는 통째로 안 뜬다. */}
          {/* 타입으로 묶었으면 목록의 마디가 곧 종류라 이 줄은 같은 말을 한 번 더 한다 — 그때는 안 그린다 */}
          {multiType && groupBy !== 'type' && (
            <div className="mb-1.5 flex flex-wrap items-center gap-1">
              <span className="text-micro text-fg-dim">{t('종류')}</span>
              {kinds.map(k => {
                const on = pickedTypes.has(k.type);
                return (
                  <button
                    key={k.type}
                    onClick={() => toggleType(k.type)}
                    aria-pressed={on}
                    title={`${k.type} — ${k.aliveCount}/${k.count} ${t('활성')}`}
                    className={`rounded border px-1.5 py-0.5 font-mono text-micro ${
                      on
                        ? `border-accent/60 bg-accent/10 ${typeTone(k.type)}`
                        : `border-transparent ${typeFiltering ? 'text-fg-faint opacity-60' : typeTone(k.type)} hover:bg-hover`
                    }`}
                  >
                    {k.type}
                    <span className="tnum ml-1 text-fg-faint">{k.count}</span>
                  </button>
                );
              })}
              {typeFiltering && (
                <button
                  onClick={() => setPickedTypes(new Set())}
                  title={t('종류 조건을 풉니다')}
                  className="rounded px-1 py-0.5 text-micro text-accent-bright hover:bg-hover"
                >
                  ✕
                </button>
              )}
            </div>
          )}
          {/* 찾기와 묶기를 한 줄에 — 목록 앞에 조작 줄이 다섯이라 고를 서버가 아래로 밀렸다.
              **두 기준은 서로를 대신하지 못한다.** 타입은 «무엇인가», 그룹은 «어디에 속하는가»,
              서비스는 «같은 서비스의 ECS Task 들» 이다. */}
          <div className="flex items-center gap-1">
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder={t('이름·타입 찾기')}
              aria-label={t('이름 · 타입 찾기')}
              className="search-field min-w-0 flex-1 rounded py-0.5 pr-1.5 text-small"
            />
            <select
              value={groupBy}
              onChange={e => onGroupByChange(e.target.value as GroupBy)}
              aria-label={t('묶기')}
              title={t('목록을 무엇으로 묶을지 — 타입(tomcat · datasource · linux) · 그룹(이름의 부모 경로) · 서비스(같은 서비스의 ECS Task)')}
              className="shrink-0 rounded border border-line-control bg-input py-0.5 pr-[22px] pl-1.5 text-micro text-fg"
            >
              <option value="type">{t('타입별')}</option>
              <option value="group">{t('그룹별')}</option>
              <option value="service">{t('서비스별')}</option>
            </select>
            {searching && (
              <button
                onClick={() => setQuery('')}
                title={t('검색어 지우기')}
                aria-label={t('검색어 지우기')}
                className="flex size-5 shrink-0 items-center justify-center rounded text-fg-dim hover:bg-hover hover:text-fg"
              >
                ✕
              </button>
            )}
          </div>
          {(searching || typeFiltering) && (
            <p className="mt-1 text-micro text-fg-faint">
              <span className="tnum font-mono">{shown}</span>
              {t('건 찾음')} · <span className="tnum font-mono">{agents.length}</span>
              {t('건 중')}
            </p>
          )}
        </div>
      )}

      {/* 목록 */}
      <div className="flex-1 overflow-y-auto">
        {!isConnected && <Empty>{t('연결되지 않음')}</Empty>}
        {isConnected && agents.length === 0 && !loading && <Empty>{t('에이전트 없음')}</Empty>}
        {isConnected && agents.length > 0 && groups.length === 0 && (
          <Empty>{t('조건에 맞는 항목이 없습니다.')}</Empty>
        )}
        {listed.map(group => {
          const open = searching || pickedOnly || !collapsed.has(group.type);
          // **보이는 것만 고른다.** 검색으로 걸러 낸 상태에서 묶음을 켜면
          // 안 보이는 서버까지 딸려 오는데, 그건 무엇을 골랐는지 알 수 없게 만든다.
          const groupHashes = group.agents.map(a => a.obj_hash);
          // 서비스 마디만 **이름으로** 고른다 — 그래야 Task 가 드나들어도 따라간다.
          // 종류·호스트 마디는 그저 접는 칸이라 지금까지처럼 해시로 다룬다.
          const isService = group.kind === 'service' && onToggleService !== undefined;
          return (
            <div key={group.type}>
              {/* 묶음 머리 — 접혀 있어도 **살아 있는 수**는 보여야 한다.
                  체크와 접기는 **다른 버튼**이다. 한 버튼에 묶으면 목록을 펼치려다
                  100대가 통째로 켜진다. */}
              <div
                className="flex items-center gap-1.5 border-b border-line/60 bg-surface/60 px-2 py-1"
                onContextMenu={
                  onOpenPanel
                    ? e => {
                        e.preventDefault();
                        // 서비스 마디는 이름으로(Task 가 갈려도 따라간다), 나머지는 그 묶음의 서버들로
                        const target: GroupSelection = isService
                          ? { services: new Set([group.type]), hashes: new Set() }
                          : { services: new Set(), hashes: new Set(groupHashes) };
                        const types = [...new Set(group.agents.map(a => a.obj_type))];
                        setGroupMenu({
                          items: [
                            ...panelMenuItems((k, c) => onOpenPanel(target, k, c), types.length === 1 ? types[0] : null, isService),
                            ...eachItem,
                          ],
                          x: e.clientX,
                          y: e.clientY,
                        });
                      }
                    : undefined
                }
              >
                <input
                  type="checkbox"
                  checked={
                    // 서비스 마디는 **이름으로** 켜져 있다. 해시로 보면 풀린 뒤에도
                    // 낱개가 다 골라 있으면 «그룹이 켜진 것» 으로 보여 서로 어긋난다.
                    isService
                      ? (selectedServices?.has(group.type) ?? false)
                      : groupCheck(selectedHashes, groupHashes) === 'all'
                  }
                  ref={el => {
                    // 일부만 고른 묶음은 «켜짐» 도 «꺼짐» 도 아니다. 둘 중 하나로 그리면
                    // 눌렀을 때 무슨 일이 날지 화면이 말해 주지 못한다.
                    if (!el) return;
                    el.indeterminate = isService
                      ? !(selectedServices?.has(group.type) ?? false) &&
                        groupCheck(selectedHashes, groupHashes) !== 'none'
                      : groupCheck(selectedHashes, groupHashes) === 'some';
                  }}
                  onChange={() =>
                    isService && onToggleService
                      ? onToggleService(group.type)
                      : handleToggleGroup(groupHashes)
                  }
                  title={
                    isService
                      ? t('이 서비스를 통째로 고릅니다. Task 가 드나들면 저절로 따라갑니다')
                      : t('이 묶음을 통째로 고릅니다')
                  }
                  aria-label={group.type}
                  className="shrink-0 cursor-pointer"
                />
                <button
                  onClick={() => toggleGroup(group.type)}
                  aria-expanded={open}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  <span className={`shrink-0 text-micro text-fg-dim ${open ? '' : '-rotate-90'}`}>
                    ▾
                  </span>
                  <span className="min-w-0 flex-1 truncate text-micro font-medium text-fg-muted">
                    {group.type}
                  </span>
                </button>
                <span className="tnum shrink-0 font-mono text-micro text-fg-faint">
                  {group.aliveCount}/{group.agents.length}
                </span>
              </div>

              {open && group.agents.length === 0 && (
                // 골라 둔 서비스인데 목록에 Task 가 하나도 없다(agentTree keepServices).
                // 마디는 남겨 두어 고른 것을 풀 수 있게 한다.
                <div className="px-2.5 py-1.5 text-micro text-fg-faint">
                  {t('목록에 Task 가 없습니다 — 정리됐거나 아직 안 떴습니다')}
                </div>
              )}
              {open && (
                <div className="divide-y divide-line/40">
                  {group.agents.filter(a => showAgent(a, group.type)).map(agent => {
                    const state = agentRowState(selectedHashes, agent.obj_hash);
                    const name = labels.get(agent.obj_hash) ?? '';
                    return (
            <div
              key={agent.obj_hash}
              onClick={() => handleToggle(agent.obj_hash)}
              onDoubleClick={onSoloAgent ? () => onSoloAgent(agent) : undefined}
              onContextMenu={e => handleContextMenu(e, agent)}
              // 메뉴가 떠 있는 동안에는 풍선 도움말을 거둔다 — 오른쪽 클릭 자리에 그대로 남아
              // 메뉴 항목 위를 덮었다.
              title={menu ? undefined : `${agent.obj_name}\n${agent.address}\nv${agent.version}`}
              className={[
                'flex cursor-pointer items-center gap-2 border-l-2 px-2.5 py-1.5 text-small select-none',
                // 전부 보이는 중(plain)에는 칠하지 않는다 — 전부를 강조하면 강조가 아니다.
                state === 'picked'
                  ? 'border-l-accent bg-accent/12'
                  // 고르지 않은 것은 **흐리게 하지 않는다** — 투명도를 내리면 꺼진 서버(아래 opacity-40)와
                  // 구별되지 않았고, 다크 테마에서는 이름이 거의 안 읽혔다. 글자 색만 한 단계 낮춘다
                  : 'border-l-transparent hover:bg-hover/60',
                agent.alive ? '' : 'opacity-40',
              ].join(' ')}
            >
              <span
                className={`size-1.5 shrink-0 rounded-full ${agent.alive ? 'bg-ok' : 'bg-fg-faint'}`}
                aria-hidden
              />
              {/* 이 서버의 점·선 색. XLog 와 카운터 차트가 같은 색을 쓰므로 이 칸이 범례다.
                  앞의 둥근 점은 살아 있음 표시라 겹쳐 쓰지 않는다.
                  트랜잭션을 내는 javaee 만 단다 — 나머지는 XLog 에 점이 없다. */}
              {isJavaeeObjectType(agent.obj_type) && (
                <span
                  className="h-2.5 w-1 shrink-0 rounded-sm"
                  style={{ backgroundColor: getAgentColor(agent.obj_hash) }}
                  aria-hidden
                />
              )}
              <TailName
                text={name || `[${agent.obj_hash}]`}
                className={state === 'excluded' ? 'text-fg-muted' : state === 'picked' ? 'font-medium text-fg' : 'text-fg'}
              />
              {dupNames?.has(agent.obj_hash) && (
                <span
                  className="shrink-0 text-micro text-warn"
                  title={dupTitle(dupNames.get(agent.obj_hash))}
                  aria-label={t('이름이 겹친 서버')}
                >
                  ⚠
                </span>
              )}
              {/* 종류. **이름으로 추측한 게 아니라 콜렉터가 준 `objType` 이다.**
                  색은 Family(javaee · host · datasource)로 준다 — 처음 보는 종류가
                  와도 이름은 그대로 뜬다. 타입으로 묶었을 때는 묶음 머리와 같은 말이라 접는다. */}
              {showBadge && (
                <span
                  className={`shrink-0 font-mono text-micro ${typeTone(agent.obj_type)}`}
                  title={`${t('오브젝트 종류')} — ${typeLabel(agent.obj_type)}`}
                >
                  {typeLabel(agent.obj_type)}
                </span>
              )}
            </div>
                    );
                  })}
                  {!searching && hiddenDead(group) > 0 && (
                    <button
                      type="button"
                      onClick={() => toggleDead(group.type)}
                      className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-micro text-fg-faint hover:text-fg-muted"
                    >
                      ▸ {t('죽은')} {hiddenDead(group)}{t('개')}
                    </button>
                  )}
                  {!searching && deadOpen.has(group.type) && deadCount(group) > 0 && (
                    <button
                      type="button"
                      onClick={() => toggleDead(group.type)}
                      className="flex w-full items-center gap-1.5 px-2.5 py-1 text-left text-micro text-fg-faint hover:text-fg-muted"
                    >
                      ▾ {t('죽은 것 접기')}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {groupMenu && (
        <ContextMenu x={groupMenu.x} y={groupMenu.y} onClose={() => setGroupMenu(null)} items={groupMenu.items} />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            // 원본의 Performance Counter — 이 서버 하나로 판을 연다(대상 고정)
            ...(onOpenPanel
              ? panelMenuItems(
                  (k, c) => onOpenPanel({ services: new Set(), hashes: new Set([menu.agent.obj_hash]) }, k, c),
                  menu.agent.obj_type,
                )
              : []),
            ...eachItem,
            {
              // 판 열기와 «들여다보기»(속성 · 스레드 …) 사이 가름선
              divider: onOpenPanel !== undefined,
              // 어떤 오브젝트든 신원은 있다. **막지 않는다** — 목록에 떠 있는데
              // 정체를 못 묻는 오브젝트가 있으면 그게 제일 답답하다.
              label: t('속성'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'properties' }),
            },
            {
              label: t('실행 중인 트랜잭션'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'active' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              label: t('스레드 목록'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'threads' }),
              // 호스트 에이전트는 JVM 이 아니라 머신을 본다 — 스레드가 없다.
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              label: t('힙 히스토그램'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'heap' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              label: t('스레드 덤프'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'dump' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              label: t('소켓'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'sockets' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              label: t('로드된 클래스'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'classes' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              label: t('환경변수'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'env' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              // 켜고 끄기는 «에이전트 작업»에 있다. **읽는 쪽을 조회 묶음에 둔다** —
              // 모아 놓고 볼 데가 없으면 샘플링을 켤 이유가 없다.
              label: t('모인 스택'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'stack' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 조회됩니다'),
            },
            {
              // 호스트 에이전트도 답한다 (실측 41개). JVM 전용이 아니라서 막지 않는다.
              // **datasource 만 막는다** — 커넥션 풀은 설정 파일이 없어 항상 0개가 온다
              // (실측). 열어 봐야 «못 받았다» 뿐이라 누를 수 있게 두면 거짓 실패로 읽힌다.
              label: t('설정'),
              onSelect: () => setConfigOf(menu.agent),
              disabled: isDatasourceObjectType(menu.agent.obj_type)
                ? t('커넥션 풀은 설정 파일이 없습니다')
                : undefined,
            },
            {
              // 위쪽은 전부 조회다. 이것만 **에이전트를 건드린다** — 그래서 끝에 둔다.
              label: t('에이전트 작업…'),
              onSelect: () => setInspect({ agent: menu.agent, kind: 'actions' }),
              disabled: isJavaeeObjectType(menu.agent.obj_type)
                ? undefined
                : t('JVM 에이전트에서만 실행됩니다'),
            },
          ]}
        />
      )}

      {configOf && (
        <ConfigSettingsDialog
          target={{
            kind: 'agent',
            objHash: configOf.obj_hash,
            objName: configOf.obj_name,
            objType: configOf.obj_type,
          }}
          onClose={() => setConfigOf(null)}
        />
      )}

      {inspect && (
        <ObjectInspector
          objHash={inspect.agent.obj_hash}
          objName={inspect.agent.obj_name}
          kind={inspect.kind}
          onClose={() => setInspect(null)}
        />
      )}
    </div>
  );
});

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="px-2.5 py-6 text-center text-small text-fg-faint">{children}</div>;
}

/**
 * 줄일 때 남기는 끝 글자 수 — ECS 이름의 IP 꼬리에서 서버를 가르는 끝(`75-12-100`).
 * 12자(`10-75-12-100`)를 남기면 기본 폭(200px)에 종류 표시까지 있을 때 꼬리 끝이 잘렸다
 */
const NAME_TAIL = 9;

/**
 * 이름을 **앞에서** 줄인다(끝은 남긴다). ECS Task 이름은 `payment-api-ip-10-75-12-100` 처럼 앞이 같고 끝(IP)만 달라,
 * 뒤를 자르면 한 서비스의 Task 들이 전부 `payment-api-ip-10-75-1…` 로 똑같아 보였다.
 * 자리가 넉넉하면 이어 붙어 그대로 보인다.
 */
function TailName({ text, className }: { text: string; className: string }) {
  if (text.length <= NAME_TAIL + 6) return <span className={`min-w-0 flex-1 truncate ${className}`}>{text}</span>;
  return (
    // 자리를 넘지 않는다 — 꼬리를 줄지 않게 두면 오른쪽 종류 표시(`PRD-ORDER`) 위로 넘쳐 겹쳤다
    <span className={`flex min-w-0 flex-1 overflow-hidden ${className}`}>
      {/* 읽는 쪽(화면 낭독 · 찾기)에는 이름 한 덩어리로 — 보이는 두 조각은 읽지 않게 한다 */}
      <span className="sr-only">{text}</span>
      {/* 앞은 적어도 «c…» 만큼 — 한 글자로 줄면 말줄임표가 안 보여 이름이 `c10-75-18-100` 처럼 읽혔다 */}
      <span aria-hidden className="min-w-[1.6em] truncate">{text.slice(0, -NAME_TAIL)}</span>
      <span aria-hidden className="shrink-0">{text.slice(-NAME_TAIL)}</span>
    </span>
  );
}

/** ⚠ 풍선 도움말 — 무엇이 문제이고 어떻게 고치는가 */
function dupTitle(d: DupSuspect | undefined): string {
  const seen = d && d.addresses.length > 1 ? `\n${t('번갈아 보인 주소')}: ${d.addresses.join(', ')}` : '';
  const by = d?.byAlert ? `\n${t('콜렉터도 MAYBE_OBJ_DUP 알림을 냈습니다')}` : '';
  return `${t('Task 여러 개가 같은 이름을 쓰는 것 같습니다 — 카운터·Active·스레드는 그중 1대 몫만 보입니다. XLog 는 전부 옵니다. Task 마다 obj_name 을 다르게 하세요 (가이드: 같은 이름을 여러 인스턴스가 쓸 때)')}${seen}${by}`;
}

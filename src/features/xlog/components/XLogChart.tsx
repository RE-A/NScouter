// src/features/xlog/components/XLogChart.tsx

import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useXLogCanvas } from '../hooks/useXLogCanvas';
import { useXLogStream } from '../hooks/useXLogStream';
import {
  arrivedWhilePaused,
  frozenWindow,
  NOT_PAUSED,
  pause,
  type PauseState,
} from '../hooks/pauseModel';

import { usePastXLog } from '../hooks/usePastXLog';
import { useConnectionReset } from '../hooks/useConnectionReset';
import { useLiveBackfill } from '../hooks/useLiveBackfill';
import type { SXLog, XLogChartConfig, XLogFilterState } from '../types/xlog';
import type { PastRange } from '../types/timeRange';
import { panRange, pastRangeLabel, zoomRange } from '../types/timeRange';
import { stepYMax } from '../engine/yScale';
import { T, F } from '../../../styles/tokens';
import { t } from '../../../i18n';
import { pointBudget } from '../store/XLogDataStore';
import { xlogKeyAction } from '../engine/xlogKeys';
import { Button } from '../../../components/Button';
import { XLogChartSettings } from './XLogChartSettings';
import { CLOCK_NOTICE_MS, serverClockOffset, serverNow, setServerClockOffset } from '../utils/serverClock';

interface XLogChartProps {
  config: XLogChartConfig;
  filter: XLogFilterState;
  /** 고른 것을 **필터 전 그대로** 준다. 거르는 것은 받는 쪽이다 — 필터가 바뀌면 다시 거른다 */
  onSelect?: (xlogs: SXLog[]) => void;
  /** 비었을 때 "미연결"과 "데이터 없음"을 구분하는 데 쓴다 */
  connected: boolean;
  /**
   * 값이 바뀌면 선택을 해제한다.
   *
   * 선택 사각형은 캔버스 안(useXLogCanvas)에 있고 목록은 App 이 들고 있다.
   * 목록의 ✕ 만으로는 App 상태만 지워져 **캔버스에 사각형이 남는다.**
   * 해제 버튼은 하나여야 하므로 목록 쪽에 두고 여기로 신호를 보낸다.
   */
  clearSignal?: number;
  /**
   * 과거 구간. null 이면 실시간이다.
   *
   * 실시간과 **스토어가 다르다** — 실시간 스토어는 창 밖을 잘라내는데(prune)
   * 과거 구간은 시간이 흘러도 그대로 있어야 한다.
   */
  pastRange?: PastRange | null;
  /**
   * 조회 대상 오브젝트 — 지금 고른 서버(없으면 전체)다.
   *
   * 과거 구간 조회에도, **실시간 화면의 왼쪽을 메우는 데도** 같은 목록을 쓴다.
   * 실시간 스트림이 받는 것과 같아야 한다 — 다르면 화면 왼쪽과 오른쪽의 대상이 다르다.
   */
  objHashes?: number[];
  /**
   * 차트 설정을 바꾼다. **Ctrl+휠(세로축 확대·축소)에 쓴다.**
   *
   * 시간축은 과거 구간에서만 움직이지만 세로축은 실시간에서도 움직여야 한다 —
   * 축이 낮으면 큰 점이 한 개도 안 보인다.
   */
  onConfigChange?: (patch: Partial<XLogChartConfig>) => void;
  /**
   * 휠로 구간이 바뀌었을 때. 툴바의 입력값도 따라가야 하므로 위로 올린다.
   *
   * 드래그는 **트랜잭션 선택 그대로**다. 확대·이동은 휠이 맡는다.
   */
  onPastRangeChange?: (r: PastRange) => void;
  /**
   * 값이 바뀌면 **같은 구간을 다시 받아 온다** (F5).
   *
   * 구간을 새 객체로 바꾸는 방식은 쓸 수 없다 — 재조회 판정이 stime/etime 값으로
   * 돌아서 같은 구간이면 아무 일도 일어나지 않는다.
   */
  refreshSignal?: number;
  /**
   * 지금 보고 있는 탭인가.
   *
   * 탭을 여러 개 띄우면 안 보는 판도 붙어 있다 — 그래야 돌아왔을 때 다시 조회하지
   * 않는다. 다만 받고 그리는 것은 보는 판만 한다.
   */
  active?: boolean;
  /**
   * 연결할 때마다 올라가는 번호. **바뀌면 받아 둔 XLog 를 버린다.**
   *
   * 서버를 갈아타도 저장소가 그대로라, 같은 서비스 이름(= 같은 objHash)을 쓰는
   * 두 콜렉터 사이에서 이전 서버의 점이 시간 창에서 밀려날 때까지 남았다
   * (`useConnectionReset`).
   */
  connectionEpoch?: number;
  /**
   * 판 머리(모드·구간·멈춤·차트 설정)를 그릴 자리.
   *
   * **머리줄을 한 줄 더 쌓지 않으려고 남의 줄에 얹는다.** 판이 하나면 탭 줄 오른쪽, 화면을
   * 나누면 그 판의 머리다. 멈춤 상태는 여기(차트)가 쥐고 있어 포털로 그린다.
   * 자리가 없으면(null) 차트 위에 한 줄로 그린다.
   */
  headerSlot?: HTMLElement | null;
  /** 다시 받기(F5 와 같다) — 연결을 새로 맺고 이 화면을 다시 받는다. 없으면 «⟳» 를 안 그린다 */
  onRefresh?: () => void;
  /** 연결을 새로 맺는 중 */
  refreshBusy?: boolean;
  /** 지난 새로고침이 실패한 까닭 */
  refreshError?: string | null;
}

/** 시계 차를 읽기 좋게 — `45초`, `1분 5초`, `2시간 3분` */
function formatOffset(ms: number): string {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}${t('초')}`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}${t('분')}${sec % 60 ? ` ${sec % 60}${t('초')}` : ''}`;
  return `${Math.floor(min / 60)}${t('시간')}${min % 60 ? ` ${min % 60}${t('분')}` : ''}`;
}

/**
 * 이 이상 벌어지면 알린다.
 *
 * 폴링 간격(500ms)과 전송 지연으로 늘 몇백 ms 는 벌어진다 — 그 정도로 띄우면
 * 경고가 늘 떠 있어 아무도 안 읽는다. 창 폭(가장 좁은 것이 1분)에 견주어
 * **점 자리가 눈에 띄게 밀리는 크기**를 임계로 둔다.
 */
const SKEW_WARN_MS = 10_000;

/**
 * 상한 안내를 띄워 두는 시간.
 *
 * 상한은 **계속** 걸리므로(한 번 넘치면 폴링마다 넘친다) 안내도 계속 떠 있어야 한다.
 * 다만 부하가 잦아들어 더 이상 안 버리면 조용히 사라져야 한다 — prune 주기(5초)의
 * 몇 배로 둔다.
 */
const CAP_NOTICE_MS = 30_000;

export const XLogChart = memo(function XLogChart({
  config,
  filter,
  onSelect,
  connected,
  clearSignal,
  pastRange = null,
  objHashes = [],
  onConfigChange,
  onPastRangeChange,
  refreshSignal = 0,
  active = true,
  connectionEpoch = 0,
  headerSlot = null,
  onRefresh,
  refreshBusy = false,
  refreshError = null,
}: XLogChartProps) {
  /**
   * 화면을 멈춘 상태.
   *
   * **차트가 들고 있다.** 멈춤은 «이 그림을 세워 둔다» 는 뜻이라 그리는 쪽에 붙어야
   * 하고, 과거 모드로 갔다 오면 저절로 풀리는 편이 자연스럽다(과거는 원래 고정이다).
   */
  const [pauseState, setPauseState] = useState<PauseState>(NOT_PAUSED);
  const {
    store: liveStore,
    streamError,
    clearError,
    receivedTotal,
  } = useXLogStream(config, pauseState, active);

  const isPast = pastRange !== null;
  /** Ctrl+휠이 딛고 설 값 */
  const yMaxNow = config.yMax;

  // **보는 창을 그대로 넘긴다.**
  // 무엇을 더 받을지는 훅이 정한다 — 안쪽으로 확대하면 받을 것이 없고,
  // 좌우로 옮기면 **모자란 쪽만** 받는다(planFetch). 예전에는 창이 벗어날 때마다
  // 구간 전체를 다시 받아서, 조금만 옮겨도 수만 건을 처음부터 끌어왔다.
  const past = usePastXLog(pastRange, objHashes);
  /**
   * 다 받은 뒤 잠깐 «N건 · S초» 를 적는다 — 과거 조회가 빨라졌는지 느려졌는지 사람이 견줄 근거가 없었다
   * (설정 «과거 조회 — 동시 조각» 을 바꿔 가며 잰다). 몇 초 뒤 거둔다 — 그림을 가리지 않게
   */
  const [pastDone, setPastDone] = useState<{ loaded: number; ms: number } | null>(null);
  const doneMs = past.progress?.done ? past.progress.elapsedMs : null;
  useEffect(() => {
    if (doneMs === null || past.loading) return;
    setPastDone({ loaded: past.progress?.loaded ?? 0, ms: doneMs });
    const id = setTimeout(() => setPastDone(null), 6_000);
    return () => clearTimeout(id);
    // 끝난 순간 한 번 — 건수는 그때의 값을 쓴다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doneMs, past.loading]);

  /**
   * **실시간에서도 과거를 받는다.**
   *
   * 스트림은 «지금부터» 만 주므로, 켜자마자 보이는 것은 오른쪽 끝 한 줄뿐이고
   * 30분 창이 차려면 30분이 걸린다. 창의 왼쪽(= 아직 못 받은 과거)을 같은 저장소에
   * 뒤늦게 부어 넣는다 — 겹치지 않게 무엇을 받을지는 훅이 정한다.
   */
  const backfill = useLiveBackfill(
    liveStore,
    config.timeRangeMs,
    objHashes,
    connected && !isPast,
    // 다시 받기(F5)도 «처음부터 채운다» 다 — 비운 저장소를 창 끝까지 다시 메운다
    `${connectionEpoch}:${refreshSignal}`,
    active,
  );

  // **처음 마운트될 때는 다시 받지 않는다.** 이미 위에서 받고 있다.
  // 실시간이면 **받아 둔 것을 비운다** — 스트림이 죽어 있던 사이의 빈 곳은 스트림이 되살아나도
  // 안 메워진다. 비우면 다시 연 스트림의 첫 묶음과 왼쪽 메우기(backfill)가 창을 처음부터 채운다.
  const pastReload = past.reload;
  const firstRefresh = React.useRef(true);
  React.useEffect(() => {
    if (firstRefresh.current) { firstRefresh.current = false; return; }
    if (isPast) {
      pastReload();
    } else {
      liveStore.clear();
      setPauseState(NOT_PAUSED);
    }
    // 다시 받기 신호에만 반응한다 — 모드가 바뀔 때 비우면 실시간으로 돌아올 때마다 창이 빈다
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshSignal]);
  const store = isPast ? past.store : liveStore;

  // 접속이 바뀌면 이전 서버의 점을 버린다. 과거 구간을 보던 중이면 새 서버에서 다시 받는다.
  const pastStore = past.store;
  useConnectionReset(
    connected,
    connectionEpoch,
    () => {
      liveStore.clear();
      pastStore.clear();
      // **멈춤도 푼다.** 안 그러면 고정된 창이 **이전 서버의 시각**에 머물러,
      // 새 서버의 점이 들어와도 화면은 빈 채로 남는다 — «왜 아무것도 안 보이지» 가 된다.
      setPauseState(NOT_PAUSED);
    },
    () => {
      if (isPast) pastReload();
    },
  );

  // 과거는 고정 구간, 실시간은 흐르는 창. **멈춰 두면 실시간도 고정 창이다** —
  // 그리기 쪽에서 둘은 같은 일이라 렌더러를 손댈 것이 없다 (`pauseModel` 머리말).
  const timeWindow = useMemo(
    () =>
      pastRange
        ? { start: pastRange.stime, end: pastRange.etime }
        : frozenWindow(pauseState, config.timeRangeMs),
    [pastRange, pauseState, config.timeRangeMs],
  );

  /**
   * 멈춤을 토글한다.
   *
   * 과거 구간을 보는 중에는 뜻이 없다 — 이미 고정된 그림이다.
   */
  const togglePause = useCallback(() => {
    setPauseState(cur => (cur.at === null ? pause(serverNow(), receivedTotal) : NOT_PAUSED));
  }, [receivedTotal]);

  // 과거로 가면 멈춤을 푼다. 돌아왔을 때 «왜 안 흐르지» 가 되지 않게.
  React.useEffect(() => {
    if (isPast) setPauseState(NOT_PAUSED);
  }, [isPast]);

  const pausedFor = arrivedWhilePaused(pauseState, receivedTotal);

  /**
   * 휠 = 확대/축소, Shift+휠 = 좌우 이동.
   *
   * 커서 아래 시각을 고정해야 확대가 예측 가능하다 — 가운데 기준이면
   * 보고 있던 지점이 화면 밖으로 달아난다.
   */
  const handleWheel = React.useCallback(
    (e: React.WheelEvent<HTMLDivElement>) => {
      // **Ctrl+휠은 세로축이다.** 실시간에서도 된다 — 시간축은 실시간에서 흐르는 창이라
      // 건드릴 수 없지만, 세로축은 언제든 늘리고 줄일 수 있어야 한다.
      // (축이 낮아 30초짜리가 한 점도 안 보이던 것이 현장에서 나온 문제다.)
      if (e.ctrlKey && onConfigChange) {
        e.preventDefault();
        onConfigChange({ yMax: stepYMax(yMaxNow, e.deltaY > 0 ? 1 : -1) });
        return;
      }

      if (!pastRange || !onPastRangeChange) return;
      e.preventDefault();

      const rect = e.currentTarget.getBoundingClientRect();
      const ratio = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;

      if (e.shiftKey) {
        onPastRangeChange(panRange(pastRange, e.deltaY > 0 ? 0.2 : -0.2));
      } else {
        onPastRangeChange(zoomRange(pastRange, ratio, e.deltaY > 0 ? 1.25 : 0.8));
      }
    },
    [pastRange, onPastRangeChange, onConfigChange, yMaxNow],
  );

  /**
   * 원본 스카우터의 차트 키 — `↑↓` Y축 · `+-` 시간 폭 · `←→` 과거 구간 10초 이동 (`xlogKeys.ts`).
   * 차트를 누르면 차트가 키를 받는다(누를 때 초점을 준다).
   */
  const handleKey = React.useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const act = xlogKeyAction(e.key, { yMax: yMaxNow, timeRangeMs: config.timeRangeMs, pastRange: pastRange ?? null });
      if (!act) return;
      e.preventDefault();
      if ('pastRange' in act) onPastRangeChange?.(act.pastRange);
      else onConfigChange?.(act);
    },
    [yMaxNow, config.timeRangeMs, pastRange, onPastRangeChange, onConfigChange],
  );

  const { canvasRef, selectedXLogs, clearSelection } = useXLogCanvas(
    store,
    config,
    filter,
    connected,
    timeWindow,
    active,
  );

  /**
   * 선택 변경 시 콜백.
   *
   * **콜백 신원이 바뀌었다고 다시 알리면 안 된다.** 부모가 콜백을 매 렌더 새로 만들면
   * 선택이 그대로인데도 "새로 골랐다"가 계속 날아간다 — 그 신호로 뭔가를 초기화하는
   * 쪽에서는 조용히 망가진다(실제로 프로파일 검색이 첫 묶음만 돌고 취소됐다).
   * 진짜로 선택이 바뀐 때만 알린다.
   */
  const prevSelRef = React.useRef<SXLog[] | null>(null);
  React.useEffect(() => {
    if (prevSelRef.current === selectedXLogs) return;
    prevSelRef.current = selectedXLogs;
    if (selectedXLogs.length > 0) {
      onSelect?.(selectedXLogs);
    }
  }, [selectedXLogs, onSelect]);

  // 첫 렌더(초기값)에는 지울 게 없으므로 실제로 바뀐 뒤에만 해제한다.
  const prevClearRef = React.useRef(clearSignal);
  React.useEffect(() => {
    if (prevClearRef.current === clearSignal) return;
    prevClearRef.current = clearSignal;
    clearSelection();
  }, [clearSignal, clearSelection]);

  /**
   * 콜렉터 시각과 이 PC 시각이 얼마나 벌어졌나. 작으면 아무 말도 하지 않는다.
   *
   * 몇 초는 늘 있는 일이라(폴링 간격·전송 지연) 임계를 넘을 때만 띄운다.
   */
  /**
   * 상한에 걸려 오래된 점을 버리고 있는가.
   *
   * 창은 30분인데 화면에는 그보다 짧은 구간만 남는 상황이다. 조용히 두면
   * «데이터가 유실된다» 로 읽힌다 — 무엇을 왜 버렸고 어떻게 하면 되는지 말한다.
   */
  const capWarning = (() => {
    const at = store.lastDropAtMs;
    if (at === null || serverNow() - at > CAP_NOTICE_MS) return null;
    // **지금 걸려 있는 값**을 적는다. 설정에서 바꿀 수 있으므로 상수를 적으면 거짓이 된다.
    // **받은 것 기준**이라고 밝힌다. 화면 필터(서비스·IP·응답시간)는 그리기 직전에 걸리므로,
    // «화면에 4천 건인데 왜 10만이 넘느냐» 가 나온다 — 버퍼에는 거르기 전의 것이 들어 있다.
    // 상한은 **앱 전체 점 예산**이다 — 판 여럿이 나눠 쓰므로 판을 줄여도 늘어난다
    return `${t('점 예산')} ${pointBudget().toLocaleString()}${t('건(모든 판 합계, 화면 필터 이전) — 오래된 점부터 지웁니다. 판이나 서버를 줄이거나 설정에서 예산을 올리면 더 남습니다')}`;
  })();

  /** 왼쪽을 다 못 채웠을 때 할 말. 채우는 중이거나 다 찼으면 없다 */
  const backfillNotice = (() => {
    if (backfill.error !== null) {
      return `${t('과거 구간을 채우지 못했습니다')} — ${backfill.error}`;
    }
    if (backfill.truncated) {
      return t('과거 구간을 다 채우지 못했습니다 — 창을 좁히거나 왼쪽에서 서버를 좁혀 주세요');
    }
    return null;
  })();

  /**
   * 데이터 시각이 «지금»(콜렉터 시계)과 크게 어긋나는가.
   *
   * 콜렉터 시계로 그리므로 **PC 시계가 틀린 것은 여기 안 걸린다.** 남는 것은 에이전트 시계가
   * 콜렉터와 다르거나, 콜렉터가 시각을 안 알려 준(옛 버전) 경우다. 그때는 «데이터에 맞추기» 로
   * 지금 들어오는 점의 시각에 창 끝을 맞춘다.
   */
  const skew = store.clockSkewMs;
  const skewWarning = (() => {
    if (skew === null || Math.abs(skew) < SKEW_WARN_MS) return null;
    const sec = Math.round(Math.abs(skew) / 1000);
    return skew > 0
      ? `${t('데이터 시각이 지금보다')} ${sec}${t('초 앞섭니다 — 최신 점이 창 밖에 있을 수 있습니다')}`
      : `${t('데이터 시각이 지금보다')} ${sec}${t('초 뒤처집니다 — 오른쪽이 비어 보일 수 있습니다')}`;
  })();
  const alignToData = useCallback(() => {
    if (skew === null) return;
    setServerClockOffset((serverClockOffset() ?? 0) + skew);
    // 맞춘 뒤의 차는 다음 묶음이 다시 잰다. 그 전까지 경고가 남지 않게 지금 것을 지운다
    liveStore.resetClockSkew();
  }, [skew, liveStore]);

  /** PC 시계가 콜렉터와 이만큼 다르다 — 콜렉터 시각으로 그리고 있다는 것을 판 머리에 적는다 */
  const pcClockOff = (() => {
    const off = serverClockOffset();
    return off !== null && Math.abs(off) >= CLOCK_NOTICE_MS ? off : null;
  })();

  const paused = pauseState.at !== null;
  /**
   * 판 머리 — 지금 무엇을 보고 있나(실시간·멈춤·과거 구간)와 그 그림을 다루는 것.
   *
   * **과거면 구간을 적는다.** 며칠 전 구간을 띄워 둔 판이 «0 dots» 만 보여서, 고장인지 과거를
   * 보는 중인지 알 수 없었다. 멈춤은 멈춘 그림 바로 위에 있어야 «왜 안 흐르지» 가 안 생긴다.
   */
  const chrome = (
    <div className="flex min-w-0 shrink-0 items-center gap-1.5 text-micro font-normal tracking-normal normal-case">
      {isPast && pastRange ? (
        <span
          className="tnum truncate rounded-sm bg-accent/15 px-1.5 py-0.5 font-mono text-accent-bright"
          title={t('과거 구간을 보는 중입니다. 휠=확대 · Shift+휠=이동 · 툴바의 «실시간» 으로 돌아갑니다')}
        >
          {t('과거')} {pastRangeLabel(pastRange, Date.now())}
        </span>
      ) : isPast ? (
        <span className="rounded-sm bg-accent/15 px-1.5 py-0.5 text-accent-bright">
          {t('과거 — 툴바에서 구간을 고르고 «조회»')}
        </span>
      ) : paused ? (
        // **멈춘 사이에도 받고 있다**는 것을 수로 보여준다. 안 보여주면 멈춘 동안
        // 아무 일도 없었던 것으로 읽히고, 재개할 이유도 흐려진다.
        <span className="rounded-sm bg-warn/15 px-1.5 py-0.5 text-warn">
          {t('멈춤')} · {t('멈춘 뒤')} <span className="tnum font-mono">{pausedFor.toLocaleString()}</span>
          {t('건')}
        </span>
      ) : (
        <span className="flex items-center gap-1 text-fg-dim">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-ok" />
          {t('실시간')}
        </span>
      )}
      {/* 실시간일 때만 뜻이 있다 — 과거 구간은 원래 고정된 그림이다 */}
      {!isPast && (
        <Button
          size="xs"
          onClick={togglePause}
          aria-pressed={paused}
          title={paused ? t('다시 흐르게 합니다') : t('화면을 멈춥니다. 받는 것은 계속합니다')}
        >
          {paused ? `▶ ${t('재개')}` : `⏸ ${t('멈춤')}`}
        </Button>
      )}
      {onConfigChange && (
        <XLogChartSettings config={config} onConfigChange={onConfigChange} live={!isPast} />
      )}
      {!isPast && pcClockOff !== null && (
        <span
          className="tnum rounded-sm px-1 text-fg-faint"
          title={`${t('이 PC 시계가 콜렉터보다')} ${formatOffset(Math.abs(pcClockOff))} ${
            pcClockOff > 0 ? t('늦습니다') : t('빠릅니다')
          } — ${t('실시간 화면은 콜렉터 시각으로 그립니다')}`}
        >
          ⏱ PC {pcClockOff > 0 ? '−' : '+'}{formatOffset(Math.abs(pcClockOff))}
        </span>
      )}
      {onRefresh && (
        <Button
          variant="ghost"
          size="xs"
          onClick={onRefresh}
          disabled={refreshBusy}
          aria-label={t('다시 받기')}
          title={
            refreshError
              ? `${t('연결을 새로 맺지 못했습니다')}: ${refreshError}`
              : t('다시 받기 (F5) — 연결을 새로 맺고 이 화면을 처음부터 다시 받습니다. 서버를 골라도 XLog 가 안 뜰 때')
          }
          className={refreshError ? 'text-danger' : ''}
        >
          <span aria-hidden className={refreshBusy ? 'inline-block animate-spin' : ''}>⟳</span>
        </Button>
      )}
    </div>
  );

  return (
    <div className="flex h-full w-full flex-col">
      {active && headerSlot && createPortal(chrome, headerSlot)}
      {active && !headerSlot && (
        <div className="flex shrink-0 items-center justify-end border-b border-line px-2 py-0.5">{chrome}</div>
      )}
      <div
        style={{ position: 'relative', width: '100%', flex: 1, minHeight: 0 }}
        onWheel={handleWheel}
        tabIndex={0}
        onKeyDown={handleKey}
        // 누르면 키를 받게 — 초점 테두리는 그리지 않는다(차트 전체가 파랗게 테두리 지면 점을 가린다)
        onMouseDown={e => e.currentTarget.focus({ preventScroll: true })}
        className="outline-none"
        aria-label={t('XLog 차트 — ↑↓ Y축, + - 시간 폭, ← → 과거 구간 10초 이동')}
      >
        <canvas
          ref={canvasRef}
          style={{
            display: 'block',
            width: '100%',
            height: '100%',
            cursor: 'crosshair',
          }}
        />

        {/* 과거 조회는 수만 건이라 몇 초 걸린다. 진행 상황이 없으면 멈춘 것처럼 보인다. */}
        {isPast && (past.loading || past.error) && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 rounded border border-line-strong bg-overlay px-3 py-1 text-body shadow-lg">
            {past.error ? (
              <span className="text-danger">{past.error}</span>
            ) : (
              <span className="text-fg-muted">
                {t('불러오는 중…')} <span className="tnum font-mono text-fg">
                  {(past.progress?.loaded ?? 0).toLocaleString()}
                </span>{t('건')}
              </span>
            )}
          </div>
        )}
        {/* **뒤늦게 차오르는 중이라고 말한다.** 아무 말이 없으면 왼쪽이 빈 것을 보고
            «데이터가 없다» 로 읽고, 다 찬 뒤에 다시 보면 «없다더니 있네» 가 된다. */}
        {!isPast && backfill.loading && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 rounded border border-line-strong bg-overlay px-3 py-1 text-micro text-fg-muted shadow-lg">
            {t('과거 구간 채우는 중…')} <span className="tnum font-mono text-fg">
              {backfill.loaded.toLocaleString()}
            </span>
            {/* 끝을 알려 준다 — 숫자만 오르면 언제 다 차는지 모른다(검토 U6). 짐작이라 «약» 이다 */}
            {backfill.expected !== null && backfill.expected > backfill.loaded && (
              <span className="tnum font-mono"> / {t('약')} {backfill.expected.toLocaleString()}</span>
            )}
            {t('건')}
          </div>
        )}

        {isPast && !past.loading && !past.error && pastDone && !past.progress?.truncated && (
          <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 rounded border border-line bg-overlay/90 px-3 py-1 text-micro text-fg-muted shadow">
            <span className="tnum font-mono text-fg">{pastDone.loaded.toLocaleString()}</span>
            {t('건')} · <span className="tnum font-mono text-fg">{(pastDone.ms / 1000).toFixed(1)}</span>
            {t('초')}
          </div>
        )}
        {isPast && !past.loading && past.progress?.truncated && (
          <div className="absolute top-2 left-1/2 -translate-x-1/2 rounded border border-warn/50 bg-overlay px-3 py-1 text-body text-warn shadow-lg">
            {t('너무 많아 일부만 표시합니다 — 구간을 좁혀 주세요')}
          </div>
        )}

        {/* **시계가 어긋나면 점이 창 밖에 놓인다.**
            차트의 오른쪽 끝은 이 PC 의 «지금» 이다. 콜렉터 쪽 시각이 앞서면 방금 온 점이
            오른쪽 밖으로, 뒤처지면 오른쪽이 빈 채로 남는다 — 스트림은 멀쩡한데
            화면에서만 사라진 것처럼 보인다. 조용히 두면 원인을 찾을 길이 없다. */}
        {/* **그림 위에 띄우지 않는다.** 가운데 아래에 뒀더니 점을 가렸다 —
            안내가 정작 보려던 것을 덮으면 안내가 아니다. 차트 맨 아래 한 줄로 눕힌다. */}
        {!isPast && capWarning !== null && (
          <div className="absolute inset-x-0 bottom-0 truncate border-t border-warn/40 bg-overlay/95 px-2 py-0.5 text-micro text-warn">
            {capWarning}
          </div>
        )}

        {/* 왼쪽을 덜 채웠다(상한에 걸렸거나 조회가 실패했다). 조용히 두면
            «그 시간대에 트래픽이 없었다» 로 읽힌다.
            상한 안내가 떠 있으면 그쪽이 먼저다 — 같은 자리에 두 줄을 겹칠 수 없다. */}
        {!isPast && capWarning === null && !backfill.loading && backfillNotice !== null && (
          <div className="absolute inset-x-0 bottom-0 truncate border-t border-warn/40 bg-overlay/95 px-2 py-0.5 text-micro text-warn">
            {backfillNotice}
          </div>
        )}

        {!isPast && skewWarning !== null && (
          <div className="absolute top-2 right-2 flex items-center gap-2 rounded border border-warn/50 bg-overlay px-2 py-1 text-micro text-warn shadow-lg">
            <span>{skewWarning}</span>
            <Button
              size="xs"
              onClick={alignToData}
              title={t('지금 들어오는 점의 시각에 차트 오른쪽 끝을 맞춥니다. 다시 받기(F5)를 하면 콜렉터 시계로 돌아갑니다')}
            >
              {t('데이터에 맞추기')}
            </Button>
          </div>
        )}

        {streamError && (
          <div style={errorBannerStyle}>
            <span>{streamError}</span>
            <button onClick={clearError} style={closeBtnStyle}>✕</button>
          </div>
        )}

        {/* 선택 개수 배지는 뺐다 — 바로 아래 목록이 같은 값을 "선택 19건" 으로 이미 말한다.
            같은 일을 하는 컨트롤 두 개가 표현만 달랐다("개" vs "건"). */}
      </div>
    </div>
  );
});

const errorBannerStyle: React.CSSProperties = {
  position: 'absolute',
  top: 8,
  left: '50%',
  transform: 'translateX(-50%)',
  background: 'rgba(220, 50, 50, 0.9)',
  color: T.text,
  padding: '6px 12px',
  borderRadius: 4,
  fontSize: F.body,
  display: 'flex',
  alignItems: 'center',
  gap: 8,
  zIndex: 10,
};

const closeBtnStyle: React.CSSProperties = {
  background: 'none',
  border: 'none',
  color: T.text,
  cursor: 'pointer',
  padding: 0,
  fontSize: F.base,
  lineHeight: 1,
};

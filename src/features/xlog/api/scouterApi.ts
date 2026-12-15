// src/features/xlog/api/scouterApi.ts
// Tauri invoke/listen 래퍼

import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { XLogPack, AgentObject, XLogColumns, SXLog } from '../types/xlog';
import type { XLogProfilePack } from '../types/profile';
import type { CounterName, CounterUpdate } from '../types/counter';
import type { AlertPack } from '../types/alert';
import type { SeenObject } from '../hooks/objectTimeline';
import type { ConfigView } from '../types/config';
import type { ErrorSummaryRow, SummaryKind, SummaryRow } from '../types/summary';
import type { InteractionRow } from '../types/interaction';
import type {
  ActiveService,
  ClassListPage,
  DumpFile,
  EnvEntry,
  HeapHistoRow,
  SocketInfo,
  ThreadInfo,
  TypeActiveServices,
} from '../types/object';

import type { PastCursor } from './pastXLog';

export interface ConnectParams {
  host: string;
  port: number;
  user: string;
  pass: string;
}

// ─── 연결 ─────────────────────────────────────────────────────

export async function connectScouter(params: ConnectParams): Promise<void> {
  await invoke<void>('connect_scouter', {
    host: params.host,
    port: params.port,
    user: params.user,
    pass: params.pass,
  });
}

/**
 * 여러 콜렉터에 **함께** 붙는다 — 화면에는 서버 하나에 붙은 것처럼 보인다(Rust `crate::hub`).
 * 앞의 것이 주 콜렉터다. 일부만 붙어도 성공이고, 못 붙은 것은 `collectors` 에 까닭과 함께 온다.
 */
export async function connectCollectors(profiles: readonly ServerProfile[]): Promise<ConnectionInfo> {
  return invoke<ConnectionInfo>('connect_collectors', {
    targets: profiles.map(p => ({ name: p.name, host: p.host, port: p.port, user: p.user, pass: p.pass })),
  });
}

export async function disconnectScouter(): Promise<void> {
  await invoke<void>('disconnect_scouter');
}

// ─── XLog 스트리밍 ────────────────────────────────────────────

/** 함께 붙은 콜렉터 하나의 상태. Rust `CollectorStatus` 와 짝이다 */
export interface CollectorStatus {
  /** 서버 프로필 이름 (없으면 `host:port`) */
  name: string;
  /** 헤더에 적는 짧은 이름 — 이름을 안 붙인 서버는 주소를 줄인 것(`cjfwo-…-qa`). 전체는 마우스를 올리면 보인다 */
  label: string;
  host: string;
  port: number;
  /** 콜렉터가 알려 준 서버 이름. 못 붙었으면 빈 문자열 */
  server_id: string;
  connected: boolean;
  /** 못 붙은 까닭 */
  error: string | null;
  /** 붙어는 있는데 최근(1분) 조회가 실패한 까닭 — 그 콜렉터만 빼고 답하고 있다. 없으면 null */
  warning?: string | null;
}

/** 지금 접속 상태 — 나중에 뜬 창이 묻는다 */
export interface ConnectionInfo {
  connected: boolean;
  server_id: string;
  /** 주 콜렉터 시계 − PC 시계 (ms). 로그인 응답의 `time` 으로 잰다. 모르면 null (`serverClock.ts`) */
  clock_offset_ms: number | null;
  /** 함께 붙은 콜렉터들 (주 콜렉터가 맨 앞). 데모·미연결이면 빈다 */
  collectors?: CollectorStatus[];
  /** 붙은 콜렉터끼리 시계가 가장 많이 어긋난 폭(ms). 둘 이상 붙어 잰 때만 */
  clock_skew_ms?: number | null;
}

export async function getConnectionInfo(): Promise<ConnectionInfo> {
  return invoke<ConnectionInfo>('get_connection_info');
}

/**
 * 연결 새로고침 — 주 연결을 새로 맺고 시계 차를 다시 재고 XLog 스트림을 다시 연다.
 * 고른 서버·탭·상세는 그대로다(`scouter-connected` 를 내지 않는다).
 */
export async function refreshConnection(): Promise<ConnectionInfo> {
  return invoke<ConnectionInfo>('refresh_connection');
}

/**
 * **처음부터 다시** — 붙어 있던 콜렉터들에 접속부터 새로 한다(연결·화면용 해시·사전·캐시를 새로 세운다).
 * `scouter-connected` 가 와서 화면이 받아 둔 것을 버리고 다시 받는다. 고른 서버·탭 조건은 남는다.
 * 하나도 못 붙으면 `scouter-disconnected` 가 오고 실패한다
 */
export async function restartCollectors(): Promise<ConnectionInfo> {
  return invoke<ConnectionInfo>('restart_collectors');
}

export async function startXLogStream(objHashes: number[]): Promise<void> {
  await invoke<void>('start_xlog_stream', { objHashes });
}

export async function stopXLogStream(): Promise<void> {
  await invoke<void>('stop_xlog_stream');
}

export async function startMockStream(): Promise<void> {
  await invoke<void>('start_mock_stream');
}

// ─── XLog 상세 조회 ───────────────────────────────────────────

/** txid에 해당하는 XLog 프로파일(Step 목록) 조회 */
export async function getXLogProfile(
  txid: string,
  date: string,
  objHash: number,
): Promise<XLogProfilePack> {
  return invoke<XLogProfilePack>('get_xlog_profile', { txid, date, objHash });
}

/**
 * 상한 없는 프로파일.
 *
 * `TRANX_PROFILE` 은 콜렉터가 `max` 요청값으로 자를 수 있지만 FULL 은 `-1` 고정이다.
 * 실측(스텝 202개)에서는 둘의 결과가 같았고, 긴 트랜잭션에서만 갈린다 (F-30).
 */
export async function getXLogFullProfile(
  txid: string,
  date: string,
  objHash: number,
): Promise<XLogProfilePack> {
  return invoke<XLogProfilePack>('get_xlog_full_profile', { txid, date, objHash });
}

/** txid로 단건 XLog 상세 조회 */
export async function getXLogDetail(
  txid: string,
  date: string,
): Promise<XLogPack> {
  return invoke<XLogPack>('get_xlog_detail', { txid, date });
}

/**
 * 같은 분산 트랜잭션(gxid)에 속한 XLog 전부.
 *
 * 요청 하나가 여러 앱을 거치면 XLog 도 앱마다 따로 남는다.
 * 목록에서는 남남으로 보이는 것들을 이걸로 다시 하나로 묶는다.
 */
export async function loadXLogByGxid(
  gxid: string,
  date: string,
): Promise<XLogPack[]> {
  return invoke<XLogPack[]>('load_xlog_by_gxid', { gxid, date });
}

// ─── 딕셔너리 조회 ────────────────────────────────────────────

/**
 * 해시 → 글자. `date`(`yyyymmdd`)를 주면 그 날짜로 묻는다(안 주면 콜렉터가 오늘로 본다).
 * 지난 트랜잭션은 그 날짜로 묻는다 — 필요한지는 실측으로 확인하지 못했다(F-70)
 */
export async function resolveTexts(
  typeKey: string,
  hashes: number[],
  date?: string,
): Promise<Record<number, string>> {
  return invoke<Record<number, string>>('resolve_texts', date === undefined ? { typeKey, hashes } : { typeKey, hashes, date });
}

// ─── 프로파일 본문 검색 ───────────────────────────────────────

/** 검색 대상 한 건 */
export interface SearchTarget {
  txid: string;
  obj_hash: number;
  /** "yyyyMMdd" */
  date: string;
}

/** 프로파일 안에서 걸린 스텝 */
export interface StepHit {
  /** 프로파일 안에서의 순번 */
  index: number;
  /** sql / sql-param / apicall / apicall-addr / method / message / socket / error / threadcall */
  kind: string;
  snippet: string;
}

export interface ProfileHit {
  txid: string;
  /** 이 트랜잭션에서 걸린 스텝 수 */
  count: number;
  first: StepHit;
}

export interface SearchBatch {
  hits: ProfileHit[];
  /** 프로파일을 못 가져온 건수 */
  failed: number;
}

/**
 * 프로파일 본문에서 텍스트를 찾는다.
 *
 * **한 번에 다 넘기지 않는다.** 트랜잭션 한 건이 요청 하나라 수백 건이면 몇 초가 걸린다 —
 * 호출부가 묶음으로 잘라 부르며 진행률을 보이고 중간에 멈춘다.
 * 프로파일 자체는 오지 않는다(한 건이 수십 KB). 걸린 것만 온다.
 */
export async function searchProfiles(
  targets: SearchTarget[],
  query: string,
): Promise<SearchBatch> {
  return invoke<SearchBatch>('search_profiles', { targets, query });
}

// ─── 오브젝트(에이전트) 목록 ──────────────────────────────────

/** 연결된 에이전트 목록 조회 */
export async function getObjectList(): Promise<AgentObject[]> {
  return invoke<AgentObject[]>('get_object_list');
}

/** 그날 콜렉터에 붙었던 오브젝트 (`OBJECT_LIST_LOAD_DATE`). 살아 있는지·태그는 없다 */
export interface DailyObject {
  obj_hash: number;
  obj_type: string;
  obj_name: string;
}

/**
 * @param date 콜렉터 기준 `yyyyMMdd` (F-18)
 *
 * 정리(비활성 정리) 직후에도 오늘자 목록에 **남아 있었다**(실측, F-61). 바이트코드상 정리는
 * 오늘자 DB 도 건드리므로 언제까지 남는지는 장담하지 않는다 — 부르는 쪽은 이 앱이 본 기록
 * (`objectTimeline.ts`)도 같이 쓴다.
 */
export async function getObjectListByDate(date: string): Promise<DailyObject[]> {
  return invoke<DailyObject[]>('get_object_list_by_date', { date });
}

/**
 * 이 서버에 남겨 둔 오브젝트 기록 (`objectTimeline.ts`). 없으면 null.
 *
 * `serverId` 가 지금 붙은 서버와 다르면(갈아타는 중) Rust 가 null 을 준다 — 옛 서버의 기록을 안 들인다.
 * 알맹이는 파일에서 온 것이라 모양을 믿지 않는다(`restoreObjectHistory` 가 거른다).
 */
export async function loadObjectHistory(serverId: string): Promise<unknown> {
  return invoke<unknown>('load_object_history', { serverId });
}

/** 이 서버의 오브젝트 기록을 남긴다. 서버를 갈아탄 뒤에 온 것이면 Rust 가 버린다 */
export async function saveObjectHistory(serverId: string, objects: readonly SeenObject[]): Promise<void> {
  return invoke<void>('save_object_history', { serverId, objects });
}

// ─── 오브젝트 단건 명령 ───────────────────────────────────────
// 콜렉터가 에이전트로 중계한다. 파라미터가 틀리면 에러가 아니라 빈 결과가 온다 (F-15).

/** 에이전트 JVM 의 시스템 프로퍼티 */
export async function getObjectEnv(objHash: number): Promise<EnvEntry[]> {
  return invoke<EnvEntry[]>('get_object_env', { objHash });
}

/** 에이전트 JVM 의 스레드 목록 */
export async function getObjectThreadList(objHash: number): Promise<ThreadInfo[]> {
  return invoke<ThreadInfo[]>('get_object_thread_list', { objHash });
}

/** 힙 히스토그램 (클래스별 인스턴스 수·점유 바이트) */
export async function getObjectHeapHistogram(objHash: number): Promise<HeapHistoRow[]> {
  return invoke<HeapHistoRow[]>('get_object_heap_histogram', { objHash });
}

/**
 * 에이전트 설정 — 파일 원문 + key/value/default 표.
 *
 * 호스트 에이전트도 답한다 (실측 41개). JVM 전용이 아니다.
 */
export async function getAgentConfig(objHash: number): Promise<ConfigView> {
  return invoke<ConfigView>('get_agent_config', { objHash });
}

/**
 * 구간 요약 — 서비스 / SQL / API / IP / UA.
 *
 * `objHash` 0 이면 타입 전체다. `id` 는 해시이므로 사전으로 풀어야 한다
 * (IP 만 예외 — 정수에 담긴 IPv4 다).
 */
export async function getSummary(
  kind: SummaryKind,
  date: string,
  stime: number,
  etime: number,
  objTypes: readonly string[],
  objHash = 0,
): Promise<SummaryRow[]> {
  return invoke<SummaryRow[]>('get_summary', { kind, date, stime, etime, objTypes, objHash });
}

/** 에러 요약. 대표 txid 가 있어 그 트랜잭션을 바로 열 수 있다 */
export async function getErrorSummary(
  date: string,
  stime: number,
  etime: number,
  objTypes: readonly string[],
  objHash = 0,
): Promise<ErrorSummaryRow[]> {
  return invoke<ErrorSummaryRow[]>('get_error_summary', { date, stime, etime, objTypes, objHash });
}

/**
 * 인터랙션(토폴로지) — 누가 누구를 부르나.
 *
 * **에이전트가 기본으로 수집하지 않는다** (`counter_interaction_enabled`, F-40).
 * 꺼져 있으면 에러가 아니라 0건이다.
 */
export async function getInteraction(objTypes: readonly string[]): Promise<InteractionRow[]> {
  return invoke<InteractionRow[]>('get_interaction', { objTypes });
}

/**
 * 콜렉터 설정. 오브젝트와 무관하다.
 * 여러 콜렉터에 함께 붙어 있으면 `collector`(콜렉터 이름)로 고른다 — 없으면 주 콜렉터
 */
export async function getServerConfig(collector?: string): Promise<ConfigView> {
  return invoke<ConfigView>('get_server_config', { collector: collector ?? null });
}

/**
 * 스레드 덤프를 **만든다** — 에이전트에 파일이 생긴다.
 * 부수효과가 있으므로 호출 전에 사용자 확인을 받을 것.
 */
export type DumpKind = 'threaddump' | 'activeservice' | 'threadlist' | 'heaphisto';

/**
 * 덤프를 **만든다** — 에이전트에 파일이 생긴다.
 *
 * 네 종류가 같은 응답(파일명 하나)을 쓴다 (F-35).
 * 부수효과가 있으므로 호출 전에 사용자 확인을 받을 것.
 */
export async function triggerDump(objHash: number, kind: DumpKind): Promise<string> {
  return invoke<string>('trigger_dump', { objHash, kind });
}

/**
 * 에이전트 JVM 에 Full GC.
 *
 * **콜렉터가 성공 여부를 주지 않는다** (F-35) — "요청했다"까지만 말할 수 있다.
 */
export async function objectSystemGc(objHash: number): Promise<void> {
  await invoke<void>('object_system_gc', { objHash });
}

/** 에이전트의 텍스트 캐시를 비운다. 해시→이름 사전이 어긋났을 때 */
export async function objectResetCache(objHash: number): Promise<void> {
  await invoke<void>('object_reset_cache', { objHash });
}

/** 스택 샘플링 켜기(지속 시간 지정)/끄기(생략) */
export async function objectStackSampling(
  objHash: number,
  durationMs?: number,
): Promise<void> {
  await invoke<void>('object_stack_sampling', { objHash, durationMs: durationMs ?? null });
}

/** 힙 덤프를 만든다. 힙 크기만 한 파일이 에이전트 디스크에 생긴다 */
export async function objectHeapDump(objHash: number): Promise<string> {
  return invoke<string>('object_heap_dump', { objHash });
}

/** 에이전트에 쌓인 덤프 파일 목록 (최신순) */
export async function getDumpFileList(objHash: number): Promise<DumpFile[]> {
  return invoke<DumpFile[]>('get_dump_file_list', { objHash });
}

/** 덤프 파일 내용 */
export async function getDumpFileContent(objHash: number, name: string): Promise<string> {
  return invoke<string>('get_dump_file_content', { objHash, name });
}

/** 지금 돌고 있는 트랜잭션 목록 (순간 스냅샷) */
export async function getObjectActiveServices(objHash: number): Promise<ActiveService[]> {
  return invoke<ActiveService[]>('get_object_active_services', { objHash });
}

/** 에이전트가 열고 있는 소켓 목록 */
export async function getObjectSockets(objHash: number): Promise<SocketInfo[]> {
  return invoke<SocketInfo[]>('get_object_sockets', { objHash });
}

/** 로드된 클래스 목록. **페이지 단위다** — total_page 를 보고 넘긴다 */
export async function getObjectClassList(
  objHash: number,
  page: number,
): Promise<ClassListPage> {
  return invoke<ClassListPage>('get_object_class_list', { objHash, page });
}

// ─── objType 단위 조회 ────────────────────────────────────────
// 지금까지의 카운터는 오브젝트 하나가 기준이었다. 이것들은 **타입 전체**가 기준이다.

/** 액티브 서비스 단계별 수. act1 미만 1초 / act2 1~3초 / act3 3초 이상 */
export interface ActiveSpeed {
  obj_hash: number;
  act1: number;
  act2: number;
  act3: number;
  /** 타입 전체 TPS. 합계 응답에만 있다 */
  tps: number;
}

export interface CounterSeries {
  obj_hash: number;
  times: number[];
  /**
   * **`null` 은 «그 시각에 값이 없다» 다. 0 이 아니다.**
   *
   * 5분 집계는 하루 288칸을 늘 채워 보내고 수집이 없던 시각은 null 로 온다
   * (실측: 288칸 중 값 있는 것 17칸). 0 으로 읽으면 «그때 0 TPS 였다» 가 되는데,
   * 그건 에이전트가 안 붙어 있던 것과 전혀 다른 말이다.
   * 구간 조회(`getPastCounter`)는 null 없이 실제 값만 온다.
   */
  values: (number | null)[];
}

/** 타입 전체 합계 + TPS */
export async function getActiveSpeed(objTypes: readonly string[]): Promise<ActiveSpeed> {
  return invoke<ActiveSpeed>('get_active_speed', { objTypes });
}

/** 오브젝트별 액티브 서비스 */
export async function getActiveSpeedByObject(objTypes: readonly string[]): Promise<ActiveSpeed[]> {
  return invoke<ActiveSpeed[]>('get_active_speed_by_object', { objTypes });
}

/**
 * 임의 구간의 카운터 시계열.
 *
 * **오늘 누적(`getTodayCounter`)으로는 «최근 1시간» 을 못 그린다** — 그건 자정부터
 * 지금까지의 5분 버킷이라 한 시간만 떼어 보려면 288개를 받아 12개만 쓴다.
 *
 * 대상은 **objType 단위**다. 콜렉터가 objHash 목록을 안 받으므로 타입 전체가 오고,
 * 고른 서버만 쓰는 것은 화면 몫이다.
 *
 * @param maxPoints 오브젝트당 받을 점의 최대 수. 콜렉터는 2초 간격 원본을 주는데
 *   6시간이면 오브젝트 하나에 10,800점이고, 화면 폭은 2,000픽셀 남짓이라 **그릴 자리가
 *   없다.** Rust 가 버킷 최댓값으로 줄여 보낸다.
 */
export async function getPastCounter(
  counter: string,
  objTypes: readonly string[],
  stime: number,
  etime: number,
  maxPoints: number,
): Promise<CounterSeries[]> {
  return invoke<CounterSeries[]>('get_past_counter', {
    counter,
    objTypes,
    stime,
    etime,
    maxPoints,
    // **자정이 언제인지는 보고 있는 사람 기준이어야 한다.** 앱과 콜렉터가 다른
    // 시간대에 있을 수 있어 Rust 쪽에서 구하지 않는다.
    tzOffsetMs: -new Date().getTimezoneOffset() * 60_000,
  });
}

/** 응답시간 분포의 구간 하나 (Rust `distribution::ElapsedBucket`) */
export interface ElapsedBucket {
  /** 위 경계(ms). `null` 이면 «그 이상» */
  lt_ms: number | null;
  count: number;
  /** 그중 실패한 건수 */
  error: number;
}

/** 구간의 응답시간 분포 (Rust `distribution::ElapsedDistribution`) */
export interface ElapsedDistribution {
  buckets: ElapsedBucket[];
  total: number;
  error: number;
  /** 소요 시간 합(ms). 평균은 화면에서 나눈다 */
  sum_ms: number;
  max_ms: number;
  p50_ms: number;
  p90_ms: number;
  p99_ms: number;
  /** 백분위를 잰 상한. 이보다 느린 건은 이 값으로 눌러 세었다 */
  percentile_cap_ms: number;
  /** 상한에 걸려 다 세지 못했다 — **화면이 반드시 말해야 한다** */
  truncated: boolean;
}

/**
 * 구간의 응답시간 분포.
 *
 * **콜렉터에는 분포를 주는 커맨드가 없다.** 트랜잭션을 세는 수밖에 없는데 1시간이
 * 실측 8만 건이라, Rust 가 페이지를 넘겨 가며 세고 **버킷과 숫자 몇 개만** 돌려준다
 * (CLAUDE.md 3.3).
 *
 * 그만큼 **무거운 조회다** — 화면이 사용자가 열었을 때만 불러야 한다.
 */
export async function getXLogDistribution(
  objHashes: number[],
  stime: number,
  etime: number,
): Promise<ElapsedDistribution> {
  return invoke<ElapsedDistribution>('get_xlog_distribution', {
    objHashes,
    stime,
    etime,
    // 자정이 언제인지는 보고 있는 사람 기준이다 (`getPastCounter` 와 같은 이유).
    tzOffsetMs: -new Date().getTimezoneOffset() * 60_000,
  });
}

/** 오늘 누적 카운터. date 를 주면 그날 것 */
export async function getTodayCounter(
  counter: string,
  objTypes: readonly string[],
  date?: string,
): Promise<CounterSeries[]> {
  return invoke<CounterSeries[]>('get_today_counter', { counter, objTypes, date: date ?? null });
}

/**
 * 타입 전체의 액티브 서비스 (지금 돌고 있는 트랜잭션).
 *
 * 요청 한 번으로 그 타입의 모든 오브젝트를 받는다 (F-34).
 */
export async function getTypeActiveServices(objType: string): Promise<TypeActiveServices> {
  return invoke<TypeActiveServices>('get_type_active_services', { objType });
}

/** 오늘 방문자 수 */
/**
 * 에이전트 설정 저장.
 *
 * **원문 전체를 보내야 한다** — 에이전트가 파일을 통째로 덮어쓰기 때문에
 * 일부만 보내면 나머지 설정이 사라진다 (F-40).
 */
export async function saveAgentConfig(objHash: number, text: string): Promise<void> {
  return invoke<void>('save_agent_config', { objHash, text });
}

/**
 * 콜렉터 설정 저장.
 *
 * 에이전트와 같은 규칙이다 — **원문 전체**를 보내면 콜렉터가 `scouter.conf` 를 통째로 덮어쓰고
 * 다시 읽는다. 일부만 보내면 나머지 설정이 사라진다.
 */
/**
 * 오브젝트 종류 → Family 표 (`GET_XML_COUNTER`).
 *
 * 커스텀 종류(`monitoring_group_type=ORDER-JVM`)를 WAS·호스트로 가르는 근거다.
 * 콜렉터가 처음 보는 종류를 에이전트가 감지한 종류의 Family 로 등록해 둔다.
 */
export async function getObjectTypeFamilies(): Promise<{ name: string; family: string }[]> {
  return invoke<{ name: string; family: string }[]>('get_object_type_families');
}

/** 콜렉터 설정 저장. **읽은 콜렉터와 같은 `collector` 로** 부른다 */
export async function saveServerConfig(text: string, collector?: string): Promise<void> {
  return invoke<void>('save_server_config', { text, collector: collector ?? null });
}

/**
 * 실행 중인 트랜잭션 한 건의 상세.
 *
 * `blocked_time`/`waited_time` 이 **null 이면 0이 아니라 "측정 꺼짐"이다** —
 * 콜렉터가 -1 로 준 것을 눕히지 않고 그대로 구분해 온다 (F-46).
 */
export interface ThreadDetail {
  thread_id: number;
  thread_name: string;
  state: string;
  service_name: string;
  service_txid: string;
  service_elapsed: number;
  cpu_time: number;
  user_time: number;
  blocked_count: number;
  blocked_time: number | null;
  waited_count: number;
  waited_time: number | null;
  lock_name: string;
  lock_owner_id: number | null;
  lock_owner_name: string;
  sql: string;
  sql_bind_var: string;
  subcall: string;
  stack_trace: string;
}

/**
 * **순간 상태다.** 여는 사이에 트랜잭션이 끝나면 null 이 온다 — 오류가 아니다.
 */
export async function getThreadDetail(
  objHash: number,
  threadId: number,
  txid: string,
): Promise<ThreadDetail | null> {
  return invoke<ThreadDetail | null>('get_thread_detail', { objHash, threadId, txid });
}

/**
 * 모인 스택의 시각 목록 (오름차순).
 *
 * 스택 분석기는 켜고 끄는 것만으로는 쓸모가 없다 — 이게 **읽는 쪽**이다 (F-45).
 * `objHash` 가 아니라 **objName** 으로 묻는다.
 */
export async function getStackIndex(
  objName: string,
  from: number,
  to: number,
): Promise<number[]> {
  return invoke<number[]>('get_stack_index', { objName, from, to });
}

/**
 * 스택 **한 장**의 원문.
 *
 * 구간 전체를 한 번에 받지 않는다 — 실측에서 하루치가 124장 6.4MB 였다.
 */
export async function getStackDump(objName: string, time: number): Promise<string> {
  return invoke<string>('get_stack_dump', { objName, time });
}

/**
 * 서비스 그룹 실시간 (ASIS ServiceGroup TPS / Elapsed).
 *
 * **objType 이 아니라 objHash 목록으로 묻는다** — objType 으로 물으면
 * 에러 없이 0건이 온다 (F-44).
 */
export interface ServiceGroupRow {
  name: string;
  /** 30초 구간의 누적 호출 수. TPS 로 보려면 30으로 나눈다 */
  count: number;
  /** 평균 응답시간(ms). **Float 으로 온다** — 정수로 다루면 소수점이 날아간다 (F-44) */
  elapsed: number;
  error: number;
}

export async function getServiceGroup(objHashes: number[]): Promise<ServiceGroupRow[]> {
  return invoke<ServiceGroupRow[]>('get_service_group', { objHashes });
}

export async function getTodayVisitor(objType: string): Promise<number> {
  return invoke<number>('get_today_visitor', { objType });
}

// ─── 카운터 스트리밍 ──────────────────────────────────────────

/**
 * 실시간 성능 카운터 스트리밍 시작 (2초 폴링).
 *
 * `COUNTER_REAL_TIME_ALL_MULTI` 로 카운터 전체를 요청 1회에 받는다.
 * F-1(연결당 명령 1개) 때문에 요청 수가 곧 TCP 연결 수다.
 * `counters` 는 counters.xml 표기 그대로여야 한다 (F-15).
 */
export async function startCounterStream(
  objHashes: number[],
  counters: CounterName[],
): Promise<void> {
  await invoke<void>('start_counter_stream', { objHashes, counters });
}

/**
 * 실시간 카운터 스트리밍 중지.
 *
 * 고른 서버를 모두 풀었을 때 부른다 — 화면이 아무것도 안 그리는데 폴링만 돌면
 * 콜렉터에 아무도 안 보는 요청이 2초마다 나간다.
 */
export async function stopCounterStream(): Promise<void> {
  await invoke<void>('stop_counter_stream');
}

// ─── 알림 스트리밍 ────────────────────────────────────────────

/** 실시간 알림 스트리밍 시작 (2초 폴링) */
export async function startAlertStream(): Promise<void> {
  await invoke<void>('start_alert_stream');
}

// ─── 로그 레벨 ────────────────────────────────────────────────

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace';

export async function setLogLevel(level: LogLevel): Promise<void> {
  await invoke<void>('set_log_level', { levelStr: level });
}

// ─── 이벤트 리스너 ────────────────────────────────────────────

/**
 * 실시간 XLog. **행이 아니라 열로 온다** (`XLogColumns`).
 *
 * 첫 폴링은 10,000건이라 `XLogPack` 배열로 보내면 JSON 직렬화에만 0.6초가 든다.
 * 화면이 쓰는 17개 필드만, 열 단위로 보내면 105ms · 1.3MB 다 (실측, F-56).
 *
 * **모든 열의 길이가 같다.** 하나라도 어긋나면 다른 트랜잭션의 값이 섞이는데
 * 화면에서는 알아챌 방법이 없다 — Rust 쪽 `XLogColumns::from` 이 한 번에 채운다.
 */
export function onXLogData(handler: (cols: XLogColumns) => void): Promise<UnlistenFn> {
  return listen<XLogColumns>('xlog-data', e => handler(e.payload));
}

export function onXLogError(handler: (msg: string) => void): Promise<UnlistenFn> {
  return listen<{ message: string }>('xlog-error', e => handler(e.payload.message));
}

export function onConnected(handler: (serverId: string) => void): Promise<UnlistenFn> {
  return listen<string>('scouter-connected', e => handler(e.payload));
}

export function onDisconnected(handler: () => void): Promise<UnlistenFn> {
  return listen<void>('scouter-disconnected', () => handler());
}

export function onCounterData(handler: (update: CounterUpdate) => void): Promise<UnlistenFn> {
  return listen<CounterUpdate>('counter-data', e => handler(e.payload));
}

export function onAlertData(handler: (pack: AlertPack) => void): Promise<UnlistenFn> {
  return listen<AlertPack>('alert-data', e => handler(e.payload));
}

// ─── 설정 ──────────────────────────────────────────────────────

export interface AppConfig {
  data_dir?: string | null;
  last_host?: string | null;
  last_port?: number | null;
  last_user?: string | null;
  /** 기동 시 마지막 접속 정보로 자동 연결 */
  auto_connect?: boolean;
  /** 자동 연결용 비밀번호. **config.json 에 평문 저장된다** */
  last_pass?: string | null;
  /**
   * SQL 바인딩 파라미터를 문장에 채워 보여줄지. 기본 true.
   *
   * 끄면 자리표시자(`?`)를 그대로 두고 값을 아래에 따로 적는다.
   */
  sql_bind_inline?: boolean;
  /** 글자 크기 배율. 없으면 1 */
  ui_font_scale?: number;
  /** 화면 언어 'ko' | 'en'. 없으면 'ko' */
  ui_language?: string;
  /** 색 벌. 모르는 값은 `toTheme` 이 기본으로 되돌린다 */
  ui_theme?: string;
  /** 열어 둔 XLog 탭들의 **조건만**. 받아 둔 데이터는 안 담는다 */
  xlog_tabs?: XLogTabPrefs[];
  /** XLog 화면 분할. Rust `XLogSplitPrefs` 와 짝이다 */
  xlog_split?: XLogSplitPrefs;
  /** 떼어 낸 XLog 창들. Rust `XLogWindowPrefs` 와 짝이다 */
  xlog_windows?: XLogWindowPrefs[];
  /** 대시보드들. 지금 대시보드의 판은 `xlog_tabs`·`xlog_split` 가 원본이다 (`dashboards.ts`) */
  dashboards?: DashboardPrefs[];
  /** 지금 대시보드의 `id` */
  active_dashboard?: string;
  /** 논리 서비스 묶기 규칙. Rust `GroupRulePrefs` 와 짝이다 */
  group_rule?: { tag_key?: string; pattern?: string };
  /** 비활성 자동 정리 주기(분). **0 이면 끕** — 전역이라 기본값이다 */
  auto_remove_inactive_min?: number;
  /** 죽은 지 이만큼(분) 지난 서버를 이 PC 화면에서만 숨긴다. 0 이면 안 숨김. 없으면 60 */
  hide_inactive_min?: number;
  /** XLog 버퍼 최대 건수. 없으면 300,000 */
  xlog_buffer_max?: number;
  /** XLog 점 앱 전체 예산 (판들이 나눠 쓴다). `xlog_buffer_max`(탭마다)를 대신한다 */
  xlog_point_budget?: number;
  /** 트랜잭션 찾기로 모두 모을 최대 건수. 없으면 300,000 */
  wide_search_max?: number;
  /** 로컬 캐시 전체 상한(MB) — 콜렉터 여럿을 합친 것. 없으면 2048 */
  cache_max_mb?: number;
  /** 콜렉터 동시 요청·페이지 크기·미리 받기. Rust `PerfPrefs` 와 짝이다 */
  perf?: Partial<PerfPrefs>;
  /** 끌어서 정한 패널 크기와 마지막에 보던 탭 */
  ui_layout?: UiLayout;
  /** XLog 스캐터 차트 설정 */
  xlog_chart?: XLogChartPrefs;
  /** 마지막으로 걸어 두었던 조회 조건 */
  xlog_filter?: XLogFilterPrefs;
  /** Visualize 탭의 지표 임계값 */
  kpi_thresholds?: KpiThresholdPrefs[];
  /** 갈아 가며 볼 서버들 */
  servers?: ServerProfile[];
  /** 마지막으로 고른 서버 이름 */
  last_server?: string;
  /** 마지막으로 **함께** 붙었던 서버 이름들 (앞의 것이 주 콜렉터). 둘 이상이면 자동 연결이 이 묶음으로 붙는다 */
  last_servers?: string[];
  /** 이름 붙여 둔 서버 묶음 — 골라서 한 번에 함께 붙는다 */
  workspaces?: Workspace[];
  /** 이름 붙여 담아 둔 조회 조건들 */
  saved_filters?: SavedFilterPrefs[];
  /** 껐을 때 열려 있던 상세 탭들 */
  open_details?: OpenDetailPrefs[];
  /**
   * 로컬 MCP 서버. **설정 창의 «저장» 으로는 안 바뀐다** — `mcpConfigure` 로 바로 적용하고,
   * `save_config` 는 이 칸을 덮어쓰지 않는다(열 때 읽은 옛 토큰이 새 토큰을 되돌리지 않게).
   */
  mcp?: McpPrefs;
  /** 통계 탭에서 이름 붙여 저장한 Task 이름 규칙 */
  stats_rules?: { name: string; patterns: string[] }[];
  /** 통계 탭 설정 — 모양은 `features/stats/statsApi.ts` 의 `StatsPrefs` */
  stats?: unknown;
}

/** Rust `McpPrefs` 와 짝이다 */
export interface McpPrefs {
  enabled: boolean;
  port: number;
  token: string;
  bind_values: boolean;
  limits?: McpLimits;
}

/** MCP 조회 한도. Rust `McpLimits` 와 짝이다 (범위는 Rust 가 자른다) */
export interface McpLimits {
  list_max: number;
  detail_max: number;
  max_minutes: number;
  scan_max_rows: number;
  profile_fetch_max: number;
  profile_budget_sec: number;
  profile_searches: number;
}

/** 콜렉터 동시 요청·페이지 크기·미리 받기. Rust `PerfPrefs` 와 짝이다 */
export interface PerfPrefs {
  scan_parallel: number;
  /** 통계 작업이 콜렉터마다 동시에 받는 조각 수 */
  stats_parallel: number;
  past_parallel: number;
  profile_workers: number;
  text_workers: number;
  page_rows: number;
  prefetch_enabled: boolean;
  prefetch_min_elapsed_ms: number;
  prefetch_per_sec: number;
}


/** 픽셀. 실제 배치는 화면에서 다시 가둔다(`clampPane`) — 여기 값은 어제 것일 수 있다 */
export interface UiLayout {
  services_w: number;
  detail_w: number;
  table_h: number;
  /** 'xlog' | 'counter' | 'alert' */
  active_tab: string;
  /** 'type' | 'group' — 서비스 목록을 무엇으로 묶는가 */
  agent_group_by: string;
  /** 트랜잭션 표의 열 너비(px). 열 이름 → 너비. 예전 설정에는 없다 */
  xlog_cols?: Record<string, number>;
}

/**
 * 색은 넣지 않는다 — 팔레트는 `colorPalette.ts` 한 곳에만 있어야 한다.
 * 설정 파일에 두 벌이 되면 테마를 바꿔도 저장해 둔 색이 이긴다.
 */
/** 떼어 낸 XLog 창 하나 — 그 창의 탭·분할과 자리(논리 좌표, 0 이면 모름) */
export interface XLogWindowPrefs {
  label: string;
  tabs: XLogTabPrefs[];
  split: XLogSplitPrefs;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** XLog 화면 분할. 탭은 `xlog_tabs` 의 순번으로 적는다 */
export interface XLogSplitPrefs {
  panes?: number[];
  active?: number;
  dir?: string;
  ratio?: number;
  /**
   * 판 배치(dockview JSON). 판 이름은 `xlog_tabs` 의 순번(`t0`…)이다 (`dockLayout.ts`).
   * 없거나 탭과 안 맞으면 위 `panes`·`dir` 로 다시 짠다
   */
  dock?: unknown;
}

/** 대시보드 하나. Rust `DashboardPrefs` 와 짝이다 */
export interface DashboardPrefs {
  id: string;
  name: string;
  /** 기본 제공이면 그 이름 — `기본으로 되돌리기` 가 쓴다 */
  preset?: string;
  tabs: XLogTabPrefs[];
  split: XLogSplitPrefs;
}

/** 탭 하나의 조건. Rust `XLogTabPrefs` 와 짝이다 */
export interface XLogTabPrefs {
  /** 사람이 붙인 탭 이름. 비어 있으면 조건에서 만든다 */
  title?: string;
  /** 왼쪽 목록에서 고른 서비스 이름 / 낱개 해시 */
  sel_services?: string[];
  sel_hashes?: number[];
  chart?: XLogChartPrefs;
  filter?: XLogFilterPrefs;
  /** 과거 구간(epoch ms). 둘 다 0 이면 구간을 정하지 않은 것이다 */
  stime?: number;
  etime?: number;
  /** 대상 고정(📌). 없으면 이 칸이 생기기 전 파일 — 고르기를 보고 정한다(`toTabs`) */
  pinned?: boolean;
  /** 판 종류. 없으면 XLog (`PanelKind`) */
  kind?: string;
  /** (카운터 판) 그릴 카운터 이름 */
  counter?: string;
}

export interface XLogChartPrefs {
  y_axis_mode: string;
  time_range_ms: number;
  y_max: number;
  show_ignore_area: boolean;
  show_density: boolean;
  ignore_threshold_ms: number;
}

/**
 * 갈아 가며 볼 서버 하나. Rust `ServerProfile` 과 짝이다.
 *
 * 비밀번호는 비어 있을 수 있다 — 그러면 그 서버로 갈아탈 때 한 번 묻는다.
 */
export interface ServerProfile {
  name: string;
  host: string;
  port: number;
  user: string;
  pass: string;
}

/**
 * 이름 붙여 둔 서버 묶음(작업 공간). Rust `Workspace` 와 짝이다.
 * `servers` 는 서버 프로필의 이름들이다 — 앞의 것이 주 콜렉터 (`workspaces.ts`)
 */
export interface Workspace {
  name: string;
  servers: string[];
}

/**
 * 마지막으로 걸어 두었던 조회 조건. Rust `XLogFilterPrefs` 와 짝이다.
 *
 * **과거 구간(stime/etime)은 담지 않는다.** 어제 보던 «최근 1시간» 은 오늘 열면
 * 남의 시간이다 — 조건만 남기고 시점은 지금으로 되돌린다.
 */
/** 문자열 조건 한 줄. Rust `PatternPrefs` 와 짝이다 */
export interface PatternPrefs {
  field: string;
  text: string;
  exclude: boolean;
}

export interface XLogFilterPrefs {
  elapsed_ms: number;
  elapsed_exclude: boolean;
  error_only: boolean;
  /** **보기로 고른 오브젝트.** 비어 있으면 «아직 안 골랐다» 다 (`agentFilter.ts`) */
  obj_hashes: number[];
  service_text: string;
  service_exclude: boolean;
  ip_text: string;
  ip_exclude: boolean;
  /** 여러 줄짜리 조건. 위의 한 칸짜리 두 개는 예전 파일을 읽기 위해 남겨 둔 자리다 */
  patterns: PatternPrefs[];
  /** 'live' | 'past' */
  mode: string;
}

/** 껐을 때 열려 있던 상세 탭. Rust `OpenDetailPrefs` 와 짝이다 */
export interface OpenDetailPrefs {
  txid: string;
  /** `yyyyMMdd` */
  date: string;
}

/** 이름 붙여 담아 둔 조회 조건. Rust `SavedFilterPrefs` 와 짝이다 */
export interface SavedFilterPrefs {
  name: string;
  patterns: PatternPrefs[];
  error_only: boolean;
  elapsed_ms: number;
  elapsed_exclude: boolean;
}

/**
 * Visualize 탭 지표 하나의 임계값. Rust `KpiThresholdPrefs` 와 짝이다.
 *
 * **줄 단위로 담는다.** 지표마다 칸을 두면 지표를 하나 더할 때 Rust 구조체까지 고쳐야 한다.
 * `enabled` 가 false 면 색을 쓰지 않는다 — 줄을 빼는 것과 다르다(빠진 줄은 기본값이 산다).
 */
export interface KpiThresholdPrefs {
  /** 'tps' · 'elapsed' · 'error' · 'active' · 'cpu' · 'heap' */
  id: string;
  warn: number;
  danger: number;
  enabled: boolean;
}

/**
 * 넓은 구간 찾기 조건. 빈 칸은 조건이 아니다. **대소문자를 가리지 않는다** — 그냥 치면 «포함»,
 * `*` 를 직접 쓰면 그 자리만 아무 글자다 (Rust `WideMatcher`).
 */
export interface SearchXLogFilter {
  stime: number;
  etime: number;
  /** 0 이면 전체 오브젝트 */
  objHash: number;
  service: string;
  ip: string;
  login: string;
  desc: string;
  text1: string;
  text2: string;
  text3: string;
  text4: string;
  text5: string;
}

/** 넓은 구간 찾기의 한 페이지 (Rust `WidePage`) */
export interface WidePage {
  /** 조건에 걸린 것만 */
  xlogs: XLogPack[];
  /** 다음 페이지 자리 */
  cursor: PastCursor;
  /** 이 조각을 끝까지 받았다 */
  done: boolean;
  /** 이 페이지에서 콜렉터가 준 건수 (거르기 전) */
  scanned: number;
}

/**
 * 넓은 구간 찾기 — 조각 하나의 한 페이지.
 *
 * 콜렉터에 구간을 묻고 조건은 Rust 가 대소문자 없이 맞춘다. 콜렉터 검색(SEARCH_XLOG_LIST)은
 * 대소문자를 가려 `order` 로 `/Order/…` 를 못 찾았다. 조각은 **하루 안**이어야 한다(날짜 디렉토리, F-18).
 */
export async function searchXLogPage(
  filter: SearchXLogFilter,
  date: string,
  objHashes: number[],
  cursor: PastCursor | null,
): Promise<WidePage> {
  return invoke<WidePage>('search_xlog_page', { filter, date, objHashes, cursor });
}

export async function getConfig(): Promise<AppConfig> {
  return invoke<AppConfig>('get_config');
}

export async function saveConfig(newConfig: AppConfig): Promise<void> {
  return invoke<void>('save_config', { newConfig });
}

// ─── 로컬 캐시 ────────────────────────────────────────────────

/** 로컬 캐시가 얼마나 쓰고 있나 (Rust `CacheInfo`) */
export interface CacheInfo {
  dir: string;
  /** 캐시 폴더 전체 (모든 콜렉터) */
  total_bytes: number;
  /** 콜렉터 파일 수 */
  files: number;
  /** 지금 붙어 있는 콜렉터의 파일이 쓰는 것 */
  current_bytes: number;
}

export async function getCacheInfo(): Promise<CacheInfo> {
  return invoke<CacheInfo>('get_cache_info');
}

/** 다 비운다. 다음 조회부터 다시 콜렉터에서 받아 쌓는다 */
export async function clearCache(): Promise<CacheInfo> {
  return invoke<CacheInfo>('clear_cache');
}

// ─── 로컬 MCP 서버 (Claude Code · Cursor) ─────────────────────

/** MCP 서버 상태. `error` 는 켜려다 실패한 까닭(포트를 이미 쓰는 중 등) */
export interface McpStatus {
  enabled: boolean;
  running: boolean;
  port: number;
  token: string;
  bind_values: boolean;
  limits: McpLimits;
  error: string | null;
}

/** 이 PC 시간대(ms). 콜렉터의 날짜 디렉토리(F-18)를 정하는 데 쓴다 */
function tzOffsetMs(): number {
  return -new Date().getTimezoneOffset() * 60_000;
}

/** 시간대를 알려 주고 설정대로 켜거나 끈다. 메인 창이 뜰 때 부른다 */
export async function mcpSync(): Promise<McpStatus> {
  return invoke<McpStatus>('mcp_sync', { tzOffsetMs: tzOffsetMs() });
}

/** 켜기·포트·바인딩 값 허용을 바로 적용한다 */
export async function mcpConfigure(enabled: boolean, port: number, bindValues: boolean): Promise<McpStatus> {
  return invoke<McpStatus>('mcp_configure', { enabled, port, bindValues });
}

/** 조회 한도를 바로 적용한다 (범위를 넘으면 Rust 가 자른다) */
export async function mcpSetLimits(limits: McpLimits): Promise<McpStatus> {
  return invoke<McpStatus>('mcp_set_limits', { limits });
}

/** 토큰을 새로 만든다. 예전 토큰을 든 클라이언트는 끊긴다 */
export async function mcpRegenerateToken(): Promise<McpStatus> {
  return invoke<McpStatus>('mcp_regenerate_token');
}

/**
 * 서버 목록만 갈아 끼운다.
 *
 * **`saveUiState` 와 같은 이유다.** 접속 한 번에 설정 파일을 쓰는 곳이 셋이라
 * (자동 연결 저장 · Rust 의 `last_*` 저장 · 이 목록), 화면에서 읽어 고쳐 쓰면
 * 그 사이에 낀 저장이 되돌려진다 — **방금 기억한 비밀번호가 옛 사본에 덮여 사라지면
 * 다음 전환에서 비밀번호를 다시 묻는다.** 병합은 Rust 가 한다.
 */
export async function saveServers(servers: ServerProfile[], lastServer: string): Promise<void> {
  return invoke<void>('save_servers', { servers, lastServer });
}

/** 서버 묶음(작업 공간) 목록만 갈아 끼운다. `saveServers` 와 같은 이유로 따로 둔다 */
export async function saveWorkspaces(workspaces: Workspace[]): Promise<void> {
  return invoke<void>('save_workspaces', { workspaces });
}

/**
 * 배치와 차트 설정만 갈아 끼운다.
 *
 * **설정 전체를 덮어쓰지 않는다.** 이 저장은 패널을 끌 때마다 일어나므로,
 * 화면에서 읽어 고쳐 쓰면 그 사이에 설정 창이 바꾼 값(언어 등)을 되돌린다.
 * 병합은 Rust 가 한다.
 */
export async function saveUiState(
  layout: UiLayout,
  chart: XLogChartPrefs,
  filter: XLogFilterPrefs,
): Promise<void> {
  return invoke<void>('save_ui_state', { layout, chart, filter });
}


// ─── 프로파일 저장본 ──────────────────────────────────────────

/** 저장 파일의 알맹이. 화면이 이미 들고 있는 상세 그대로다 */
export interface SavedProfile {
  format: string;
  version: number;
  saved_at: number;
  service: string;
  txid: string;
  end_time: number;
  xlog: SXLog;
  profile: XLogProfilePack;
  /** hash → text. **푼 채로 저장한다** — 열 때 콜렉터가 없어도 이름이 나온다 */
  texts: Record<number, string>;
}

/** 목록 한 줄. 알맹이는 빼고 머리만 */
export interface SavedProfileEntry {
  path: string;
  file_name: string;
  service: string;
  txid: string;
  end_time: number;
  saved_at: number;
  size: number;
}

/**
 * 지금 보고 있는 트랜잭션을 파일로 남긴다. 만들어진 경로를 돌려준다.
 *
 * `stamp` 는 파일 이름에 쓸 `yyyymmdd-HHmmss` 다. **여기서 만들어 넘긴다** —
 * 이 앱은 날짜 계산을 프론트에서 한다.
 */
export async function saveXLogProfile(input: {
  service: string;
  txid: string;
  end_time: number;
  stamp: string;
  xlog: SXLog;
  profile: XLogProfilePack;
  texts: Record<number, string>;
}): Promise<string> {
  return invoke<string>('save_xlog_profile', { input });
}

export async function listSavedProfiles(): Promise<SavedProfileEntry[]> {
  return invoke<SavedProfileEntry[]>('list_saved_profiles');
}

export async function openSavedProfile(path: string): Promise<SavedProfile> {
  return invoke<SavedProfile>('open_saved_profile', { path });
}

/** 저장본 폴더 경로. «폴더 열기» 에 쓴다 */
export async function getProfileDir(): Promise<string> {
  return invoke<string>('get_profile_dir');
}

/** 표를 CSV 로 남긴다. 만들어진 경로를 돌려준다 */
export async function saveCsvExport(input: {
  name: string;
  stamp: string;
  csv: string;
  /** `txt` 면 텍스트 파일(상세 포함 보고서). 없으면 CSV */
  ext?: 'txt';
}): Promise<string> {
  return invoke<string>('save_csv_export', { input });
}

/**
 * 비활성 오브젝트를 콜렉터에서 지운다.
 *
 * **전역이다** — 같은 콜렉터를 보는 다른 사람 화면에서도 사라진다.
 */
export async function removeInactiveObjects(): Promise<void> {
  await invoke<void>('remove_inactive_objects');
}

/** 내보내기 폴더 경로 */
export async function getExportDir(): Promise<string> {
  return invoke<string>('get_export_dir');
}

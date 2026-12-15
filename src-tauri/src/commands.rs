// src-tauri/src/commands.rs
// Tauri Command 정의
// 참조: docs/plans/tauri-backend-scouter-client.md

use std::collections::{HashMap, HashSet};
use std::sync::atomic::Ordering;
use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, State};

use crate::cache::profile::full_profile_steps;
use crate::cache::xlog::past_page;
use crate::config::AppConfig;
use crate::hub::{gather, CollectorLink, ConnectTarget};
use crate::scouter::configure::{
    attach_meta, escape_config_text, parse_config_desc, parse_config_entries, parse_config_text,
    parse_config_value_types, parse_save_result, ConfigView,
};
use crate::scouter::connection::ScouterConnection;
use crate::scouter::counter::{build_counter_multi_param, parse_counter_multi, CounterUpdate, CounterValue};
use crate::scouter::dictionary::fetch_texts;
use crate::scouter::object::{
    build_class_list_param, build_dump_file_param, build_object_param, parse_active_services,
    parse_class_list, parse_dump_file_list, parse_heap_histogram, parse_object_env,
    build_heap_dump_param, build_pstack_param, build_stack_range_param,
    build_thread_detail_param, parse_socket_list,
    parse_thread_detail, parse_thread_list, ActiveService, ThreadDetail,
    ClassListPage, DumpFile, EnvEntry, HeapHistoRow, SocketInfo, ThreadInfo,
    build_daily_object_param, parse_daily_objects, DailyObject,
};
use crate::scouter::distribution::{Accumulator, ElapsedDistribution};
use crate::scouter::objtype::{
    build_active_service_param, build_objtype_param, build_past_date_counter_param,
    build_past_time_counter_param, build_service_group_param, build_today_counter_param,
    downsample, is_complete, merge_series, parse_active_speed, parse_counter_series,
    date_key, parse_service_group, split_by_day, ActiveSpeed, CounterSeries, ServiceGroupRow,
    TypeActiveServices,
};
use crate::scouter::pack::{AnyPack, InteractionCounterPack, MapPack, ObjectPack, XLogPack};
use crate::scouter::past::PastCursor;
use crate::scouter::search::{SearchXLogFilter, WideMatcher};
use crate::scouter::profile::XLogProfilePack;
use crate::scouter::protocol::*;
use crate::scouter::alert::build_alert_param;
use crate::scouter::streaming::{run_xlog_stream, StreamCursor, StreamEnd};
use crate::scouter::summary::{
    build_summary_param, merge_error_summary, merge_summary, parse_error_summary, parse_summary,
    ErrorSummaryRow, SummaryRow,
};
use crate::scouter::trace::build_gxid_param;
use crate::scouter::value::ScouterValue;
use crate::state::{AppState, StreamKind};

// ─── connect_scouter ─────────────────────────────────────────

/// Collector TCP 연결 + 로그인 — 콜렉터 하나
#[tauri::command]
pub async fn connect_scouter(
    host: String,
    port: u16,
    user: String,
    pass: String,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    log::debug!("connect_scouter: host={host}, port={port}, user={user}");

    let target = ConnectTarget { name: String::new(), host: host.clone(), port, user: user.clone(), pass: pass.clone() };
    connect_targets(&app, &state, vec![target]).await?;

    // 마지막 접속 정보를 config에 자동 저장
    {
        let config_path = state.config_path.clone();
        let mut cfg = state.config.lock().await;
        cfg.last_host = Some(host);
        cfg.last_port = Some(port);
        cfg.last_user = Some(user);
        // 비밀번호는 자동 연결을 켰을 때만 남긴다 (평문 저장이라 기본은 안 남김)
        cfg.last_pass = if cfg.auto_connect { Some(pass) } else { None };
        // 혼자 붙었다 — 다음 자동 연결도 이 서버 하나다
        cfg.last_servers.clear();
        let _ = cfg.save(&config_path);
    }
    Ok(())
}

/// 여러 콜렉터에 **함께** 붙는다. 화면에는 서버 하나에 붙은 것처럼 보인다 (`crate::hub`).
///
/// 앞에 놓인 것이 주 콜렉터다. 일부만 붙어도 접속은 성공이다 — 못 붙은 콜렉터는 끊긴 채로 목록에
/// 남고(`ConnectionInfo.collectors`), 새로고침(F5)이 다시 붙는다. 하나도 못 붙으면 실패다.
#[tauri::command]
pub async fn connect_collectors(
    targets: Vec<ConnectTarget>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConnectionInfo, String> {
    log::debug!("connect_collectors: {}개", targets.len());
    let names: Vec<String> = targets.iter().map(ConnectTarget::label).collect();
    connect_targets(&app, &state, targets).await?;
    {
        let config_path = state.config_path.clone();
        let mut cfg = state.config.lock().await;
        cfg.last_servers = names;
        let _ = cfg.save(&config_path);
    }
    connection_info(&state).await
}

/// 접속의 몸통 — 콜렉터 하나든 여럿이든 같은 길을 탄다. 붙고 나면 화면에 알린다
async fn connect_targets(app: &AppHandle, state: &AppState, targets: Vec<ConnectTarget>) -> Result<(), String> {
    let label = connect_links(state, targets).await?;
    let _ = app.emit("scouter-connected", label);
    Ok(())
}

/// 콜렉터들에 붙어 `AppState` 에 앉힌다. 화면에 보일 접속 이름을 돌려준다 (알리지는 않는다)
pub async fn connect_links(state: &AppState, targets: Vec<ConnectTarget>) -> Result<String, String> {
    if targets.is_empty() {
        return Err("붙을 서버가 없습니다".into());
    }
    // 같은 콜렉터를 두 번 붙이면 오브젝트가 두 벌로 보인다
    for (i, t) in targets.iter().enumerate() {
        if targets[..i].iter().any(|o| o.host.trim() == t.host.trim() && o.port == t.port) {
            return Err(format!("같은 콜렉터를 두 번 골랐습니다: {}:{}", t.host.trim(), t.port));
        }
    }

    // **먼저 붙어 있던 것을 다 버린다.** 남겨 두면 새 서버를 보는 중에 이전 서버로 붙은
    // 연결이 풀에서 나와 남의 답을 주고, 이전 서버의 스트림이 폴링을 계속한다.
    state.streams.stop_all().await;
    state.close_all().await;
    *state.server_id.lock().await = None;

    let mut made: Vec<CollectorLink> = targets.iter().enumerate().map(|(i, t)| CollectorLink::new(i, t)).collect();
    crate::hub::dedupe_labels(&mut made);
    let links: Vec<Arc<CollectorLink>> = made.into_iter().map(Arc::new).collect();
    // 동시에 붙는다 — 콜렉터가 멀면 하나씩 붙는 시간이 그대로 쌓인다
    let tasks: Vec<_> = links.iter().map(|l| {
        let l = l.clone();
        tokio::spawn(async move { l.reconnect().await })
    }).collect();
    let mut results = Vec::with_capacity(tasks.len());
    for t in tasks {
        results.push(t.await.unwrap_or_else(|e| Err(format!("연결 작업 실패: {e}"))));
    }

    if results.iter().all(|r| r.is_err()) {
        let msg = if links.len() == 1 {
            results.into_iter().next().and_then(|r| r.err()).unwrap_or_default()
        } else {
            links.iter().zip(&results).map(|(l, r)| format!("{}: {}", l.name, r.as_ref().err().map(String::as_str).unwrap_or(""))).collect::<Vec<_>>().join(" / ")
        };
        return Err(msg);
    }

    // 붙은 것을 앞으로 — 맨 앞이 주 콜렉터다 (같은 무리 안의 순서는 그대로)
    let mut ordered: Vec<(Arc<CollectorLink>, Result<String, String>)> = links.into_iter().zip(results).collect();
    ordered.sort_by_key(|(_, r)| r.is_err());
    for (l, r) in &ordered {
        match r {
            Ok(sid) => log::info!("Collector 연결 완료: {} (server_id={sid})", l.name),
            Err(e) => log::warn!("Collector 연결 실패: {} — {e}", l.name),
        }
    }
    let label = if ordered.len() == 1 {
        ordered[0].1.clone().unwrap_or_default()
    } else {
        ordered.iter().map(|(l, _)| l.name.as_str()).collect::<Vec<_>>().join(" + ")
    };
    let links: Vec<Arc<CollectorLink>> = ordered.into_iter().map(|(l, _)| l).collect();
    state.set_links(links.clone());

    // 콜렉터마다 로컬 캐시를 붙인다 — 이름 사전 등을 다시 받지 않게
    for l in &links {
        if l.is_connected().await {
            state.attach_cache(l).await;
        }
    }
    state.apply_cache_limit().await;

    *state.server_id.lock().await = Some(label.clone());
    Ok(label)
}

// ─── disconnect_scouter ──────────────────────────────────────

/// 연결 종료 + 스트리밍 중지
#[tauri::command]
pub async fn disconnect_scouter(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    log::info!("disconnect_scouter: 연결 종료");
    state.streams.stop_all().await;
    // **조회용 연결도 버린다.** 안 버리면 이전 서버로 붙은 연결이 풀에 남아,
    // 다른 서버로 갈아탄 뒤에도 옛 서버의 답이 온다.
    state.close_all().await;
    *state.server_id.lock().await = None;
    // 창마다 받던 것도 비운다 — 다른 서버에 붙으면 창들이 새로 알려 온다
    state.xlog_subs.lock().await.clear();
    let _ = app.emit("scouter-disconnected", ());
    Ok(())
}

// ─── start_xlog_stream ───────────────────────────────────────

/// 실시간 XLog 스트리밍 시작 — **이 창이** 받고 싶은 오브젝트를 알린다.
///
/// 스트림은 콜렉터마다 하나다. 창이 여럿이면(떼어 낸 XLog 창) 창마다 알린 오브젝트를
/// **합쳐서** 연다 — 한 창이 고르기를 바꿀 때마다 자기 것만으로 다시 열면 다른 창의 점이 끊긴다.
/// 점은 모든 창에 똑같이 뿌려지고, 창마다 제 오브젝트만 그린다.
#[tauri::command]
pub async fn start_xlog_stream(
    obj_hashes: Vec<i32>,
    window: tauri::Window,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    log::debug!("start_xlog_stream[{}]: obj_hashes={obj_hashes:?}", window.label());
    state.xlog_subs.lock().await.insert(window.label().to_string(), obj_hashes);
    restart_xlog_stream(&app, &state).await
}

/// 스트림을 다시 붙일 때 기다리는 시간 — 처음 1초, 실패할 때마다 두 배, 10초까지
const STREAM_RETRY_MIN_MS: u64 = 1_000;
const STREAM_RETRY_MAX_MS: u64 = 10_000;

fn next_backoff(ms: u64) -> u64 {
    (ms * 2).min(STREAM_RETRY_MAX_MS)
}

/// 창들이 알린 오브젝트를 합쳐 스트림을 다시 연다. 합친 것이 비면 멈춘다.
///
/// 오브젝트를 콜렉터별로 갈라 **콜렉터마다 폴링 루프 하나**를 띄운다. 루프들은 중지 토큰 하나를
/// 나눠 쥔다 — 다시 열면 앞의 것이 전부 멈춘다.
///
/// **데모 모드에서는 건드리지 않는다** — 합성 스트림이 같은 자리(XLog)를 쓰고 있다.
pub async fn restart_xlog_stream(app: &AppHandle, state: &AppState) -> Result<(), String> {
    if state.server_id.lock().await.as_deref() == Some(DEMO_SERVER_ID) {
        return Ok(());
    }
    let mut union: Vec<i32> = state.xlog_subs.lock().await.values().flatten().copied().collect();
    union.sort_unstable();
    union.dedup();
    let parts = state.split_hashes(&union);
    if parts.is_empty() {
        state.streams.stop(StreamKind::XLog).await;
        return Ok(());
    }

    let stop_flag = state.streams.take_token(StreamKind::XLog).await;
    let multi = state.links().len() > 1;

    for (link, hashes) in parts {
        let app = app.clone();
        let stop_flag = stop_flag.clone();
        // 콜렉터가 여럿이면 어느 콜렉터의 일인지 붙여 알린다
        let who = if multi { format!(" ({})", link.name) } else { String::new() };

        // **끊기면 스스로 다시 붙는다.** 연결·로그인이 안 되면 1초에서 10초까지 늘려 가며 다시 시도한다.
        // 예전에는 한 번 실패하면 조용히 끝나(로그인 실패는 화면에 알리지도 않았다) 앱을 다시 켜야 했다.
        tokio::spawn(async move {
            let mut backoff_ms: u64 = STREAM_RETRY_MIN_MS;
            while !stop_flag.load(Ordering::Relaxed) {
                let l = link.clone();
                let opened = tokio::task::spawn_blocking(move || l.open())
                    .await
                    .unwrap_or_else(|e| Err(format!("연결 작업 실패: {e}")));
                match opened {
                    Ok(mut stream_conn) => {
                        backoff_ms = STREAM_RETRY_MIN_MS;
                        if run_xlog_stream(&mut stream_conn, link.clone(), hashes.clone(), app.clone(), stop_flag.clone()).await
                            == StreamEnd::Stopped
                        {
                            return;
                        }
                    }
                    Err(e) => {
                        log::error!("XLog 스트림 연결 실패{who}, {}초 뒤 다시: {e}", backoff_ms / 1000);
                        link.warn(&format!("XLog 스트림 연결 실패: {e}"));
                        let _ = app.emit(
                            "xlog-error",
                            serde_json::json!({ "message": format!("스트림 연결 실패{who}: {e} — {}초 뒤 다시 시도", backoff_ms / 1000) }),
                        );
                    }
                }
                // 멈추라는 말을 기다리는 동안에도 듣는다 — 10초 자고 나서야 멈추면 새 스트림과 겹친다
                let until = tokio::time::Instant::now() + tokio::time::Duration::from_millis(backoff_ms);
                while tokio::time::Instant::now() < until && !stop_flag.load(Ordering::Relaxed) {
                    tokio::time::sleep(tokio::time::Duration::from_millis(200)).await;
                }
                backoff_ms = next_backoff(backoff_ms);
            }
        });
    }

    Ok(())
}

// ─── stop_xlog_stream ────────────────────────────────────────

/// **이 창은** 더 안 받는다. 다른 창이 받고 있으면 그것만으로 다시 연다.
#[tauri::command]
pub async fn stop_xlog_stream(
    window: tauri::Window,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    log::info!("stop_xlog_stream[{}]", window.label());
    state.xlog_subs.lock().await.remove(window.label());
    restart_xlog_stream(&app, &state).await
}

/// 창이 닫혔다 — 그 창이 받던 것을 빼고 다시 연다 (lib.rs 의 창 이벤트가 부른다)
pub async fn forget_xlog_window(app: &AppHandle, state: &AppState, label: &str) {
    if state.xlog_subs.lock().await.remove(label).is_some() {
        let _ = restart_xlog_stream(app, state).await;
    }
}

/// 콜렉터 하나의 상태 — 여러 콜렉터를 함께 볼 때 헤더가 보여 준다
#[derive(serde::Serialize)]
pub struct CollectorStatus {
    pub name: String,
    /// 헤더에 적는 짧은 이름 — 긴 로드밸런서 주소를 줄인 것. 전체는 마우스를 올리면 보인다
    pub label: String,
    pub host: String,
    pub port: u16,
    /// 콜렉터가 알려 준 서버 이름. 못 붙었으면 빈 문자열
    pub server_id: String,
    pub connected: bool,
    /// 못 붙은 까닭
    pub error: Option<String>,
    /// 붙어는 있는데 최근(1분) 조회가 실패한 까닭 — 그 콜렉터만 빼고 답하고 있다는 뜻이다
    pub warning: Option<String>,
}

/// 지금 접속 상태. **나중에 뜬 창**(떼어 낸 XLog 창)은 «붙었다» 이벤트를 못 받았으므로 물어본다.
#[derive(serde::Serialize)]
pub struct ConnectionInfo {
    pub connected: bool,
    pub server_id: String,
    /// 주 콜렉터 시계 − PC 시계 (ms). 모르면 null
    pub clock_offset_ms: Option<i64>,
    /// 함께 붙은 콜렉터들 (주 콜렉터가 맨 앞). 데모·미연결이면 빈다
    pub collectors: Vec<CollectorStatus>,
    /// 붙은 콜렉터끼리 시계가 가장 많이 어긋난 폭(ms). 둘 이상 붙어 시계를 잰 때만 —
    /// 실시간 «지금» 은 주 콜렉터의 시계라, 이게 크면 다른 콜렉터의 점이 그만큼 밀려 보인다
    pub clock_skew_ms: Option<i64>,
}

/// 시계 차들 중 가장 큰 것 − 가장 작은 것. 둘 미만이면 잴 것이 없다
fn clock_skew(offsets: &[i64]) -> Option<i64> {
    if offsets.len() < 2 {
        return None;
    }
    Some(offsets.iter().max()? - offsets.iter().min()?)
}

async fn connection_info(state: &AppState) -> Result<ConnectionInfo, String> {
    let sid = state.server_id.lock().await.clone();
    let mut collectors = Vec::new();
    let mut offsets: Vec<i64> = Vec::new();
    for l in state.links() {
        if l.is_connected().await {
            if let Some(o) = *l.clock_offset_ms.lock().await {
                offsets.push(o);
            }
        }
        collectors.push(CollectorStatus {
            name: l.name.clone(),
            label: l.label.clone(),
            host: l.host.clone(),
            port: l.port,
            server_id: l.server_id.lock().await.clone().unwrap_or_default(),
            connected: l.is_connected().await,
            error: l.error.lock().await.clone(),
            warning: l.recent_warning(),
        });
    }
    Ok(ConnectionInfo {
        connected: sid.is_some(),
        server_id: sid.unwrap_or_default(),
        clock_offset_ms: state.clock_offset_ms().await,
        collectors,
        clock_skew_ms: clock_skew(&offsets),
    })
}

#[tauri::command]
pub async fn get_connection_info(state: State<'_, AppState>) -> Result<ConnectionInfo, String> {
    connection_info(&state).await
}

/// 연결 새로고침 (F5 · 판 머리 ⟳).
///
/// **«서버를 골라도 XLog 가 안 뜬다» 를 사람이 풀 수단이다.** 콜렉터가 다시 뜨거나 네트워크가
/// 한 번 끊기면 주 연결·조회 연결·스트림 연결이 죽은 소켓을 쥔 채 남는다. 접속 창으로 끊고
/// 다시 붙으면 고른 서버·탭·상세가 다 비워지므로, 그것들은 두고 **연결만** 새로 맺는다:
///   · 콜렉터마다 주 연결을 새로 맺고 로그인 — 시계 차도 이때 다시 잰다. 처음에 못 붙은 콜렉터도 다시 붙어 본다
///   · 조회용 연결 풀을 비운다 (죽은 연결이 풀에서 나오지 않게)
///   · XLog 스트림을 새 연결로 다시 연다
/// `scouter-connected` 는 내지 않는다 — 내면 화면이 «다른 서버로 갈아탔다» 로 읽고 다 비운다.
#[tauri::command]
pub async fn refresh_connection(app: AppHandle, state: State<'_, AppState>) -> Result<ConnectionInfo, String> {
    let sid = state.server_id.lock().await.clone().ok_or("연결되지 않음")?;
    if sid == DEMO_SERVER_ID {
        return Ok(ConnectionInfo { connected: true, server_id: sid, clock_offset_ms: None, collectors: Vec::new(), clock_skew_ms: None });
    }
    let links = state.links();
    let tasks: Vec<_> = links.iter().map(|l| {
        let l = l.clone();
        tokio::spawn(async move { l.reconnect().await })
    }).collect();
    let mut errors = Vec::new();
    for (l, t) in links.iter().zip(tasks) {
        let was_cached = l.cache_handle().await.is_some();
        match t.await.unwrap_or_else(|e| Err(format!("연결 작업 실패: {e}"))) {
            Ok(_) => {
                // 처음에 못 붙어 캐시가 없던 콜렉터
                if !was_cached {
                    state.attach_cache(l).await;
                }
            }
            Err(e) => errors.push(if links.len() == 1 { e } else { format!("{}: {e}", l.name) }),
        }
    }
    if errors.len() == links.len() {
        return Err(errors.join(" / "));
    }
    state.apply_cache_limit().await;
    restart_xlog_stream(&app, &state).await?;
    let info = connection_info(&state).await?;
    log::info!("연결 새로고침: server_id={sid}, 시계 차={:?}ms, 실패 {}개", info.clock_offset_ms, errors.len());
    Ok(info)
}

/// **처음부터 다시** — 오류가 있을 때의 F5.
///
/// `refresh_connection` 은 붙어 있던 연결 묶음을 그대로 두고 소켓만 새로 맺는다. 그걸로 안 풀리는 상태
/// (콜렉터가 다시 뜨며 세션·사전이 바뀌었거나, 스트림·조회가 계속 실패하는 등)를 위해 **같은 콜렉터들에
/// 접속부터 다시 한다** — 연결 묶음·화면용 해시 표·이름 사전·캐시를 새로 세우고, 스트림은 화면이 다시 연다.
///
/// 붙을 때와 같은 순서(프로필 순서 — 앞의 것이 주 콜렉터)로 다시 붙는다. `scouter-connected` 를 내서 화면이
/// 받아 둔 것을 버리고 다시 받게 한다(고른 서버·탭 조건은 화면이 그대로 둔다 — 콜렉터가 같으면 해시도 같다).
/// 하나도 못 붙으면 `scouter-disconnected` 를 내고 실패한다 — 붙어 있다고 남겨 두면 화면이 빈 채로 기다린다.
#[tauri::command]
pub async fn restart_collectors(app: AppHandle, state: State<'_, AppState>) -> Result<ConnectionInfo, String> {
    let sid = state.server_id.lock().await.clone().ok_or("연결되지 않음")?;
    if sid == DEMO_SERVER_ID {
        return connection_info(&state).await;
    }
    match restart_links(&state).await {
        Ok(label) => {
            let _ = app.emit("scouter-connected", label);
            connection_info(&state).await
        }
        Err(e) => {
            let _ = app.emit("scouter-disconnected", ());
            Err(e)
        }
    }
}

/// `restart_collectors` 의 몸통 — 붙어 있던 콜렉터들에 같은 순서로 접속부터 다시 한다. 접속 이름을 돌려준다
pub async fn restart_links(state: &AppState) -> Result<String, String> {
    let mut links = state.links();
    if links.is_empty() {
        return Err("연결되지 않음".into());
    }
    links.sort_by_key(|l| l.idx);
    let targets: Vec<ConnectTarget> = links
        .iter()
        .map(|l| ConnectTarget { name: l.name.clone(), host: l.host.clone(), port: l.port, user: l.user.clone(), pass: l.pass().to_string() })
        .collect();
    // 콜렉터 하나로 붙어 있었으면 이름이 `host:port` 다 — 접속 이름(server_id)은 예전처럼 콜렉터가 준 것이 된다
    log::info!("처음부터 다시 붙는다: {}", targets.iter().map(|t| t.label()).collect::<Vec<_>>().join(" + "));
    connect_links(state, targets).await
}

// ─── stop_counter_stream ─────────────────────────────────────

/// 실시간 카운터 스트리밍 중지.
///
/// 고른 서버를 모두 풀면 화면은 아무것도 그리지 않는다. 그때 폴링만 계속 돌면
/// 콜렉터에 2초마다 **아무도 안 보는 요청**이 나간다 — 서버가 100대인 환경에서는
/// 그 요청 하나가 오브젝트 100개짜리다.
#[tauri::command]
pub async fn stop_counter_stream(state: State<'_, AppState>) -> Result<(), String> {
    log::info!("stop_counter_stream: 스트리밍 중지");
    state.streams.stop(StreamKind::Counter).await;
    Ok(())
}

// ─── resolve_texts ───────────────────────────────────────────

/// hash → text 일괄 조회
/// type_key: "service" | "sql" | "method" | "error" | ... (text_type 모듈 참조)
///
/// **콜렉터가 여럿이면 캐시부터 보고, 남은 것은 콜렉터 전부에 동시에 묻는다.** 화면은 해시가 어느 콜렉터에서
/// 왔는지 넘기지 않는다. 콜렉터는 모르는 해시에 답하지 않는다.
/// `object` 만은 해시가 화면용(가상)이라 그 오브젝트의 콜렉터에 원래 해시로 묻는다.
#[tauri::command]
pub async fn resolve_texts(
    type_key: String,
    hashes: Vec<i32>,
    date: Option<String>,
    state: State<'_, AppState>,
) -> Result<HashMap<i32, String>, String> {
    resolve_texts_on(&state, type_key, hashes, date.as_deref()).await
}

/// `resolve_texts` 의 몸통 (날짜 없이 — 콜렉터는 오늘 사전을 본다)
pub async fn resolve_texts_all(state: &AppState, type_key: String, hashes: Vec<i32>) -> Result<HashMap<i32, String>, String> {
    resolve_texts_on(state, type_key, hashes, None).await
}

/// 날짜를 붙여 푼다 — 지난 트랜잭션의 글자는 그 날짜로 묻는다(F-70: 필요한지는 실측으로 확인 못 했다)
pub async fn resolve_texts_on(
    state: &AppState,
    type_key: String,
    hashes: Vec<i32>,
    date: Option<&str>,
) -> Result<HashMap<i32, String>, String> {
    log::debug!("resolve_texts: type_key={type_key}, count={}", hashes.len());

    if type_key == text_type::OBJECT {
        let mut out = HashMap::new();
        for (link, reals) in state.split_hashes(&hashes) {
            let got = resolve_on(&link, &type_key, &reals, None).await?;
            for (real, name) in got {
                let v = state.virt(&link, real);
                let name = if state.is_tagged(&link, real) { link.tagged_name(&name) } else { name };
                out.insert(v, name);
            }
        }
        return Ok(out);
    }

    let mut links = Vec::new();
    for l in state.links() {
        if l.is_connected().await {
            links.push(l);
        }
    }
    if links.is_empty() {
        return Err("연결되지 않음".into());
    }

    // 1) 콜렉터마다의 사전 캐시부터 — 네트워크를 안 탄다. 앞 콜렉터(주 콜렉터)의 것이 이긴다
    let mut out: HashMap<i32, String> = HashMap::new();
    for l in &links {
        let cache = l.text_cache.lock().await;
        for &h in &hashes {
            if !out.contains_key(&h) {
                if let Some(t) = cache.get(&type_key, h) {
                    out.insert(h, t.to_string());
                }
            }
        }
    }
    let left: Vec<i32> = hashes.iter().copied().filter(|h| !out.contains_key(h)).collect();
    if left.is_empty() {
        return Ok(out);
    }

    // 2) 남은 것은 **붙은 콜렉터 전부에 동시에** 묻는다. 차례로 물으면 주 콜렉터가 모르는 해시마다
    //    왕복이 콜렉터 수만큼 쌓인다. 콜렉터는 모르는 해시에 답하지 않으므로 아는 콜렉터만 답한다.
    //    둘 다 답하면 앞 콜렉터의 것을 쓴다
    let tasks: Vec<_> = links
        .iter()
        .map(|l| {
            let (l2, kind, left, d) = (l.clone(), type_key.clone(), left.clone(), date.map(str::to_string));
            (l.clone(), tokio::spawn(async move { resolve_on(&l2, &kind, &left, d.as_deref()).await }))
        })
        .collect();
    let mut results = Vec::with_capacity(tasks.len());
    for (l, t) in tasks {
        results.push((l, t.await.unwrap_or_else(|e| Err(format!("사전 조회 작업 실패: {e}")))));
    }
    match gather(results) {
        Ok(parts) => {
            for (_, got) in parts {
                for (h, t) in got {
                    out.entry(h).or_insert(t);
                }
            }
            Ok(out)
        }
        // 다 실패했어도 캐시에서 푼 것이 있으면 그만큼 준다 — 못 푼 이름은 화면이 `#해시` 로 둔다
        Err(e) if out.is_empty() => Err(e),
        Err(_) => Ok(out),
    }
}

/// 콜렉터 하나에 사전을 묻는다 — 그 콜렉터의 캐시에 없는 것만
async fn resolve_on(link: &CollectorLink, type_key: &str, hashes: &[i32], date: Option<&str>) -> Result<HashMap<i32, String>, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let mut cache_guard = link.text_cache.lock().await;
    let missing = cache_guard.missing(type_key, hashes);

    if !missing.is_empty() {
        crate::scouter::dictionary::fetch_texts_on(conn, &mut cache_guard, type_key, &missing, date)
            .map_err(|e| format!("텍스트 조회 실패: {e}"))?;
    }

    Ok(hashes.iter().filter_map(|&h| cache_guard.get(type_key, h).map(|t| (h, t.to_string()))).collect())
}

// ─── get_object_list ─────────────────────────────────────────

/// 실시간 오브젝트(에이전트) 목록 조회 — **붙은 콜렉터 전부를 합친다.**
///
/// 해시는 화면용(`crate::hub`)으로 바꿔 준다. 콜렉터 순서대로 읽으므로 앞의 콜렉터가 원래 해시를
/// 차지하고, 겹친 뒤쪽 것은 다른 해시와 ` @콜렉터` 가 붙은 이름을 받는다.
/// 못 붙은 콜렉터는 건너뛴다 — 전부 실패해야 실패다.
/// 반환: ObjectPack 목록 (obj_hash, obj_type, obj_name, address, version, alive)
#[tauri::command]
pub async fn get_object_list(
    state: State<'_, AppState>,
) -> Result<Vec<ObjectPack>, String> {
    object_list_all(&state).await
}

/// `get_object_list` 의 몸통
pub async fn object_list_all(state: &AppState) -> Result<Vec<ObjectPack>, String> {
    log::debug!("get_object_list: 오브젝트 목록 요청");

    let links = state.links();
    if links.is_empty() {
        return Err("연결되지 않음".into());
    }
    // 콜렉터 순서대로 읽는다 — 앞의 콜렉터가 원래 해시를 차지한다. 못 붙은 콜렉터는 건너뛰고,
    // 붙어 있는데 실패한 콜렉터는 경고로 남기고 뺀다 (`hub::gather`)
    let mut results = Vec::new();
    for link in &links {
        if !link.is_connected().await {
            continue;
        }
        let r = object_list_on(link).await;
        results.push((link.clone(), r));
    }
    let mut objects = Vec::new();
    for (link, list) in gather(results)? {
        for mut obj in list {
            let real = obj.obj_hash;
            obj.obj_hash = state.virt(&link, real);
            if obj.obj_hash != real {
                obj.obj_name = link.tagged_name(&obj.obj_name);
            }
            objects.push(obj);
        }
    }

    log::debug!("get_object_list: {}개 오브젝트 수신", objects.len());
    Ok(objects)
}

/// 콜렉터 하나의 실시간 오브젝트 목록 (원래 해시)
async fn object_list_on(link: &CollectorLink) -> Result<Vec<ObjectPack>, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let param = MapPack::new();
    let session = conn.session;
    conn.send_request(CMD_OBJECT_LIST_REAL_TIME, session, &param)
        .map_err(|e| format!("오브젝트 목록 요청 실패: {e}"))?;

    let mut objects = Vec::new();
    loop {
        match conn.read_next_pack().map_err(|e| format!("응답 수신 실패: {e}"))? {
            Some(AnyPack::Object(obj)) => objects.push(obj),
            Some(AnyPack::Map(_)) => {} // 커서 MapPack 무시
            Some(_) => {}
            None => break,
        }
    }
    Ok(objects)
}

/// 그날 콜렉터에 붙었던 오브젝트 (`OBJECT_LIST_LOAD_DATE`) — 붙은 콜렉터 전부를 합친다.
///
/// **과거 조회에서 «그때 있던 Task» 를 풀려고 쓴다.** 서비스로 묶어 고르면 지금 살아 있는
/// Task 만 대상이 되는데, ECS 에서는 어제 돌던 Task 가 오늘 하나도 안 남아 있다. 그 해시를
/// 모르면 과거 XLog 를 물을 수 없다.
#[tauri::command]
pub async fn get_object_list_by_date(
    state: State<'_, AppState>,
    date: String,
) -> Result<Vec<DailyObject>, String> {
    let mut results = Vec::new();
    for link in state.links() {
        if !link.is_connected().await {
            continue;
        }
        let r = request_map_on(&link, CMD_OBJECT_LIST_LOAD_DATE, build_daily_object_param(&date)).await;
        results.push((link, r));
    }
    let mut list = Vec::new();
    for (link, map) in gather(results)? {
        for mut o in map.as_ref().map(parse_daily_objects).unwrap_or_default() {
            let real = o.obj_hash;
            o.obj_hash = state.virt(&link, real);
            if o.obj_hash != real {
                o.obj_name = link.tagged_name(&o.obj_name);
            }
            list.push(o);
        }
    }
    log::debug!("get_object_list_by_date: {date} → {}건", list.len());
    Ok(list)
}

// ─── 오브젝트 단건 명령 (OBJECT_*) ───────────────────────────

/// 오브젝트 명령 1회 왕복. 응답은 MapPack 하나다 (실측).
///
/// 파라미터가 틀리면 에러가 아니라 **NoNEXT(빈 응답)** 가 온다 (F-15).
/// 그래서 "0건"과 "실패"를 호출부가 구분할 수 있게 빈 MapPack 이 아니라
/// None 을 돌려준다.
///
/// `obj_hash` 는 화면용 해시다 — 그 오브젝트의 콜렉터에 원래 해시로 묻는다 (`crate::hub`).
async fn request_object_map(
    state: &AppState,
    cmd: &str,
    obj_hash: i32,
) -> Result<Option<MapPack>, String> {
    let (link, real) = state.route(obj_hash)?;
    request_map_on(&link, cmd, build_object_param(real)).await
}

/// 콜렉터 하나에 묻는다
async fn request_map_on(
    link: &CollectorLink,
    cmd: &str,
    param: MapPack,
) -> Result<Option<MapPack>, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let session = conn.session;
    conn.send_request(cmd, session, &param)
        .map_err(|e| format!("{cmd} 요청 실패: {e}"))?;

    let mut found = None;
    loop {
        match conn.read_next_pack().map_err(|e| format!("{cmd} 응답 수신 실패: {e}"))? {
            Some(AnyPack::Map(m)) => {
                if found.is_none() {
                    found = Some(m);
                }
            }
            Some(_) => {}
            None => break,
        }
    }
    Ok(found)
}

/// 비활성 오브젝트를 콜렉터에서 지운다.
///
/// **전역이다.** 같은 콜렉터에 붙은 다른 사람 화면에서도 사라진다.
/// 그리고 `ObjectWR`(오늘자 오브젝트 DB)까지 지우므로, 지운 뒤에는
/// 오늘 받은 XLog 의 서버 이름이 콜렉터 쪽에서는 안 풀린다 —
/// 화면은 그래서 이름을 따로 들고 있다(`agentNames.ts`).
///
/// **응답이 없을 수 있다.** 지우는 명령이지 조회가 아니라, 팩이 안 와도
/// 실패가 아니다 (F-35 의 «응답 없음» 부류와 같다).
#[tauri::command]
pub async fn remove_inactive_objects(state: State<'_, AppState>) -> Result<(), String> {
    // 붙은 콜렉터 전부에서 정리한다 — 화면의 목록이 콜렉터들을 합친 것이다
    for link in state.links() {
        if link.is_connected().await {
            request_map_on(&link, CMD_OBJECT_REMOVE_INACTIVE, MapPack::new()).await?;
        }
    }
    log::info!("remove_inactive_objects: 비활성 정리 요청");
    Ok(())
}

/// 에이전트 JVM 의 시스템 프로퍼티
#[tauri::command]
pub async fn get_object_env(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<Vec<EnvEntry>, String> {
    let map = request_object_map(&state, CMD_OBJECT_ENV, obj_hash).await?;
    let env = map.as_ref().map(parse_object_env).unwrap_or_default();
    log::debug!("get_object_env: objHash={obj_hash} → {}건", env.len());
    Ok(env)
}

/// 에이전트 JVM 의 스레드 목록
#[tauri::command]
pub async fn get_object_thread_list(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<Vec<ThreadInfo>, String> {
    let map = request_object_map(&state, CMD_OBJECT_THREAD_LIST, obj_hash).await?;
    let threads = map.as_ref().map(parse_thread_list).unwrap_or_default();
    log::debug!("get_object_thread_list: objHash={obj_hash} → {}건", threads.len());
    Ok(threads)
}

/// 에이전트가 열고 있는 소켓 목록
#[tauri::command]
pub async fn get_object_sockets(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<Vec<SocketInfo>, String> {
    let map = request_object_map(&state, CMD_OBJECT_SOCKET, obj_hash).await?;
    let list = map.as_ref().map(parse_socket_list).unwrap_or_default();
    log::debug!("get_object_sockets: objHash={obj_hash} → {}건", list.len());
    Ok(list)
}

/// 에이전트 설정 — 파일 원문 + key/value/default 표.
///
/// 커맨드가 둘로 나뉘어 있어 요청도 두 번이다 (F-1: 연결 1개당 커맨드 1개).
/// **원문이 비어도 표는 채워질 수 있다** — 에이전트가 설정 파일 없이 기본값으로
/// 도는 경우다. 그래서 둘 중 하나만 실패해도 나머지는 보여준다.
#[tauri::command]
pub async fn get_agent_config(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<ConfigView, String> {
    let text = request_object_map(&state, CMD_GET_CONFIGURE_WAS, obj_hash)
        .await?
        .as_ref()
        .map(parse_config_text)
        .unwrap_or_default();
    let mut entries = request_object_map(&state, CMD_LIST_CONFIGURE_WAS, obj_hash)
        .await?
        .as_ref()
        .map(parse_config_entries)
        .unwrap_or_default();

    // 설명과 값 종류. **못 받아도 표는 보여준다** — 오래된 에이전트는 이 커맨드에
    // 답하지 않는다(콜렉터가 되물어 보는 것이라 에이전트 판에 달렸다). 그때는 글자 칸과
    // 빈 설명으로 뜨는데, 그건 지금까지와 같은 화면이다. 설명이 없다고 설정을 못 보면 안 된다.
    let desc = request_object_map(&state, CMD_CONFIGURE_DESC, obj_hash)
        .await
        .ok()
        .flatten()
        .map(|m| parse_config_desc(&m))
        .unwrap_or_default();
    let types = request_object_map(&state, CMD_CONFIGURE_VALUE_TYPE, obj_hash)
        .await
        .ok()
        .flatten()
        .map(|m| parse_config_value_types(&m))
        .unwrap_or_default();
    attach_meta(&mut entries, &desc, &types);

    log::debug!(
        "get_agent_config: objHash={obj_hash} → 원문 {}자, {}개 항목 (설명 {} · 종류 {})",
        text.len(),
        entries.len(),
        desc.len(),
        types.len()
    );
    Ok(ConfigView { text, entries })
}

/// 에이전트 설정 저장.
///
/// **파일을 통째로 덮어쓴다.** 에이전트는 받은 텍스트를 `Configure.saveText()` 로 쓰고
/// `reload()` 한다 — 한 줄만 보내면 나머지 설정이 사라진다 (F-40).
/// 그래서 호출부는 반드시 **원문 전체**를 보내야 한다.
///
/// 빈 텍스트는 거절한다. 실수로 빈 편집기를 저장하면 그 에이전트의 설정이 날아간다.
#[tauri::command]
pub async fn save_agent_config(
    state: State<'_, AppState>,
    obj_hash: i32,
    text: String,
) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("빈 설정은 저장하지 않습니다 — 에이전트 설정이 통째로 지워집니다".into());
    }

    let (link, real) = state.route(obj_hash)?;
    let mut param = build_object_param(real);
    param.put(
        "setConfig",
        crate::scouter::value::ScouterValue::Text(escape_config_text(&text)),
    );

    let map = request_map_on(&link, CMD_SET_CONFIGURE_WAS, param).await?;
    let map = map.ok_or("콜렉터가 저장 결과를 주지 않았습니다")?;
    parse_save_result(&map)?;

    log::debug!("save_agent_config: objHash={obj_hash} → {}자 저장", text.len());
    Ok(())
}

/// 요약 조회 종류. 커맨드 이름을 화면이 직접 넘기면 오타가 조용한 0건이 된다 (F-15).
#[derive(serde::Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum SummaryKind {
    Service,
    Sql,
    ApiCall,
    Ip,
    Ua,
}

impl SummaryKind {
    fn cmd(self) -> &'static str {
        match self {
            Self::Service => CMD_LOAD_SERVICE_SUMMARY,
            Self::Sql => CMD_LOAD_SQL_SUMMARY,
            Self::ApiCall => CMD_LOAD_APICALL_SUMMARY,
            Self::Ip => CMD_LOAD_IP_SUMMARY,
            Self::Ua => CMD_LOAD_UA_SUMMARY,
        }
    }
}

/// 요약을 물을 곳 — `obj_hash` 가 0(타입 전체)이면 붙은 콜렉터 전부에 0 으로, 아니면 그 오브젝트의 콜렉터에
/// 원래 해시로
async fn summary_targets(state: &AppState, obj_hash: i32) -> Result<Vec<(Arc<CollectorLink>, i32)>, String> {
    if obj_hash != 0 {
        return Ok(vec![state.route(obj_hash)?]);
    }
    let mut out = Vec::new();
    for l in state.links() {
        if l.is_connected().await {
            out.push((l, 0));
        }
    }
    if out.is_empty() {
        return Err("연결되지 않음".into());
    }
    Ok(out)
}

/// 구간 요약 — 서비스 / SQL / API / IP / UA.
///
/// `obj_hash` 가 0 이면 타입 전체다. `id` 는 해시이므로 화면에서 사전으로 풀어야 한다.
#[tauri::command]
pub async fn get_summary(
    state: State<'_, AppState>,
    kind: SummaryKind,
    date: String,
    stime: i64,
    etime: i64,
    obj_types: Vec<String>,
    obj_hash: i32,
) -> Result<Vec<SummaryRow>, String> {
    get_summary_core(&state, kind, date, stime, etime, obj_types, obj_hash).await
}

/// `get_summary` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_summary_core(
    state: &AppState,
    kind: SummaryKind,
    date: String,
    stime: i64,
    etime: i64,
    obj_types: Vec<String>,
    obj_hash: i32,
) -> Result<Vec<SummaryRow>, String> {
    // **종류마다 묻고 id 로 더한다** (`merge_summary`). 첫 종류만 물으면
    // 커스텀 종류(`monitoring_group_type`)를 쓰는 곳에서 나머지 시스템이 통째로 빠진다.
    // 콜렉터 여럿이면 콜렉터마다도 묻고 같은 id(글의 해시)로 더한다
    let mut results = Vec::new();
    for (link, hash) in summary_targets(state, obj_hash).await? {
        let mut part = Vec::with_capacity(obj_types.len());
        let mut r = Ok(());
        for obj_type in &obj_types {
            let param = build_summary_param(&date, stime, etime, obj_type, hash);
            match request_map_on(&link, kind.cmd(), param).await {
                Ok(m) => part.push(m.as_ref().map(parse_summary).unwrap_or_default()),
                Err(e) => {
                    r = Err(e);
                    break;
                }
            }
        }
        results.push((link, r.map(|_| part)));
    }
    // 실패한 콜렉터는 빼고 더한다 (`hub::gather`)
    let parts: Vec<Vec<SummaryRow>> = gather(results)?.into_iter().flat_map(|(_, p)| p).collect();
    let rows = merge_summary(parts);
    log::debug!("get_summary: {} × {:?} → {}행", kind.cmd(), obj_types, rows.len());
    Ok(rows)
}

/// 에러 요약. 리스트 구성이 달라 별도 커맨드다.
#[tauri::command]
pub async fn get_error_summary(
    state: State<'_, AppState>,
    date: String,
    stime: i64,
    etime: i64,
    obj_types: Vec<String>,
    obj_hash: i32,
) -> Result<Vec<ErrorSummaryRow>, String> {
    let mut results = Vec::new();
    for (link, hash) in summary_targets(&state, obj_hash).await? {
        let mut part = Vec::with_capacity(obj_types.len());
        let mut r = Ok(());
        for obj_type in &obj_types {
            let param = build_summary_param(&date, stime, etime, obj_type, hash);
            match request_map_on(&link, CMD_LOAD_SERVICE_ERROR_SUMMARY, param).await {
                Ok(m) => part.push(m.as_ref().map(parse_error_summary).unwrap_or_default()),
                Err(e) => {
                    r = Err(e);
                    break;
                }
            }
        }
        results.push((link, r.map(|_| part)));
    }
    let parts: Vec<Vec<ErrorSummaryRow>> = gather(results)?.into_iter().flat_map(|(_, p)| p).collect();
    let rows = merge_error_summary(parts);
    log::debug!("get_error_summary: {:?} → {}행", obj_types, rows.len());
    Ok(rows)
}

/// 인터랙션(토폴로지) — 누가 누구를 부르나.
///
/// **에이전트가 기본으로 수집하지 않는다** (`counter_interaction_enabled`, F-40).
/// 꺼져 있으면 에러가 아니라 **0건**이 온다 — 화면이 그 차이를 말해 줘야 한다.
#[tauri::command]
pub async fn get_interaction(
    state: State<'_, AppState>,
    obj_types: Vec<String>,
) -> Result<Vec<InteractionCounterPack>, String> {
    get_interaction_core(&state, obj_types).await
}

/// `get_interaction` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_interaction_core(
    state: &AppState,
    obj_types: Vec<String>,
) -> Result<Vec<InteractionCounterPack>, String> {
    // 콜렉터마다 묻고 이어 붙인다. 호출 한 줄의 양끝 중 **그 콜렉터가 아는 오브젝트**만 화면용 해시로
    // 바꾼다 — 외부 대상(DB·API) 해시를 오브젝트로 등록하면 안 된다. 콜렉터를 넘는 호출은 이어지지 않는다
    // (콜렉터는 제 에이전트가 보낸 것만 안다)
    let mut results = Vec::new();
    for link in state.links() {
        if !link.is_connected().await {
            continue;
        }
        let r = interaction_on(&link, &obj_types).await;
        results.push((link, r));
    }
    let mut rows = Vec::new();
    for (link, got) in gather(results)? {
        for mut r in got {
            // 보낸 오브젝트의 이름도 서버 목록과 같게 (해시가 겹친 것은 ` @콜렉터`)
            if state.is_tagged(&link, r.from_hash) {
                r.obj_name = link.tagged_name(&r.obj_name);
            }
            r.from_hash = state.virt_known(&link, r.from_hash);
            r.to_hash = state.virt_known(&link, r.to_hash);
            rows.push(r);
        }
    }
    log::debug!("get_interaction: {:?} → {}행", obj_types, rows.len());
    Ok(rows)
}

/// 콜렉터 하나의 인터랙션 (원래 해시)
async fn interaction_on(link: &CollectorLink, obj_types: &[String]) -> Result<Vec<InteractionCounterPack>, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    // 종류마다 묻고 이어 붙인다. 호출 한 줄은 그것을 **보낸 오브젝트**의 것이라
    // 종류가 다르면 겹치지 않는다. `send_request` 가 매번 소켓을 새로 연다 (F-1).
    let mut rows = Vec::new();
    for obj_type in obj_types {
        let mut param = MapPack::new();
        param.put("objType", ScouterValue::Text(obj_type.clone()));
        // 빈 리스트를 보내면 콜렉터가 살아 있는 오브젝트로 채운다 (F-40)
        param.put("objHash", ScouterValue::List(Vec::new()));

        let session = conn.session;
        conn.send_request(CMD_INTR_COUNTER_REAL_TIME_BY_OBJ, session, &param)
            .map_err(|e| format!("인터랙션 요청 실패: {e}"))?;

        loop {
            match conn.read_next_pack().map_err(|e| format!("인터랙션 수신 실패: {e}"))? {
                Some(AnyPack::Interaction(i)) => rows.push(i),
                Some(_) => {}
                None => break,
            }
        }
    }
    Ok(rows)
}

/// 오브젝트 종류 → Family 표.
///
/// 커스텀 종류(`monitoring_group_type=ORDER-JVM`)를 WAS·호스트로 가르려면 필요하다.
/// 콜렉터는 처음 보는 종류를 에이전트가 감지한 종류의 Family 로 등록해 두므로
/// (`crate::scouter::family` 머리말), 그 정의를 그대로 받는다.
#[tauri::command]
pub async fn get_object_type_families(
    state: State<'_, AppState>,
) -> Result<Vec<crate::scouter::family::ObjectTypeFamily>, String> {
    families_all(&state).await
}

/// `get_object_type_families` 의 몸통
pub async fn families_all(state: &AppState) -> Result<Vec<crate::scouter::family::ObjectTypeFamily>, String> {
    // 콜렉터마다 사이트 정의가 다를 수 있다 — 합집합으로, 같은 종류가 서로 다르면 **주 콜렉터**(앞) 것을 쓴다
    let mut results = Vec::new();
    for link in state.links() {
        if !link.is_connected().await {
            continue;
        }
        let r = request_map_on(&link, CMD_GET_XML_COUNTER, MapPack::new()).await;
        results.push((link, r));
    }
    let mut rows: Vec<crate::scouter::family::ObjectTypeFamily> = Vec::new();
    for (link, m) in gather(results)? {
        let got = m.as_ref().map(crate::scouter::family::parse_counter_xml_families).unwrap_or_default();
        for f in got {
            match rows.iter().find(|r| r.name == f.name) {
                Some(r) if r.family != f.family => {
                    log::warn!("오브젝트 종류 {} 의 Family 가 콜렉터마다 다르다: {} / {}({}) — 앞의 것을 쓴다", f.name, r.family, f.family, link.name)
                }
                Some(_) => {}
                None => rows.push(f),
            }
        }
    }
    log::debug!("get_object_type_families: 종류 {}개", rows.len());
    Ok(rows)
}

/// 설정을 읽고 쓸 콜렉터 — 이름을 주면 그 콜렉터, 안 주면 주 콜렉터.
///
/// **콜렉터 설정은 합칠 수 없다** — 콜렉터마다 파일이 하나씩이다. 여럿을 함께 볼 때는 화면이 어느 콜렉터인지
/// 고르게 하고, 읽은 콜렉터와 같은 이름으로 저장한다. 그 사이에 접속이 바뀌어 이름이 없으면 엉뚱한 콜렉터에
/// 쓰지 않고 거절한다
async fn config_link(state: &AppState, collector: Option<&str>) -> Result<Arc<CollectorLink>, String> {
    let link = match collector {
        Some(name) => state.link_named(name).ok_or_else(|| format!("콜렉터 «{name}» 에 붙어 있지 않습니다"))?,
        None => state.primary()?,
    };
    if !link.is_connected().await {
        return Err(format!("콜렉터 «{}» 에 연결되어 있지 않습니다", link.name));
    }
    Ok(link)
}

/// 콜렉터 설정. `collector` 로 어느 콜렉터인지 고른다(없으면 주 콜렉터).
#[tauri::command]
pub async fn get_server_config(state: State<'_, AppState>, collector: Option<String>) -> Result<ConfigView, String> {
    server_config_of(&state, collector.as_deref()).await
}

/// `get_server_config` 의 몸통
pub async fn server_config_of(state: &AppState, collector: Option<&str>) -> Result<ConfigView, String> {
    let link = config_link(state, collector).await?;
    let text = request_map_on(&link, CMD_GET_CONFIGURE_SERVER, MapPack::new())
        .await?
        .as_ref()
        .map(parse_config_text)
        .unwrap_or_default();
    let mut entries = request_map_on(&link, CMD_LIST_CONFIGURE_SERVER, MapPack::new())
        .await?
        .as_ref()
        .map(parse_config_entries)
        .unwrap_or_default();

    // 설명과 값 종류 — **`objHash` 를 안 넣는다.** 콜렉터는 `objHash` 가 0 이면 자기 설정의 것을,
    // 아니면 그 에이전트에 되물어 준다(바이트코드 `getConfigureDesc`). ASIS 도 빈 MapPack 을 보낸다.
    // 못 받아도 표는 보여준다 — 에이전트 쪽과 같은 이유다.
    let desc = request_map_on(&link, CMD_CONFIGURE_DESC, MapPack::new())
        .await
        .ok()
        .flatten()
        .map(|m| parse_config_desc(&m))
        .unwrap_or_default();
    let types = request_map_on(&link, CMD_CONFIGURE_VALUE_TYPE, MapPack::new())
        .await
        .ok()
        .flatten()
        .map(|m| parse_config_value_types(&m))
        .unwrap_or_default();
    attach_meta(&mut entries, &desc, &types);

    log::debug!(
        "get_server_config({}): 원문 {}자, {}개 항목 (설명 {} · 종류 {})",
        link.name,
        text.len(),
        entries.len(),
        desc.len(),
        types.len()
    );
    Ok(ConfigView { text, entries })
}

/// 콜렉터 설정 저장.
///
/// 에이전트 저장(`save_agent_config`)과 같은 모양이다 — `setConfig` 에 **원문 전체**를 싣고,
/// 콜렉터는 `Configure.saveText()` 로 파일을 통째로 쓴 뒤 `reload(true)` 하고 `result` 로
/// 성공 여부를 준다 (바이트코드 `setConfigureServer`, ASIS `ConfigureView.saveConfigurations`).
///
/// 빈 텍스트는 거절한다 — 콜렉터 설정이 통째로 지워진다.
#[tauri::command]
pub async fn save_server_config(state: State<'_, AppState>, text: String, collector: Option<String>) -> Result<(), String> {
    if text.trim().is_empty() {
        return Err("빈 설정은 저장하지 않습니다 — 콜렉터 설정이 통째로 지워집니다".into());
    }

    let mut param = MapPack::new();
    param.put(
        "setConfig",
        crate::scouter::value::ScouterValue::Text(escape_config_text(&text)),
    );

    let link = config_link(&state, collector.as_deref()).await?;
    let map = request_map_on(&link, CMD_SET_CONFIGURE_SERVER, param).await?;
    let map = map.ok_or("콜렉터가 저장 결과를 주지 않았습니다")?;
    parse_save_result(&map)?;

    log::info!("save_server_config({}): {}자 저장", link.name, text.len());
    Ok(())
}

/// 페이지 자리 — 콜렉터 하나면 예전 그대로(`PastCursor`), 고른 서버가 콜렉터 여럿에 걸치면
/// **콜렉터마다의 자리(`parts`)** 를 함께 싣는다. 화면은 받은 것을 그대로 되돌려 주기만 한다.
///
/// 여럿일 때 겉의 `has_more` 는 «아직 안 끝난 콜렉터가 있다», `last_xlog_time` 은 콜렉터들 자리의 **합**이다 —
/// 화면은 이 값이 그대로면 «커서가 안 밀렸다» 로 보고 멈추는데(`pastXLog.ts`), 콜렉터 하나라도 밀리면 합이 바뀐다.
/// 콜렉터 하나가 제자리에 서면 그 콜렉터는 여기서 끝난 것으로 친다(`past_page` 의 `done`).
#[derive(Debug, Clone, Default, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct HubCursor {
    #[serde(flatten)]
    pub base: PastCursor,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<PartCursor>,
}

/// 콜렉터 하나의 페이지 자리
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct PartCursor {
    /// `CollectorLink::idx`
    pub link: usize,
    pub cursor: PastCursor,
    /// 이 콜렉터는 끝까지 받았다 (또는 못 붙어 건너뛴다)
    pub done: bool,
}

/// 콜렉터들의 자리를 겉 자리 하나로 묶는다
fn combine_parts(mut parts: Vec<PartCursor>) -> HubCursor {
    parts.sort_by_key(|p| p.link);
    let has_more = parts.iter().any(|p| !p.done);
    let last_xlog_time = parts.iter().fold(0i64, |a, p| a.wrapping_add(p.cursor.last_xlog_time));
    HubCursor { base: PastCursor { has_more, last_txid: 0, last_xlog_time }, parts }
}

/// 콜렉터마다 한 페이지씩 받는다 — 고른 서버(화면용 해시)를 콜렉터별로 갈라, 아직 안 끝난 콜렉터에 **동시에** 묻는다.
///
/// 고른 서버가 콜렉터 하나에만 있고 앞 자리에 `parts` 가 없으면 예전과 똑같이 그 콜렉터에만 묻고
/// 콜렉터의 자리를 그대로 돌려준다. 못 붙은 콜렉터는 건너뛴다(헤더가 빨갛게 보인다). 붙어 있는 콜렉터가
/// 실패하면 실패다 — 조용히 빼면 «그 구간에 그것뿐» 이 된다.
///
/// 돌려주는 것: 콜렉터마다 받은 것, 다음 자리, 다 끝났나
async fn hub_page<T, F, Fut>(
    state: &AppState,
    obj_hashes: &[i32],
    cursor: Option<HubCursor>,
    page: F,
) -> Result<(Vec<(Arc<CollectorLink>, T)>, HubCursor, bool), String>
where
    T: Send + 'static,
    F: Fn(Arc<CollectorLink>, Vec<i32>, PastCursor) -> Fut,
    Fut: std::future::Future<Output = Result<(T, PastCursor, bool), String>> + Send + 'static,
{
    let parts = state.split_hashes(obj_hashes);
    let prev = cursor.unwrap_or_default();

    if prev.parts.is_empty() && parts.len() <= 1 {
        // 받을 것이 없다 — 빈 목록을 그대로 보내면 콜렉터가 무엇을 줄지 모른다
        let Some((link, reals)) = parts.into_iter().next() else {
            return Ok((Vec::new(), HubCursor { base: PastCursor { has_more: false, ..prev.base }, parts: Vec::new() }, true));
        };
        if !link.is_connected().await {
            return Err("연결되지 않음".to_string());
        }
        let (v, next, done) = page(link.clone(), reals, prev.base).await?;
        return Ok((vec![(link, v)], HubCursor { base: next, parts: Vec::new() }, done));
    }

    let mut next_parts: Vec<PartCursor> = Vec::new();
    let mut tasks = Vec::new();
    for (link, reals) in parts {
        let before = prev.parts.iter().find(|p| p.link == link.idx).cloned();
        if let Some(b) = before.as_ref().filter(|b| b.done) {
            next_parts.push(b.clone());
            continue;
        }
        let cur = before.map(|b| b.cursor).unwrap_or_default();
        if !link.is_connected().await {
            next_parts.push(PartCursor { link: link.idx, cursor: cur, done: true });
            continue;
        }
        tasks.push((link.clone(), tokio::spawn(page(link, reals, cur))));
    }
    let mut out = Vec::with_capacity(tasks.len());
    for (link, task) in tasks {
        let (v, next, done) = task
            .await
            .map_err(|e| format!("조회 작업 실패 ({}): {e}", link.name))?
            .map_err(|e| format!("{e} ({})", link.name))?;
        next_parts.push(PartCursor { link: link.idx, cursor: next, done });
        out.push((link, v));
    }
    let c = combine_parts(next_parts);
    let done = !c.base.has_more;
    Ok((out, c, done))
}

/// 과거 XLog 한 페이지 조회 결과
#[derive(serde::Serialize)]
pub struct PastXLogPage {
    pub xlogs: Vec<XLogPack>,
    pub cursor: HubCursor,
}

/// 과거 XLog 시간 범위 조회 (한 페이지).
///
/// 지금까지 앱은 "현재"만 봤다. 이게 LoadTimeXLog / ZoomTime /
/// 과거 카운터 차트의 **공통 선행 조건**이다.
///
/// 호출부가 `cursor.has_more` 를 보고 이어서 부른다. 페이지 경계에서
/// 같은 시각의 트랜잭션이 다시 오므로 **txid 로 걸러야 한다** (F-28).
///
/// 고른 서버가 콜렉터 여럿에 걸치면 콜렉터마다 한 페이지씩 받아 합친다 (`hub_page`).
#[tauri::command]
pub async fn load_past_xlog(
    state: State<'_, AppState>,
    obj_hashes: Vec<i32>,
    date: String,
    stime: i64,
    etime: i64,
    page_count: i32,
    cursor: Option<HubCursor>,
) -> Result<PastXLogPage, String> {
    past_page_all(&state, obj_hashes, date, stime, etime, page_count, cursor).await
}

/// `load_past_xlog` 의 몸통
pub async fn past_page_all(
    state: &AppState,
    obj_hashes: Vec<i32>,
    date: String,
    stime: i64,
    etime: i64,
    page_count: i32,
    cursor: Option<HubCursor>,
) -> Result<PastXLogPage, String> {
    let (got, next, _) = hub_page(state, &obj_hashes, cursor, |link, hashes, cur| {
        let date = date.clone();
        past_page_on(link, hashes, date, stime, etime, page_count, cur)
    })
    .await?;
    let mut xlogs = Vec::new();
    let mut cached = 0;
    for (link, (mut rows, from_cache)) in got {
        state.virtualize_xlogs(&link, &mut rows);
        cached += from_cache as usize;
        xlogs.extend(rows);
    }

    log::debug!(
        "load_past_xlog: {}건, hasMore={}, nextTime={}{}",
        xlogs.len(),
        next.base.has_more,
        next.base.last_xlog_time,
        if cached > 0 { " (캐시)" } else { "" }
    );
    Ok(PastXLogPage { xlogs, cursor: next })
}

/// 콜렉터 하나에서 과거 XLog 한 페이지 (원래 해시). (받은 것, 캐시에서 왔나), 다음 자리, 끝났나
async fn past_page_on(
    link: Arc<CollectorLink>,
    hashes: Vec<i32>,
    date: String,
    stime: i64,
    etime: i64,
    page_count: i32,
    cur: PastCursor,
) -> Result<((Vec<XLogPack>, bool), PastCursor, bool), String> {
    let cache = link.cache_handle().await;
    let seal = link.seal_before().await;
    // **조회용 연결을 빌려 쓴다.** 화면이 구간을 조각으로 나눠 **동시에** 묻는다(`pastXLog.ts`) —
    // 공용 연결 하나를 잠그면 조각이 줄을 서고, 그동안 상세·사전 조회까지 멈춘다
    let conn = link.acquire_query_conn().await?;
    // 한 번 끝까지 받은 구간은 로컬 캐시에서 준다 (`cache::xlog`).
    let (conn, page) = tokio::task::spawn_blocking(move || {
        let mut conn = conn;
        let r = past_page(&mut conn, cache.as_deref(), &hashes, &date, stime, etime, page_count, &cur, seal);
        (conn, r)
    })
    .await
    .map_err(|e| format!("조회 작업 실패: {e}"))?;
    // 응답을 끝까지 못 읽은 연결은 돌려주지 않는다 — 다음 조회가 남은 조각을 읽는다
    let page = page?;
    link.release_query_conn(conn).await;
    Ok(((page.rows, page.from_cache), page.next, page.done))
}

/// 분포를 셀 때 한 번에 받아 오는 페이지 크기 — 설정 `perf.page_rows` (기본 20,000, 근거는 `PerfPrefs`).
///
/// 화면이 쓰는 500(`pastXLog.PAGE_COUNT`)보다 크게 잡는다. 저쪽은 페이지마다 점을
/// 그려 줘야 해서 첫 응답이 빠른 편이 낫지만, 여기서는 **다 세기 전에는 보여줄 것이
/// 없다** — 왕복 수를 줄이는 편이 낫다.
fn distribution_page_count() -> i32 {
    crate::tuning::perf().page_rows as i32
}

/// 분포를 세는 데 쓰는 트랜잭션 수의 상한.
///
/// 실측으로 10분이 13,000건이니 1시간이 8만 건 남짓이다. 6시간·서버 100대면
/// 그 수십 배가 되는데, **분포를 그리는 데 그만큼이 필요하지는 않다.**
/// 상한에 닿으면 `truncated` 로 말한다 — 조용히 적게 세면 «이 구간에 이만큼뿐» 이 된다.
const DISTRIBUTION_MAX_ROWS: i64 = 200_000;

/// 커서가 전진하지 않을 때를 대비한 빗장. `pastXLog.MAX_PAGES` 와 같은 이유다.
const DISTRIBUTION_MAX_PAGES: u32 = 200;

/// 구간의 응답시간 분포.
///
/// **콜렉터에는 분포를 주는 커맨드가 없다** — 트랜잭션을 직접 세는 수밖에 없다.
/// 1시간이 실측 8만 건이라 그대로 웹뷰로 넘기면 CLAUDE.md 3.3 이 말하는 페이로드가
/// 되므로, 여기서 페이지를 넘겨 가며 세고 **버킷과 숫자 몇 개만** 돌려준다
/// (`scouter::distribution` 머리말).
///
/// 무거운 조회라 화면이 **사용자가 열었을 때만** 부른다.
#[tauri::command]
pub async fn get_xlog_distribution(
    state: State<'_, AppState>,
    obj_hashes: Vec<i32>,
    stime: i64,
    etime: i64,
    tz_offset_ms: i64,
) -> Result<ElapsedDistribution, String> {
    distribution_all(&state, obj_hashes, stime, etime, tz_offset_ms).await
}

/// `get_xlog_distribution` 의 몸통
pub async fn distribution_all(
    state: &AppState,
    obj_hashes: Vec<i32>,
    stime: i64,
    etime: i64,
    tz_offset_ms: i64,
) -> Result<ElapsedDistribution, String> {
    // **고른 서버가 걸친 콜렉터를 동시에 센다** — 콜렉터마다 제 누적기에 세고 끝나면 더한다(`Accumulator::merge`).
    // 상한(`DISTRIBUTION_MAX_ROWS`)은 콜렉터를 합친 수다 — 함께 쥔 셈으로 본다. 못 붙은 콜렉터는 건너뛰고
    // (헤더가 빨갛게 보인다), 붙어 있는 콜렉터가 실패하면 실패다 — 한 번 누르는 조회라 빠진 분포를 믿으면 안 된다
    let counted = Arc::new(std::sync::atomic::AtomicI64::new(0));
    let mut tasks = Vec::new();
    for (link, obj_hashes) in state.split_hashes(&obj_hashes) {
        if !link.is_connected().await {
            continue;
        }
        let cache = link.cache_handle().await;
        let seal = link.seal_before().await;
        let conn = link.acquire_query_conn().await?;
        let counted = counted.clone();
        let task = tokio::task::spawn_blocking(move || {
            let mut conn = conn;
            let r = count_distribution(&mut conn, cache.as_deref(), &obj_hashes, stime, etime, tz_offset_ms, seal, &counted);
            (conn, r)
        });
        tasks.push((link, task));
    }
    let multi = tasks.len() > 1;
    let mut acc = Accumulator::new();
    let mut truncated = false;
    for (link, task) in tasks {
        let (conn, r) = task.await.map_err(|e| format!("분포 작업 실패: {e}"))?;
        let (part, cut) = r.map_err(|e| if multi { format!("{e} ({})", link.name) } else { e })?;
        // 응답을 끝까지 못 읽은 연결은 돌려주지 않는다 — 여기 온 것은 성공한 것이다
        link.release_query_conn(conn).await;
        acc.merge(&part);
        truncated |= cut;
    }

    let out = acc.finish(truncated);
    log::debug!(
        "get_xlog_distribution: {}~{} → {}건 (p90={}ms, truncated={})",
        stime,
        etime,
        out.total,
        out.p90_ms,
        out.truncated
    );
    Ok(out)
}

/// 콜렉터 하나에서 분포를 센다 (날마다 페이지를 넘겨 가며). `counted` 는 콜렉터들이 함께 쥔 셈 —
/// 합쳐서 상한에 닿으면 멈추고 «잘렸다» 를 돌려준다
#[allow(clippy::too_many_arguments)]
fn count_distribution(
    conn: &mut ScouterConnection,
    cache: Option<&crate::cache::CacheDb>,
    obj_hashes: &[i32],
    stime: i64,
    etime: i64,
    tz_offset_ms: i64,
    seal: i64,
    counted: &std::sync::atomic::AtomicI64,
) -> Result<(Accumulator, bool), String> {
    let mut acc = Accumulator::new();
    // 페이지 경계에서 같은 시각의 트랜잭션이 다시 온다 (F-28).
    // **거르지 않으면 그 건들이 분포에서 두 번 세어진다.**
    let mut seen: HashSet<i64> = HashSet::new();
    for (day_start, day_end) in split_by_day(stime, etime, tz_offset_ms) {
        let date = date_key(day_start, tz_offset_ms);
        let mut cursor = PastCursor::default();

        for _ in 0..DISTRIBUTION_MAX_PAGES {
            // 한 번 끝까지 받은 구간은 로컬 캐시에서 준다 (`cache::xlog`)
            let page = past_page(conn, cache, obj_hashes, &date, day_start, day_end, distribution_page_count(), &cursor, seal)
                .map_err(|e| format!("분포 조회: {e}"))?;
            let mut added = 0;
            for x in &page.rows {
                if seen.insert(x.txid) {
                    acc.add(x.elapsed, x.error != 0);
                    added += 1;
                }
            }
            if counted.fetch_add(added, Ordering::Relaxed) + added >= DISTRIBUTION_MAX_ROWS {
                return Ok((acc, true));
            }
            if page.done {
                break;
            }
            cursor = page.next;
        }
    }
    Ok((acc, false))
}

/// 넓은 구간 찾기의 한 페이지.
#[derive(serde::Serialize)]
pub struct WidePage {
    /// 조건에 걸린 것만
    pub xlogs: Vec<XLogPack>,
    /// 다음 페이지 자리. `done` 이면 쓸 일이 없다
    pub cursor: HubCursor,
    /// 이 조각을 끝까지 받았다
    pub done: bool,
    /// 이 페이지에서 콜렉터가 준 건수 (거르기 전)
    pub scanned: usize,
}

/// 넓은 구간 찾기 한 페이지에서 받는 건수 — 설정 `perf.page_rows`. MCP 목록 조회·분포와 같은 값이다 —
/// 거르기 전 건수라 화면으로 가는 양은 조건에 걸린 것뿐이다
fn wide_page_count() -> i32 {
    crate::tuning::perf().page_rows as i32
}

/// 넓은 구간에서 조건으로 XLog 찾기 — **한 조각의 한 페이지.**
///
/// 콜렉터에 구간(과거 조회)을 묻고 조건은 **여기서 대소문자 없이** 맞춘다(`WideMatcher`).
/// 콜렉터 검색(SEARCH_XLOG_LIST)은 대소문자를 가려 `order` 로 `/Order/…` 를 못 찾았다
/// (`scouter::search` 머리말). 화면(`wideSearchAll.ts`)이 구간을 날짜·5분 조각으로 나눠
/// 조각마다 `done` 이 될 때까지 부르고, 조각 넷을 한꺼번에 돌린다.
///
/// `obj_hashes` 는 그날 붙었던 오브젝트들이다 — 비어 있으면 찾을 데가 없다.
/// 콜렉터 여럿에 걸치면 콜렉터마다 한 페이지씩 받아 합친다 (`hub_page`).
#[tauri::command]
pub async fn search_xlog_page(
    state: State<'_, AppState>,
    filter: SearchXLogFilter,
    date: String,
    obj_hashes: Vec<i32>,
    cursor: Option<HubCursor>,
) -> Result<WidePage, String> {
    wide_page_all(&state, filter, date, obj_hashes, cursor).await
}

/// `search_xlog_page` 의 몸통
pub async fn wide_page_all(
    state: &AppState,
    filter: SearchXLogFilter,
    date: String,
    obj_hashes: Vec<i32>,
    cursor: Option<HubCursor>,
) -> Result<WidePage, String> {
    if obj_hashes.is_empty() {
        return Ok(WidePage { xlogs: Vec::new(), cursor: cursor.unwrap_or_default(), done: true, scanned: 0 });
    }
    let filter = Arc::new(filter);
    let (got, next, done) = hub_page(state, &obj_hashes, cursor, |link, hashes, cur| {
        wide_page_on(link, filter.clone(), date.clone(), hashes, cur)
    })
    .await?;
    let mut hits = Vec::new();
    let mut scanned = 0;
    for (link, (mut rows, n)) in got {
        state.virtualize_xlogs(&link, &mut rows);
        scanned += n;
        hits.extend(rows);
    }

    log::debug!("search_xlog_page: {date} {}~{} → {scanned}건 중 {}건, done={done}", filter.stime, filter.etime, hits.len());
    Ok(WidePage { xlogs: hits, cursor: next, done, scanned })
}

/// 콜렉터 하나에서 찾기 한 페이지 (원래 해시). (걸린 것, 거르기 전 건수), 다음 자리, 끝났나
async fn wide_page_on(
    link: Arc<CollectorLink>,
    filter: Arc<SearchXLogFilter>,
    date: String,
    hashes: Vec<i32>,
    cur: PastCursor,
) -> Result<((Vec<XLogPack>, usize), PastCursor, bool), String> {
    // **조회용 연결을 빌려 쓴다.** 화면이 조각 넷을 한꺼번에 묻는다 — 공용 연결 하나를 잠그면
    // 조각이 줄을 서고, 그동안 상세·사전 조회까지 멈춘다.
    let cache = link.cache_handle().await;
    let seal = link.seal_before().await;
    let mut conn = link.acquire_query_conn().await?;
    // 한 번 끝까지 받은 구간은 로컬 캐시에서 준다 (`cache::xlog`).
    // 응답을 끝까지 못 읽은 연결은 돌려주지 않는다 — 다음 조회가 남은 조각을 읽는다
    let page = past_page(&mut conn, cache.as_deref(), &hashes, &date, filter.stime, filter.etime, wide_page_count(), &cur, seal)
        .map_err(|e| format!("트랜잭션 찾기: {e}"))?;
    let (rows, next, done) = (page.rows, page.next, page.done);
    let scanned = rows.len();

    let m = WideMatcher::new(&filter);
    let mut hits: Vec<XLogPack> = rows.into_iter().filter(|x| m.passes_cheap(x)).collect();
    let wants: Vec<(&'static str, i32)> = hits.iter().flat_map(|x| m.name_hashes(x)).collect();
    if !wants.is_empty() {
        let mut cache = link.text_cache.lock().await;
        let mut by_kind: HashMap<&str, Vec<i32>> = HashMap::new();
        for (k, h) in &wants {
            by_kind.entry(k).or_default().push(*h);
        }
        for (kind, mut hashes) in by_kind {
            hashes.sort_unstable();
            hashes.dedup();
            let missing = cache.missing(kind, &hashes);
            if !missing.is_empty() {
                if let Err(e) = fetch_texts(&mut conn, &mut cache, kind, &missing) {
                    // 사전을 못 받은 연결은 버린다. 못 푼 이름은 «안 걸림» 이다
                    return Err(format!("이름 조회 실패: {e}"));
                }
            }
        }
        let name = |k: &str, h: i32| cache.get(k, h).map(str::to_string);
        hits.retain(|x| m.passes_names(x, &name));
    }
    link.release_query_conn(conn).await;
    Ok(((hits, scanned), next, done))
}

/// 힙 히스토그램 — 클래스별 인스턴스 수와 점유 바이트.
///
/// 앱 컨테이너가 JDK 여야 한다 (JRE 는 `jdk.attach` 가 없어 빈 목록이 온다, F-25).
#[tauri::command]
pub async fn get_object_heap_histogram(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<Vec<HeapHistoRow>, String> {
    let map = request_object_map(&state, CMD_OBJECT_HEAPHISTO, obj_hash).await?;
    let rows = map.as_ref().map(parse_heap_histogram).unwrap_or_default();
    log::debug!("get_object_heap_histogram: objHash={obj_hash} → {}행", rows.len());
    Ok(rows)
}

/// 덤프를 **만든다**. 에이전트에 파일이 생기고 그 이름을 돌려준다.
///
/// 네 종류가 같은 응답 모양(`name` 하나)을 쓴다 (F-35).
/// 부수효과가 있는 명령이다 — 호출부가 사용자에게 확인을 받아야 한다.
#[tauri::command]
pub async fn trigger_dump(
    state: State<'_, AppState>,
    obj_hash: i32,
    kind: String,
) -> Result<String, String> {
    let cmd = match kind.as_str() {
        "threaddump" => CMD_TRIGGER_THREAD_DUMP,
        "activeservice" => CMD_TRIGGER_ACTIVE_SERVICE_LIST,
        "threadlist" => CMD_TRIGGER_THREAD_LIST,
        "heaphisto" => CMD_TRIGGER_HEAPHISTO,
        other => return Err(format!("알 수 없는 덤프 종류: {other}")),
    };

    let map = request_object_map(&state, cmd, obj_hash).await?;
    let name = map
        .as_ref()
        .and_then(|m| m.get_text("name"))
        .unwrap_or_default()
        .to_string();
    if name.is_empty() {
        // 간헐적으로 빈 응답이 온다 (F-35). 다시 누르면 되는 경우가 대부분이다.
        return Err("덤프 파일이 만들어지지 않았습니다. 잠시 후 다시 시도해 주세요".into());
    }
    log::debug!("trigger_dump({kind}): objHash={obj_hash} → {name}");
    Ok(name)
}

/// 응답을 기대하지 않는 명령. **보냈다는 것 말고는 확인할 방법이 없다.**
///
/// `OBJECT_SYSTEM_GC` / `OBJECT_RESET_CACHE` 는 성공/실패를 돌려주지 않는다 (F-35).
/// 그래도 스트림은 끝까지 비워야 다음 요청이 어긋나지 않는다.
async fn send_object_command(
    link: &CollectorLink,
    cmd: &str,
    param: &MapPack,
) -> Result<(), String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let session = conn.session;
    conn.send_request(cmd, session, param)
        .map_err(|e| format!("{cmd} 요청 실패: {e}"))?;

    while conn
        .read_next_pack()
        .map_err(|e| format!("{cmd} 응답 수신 실패: {e}"))?
        .is_some()
    {}
    Ok(())
}

/// 실행 중인 트랜잭션 한 건의 상세 — 스택 트레이스가 여기 있다.
///
/// **순간 상태다.** 목록에서 본 트랜잭션이 여는 사이에 끝나면 빈 응답이 온다.
/// 그건 오류가 아니라 "이미 끝났다"이므로 그대로 알려 준다 (F-46).
#[tauri::command]
pub async fn get_thread_detail(
    state: State<'_, AppState>,
    obj_hash: i32,
    thread_id: i64,
    // i64 를 JS 숫자로 넘기면 정밀도가 깨진다. XLog 쪽과 같이 문자열로 받는다.
    txid: String,
) -> Result<Option<ThreadDetail>, String> {
    let txid_i64: i64 = txid.parse().map_err(|_| format!("잘못된 txid: {txid}"))?;
    let (link, real) = state.route(obj_hash)?;
    let map = request_map_on(
        &link,
        CMD_OBJECT_THREAD_DETAIL,
        build_thread_detail_param(real, thread_id, txid_i64),
    )
    .await?;

    // 스레드 이름조차 없으면 빈 껍데기다 — 그걸 상세라고 내놓으면 화면이 0으로 찬다.
    Ok(map
        .as_ref()
        .map(parse_thread_detail)
        .filter(|d| !d.thread_name.is_empty() || !d.stack_trace.is_empty()))
}

/// 모인 스택의 **시각 목록**.
///
/// 응답이 Pack 이 아니라 raw long 나열이라 `read_long_stream` 으로 읽는다 (F-45).
/// 오름차순으로 돌려준다 — 콜렉터가 순서를 보장하지 않고, ASIS 도 받아서 정렬한다.
#[tauri::command]
pub async fn get_stack_index(
    state: State<'_, AppState>,
    obj_name: String,
    from: i64,
    to: i64,
) -> Result<Vec<i64>, String> {
    // 해시가 겹친 오브젝트는 이름 뒤에 ` @콜렉터` 가 붙어 온다 — 떼고 그 콜렉터에 묻는다
    let (link, obj_name) = state.route_name(&obj_name)?;
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let session = conn.session;
    conn.send_request(
        CMD_GET_STACK_INDEX,
        session,
        &build_stack_range_param(&obj_name, from, to),
    )
    .map_err(|e| format!("GET_STACK_INDEX 요청 실패: {e}"))?;

    let mut times = conn
        .read_long_stream()
        .map_err(|e| format!("GET_STACK_INDEX 수신 실패: {e}"))?;
    times.sort_unstable();
    log::debug!("get_stack_index: {} 건", times.len());
    Ok(times)
}

/// 스택 **한 장**의 원문.
///
/// **구간 전체를 한 번에 받지 않는다.** 실측에서 하루치가 124장 6.4MB 였다 —
/// 그대로 IPC 에 실으면 웹뷰가 멎는다(CLAUDE.md 3.3). ASIS `FetchSingleStackJob` 도
/// `from=time, to=time+1` 로 한 장씩 받는다.
#[tauri::command]
pub async fn get_stack_dump(
    state: State<'_, AppState>,
    obj_name: String,
    time: i64,
) -> Result<String, String> {
    let (link, obj_name) = state.route_name(&obj_name)?;
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let session = conn.session;
    conn.send_request(
        CMD_GET_STACK_ANALYZER,
        session,
        &build_stack_range_param(&obj_name, time, time + 1),
    )
    .map_err(|e| format!("GET_STACK_ANALYZER 요청 실패: {e}"))?;

    let mut out = String::new();
    while let Some(pack) = conn
        .read_next_pack()
        .map_err(|e| format!("GET_STACK_ANALYZER 수신 실패: {e}"))?
    {
        if let AnyPack::Stack(sp) = pack {
            out.push_str(&sp.stack);
        }
    }
    Ok(out)
}

/// 에이전트 JVM 에 Full GC 를 시킨다.
///
/// **운영에서는 응답이 잠깐 멈춘다.** 호출부가 확인을 받아야 한다.
/// 콜렉터가 성공 여부를 주지 않으므로(F-35) 화면은 "요청했다"까지만 말할 수 있다.
#[tauri::command]
pub async fn object_system_gc(state: State<'_, AppState>, obj_hash: i32) -> Result<(), String> {
    log::info!("object_system_gc: objHash={obj_hash}");
    let (link, real) = state.route(obj_hash)?;
    send_object_command(&link, CMD_OBJECT_SYSTEM_GC, &build_object_param(real)).await
}

/// 에이전트의 텍스트 캐시를 비운다.
///
/// 해시→이름 사전이 어긋났을 때 쓴다. 다음 전송부터 이름이 다시 올라온다.
#[tauri::command]
pub async fn object_reset_cache(state: State<'_, AppState>, obj_hash: i32) -> Result<(), String> {
    log::info!("object_reset_cache: objHash={obj_hash}");
    let (link, real) = state.route(obj_hash)?;
    send_object_command(&link, CMD_OBJECT_RESET_CACHE, &build_object_param(real)).await
}

/// 스택 샘플링 켜기/끄기.
///
/// 같은 명령으로 둘 다 한다 — `time` 이 있으면 켜기, 없으면 끄기 (F-35).
#[tauri::command]
pub async fn object_stack_sampling(
    state: State<'_, AppState>,
    obj_hash: i32,
    duration_ms: Option<i64>,
) -> Result<(), String> {
    log::info!("object_stack_sampling: objHash={obj_hash} duration={duration_ms:?}");
    let (link, real) = state.route(obj_hash)?;
    send_object_command(&link, CMD_PSTACK_ON, &build_pstack_param(real, duration_ms)).await
}

/// 힙 덤프를 만든다.
///
/// **`fName`·`time` 을 빠뜨리면 조용히 빈 응답이 온다** (F-35).
/// 힙 크기만 한 파일이 에이전트 디스크에 생긴다 — 확인을 받아야 한다.
#[tauri::command]
pub async fn object_heap_dump(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<String, String> {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let (link, real) = state.route(obj_hash)?;
    let param = build_heap_dump_param(real, &real.to_string(), now);

    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;
    let session = conn.session;
    conn.send_request(CMD_OBJECT_CALL_HEAP_DUMP, session, &param)
        .map_err(|e| format!("힙 덤프 요청 실패: {e}"))?;

    let mut result: Option<MapPack> = None;
    while let Some(pack) = conn
        .read_next_pack()
        .map_err(|e| format!("힙 덤프 응답 수신 실패: {e}"))?
    {
        if let AnyPack::Map(m) = pack {
            result = Some(m);
        }
    }

    let map = result.ok_or("힙 덤프 응답이 없습니다 — fName/time 파라미터를 확인할 것")?;
    let msg = map.get_text("msg").unwrap_or("").to_string();
    let ok = matches!(map.entries.get("success"), Some(ScouterValue::Boolean(true)));
    if !ok {
        return Err(if msg.is_empty() { "힙 덤프 실패".into() } else { msg });
    }
    log::info!("object_heap_dump: objHash={obj_hash} → {msg}");
    Ok(msg)
}

/// 에이전트에 쌓인 덤프 파일 목록 (최신순)
#[tauri::command]
pub async fn get_dump_file_list(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<Vec<DumpFile>, String> {
    let map = request_object_map(&state, CMD_OBJECT_DUMP_FILE_LIST, obj_hash).await?;
    let files = map.as_ref().map(parse_dump_file_list).unwrap_or_default();
    log::debug!("get_dump_file_list: objHash={obj_hash} → {}건", files.len());
    Ok(files)
}

/// 덤프 파일 내용.
///
/// 이 응답만 **Pack 이 아니라 blob 청크 스트림**이라 `read_next_pack` 을 쓰면 안 된다 (F-26).
#[tauri::command]
pub async fn get_dump_file_content(
    state: State<'_, AppState>,
    obj_hash: i32,
    name: String,
) -> Result<String, String> {
    let (link, real) = state.route(obj_hash)?;
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let param = build_dump_file_param(real, &name);
    let session = conn.session;
    conn.send_request(CMD_OBJECT_DUMP_FILE_DETAIL, session, &param)
        .map_err(|e| format!("덤프 내용 요청 실패: {e}"))?;

    let bytes = conn
        .read_blob_stream()
        .map_err(|e| format!("덤프 내용 수신 실패: {e}"))?;

    log::debug!("get_dump_file_content: {name} → {}바이트", bytes.len());
    // 덤프는 텍스트지만 잘린 멀티바이트가 섞일 수 있으므로 손실 변환을 쓴다.
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// 지금 돌고 있는 트랜잭션 목록
#[tauri::command]
pub async fn get_object_active_services(
    state: State<'_, AppState>,
    obj_hash: i32,
) -> Result<Vec<ActiveService>, String> {
    get_object_active_services_core(&state, obj_hash).await
}

/// `get_object_active_services` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_object_active_services_core(
    state: &AppState,
    obj_hash: i32,
) -> Result<Vec<ActiveService>, String> {
    let map = request_object_map(&state, CMD_OBJECT_ACTIVE_SERVICE_LIST, obj_hash).await?;
    let list = map.as_ref().map(parse_active_services).unwrap_or_default();
    log::debug!("get_object_active_services: objHash={obj_hash} → {}건", list.len());
    Ok(list)
}

/// 에이전트 JVM 이 로드한 클래스 목록 (페이지 단위).
///
/// 총 17,000개가 넘어 한 번에 오지 않는다. `total_page` 를 보고 호출부가 넘긴다.
#[tauri::command]
pub async fn get_object_class_list(
    state: State<'_, AppState>,
    obj_hash: i32,
    page: i32,
) -> Result<ClassListPage, String> {
    let (link, real) = state.route(obj_hash)?;
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let param = build_class_list_param(real, page);
    let session = conn.session;
    conn.send_request(CMD_OBJECT_CLASS_LIST, session, &param)
        .map_err(|e| format!("클래스 목록 요청 실패: {e}"))?;

    let mut found = None;
    loop {
        match conn.read_next_pack().map_err(|e| format!("클래스 목록 응답 수신 실패: {e}"))? {
            Some(AnyPack::Map(m)) => {
                if found.is_none() {
                    found = Some(m);
                }
            }
            Some(_) => {}
            None => break,
        }
    }

    let page_data = found.as_ref().map(parse_class_list).unwrap_or(ClassListPage {
        page,
        total_page: 1,
        classes: Vec::new(),
    });
    log::debug!(
        "get_object_class_list: objHash={obj_hash} page={}/{} → {}건",
        page_data.page,
        page_data.total_page,
        page_data.classes.len()
    );
    Ok(page_data)
}

// ─── get_xlog_profile ────────────────────────────────────────

/// txid에 해당하는 XLog 프로파일 (SQL/API/메서드 Step 목록) 조회
/// txid: i64를 string으로 전달 (JS Number.MAX_SAFE_INTEGER 초과 방지)
/// date: "yyyyMMdd" 형식 (endTime에서 추출)
#[tauri::command]
pub async fn get_xlog_profile(
    txid: String,
    date: String,
    obj_hash: i32,
    state: State<'_, AppState>,
) -> Result<XLogProfilePack, String> {
    get_xlog_profile_core(&state, txid, date, obj_hash).await
}

/// `get_xlog_profile` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_xlog_profile_core(
    state: &AppState,
    txid: String,
    date: String,
    obj_hash: i32,
) -> Result<XLogProfilePack, String> {
    let txid_i64: i64 = txid.parse().map_err(|_| format!("잘못된 txid: {txid}"))?;
    log::debug!("get_xlog_profile: txid={txid_i64}, date={date}");

    // 화면용 해시 → 그 트랜잭션을 남긴 콜렉터 (`crate::hub`)
    let (link, real) = state.route(obj_hash)?;
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let mut param = MapPack::new();
    param.put("txid", ScouterValue::Decimal(txid_i64));
    param.put("date", ScouterValue::Text(date));
    param.put("objHash", ScouterValue::Decimal(real as i64));

    let session = conn.session;
    conn.send_request(CMD_TRANX_PROFILE, session, &param)
        .map_err(|e| format!("프로파일 요청 실패: {e}"))?;

    // **응답의 txid 로 거르면 안 된다.** 콜렉터는 프로파일 blob 만 채우고
    // time / objHash / service / txid 는 전부 0으로 보낸다 (N-16, live_profile_pack_header_is_empty).
    // 요청 자체가 txid 단위라 응답도 그 txid 것이 맞다.
    // ASIS ProfileConsumer.retrieveProfilePack() 도 검사하지 않는다.
    let mut profile: Option<XLogProfilePack> = None;
    loop {
        match conn.read_next_pack().map_err(|e| format!("프로파일 응답 수신 실패: {e}"))? {
            Some(AnyPack::Profile(p)) => {
                if let Some(existing) = profile.as_mut() {
                    // XLogProfilePack2 분할 전송: step 합산
                    existing.steps.extend(p.steps);
                } else {
                    let mut pack = *p;
                    // 응답에 없는 값이라 요청 값으로 채워준다.
                    pack.txid = txid_i64;
                    pack.obj_hash = obj_hash;
                    profile = Some(pack);
                }
            }
            Some(_) => {}
            None => break,
        }
    }

    profile.ok_or_else(|| format!("프로파일 없음: txid={txid_i64}"))
}

// ─── search_profiles ─────────────────────────────────────────

/// 검색 대상 한 건.
#[derive(Clone, serde::Deserialize)]
pub struct SearchTarget {
    /// i64 를 JS 숫자로 넘기면 정밀도가 깨진다
    pub txid: String,
    pub obj_hash: i32,
    /// "yyyyMMdd" — endTime 에서 뽑은 값
    pub date: String,
}

/// 걸린 트랜잭션 하나.
#[derive(serde::Serialize)]
pub struct ProfileHit {
    pub txid: String,
    /// 이 트랜잭션에서 걸린 스텝 수
    pub count: usize,
    /// 처음 걸린 스텝
    pub first: crate::scouter::profile_search::StepHit,
}

/// 검색 한 묶음의 결과.
#[derive(serde::Serialize)]
pub struct SearchBatch {
    pub hits: Vec<ProfileHit>,
    /// 프로파일을 못 가져온 건수. 조용히 빼면 "안 걸렸다"와 구별되지 않는다
    pub failed: usize,
}

/// 프로파일 본문에서 텍스트를 찾는다.
///
/// **한 번에 다 넘기지 않는다.** 트랜잭션 한 건이 요청 하나라 수백 건이면 몇 초가 걸리고,
/// 그동안 커넥션이 잠긴다. 화면이 묶음으로 잘라 부르며 진행률을 보이고 중간에 멈출 수 있게 한다.
///
/// 프로파일 자체는 돌려주지 않는다 — 실측에서 한 건이 수십 KB 다 (CLAUDE.md 3.3).
#[tauri::command]
pub async fn search_profiles(
    state: State<'_, AppState>,
    targets: Vec<SearchTarget>,
    query: String,
) -> Result<SearchBatch, String> {
    search_profiles_core(&state, targets, query).await
}

/// `search_profiles` 의 몸통 — 창 없이도 부른다(시험)
pub async fn search_profiles_core(
    state: &AppState,
    targets: Vec<SearchTarget>,
    query: String,
) -> Result<SearchBatch, String> {
    let needle = query.trim().to_lowercase();
    if needle.is_empty() {
        return Ok(SearchBatch { hits: Vec::new(), failed: 0 });
    }

    // **트랜잭션마다 그것을 남긴 콜렉터에 묻는다.** 대상의 objHash 는 화면용이라 콜렉터를 가린다 (`crate::hub`).
    let mut groups: Vec<(Arc<CollectorLink>, Vec<(usize, SearchTarget)>)> = Vec::new();
    for (i, t) in targets.iter().enumerate() {
        let (link, real) = state.route(t.obj_hash)?;
        let t = SearchTarget { obj_hash: real, ..t.clone() };
        match groups.iter_mut().find(|(l, _)| l.idx == link.idx) {
            Some((_, g)) => g.push((i, t)),
            None => groups.push((link, vec![(i, t)])),
        }
    }

    let mut hits: Vec<(usize, ProfileHit)> = Vec::new();
    let mut failed = 0;
    for (link, group) in groups {
        let (h, f) = search_profiles_on(&link, group, &needle).await?;
        hits.extend(h);
        failed += f;
    }
    // 순서는 targets 그대로다 — 화면이 목록 순서로 결과를 쌓는다.
    hits.sort_by_key(|(i, _)| *i);
    let hits: Vec<ProfileHit> = hits.into_iter().map(|(_, h)| h).collect();

    log::debug!(
        "search_profiles: {}건 중 {}건 적중, {}건 실패",
        targets.len(),
        hits.len(),
        failed
    );
    Ok(SearchBatch { hits, failed })
}

/// 콜렉터 하나에서 프로파일을 받아 찾는다. (targets 의 자리, 걸린 것), 못 받은 건수
async fn search_profiles_on(
    link: &CollectorLink,
    targets: Vec<(usize, SearchTarget)>,
    needle: &str,
) -> Result<(Vec<(usize, ProfileHit)>, usize), String> {
    use crate::scouter::profile_search::{collect_hashes, search_steps, StepHashes, StepTexts};

    // 접속 정보만 잠깐 빌린다. **훑는 동안 커넥션을 쥐고 있지 않는다** —
    // 예전에는 검색이 끝날 때까지 상세 열기가 뒤에서 기다렸다.
    let session = {
        let guard = link.connection.lock().await;
        guard.as_ref().ok_or("연결되지 않음")?.session
    };
    let host = link.host.clone();
    let port = link.port;

    // 1) 프로파일은 워커 여러 개로 나눠 받는다. 여기가 검색 시간의 거의 전부다.
    let fetch_targets: Vec<SearchTarget> = targets.iter().map(|(_, t)| t.clone()).collect();
    let cache = link.cache_handle().await;
    let fetched = tokio::task::spawn_blocking(move || {
        fetch_profiles_parallel(&host, port, session, &fetch_targets, search_workers(), cache.as_deref())
    })
    .await
    .map_err(|e| format!("검색 작업 실패: {e}"))?;

    let failed = fetched.iter().filter(|f| f.is_none()).count();

    // 2) 사전은 **한 번에 모아** 푼다. 프로파일마다 묻던 것을 묶으면 왕복이 크게 준다.
    //    종류를 섞으면 에러 없이 빈 결과가 온다 (F-15).
    let mut want = StepHashes::default();
    for steps in fetched.iter().flatten() {
        let h = collect_hashes(steps);
        want.method.extend(h.method);
        want.sql.extend(h.sql);
        want.apicall.extend(h.apicall);
        want.error.extend(h.error);
        want.hmsg.extend(h.hmsg);
    }
    for list in [
        &mut want.method,
        &mut want.sql,
        &mut want.apicall,
        &mut want.error,
        &mut want.hmsg,
    ] {
        list.sort_unstable();
        list.dedup();
    }

    {
        let mut conn_guard = link.connection.lock().await;
        let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;
        let mut cache = link.text_cache.lock().await;
        for (key, list) in [
            (text_type::METHOD, &want.method),
            (text_type::SQL, &want.sql),
            (text_type::APICALL, &want.apicall),
            (text_type::ERROR, &want.error),
            (text_type::HASH_MSG, &want.hmsg),
        ] {
            let missing = cache.missing(key, list);
            if !missing.is_empty() {
                // 사전 조회가 실패해도 검색은 이어간다 — 푼 만큼은 찾을 수 있다.
                let _ = fetch_texts(conn, &mut cache, key, &missing);
            }
        }
    }

    // 3) 맞춰 보는 데는 네트워크가 필요 없다. 사전만 읽으면 된다.
    let cache = link.text_cache.lock().await;
    let mf = |x: i32| cache.get(text_type::METHOD, x).map(|s| s.to_string());
    let sf = |x: i32| cache.get(text_type::SQL, x).map(|s| s.to_string());
    let af = |x: i32| cache.get(text_type::APICALL, x).map(|s| s.to_string());
    let ef = |x: i32| cache.get(text_type::ERROR, x).map(|s| s.to_string());
    let hf = |x: i32| cache.get(text_type::HASH_MSG, x).map(|s| s.to_string());
    let texts = StepTexts { method: &mf, sql: &sf, apicall: &af, error: &ef, hmsg: &hf };

    let mut hits = Vec::new();
    for ((i, t), steps) in targets.iter().zip(fetched.iter()) {
        let Some(steps) = steps else { continue };
        let found = search_steps(steps, &texts, needle);
        if let Some(first) = found.first() {
            hits.push((
                *i,
                ProfileHit {
                    txid: t.txid.clone(),
                    count: found.len(),
                    first: first.clone(),
                },
            ));
        }
    }
    Ok((hits, failed))
}

/// 프로파일 검색이 동시에 여는 커넥션 수 — 설정 `perf.profile_workers` (기본 32).
///
/// 요청마다 소켓을 새로 여는 구조(F-1)라 **동시에 보내면 그만큼 빨라진다.** 왕복별 실측과 기본값의
/// 근거는 `config::PerfPrefs` 에 있다.
pub fn search_workers() -> usize {
    crate::tuning::perf().profile_workers as usize
}

/// 프로파일을 워커 여러 개로 나눠 받는다. **결과는 `targets` 순서 그대로**다.
///
/// 순서가 어긋나면 엉뚱한 트랜잭션이 적중으로 표시되므로 자리를 들고 다닌다.
/// 세션은 소켓과 무관하게 재사용되므로(F-1) 워커마다 다시 로그인하지 않는다.
///
/// 한 건이 실패해도 그 자리만 `None` 이다 — 지워진 트랜잭션이 섞이는 건 정상이고,
/// 그때마다 검색이 멈추면 쓸 수가 없다.
pub fn fetch_profiles_parallel(
    host: &str,
    port: u16,
    session: i64,
    targets: &[SearchTarget],
    workers: usize,
    cache: Option<&crate::cache::CacheDb>,
) -> Vec<Option<Vec<crate::scouter::profile::ProfileStep>>> {
    let mut out: Vec<Option<Vec<crate::scouter::profile::ProfileStep>>> =
        targets.iter().map(|_| None).collect();
    if targets.is_empty() {
        return out;
    }
    let workers = workers.clamp(1, targets.len());

    let collected: Vec<(usize, Option<Vec<crate::scouter::profile::ProfileStep>>)> =
        std::thread::scope(|scope| {
            let handles: Vec<_> = (0..workers)
                .map(|w| {
                    // 라운드로빈으로 나눈다 — 무거운 트랜잭션이 앞쪽에 몰려 있어도
                    // 한 워커만 오래 붙잡히지 않는다.
                    let part: Vec<(usize, &SearchTarget)> =
                        targets.iter().enumerate().skip(w).step_by(workers).collect();
                    scope.spawn(move || {
                        let mut conn = match ScouterConnection::connect(host, port) {
                            Ok(c) => c,
                            // 연결 자체가 안 되면 이 몫은 전부 실패로 남는다
                            Err(_) => {
                                return part.into_iter().map(|(i, _)| (i, None)).collect::<Vec<_>>()
                            }
                        };
                        conn.session = session;
                        part.into_iter()
                            .map(|(i, t)| {
                                // 담아 둔 것은 캐시에서, 아니면 콜렉터에서 받아 담는다 (`cache::profile`)
                                let steps = t.txid.parse::<i64>().ok().and_then(|txid| {
                                    full_profile_steps(&mut conn, cache, txid, &t.date).ok()
                                });
                                (i, steps)
                            })
                            .collect()
                    })
                })
                .collect();
            handles.into_iter().flat_map(|h| h.join().unwrap_or_default()).collect()
        });

    for (i, steps) in collected {
        out[i] = steps;
    }
    out
}

/// 상한 없는 프로파일.
///
/// `TRANX_PROFILE` 과 달리 콜렉터가 `max=-1` 로 읽어 **자르지 않는다.**
/// 실측 환경(스텝 202개)에서는 둘의 결과가 같지만, 긴 트랜잭션에서 갈린다.
///
/// 응답이 Pack 이 아니라 `[3][blob]` 청크 스트림이라 `read_next_pack` 으로 읽으면
/// 첫 바이트를 PackType 으로 오해해 멈춘다 (F-26 과 같은 함정).
#[tauri::command]
pub async fn get_xlog_full_profile(
    state: State<'_, AppState>,
    txid: String,
    date: String,
    obj_hash: i32,
) -> Result<XLogProfilePack, String> {
    get_xlog_full_profile_core(&state, txid, date, obj_hash).await
}

/// `get_xlog_full_profile` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_xlog_full_profile_core(
    state: &AppState,
    txid: String,
    date: String,
    obj_hash: i32,
) -> Result<XLogProfilePack, String> {
    let txid_i64: i64 = txid.parse().map_err(|_| format!("잘못된 txid: {txid}"))?;

    let (link, _) = state.route(obj_hash)?;
    let cache = link.cache_handle().await;
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    // 한 번 받은 프로파일은 캐시에서 준다 (`cache::profile`)
    let steps = full_profile_steps(conn, cache.as_deref(), txid_i64, &date)?;

    log::debug!("get_xlog_full_profile: txid={txid_i64} → 스텝 {}개", steps.len());
    // 응답에 헤더가 없다. 요청 값으로 채운다 (N-16 과 같은 이유).
    Ok(XLogProfilePack { txid: txid_i64, obj_hash, steps })
}

// ─── get_xlog_detail ─────────────────────────────────────────

/// txid로 단건 XLog 상세 조회.
///
/// 화면은 txid·날짜만 넘긴다 — 어느 콜렉터의 것인지 모르므로 **주 콜렉터부터 차례로** 묻는다.
/// txid 는 64비트 난수라 콜렉터끼리 겹치지 않는다.
#[tauri::command]
pub async fn get_xlog_detail(
    txid: String,
    date: String,
    state: State<'_, AppState>,
) -> Result<XLogPack, String> {
    get_xlog_detail_core(&state, txid, date).await
}

/// `get_xlog_detail` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_xlog_detail_core(
    state: &AppState,
    txid: String,
    date: String,
) -> Result<XLogPack, String> {
    let txid_i64: i64 = txid.parse().map_err(|_| format!("잘못된 txid: {txid}"))?;
    log::debug!("get_xlog_detail: txid={txid_i64}, date={date}");

    let links = state.links();
    if links.is_empty() {
        return Err("연결되지 않음".into());
    }
    let mut first_err = None;
    for link in &links {
        if !link.is_connected().await {
            continue;
        }
        match xlog_by_txid_on(link, txid_i64, &date).await {
            Ok(Some(mut x)) => {
                state.virtualize_xlogs(link, std::slice::from_mut(&mut x));
                return Ok(x);
            }
            Ok(None) => {}
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    Err(first_err.unwrap_or_else(|| format!("XLog 없음: txid={txid_i64}")))
}

/// 콜렉터 하나에 txid 로 묻는다 (원래 해시)
async fn xlog_by_txid_on(link: &CollectorLink, txid: i64, date: &str) -> Result<Option<XLogPack>, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let mut param = MapPack::new();
    param.put("txid", ScouterValue::Decimal(txid));
    param.put("date", ScouterValue::Text(date.to_string()));

    let session = conn.session;
    conn.send_request(CMD_XLOG_READ_BY_TXID, session, &param)
        .map_err(|e| format!("XLog 상세 요청 실패: {e}"))?;

    let mut result: Option<XLogPack> = None;
    loop {
        match conn.read_next_pack().map_err(|e| format!("XLog 상세 응답 수신 실패: {e}"))? {
            Some(AnyPack::XLog(xlog)) => {
                result = Some(xlog);
            }
            Some(_) => {}
            None => break,
        }
    }
    Ok(result)
}

// ─── load_xlog_by_gxid ───────────────────────────────────────

/// 같은 분산 트랜잭션(gxid)에 속한 XLog 를 **전부** 가져온다.
///
/// 요청 하나가 여러 앱을 거치면 XLog 가 앱마다 따로 남는다.
/// 목록에서는 서로 남남으로 보이지만 `gxid` 가 같으면 한 요청이다.
///
/// **붙은 콜렉터 전부에 묻는다.** 시스템마다 콜렉터가 다르면 한 요청이 콜렉터 여럿에 나눠 남는다 —
/// 하나에만 물으면 호출이 중간에서 끊겨 보인다. 못 붙은 콜렉터는 건너뛴다.
///
/// `gxid` 는 i64 전 범위를 쓰므로 string 으로 주고받는다.
#[tauri::command]
pub async fn load_xlog_by_gxid(
    state: State<'_, AppState>,
    gxid: String,
    date: String,
) -> Result<Vec<XLogPack>, String> {
    load_xlog_by_gxid_core(&state, gxid, date).await
}

/// `load_xlog_by_gxid` 의 몸통 — 창 없이도 부른다(시험)
pub async fn load_xlog_by_gxid_core(
    state: &AppState,
    gxid: String,
    date: String,
) -> Result<Vec<XLogPack>, String> {
    let gxid_i64: i64 = gxid.parse().map_err(|_| format!("잘못된 gxid: {gxid}"))?;

    let links = state.links();
    if links.is_empty() {
        return Err("연결되지 않음".into());
    }
    let mut xlogs = Vec::new();
    let mut ok = 0;
    let mut first_err = None;
    for link in &links {
        if !link.is_connected().await {
            continue;
        }
        match gxid_on(link, gxid_i64, &date).await {
            Ok(mut part) => {
                ok += 1;
                state.virtualize_xlogs(link, &mut part);
                xlogs.extend(part);
            }
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    if ok == 0 {
        return Err(first_err.unwrap_or_else(|| "연결되지 않음".into()));
    }

    log::debug!("load_xlog_by_gxid: gxid={gxid_i64} date={date} → {}건", xlogs.len());
    Ok(xlogs)
}

/// 콜렉터 하나에 gxid 로 묻는다 (원래 해시)
async fn gxid_on(link: &CollectorLink, gxid: i64, date: &str) -> Result<Vec<XLogPack>, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let param = build_gxid_param(date, gxid);
    let session = conn.session;
    conn.send_request(CMD_XLOG_READ_BY_GXID, session, &param)
        .map_err(|e| format!("연관 XLog 요청 실패: {e}"))?;

    let mut xlogs = Vec::new();
    loop {
        match conn.read_next_pack().map_err(|e| format!("연관 XLog 수신 실패: {e}"))? {
            Some(AnyPack::XLog(x)) => xlogs.push(x),
            Some(_) => {}
            None => break,
        }
    }
    Ok(xlogs)
}

// ─── objType 단위 조회 ───────────────────────────────────────

/// objType 요청 1회를 **붙은 콜렉터 전부에** 보낸다 — 동시에. 콜렉터마다 받은 MapPack 들을 돌려준다.
///
/// 못 붙은 콜렉터는 건너뛴다(헤더가 빨갛게 보인다). 붙어 있는데 실패한 콜렉터는 경고로 남기고 빼서
/// 나머지로 답한다(`hub::gather`) — 주기 조회라 콜렉터 하나가 흔들릴 때 패널이 통째로 비면 안 된다.
/// 전부 실패하면 실패다. 콜렉터가 하나면 예전과 같다.
async fn request_objtype_maps_all(
    state: &AppState,
    cmd: &str,
    param: &MapPack,
) -> Result<Vec<(Arc<CollectorLink>, Vec<MapPack>)>, String> {
    let links = state.links();
    if links.is_empty() {
        return Err("연결되지 않음".to_string());
    }
    let mut tasks = Vec::new();
    for link in links {
        if !link.is_connected().await {
            continue;
        }
        let (l, cmd, param) = (link.clone(), cmd.to_string(), param.clone());
        tasks.push((link, tokio::spawn(async move { request_objtype_maps_on(&l, &cmd, &param).await })));
    }
    let mut results = Vec::with_capacity(tasks.len());
    for (link, t) in tasks {
        let r = t.await.unwrap_or_else(|e| Err(format!("조회 작업 실패: {e}")));
        results.push((link, r));
    }
    gather(results)
}

/// objType 요청 1회 — 콜렉터 하나. 응답은 MapPack 여러 개다.
async fn request_objtype_maps_on(
    link: &CollectorLink,
    cmd: &str,
    param: &MapPack,
) -> Result<Vec<MapPack>, String> {
    // **공용 연결을 잠그지 않는다.** 6시간짜리 카운터 조회가 몇 초씩 걸리는 동안
    // 액티브 서비스 2초 폴링이 통째로 멈추던 자리다 (`CollectorLink::query_pool`).
    // 접속 여부만 확인하고 요청은 빌린 연결로 보낸다.
    if !link.is_connected().await {
        return Err("연결되지 않음".to_string());
    }

    let mut conn = link.acquire_query_conn().await?;
    let session = conn.session;

    let result = (|| -> Result<Vec<MapPack>, String> {
        conn.send_request(cmd, session, param)
            .map_err(|e| format!("{cmd} 요청 실패: {e}"))?;

        let mut out = Vec::new();
        loop {
            match conn.read_next_pack().map_err(|e| format!("{cmd} 수신 실패: {e}"))? {
                Some(AnyPack::Map(m)) => out.push(m),
                Some(_) => {}
                None => break,
            }
        }
        Ok(out)
    })();

    match result {
        Ok(out) => {
            link.release_query_conn(conn).await;
            Ok(out)
        }
        // **돌려주지 않는다.** 응답을 끝까지 못 읽은 소켓에는 남은 조각이 있어,
        // 다음 조회가 남의 답을 자기 것으로 읽는다.
        Err(e) => Err(e),
    }
}

/// 같은 이름의 서비스 그룹을 하나로 — 콜렉터 여럿에 같은 그룹이 있으면 건수·에러는 더하고
/// 평균 응답시간은 **건수로 가중해** 낸다(그냥 평균하면 한가한 쪽이 바쁜 쪽만큼 무게를 갖는다)
fn merge_service_groups(rows: Vec<ServiceGroupRow>) -> Vec<ServiceGroupRow> {
    let mut out: Vec<ServiceGroupRow> = Vec::new();
    for r in rows {
        match out.iter_mut().find(|o| o.name == r.name) {
            Some(o) => {
                let n = o.count + r.count;
                o.elapsed = if n > 0 { (o.elapsed * o.count as f64 + r.elapsed * r.count as f64) / n as f64 } else { 0.0 };
                o.count = n;
                o.error += r.error;
            }
            None => out.push(r),
        }
    }
    out
}

/// 타입 전체의 액티브 서비스 합계와 TPS.
///
/// **합계만 보면 안 된다.** 10건이어도 전부 3초 이상이면 장애다.
/// 그래서 act1/act2/act3 을 나눠 둔다.
#[tauri::command]
pub async fn get_active_speed(
    state: State<'_, AppState>,
    obj_types: Vec<String>,
) -> Result<ActiveSpeed, String> {
    get_active_speed_core(&state, obj_types).await
}

/// `get_active_speed` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_active_speed_core(
    state: &AppState,
    obj_types: Vec<String>,
) -> Result<ActiveSpeed, String> {
    // 종류마다 합계를 받아 **더한다.** 단계별 건수와 TPS 는 오브젝트들을 더한 값이라
    // 종류를 넘어 더해도 뜻이 같다 — 콜렉터의 GROUP 도 그 종류의 오브젝트들을 더한 것이다.
    // 콜렉터 여럿이면 콜렉터의 합계도 더한다 — 같은 이유로 뜻이 같다
    let mut total = ActiveSpeed { obj_hash: 0, act1: 0, act2: 0, act3: 0, tps: 0.0 };
    for obj_type in &obj_types {
        for (_, maps) in request_objtype_maps_all(&state, CMD_ACTIVESPEED_REAL_TIME_GROUP, &build_objtype_param(obj_type)).await? {
            // 응답이 없으면 그 종류의 에이전트가 없는 것이다. 0으로 더한다.
            if let Some(a) = maps.first().map(parse_active_speed) {
                total.act1 += a.act1;
                total.act2 += a.act2;
                total.act3 += a.act3;
                total.tps += a.tps;
            }
        }
    }
    Ok(total)
}

/// 서비스 그룹 실시간 (TPS / Elapsed).
///
/// **`objType` 이 아니라 `objHash` 목록으로 묻는다.** objType 으로 물으면
/// 에러 없이 0건이 온다 — 오래 "수집이 안 된다"로 오해했던 자리다 (F-44).
#[tauri::command]
pub async fn get_service_group(
    state: State<'_, AppState>,
    obj_hashes: Vec<i32>,
) -> Result<Vec<ServiceGroupRow>, String> {
    get_service_group_core(&state, obj_hashes).await
}

/// `get_service_group` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_service_group_core(
    state: &AppState,
    obj_hashes: Vec<i32>,
) -> Result<Vec<ServiceGroupRow>, String> {
    // 고른 서버를 콜렉터별로 갈라 콜렉터마다 묻는다. 같은 그룹 이름은 하나로 합친다
    let mut results = Vec::new();
    for (link, reals) in state.split_hashes(&obj_hashes) {
        if !link.is_connected().await {
            continue;
        }
        let r = request_objtype_maps_on(&link, CMD_REALTIME_SERVICE_GROUP, &build_service_group_param(&reals)).await;
        results.push((link, r));
    }
    if results.is_empty() {
        return Ok(Vec::new());
    }
    // 응답은 MapPack 하나에 네 병렬 리스트다. 여러 개가 와도 이어 붙인다.
    let rows: Vec<ServiceGroupRow> = gather(results)?.iter().flat_map(|(_, maps)| maps.iter().flat_map(parse_service_group)).collect();
    let rows = merge_service_groups(rows);
    log::debug!("get_service_group: 그룹 {}개", rows.len());
    Ok(rows)
}

/// 오브젝트별 액티브 서비스 (Vertical EQ)
#[tauri::command]
pub async fn get_active_speed_by_object(
    state: State<'_, AppState>,
    obj_types: Vec<String>,
) -> Result<Vec<ActiveSpeed>, String> {
    get_active_speed_by_object_core(&state, obj_types).await
}

/// `get_active_speed_by_object` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_active_speed_by_object_core(
    state: &AppState,
    obj_types: Vec<String>,
) -> Result<Vec<ActiveSpeed>, String> {
    // 오브젝트별이라 종류를 넘어 이어 붙이면 된다 — 한 오브젝트는 한 종류에만 있다.
    // 콜렉터를 넘어도 같다 — 해시는 화면용으로 바꾼다
    let mut out = Vec::new();
    for obj_type in &obj_types {
        for (link, maps) in request_objtype_maps_all(&state, CMD_ACTIVESPEED_REAL_TIME, &build_objtype_param(obj_type)).await? {
            out.extend(maps.iter().map(parse_active_speed).map(|mut a| {
                a.obj_hash = state.virt(&link, a.obj_hash);
                a
            }));
        }
    }
    Ok(out)
}

/// 오늘 하루 누적 카운터. `date` 를 주면 그날 것.
#[tauri::command]
pub async fn get_today_counter(
    state: State<'_, AppState>,
    counter: String,
    obj_types: Vec<String>,
    date: Option<String>,
) -> Result<Vec<CounterSeries>, String> {
    today_counter_all(&state, counter, obj_types, date).await
}

/// `get_today_counter` 의 몸통
pub async fn today_counter_all(
    state: &AppState,
    counter: String,
    obj_types: Vec<String>,
    date: Option<String>,
) -> Result<Vec<CounterSeries>, String> {
    // 오브젝트별 시계열이라 종류를 넘어 이어 붙인다.
    let mut series: Vec<CounterSeries> = Vec::new();
    for obj_type in &obj_types {
        let (cmd, param) = match date.as_deref() {
            Some(d) => (
                CMD_COUNTER_PAST_DATE_ALL,
                build_past_date_counter_param(&counter, obj_type, d),
            ),
            None => (
                CMD_COUNTER_TODAY_ALL,
                build_today_counter_param(&counter, obj_type),
            ),
        };
        for (link, maps) in request_objtype_maps_all(state, cmd, &param).await? {
            series.extend(maps.iter().map(parse_counter_series).map(|mut c| {
                c.obj_hash = state.virt(&link, c.obj_hash);
                c
            }));
        }
    }
    log::debug!(
        "get_today_counter: {counter}/{:?} → 오브젝트 {}개",
        obj_types,
        series.len()
    );
    Ok(series)
}

/// 임의 구간의 카운터 시계열.
///
/// **오늘 누적(`COUNTER_TODAY_ALL`)으로는 «최근 1시간» 을 못 그린다** — 그건 자정부터
/// 지금까지의 5분 버킷 288개라, 한 시간만 떼어 보려면 288개를 받아 12개만 쓴다.
/// 이건 구간을 그대로 묻는다.
///
/// **대상은 objType 하나다.** 파라미터가 그렇게 생겼다(ASIS `CounterPastTimeAllView`) —
/// 타입 전체가 오고, 고른 서버만 골라 쓰는 것은 화면 몫이다. 오브젝트마다
/// `COUNTER_PAST_TIME` 을 부르면 F-1(연결당 명령 1개) 때문에 연결이 오브젝트 수만큼 열린다.
///
/// @param tz_offset_ms 화면이 있는 곳의 시간대(분 단위 오프셋 × 60,000).
///   **Rust 쪽에서 구하지 않는다** — 앱과 콜렉터가 다른 시간대에 있을 수 있고,
///   자정이 언제인지는 «보고 있는 사람» 기준이어야 한다.
/// @param max_points 오브젝트당 넘길 점의 최대 수. 화면 폭보다 촘촘한 점은 그릴 자리가
///   없고, 그대로 실어 나르면 페이로드만 커진다 (`downsample` 주석의 실측 참고).
#[tauri::command]
pub async fn get_past_counter(
    state: State<'_, AppState>,
    counter: String,
    obj_types: Vec<String>,
    stime: i64,
    etime: i64,
    tz_offset_ms: i64,
    max_points: usize,
) -> Result<Vec<CounterSeries>, String> {
    // 종류마다·날마다 조각을 받아 한데 모은다. `merge_series` 가 오브젝트별로 잇고,
    // 한 오브젝트는 한 종류에만 있으므로 종류를 넘어 섞이지 않는다.
    let mut parts = Vec::new();
    for obj_type in &obj_types {
        for (s, e) in split_by_day(stime, etime, tz_offset_ms) {
            // 화면용 해시로 바꾼 뒤에 잇는다 — 콜렉터 둘의 같은 원래 해시가 한 줄로 섞이지 않게
            for (link, maps) in request_objtype_maps_all(&state, CMD_COUNTER_PAST_TIME_ALL, &build_past_time_counter_param(&counter, obj_type, s, e)).await? {
                parts.push(
                    maps.iter()
                        .map(parse_counter_series)
                        .map(|mut c| {
                            c.obj_hash = state.virt(&link, c.obj_hash);
                            c
                        })
                        .collect::<Vec<_>>(),
                );
            }
        }
    }

    // **합친 뒤에 줄인다.** 조각마다 줄이면 조각 경계에서 버킷 크기가 달라져
    // 자정 근처만 유독 성기게 그려진다.
    let raw = merge_series(parts);
    let before: usize = raw.iter().map(|s| s.times.len()).sum();
    let series: Vec<CounterSeries> =
        raw.into_iter().map(|s| downsample(s, max_points)).collect();
    let after: usize = series.iter().map(|s| s.times.len()).sum();

    log::debug!(
        "get_past_counter: {counter}/{:?} {stime}~{etime} → 오브젝트 {}개 · 점 {before}→{after}",
        obj_types,
        series.len()
    );
    Ok(series)
}

/// 타입 전체의 액티브 서비스 (지금 돌고 있는 트랜잭션).
///
/// **요청 한 번으로 그 타입의 모든 오브젝트를 받는다** (F-34).
/// 오브젝트마다 따로 부르면 F-1(연결당 명령 1개) 때문에 연결이 오브젝트 수만큼 열린다.
#[tauri::command]
pub async fn get_type_active_services(
    state: State<'_, AppState>,
    obj_type: String,
) -> Result<TypeActiveServices, String> {
    get_type_active_services_core(&state, obj_type).await
}

/// `get_type_active_services` 의 몸통 — 창 없이도 부른다(시험)
pub async fn get_type_active_services_core(
    state: &AppState,
    obj_type: String,
) -> Result<TypeActiveServices, String> {
    // 콜렉터마다 묻고 이어 붙인다. 오브젝트 해시는 화면용으로 바꾼다
    let mut maps: Vec<(Arc<CollectorLink>, MapPack)> = Vec::new();
    for (link, ms) in request_objtype_maps_all(&state, CMD_OBJECT_ACTIVE_SERVICE_LIST, &build_active_service_param(&obj_type, None)).await? {
        maps.extend(ms.into_iter().map(|m| (link.clone(), m)));
    }

    let mut rows = Vec::new();
    let mut incomplete = Vec::new();
    let mut answered = Vec::new();
    // 틱마다 «어느 오브젝트가 몇 행을 줬나». 행 수가 줄어든 틱에 이 줄만 보면
    // **줄어든 자리가 어디인지** 가 드러난다 — 답을 안 한 것인지(오브젝트가 목록에서 빠짐),
    // 빈손인지(`!`), 답은 했는데 행이 없는 것인지(`=0`). 셋은 고치는 자리가 다르다.
    let mut per_object = Vec::with_capacity(maps.len());
    for (link, m) in &maps {
        // **팩이 왔다는 것 자체가 신호다.** 행이 0건이어도 «물어봤고 한가하다» 는 뜻이라,
        // 팩이 아예 없는 오브젝트(콜렉터가 비활성으로 보고 건너뛴 것)와 구별해야 한다.
        let hash = state.virt(link, m.get_decimal("objHash").unwrap_or(0) as i32);
        answered.push(hash);
        let complete = is_complete(m);
        if !complete {
            incomplete.push(hash);
        }
        let mut got = parse_active_services(m);
        for r in &mut got {
            r.obj_hash = state.virt(link, r.obj_hash);
        }
        per_object.push(format!("{hash}={}{}", got.len(), if complete { "" } else { "!" }));
        rows.extend(got);
    }

    // 느린 것부터. 액티브 목록을 여는 이유는 "무엇이 안 끝나고 있나" 하나다.
    rows.sort_by(|a, b| b.elapsed.cmp(&a.elapsed));

    log::debug!(
        "get_type_active_services: {obj_type} → {}행 (답한 오브젝트 {} · 그중 빈손 {}) [{}]",
        rows.len(),
        answered.len(),
        incomplete.len(),
        per_object.join(" ")
    );

    // **행 수만으로는 «지나간 것» 과 «빠졌다 돌아온 것» 을 가를 수 없다.**
    // 1건이 1건으로 유지되어도 속은 다른 트랜잭션일 수 있다. txid 로 짚어야
    // «사라졌다 돌아왔다» 가 실재하는지 알 수 있고, 그래야 행 단위로 이어 붙일지
    // (그 경우 돌아온다) 아니면 그냥 끝난 것인지 (이어 붙이면 거짓이 된다) 정해진다.
    if log::log_enabled!(log::Level::Debug) {
        let mut traces = state.active_trace.lock().await;
        let trace = traces.entry(obj_type.clone()).or_default();
        trace.tick += 1;
        let now = trace.tick;

        let mut returned = Vec::new();
        for r in &rows {
            let Some(txid) = r.txid else { continue };
            if let Some(&prev) = trace.last_seen.get(&txid) {
                // 바로 앞 틱에 있었으면 이어진 것이다. 한 틱이라도 건너뛰었으면 돌아온 것이다.
                if now > prev + 1 {
                    returned.push((txid, now - prev - 1, r.obj_hash, r.elapsed));
                }
            }
            trace.last_seen.insert(txid, now);
        }
        // 끝난 트랜잭션까지 들고 있으면 표가 무한정 커진다. 한참 전 것은 버린다.
        trace.last_seen.retain(|_, seen| now.saturating_sub(*seen) <= 30);

        for (txid, gap, obj_hash, elapsed) in returned {
            log::debug!(
                "액티브 복귀: {obj_type} obj={obj_hash} txid={txid} — {gap}틱 빠졌다 돌아옴 (지금 elapsed={elapsed}ms)"
            );
        }
    }
    Ok(TypeActiveServices { rows, incomplete, answered })
}

/// 오늘 방문자 수.
///
/// **응답이 Pack 이 아니라 Value 하나다** (F-32).
#[tauri::command]
pub async fn get_today_visitor(
    state: State<'_, AppState>,
    obj_type: String,
) -> Result<i64, String> {
    // **콜렉터 여럿이면 더한다 — 근사치다.** 방문자는 콜렉터마다 중복을 뺀 수라, 두 콜렉터에 걸쳐
    // 들어온 사람은 두 번 세어진다. 콜렉터는 방문자 목록을 주지 않아 정확히 합칠 길이 없다
    let mut results = Vec::new();
    for link in state.links() {
        if !link.is_connected().await {
            continue;
        }
        let r = visitor_on(&link, &obj_type).await;
        results.push((link, r));
    }
    Ok(gather(results)?.into_iter().map(|(_, n)| n).sum())
}

async fn visitor_on(link: &CollectorLink, obj_type: &str) -> Result<i64, String> {
    let mut conn_guard = link.connection.lock().await;
    let conn = conn_guard.as_mut().ok_or("연결되지 않음")?;

    let param = build_objtype_param(obj_type);
    let session = conn.session;
    conn.send_request(CMD_VISITOR_REALTIME_TOTAL, session, &param)
        .map_err(|e| format!("방문자 수 요청 실패: {e}"))?;

    let v = conn
        .read_single_value()
        .map_err(|e| format!("방문자 수 수신 실패: {e}"))?;
    Ok(v.and_then(|v| v.as_decimal()).unwrap_or(0))
}

// ─── start_counter_stream ────────────────────────────────────

/// 실시간 성능 카운터 스트리밍 시작 (2초 폴링, 별도 connection으로 spawn)
///
/// Collector 는 카운터 1개당 요청 1회를 받는다 (verified-facts.md F-15).
/// `counters` 는 counters.xml 표기 그대로여야 한다 (`TPS`, `Cpu`, `HeapUsed` …).
#[tauri::command]
pub async fn start_counter_stream(
    obj_hashes: Vec<i32>,
    counters: Vec<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    log::info!(
        "start_counter_stream: 오브젝트 {}개, 카운터 {}개",
        obj_hashes.len(),
        counters.len()
    );

    // 고른 서버를 콜렉터별로 가른다. 빈 목록으로 열면 아무것도 안 온다
    let mut parts = Vec::new();
    for (link, reals) in state.split_hashes(&obj_hashes) {
        if link.is_connected().await {
            parts.push((link, reals));
        }
    }
    if parts.is_empty() {
        state.streams.stop(StreamKind::Counter).await;
        return Ok(());
    }
    let stop_flag = state.streams.take_token(StreamKind::Counter).await;
    let multi = state.links().len() > 1;

    tokio::spawn(async move {
        // 콜렉터마다 세션 하나 — 요청마다 소켓은 새로 연다(F-1)
        let mut feeds = Vec::new();
        for (link, reals) in parts {
            let l = link.clone();
            match tokio::task::spawn_blocking(move || l.open()).await.unwrap_or_else(|e| Err(e.to_string())) {
                Ok(c) => feeds.push((link, c, reals)),
                Err(e) => log::error!("카운터 스트림 연결 실패 ({}): {e}", link.name),
            }
        }
        if feeds.is_empty() {
            return;
        }
        run_counter_stream(feeds, counters, app, stop_flag, multi).await;
    });

    Ok(())
}

/// 카운터 폴링 루프 (2초 주기)
///
/// 카운터당 요청 1회가 아니라 **MULTI 로 한 번에** 받는다.
/// F-1(연결당 명령 1개) 때문에 요청 수가 곧 TCP 연결 수다.
///
/// **콜렉터가 여럿이면 한 틱에 전부 묻고 합쳐서 한 번에 낸다.** 콜렉터마다 따로 내면 화면은 카운터마다
/// 반쪽짜리 값을 번갈아 받는다. 한 콜렉터가 실패해도 나머지 값은 낸다(그 콜렉터의 일은 `counter-error` 로)
async fn run_counter_stream(
    mut feeds: Vec<(Arc<CollectorLink>, ScouterConnection, Vec<i32>)>,
    counters: Vec<String>,
    app: AppHandle,
    stop_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
    multi: bool,
) {
    while !stop_flag.load(Ordering::Relaxed) {
        // **콜렉터마다 동시에 묻는다.** 차례로 물으면 한 틱에 왕복이 콜렉터 수만큼 쌓인다.
        // 소켓 읽기는 막히므로 일꾼 스레드에서 돌리고, 연결은 다음 틱을 위해 돌려받는다
        let refs = counters.clone();
        let polled = tokio::task::spawn_blocking(move || {
            let names: Vec<&str> = refs.iter().map(|s| s.as_str()).collect();
            let results: Vec<std::io::Result<Vec<crate::scouter::counter::CounterRow>>> = std::thread::scope(|sc| {
                let refs = &names;
                let handles: Vec<_> = feeds
                    .iter_mut()
                    .map(|(_, conn, hashes)| sc.spawn(move || poll_counter_once(conn, hashes, refs)))
                    .collect();
                handles
                    .into_iter()
                    .map(|h| h.join().unwrap_or_else(|_| Err(std::io::Error::other("카운터 폴링 스레드 실패"))))
                    .collect()
            });
            (feeds, results)
        })
        .await;
        let results = match polled {
            Ok((back, results)) => {
                feeds = back;
                results
            }
            Err(e) => {
                log::error!("카운터 폴링 작업이 끝났다: {e}");
                return;
            }
        };

        let mut values: Vec<(String, CounterValue)> = Vec::new();
        for ((link, _, _), r) in feeds.iter().zip(results) {
            match r {
                Ok(rows) => {
                    let state = app.state::<AppState>();
                    // 화면은 화면용 해시로 오브젝트를 가린다 (`crate::hub`)
                    values.extend(rows.into_iter().map(|r| {
                        (r.counter, CounterValue { obj_hash: state.virt(link, r.obj_hash), value: r.value, total: r.total })
                    }));
                }
                Err(e) => {
                    let who = if multi { format!(" ({})", link.name) } else { String::new() };
                    link.warn(&format!("카운터 폴링 실패: {e}"));
                    let _ = app.emit("counter-error", serde_json::json!({ "message": format!("{e}{who}") }));
                }
            }
        }
        emit_counters(&app, values);
        tokio::time::sleep(tokio::time::Duration::from_millis(2000)).await;
    }
    log::info!("카운터 스트리밍 종료");
}

/// MULTI 로 전체 카운터를 조회한다 — 콜렉터 하나 (원래 해시)
fn poll_counter_once(
    conn: &mut ScouterConnection,
    obj_hashes: &[i32],
    counters: &[&str],
) -> std::io::Result<Vec<crate::scouter::counter::CounterRow>> {
    let param = build_counter_multi_param(obj_hashes, counters);
    let session = conn.session;
    conn.send_request(CMD_COUNTER_REAL_TIME_ALL_MULTI, session, &param)?;

    let mut rows = Vec::new();
    while let Some(pack) = conn.read_next_pack()? {
        if let AnyPack::Map(map) = pack {
            rows = parse_counter_multi(&map);
        }
    }
    Ok(rows)
}

/// **카운터별로** `counter-data` 이벤트를 낸다.
///
/// 프론트의 차트가 카운터 단위라 페이로드도 카운터 단위로 쪼갠다.
fn emit_counters(app: &AppHandle, values: Vec<(String, CounterValue)>) {
    if values.is_empty() {
        log::debug!("카운터: 값 없음");
        return;
    }

    let time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    // 카운터별로 묶는다. 순서는 유지할 필요가 없다.
    let mut grouped: HashMap<String, Vec<CounterValue>> = HashMap::new();
    for (counter, v) in values {
        grouped.entry(counter).or_default().push(v);
    }

    log::debug!("카운터 {}종 emit", grouped.len());
    for (counter, values) in grouped {
        let _ = app.emit("counter-data", CounterUpdate { time, counter, values });
    }
}

// ─── start_alert_stream ──────────────────────────────────────

/// 실시간 알림 스트리밍 시작 (2초 폴링, 별도 connection으로 spawn)
#[tauri::command]
pub async fn start_alert_stream(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    log::info!("start_alert_stream 시작");

    // 콜렉터마다 폴링 루프 하나 — 알림은 하나씩 오는 것이라 합칠 것이 없다. 중지 토큰은 나눠 쥔다
    let links = state.links();
    if links.is_empty() {
        return Err("연결되지 않음".into());
    }
    let stop_flag = state.streams.take_token(StreamKind::Alert).await;

    for link in links {
        if !link.is_connected().await {
            continue;
        }
        let (app, stop_flag) = (app.clone(), stop_flag.clone());
        tokio::spawn(async move {
            let l = link.clone();
            let mut conn = match tokio::task::spawn_blocking(move || l.open()).await.unwrap_or_else(|e| Err(e.to_string())) {
                Ok(c) => c,
                Err(e) => { log::error!("알림 스트림 연결 실패 ({}): {e}", link.name); return; }
            };
            run_alert_stream(&mut conn, link, app, stop_flag).await;
        });
    }

    Ok(())
}

async fn run_alert_stream(
    conn: &mut ScouterConnection,
    link: Arc<CollectorLink>,
    app: AppHandle,
    stop_flag: std::sync::Arc<std::sync::atomic::AtomicBool>,
) {
    // 커서를 안 들고 있으면 폴링마다 같은 알람이 다시 온다 (N-9).
    let mut cursor = StreamCursor::default();
    while !stop_flag.load(Ordering::Relaxed) {
        let result = poll_alert_once(conn, &link, &mut cursor, &app);
        if let Err(e) = result {
            link.warn(&format!("알림 폴링 실패: {e}"));
        }
        tokio::time::sleep(tokio::time::Duration::from_millis(2000)).await;
    }
    log::info!("알림 스트리밍 종료");
}

fn poll_alert_once(
    conn: &mut ScouterConnection,
    link: &CollectorLink,
    cursor: &mut StreamCursor,
    app: &AppHandle,
) -> std::io::Result<()> {
    for alert in poll_alerts(conn, link, &app.state::<AppState>(), cursor)? {
        let _ = app.emit("alert-data", alert);
    }
    Ok(())
}

/// 알림 폴링 한 번의 몸통 — 창 없이도 돈다(시험이 부른다). 오브젝트 해시는 **화면용**으로 바꿔 준다 (`crate::hub`)
pub fn poll_alerts(
    conn: &mut ScouterConnection,
    link: &CollectorLink,
    state: &AppState,
    cursor: &mut StreamCursor,
) -> std::io::Result<Vec<crate::scouter::pack::AlertPack>> {
    let param = build_alert_param(cursor);
    let session = conn.session;
    conn.send_request(CMD_ALERT_REAL_TIME, session, &param)?;

    let mut out = Vec::new();
    loop {
        match conn.read_next_pack()? {
            Some(AnyPack::Alert(mut alert)) => {
                log::debug!("알림 수신 ({}): level={}, title={}", link.name, alert.level, alert.title);
                alert.obj_hash = state.virt(link, alert.obj_hash);
                out.push(alert);
            }
            Some(AnyPack::Map(map)) => cursor.update_from(&map),
            Some(_) => {}
            None => break,
        }
    }

    Ok(out)
}

// ─── set_log_level ────────────────────────────────────────────

/// 런타임 로그 레벨 변경
/// level_str: "error" | "warn" | "info" | "debug" | "trace"
#[tauri::command]
pub async fn set_log_level(
    level_str: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let (filter, level_u8) = match level_str.as_str() {
        "trace" => (log::LevelFilter::Trace, 4u8),
        "debug" => (log::LevelFilter::Debug, 3u8),
        "info"  => (log::LevelFilter::Info,  2u8),
        "warn"  => (log::LevelFilter::Warn,  1u8),
        _       => (log::LevelFilter::Error, 0u8),
    };

    log::set_max_level(filter);
    state.log_level.store(level_u8, Ordering::Relaxed);
    log::info!("로그 레벨 변경: {level_str}");
    Ok(())
}

// ─── start_mock_stream ───────────────────────────────────────

/// Demo Mode 의 서버 이름. 화면 어디서든 **진짜 콜렉터가 아님**이 드러나야 한다.
pub const DEMO_SERVER_ID: &str = "DEMO (합성 데이터)";

/// Demo Mode: 실제 Collector 없이 합성 XLog 데이터를 "xlog-data" 이벤트로 emit
/// 500ms마다 다양한 elapsed 분포의 XLogPack 생성
#[tauri::command]
pub async fn start_mock_stream(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let stop_flag = state.streams.take_token(StreamKind::XLog).await;

    log::info!("Demo Mode 스트림 시작");

    // **접속 상태를 알리지 않으면 데이터만 흐르고 화면은 "연결되지 않음" 으로 남는다.**
    // 접속 폼이 그대로 떠 있고 차트는 유휴 상태로 그려져, 콜렉터 없이 화면을 보려고
    // 만든 버튼이 정작 아무것도 보여주지 못한다. 화면의 연결 상태는 Rust 가 쥐고 있으므로
    // 여기서 알려야 한다.
    // 합성 데이터는 이 PC 시계로 만든다 — 맞출 시계가 없다(콜렉터가 없으니 시계 차도 없다).
    // 합성 데이터를 진짜 콜렉터의 캐시에 섞지 않는다 — 붙어 있던 콜렉터는 다 끊는다
    state.close_all().await;
    *state.server_id.lock().await = Some(DEMO_SERVER_ID.to_string());
    let _ = app.emit("scouter-connected", DEMO_SERVER_ID);

    tokio::spawn(async move {
        let mut seq: u64 = 0;
        while !stop_flag.load(Ordering::Relaxed) {
            let now_ms = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64;

            let xlog = build_mock_xlog(now_ms, seq);
            log::trace!("Demo XLog emit: seq={seq}, elapsed={}", xlog.elapsed);
            seq += 1;

            let _ = app.emit("xlog-data", xlog);
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
        }
        log::info!("Demo Mode 스트림 종료");
    });

    Ok(())
}

/// Demo용 합성 XLogPack 생성
fn build_mock_xlog(now_ms: i64, seq: u64) -> XLogPack {
    let base_elapsed = [50i32, 80, 120, 200, 350, 700, 1500, 3000, 6000];
    let elapsed = base_elapsed[(seq as usize) % base_elapsed.len()];
    let has_error = seq % 20 == 0;

    XLogPack {
        end_time: now_ms,
        obj_hash: 0x1001 + ((seq % 3) as i32),
        service: 0x5678 + (seq % 10) as i32,
        txid: (seq as i64) * 1000 + 1,
        caller: 0,
        gxid: (seq as i64) * 1000 + 1,
        elapsed,
        error: if has_error { 1 } else { 0 },
        cpu: elapsed / 10,
        sql_count: (seq % 5) as i32,
        sql_time: ((seq % 5) * 20) as i32,
        ipaddr: format!("192.168.1.{}", (seq % 254) + 1),
        kbytes: ((seq % 100) * 10) as i32,
        status: 200,
        userid: 0,
        user_agent: 0,
        referer: 0,
        group: 0,
        apicall_count: (seq % 3) as i32,
        apicall_time: ((seq % 3) * 50) as i32,
        country_code: String::new(),
        city: 0,
        x_type: 0,
        login: 0,
        desc: 0,
        web_hash: 0,
        web_time: 0,
        has_dump: 0,
        thread_name_hash: 0,
        text1: String::new(),
        text2: String::new(),
        queuing_host_hash: 0,
        queuing_time: 0,
        queuing2nd_host_hash: 0,
        queuing2nd_time: 0,
        text3: String::new(),
        text4: String::new(),
        text5: String::new(),
        profile_count: 0,
        b3_mode: false,
        profile_size: 0,
        discard_type: 0,
        ignore_global_consequent_sampling: false,
    }
}

// ─── get_config / save_config ─────────────────────────────────

/// 현재 앱 설정 반환
#[tauri::command]
pub async fn get_config(state: State<'_, AppState>) -> Result<AppConfig, String> {
    Ok(state.config.lock().await.clone())
}

/// 화면 배치와 차트 설정만 갈아 끼운다.
///
/// **설정 전체를 덮어쓰지 않는 이유:** 이 저장은 패널을 끌 때마다 일어난다.
/// 화면에서 `get_config` → 고쳐서 → `save_config` 로 하면, 그 사이에 설정 창이
/// 저장한 값(예: 방금 바꾼 언어)을 오래된 사본이 되돌린다. 병합을 여기서 한다.
#[tauri::command]
pub async fn save_ui_state(
    layout: crate::config::UiLayout,
    chart: crate::config::XLogChartPrefs,
    filter: crate::config::XLogFilterPrefs,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let path = state.config_path.clone();
    let mut cfg = state.config.lock().await;
    cfg.ui_layout = layout;
    cfg.xlog_chart = chart;
    cfg.xlog_filter = filter;
    cfg.save(&path)
}

/// 서버 목록만 갈아 끼운다.
///
/// **`save_ui_state` 와 같은 이유로 있다.** 화면에서 `get_config` → 고쳐서 →
/// `save_config` 로 하면 그 사이에 끼어든 저장이 되돌려진다. 접속 한 번에
/// 설정 파일을 쓰는 곳이 셋이라(자동 연결 저장 · `connect_scouter` 의 `last_*` ·
/// 서버 목록) 그 사이가 실제로 벌어진다 — 방금 기억한 비밀번호가 옛 사본에
/// 덮여 사라지면 **다음 전환에서 비밀번호를 다시 묻는다.**
#[tauri::command]
pub async fn save_servers(
    servers: Vec<crate::config::ServerProfile>,
    last_server: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let path = state.config_path.clone();
    let mut cfg = state.config.lock().await;
    cfg.servers = servers;
    cfg.last_server = last_server;
    cfg.save(&path)
}

/// 서버 묶음(작업 공간) 목록만 갈아 끼운다 — `save_servers` 와 같은 이유로 따로 둔다
#[tauri::command]
pub async fn save_workspaces(
    workspaces: Vec<crate::config::Workspace>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let path = state.config_path.clone();
    let mut cfg = state.config.lock().await;
    cfg.workspaces = workspaces;
    cfg.save(&path)
}

/// 앱 설정 저장 (config.json에 기록)
#[tauri::command]
pub async fn save_config(
    new_config: AppConfig,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let path = state.config_path.clone();
    let mut cfg = state.config.lock().await;
    // **MCP 칸은 덮어쓰지 않는다.** 설정 창은 열 때 읽은 사본 전체를 보내는데, MCP 는 그 창 안에서
    // 바로 적용된다(`mcp_configure`·토큰 재발급). 사본을 그대로 쓰면 방금 바꾼 토큰이 되돌아간다.
    let mut new_config = new_config;
    new_config.mcp = cfg.mcp.clone();
    // 통계 규칙도 통계 탭이 따로 저장한다(`stats_save_rules`) — 설정 창의 옛 사본이 되돌리지 않게
    new_config.stats_rules = cfg.stats_rules.clone();
    new_config.stats = cfg.stats.clone();
    new_config.save(&path)?;
    let cache_changed = cfg.cache_max_mb != new_config.cache_max_mb;
    *cfg = new_config;
    // 동시 요청·페이지 크기 같은 조정값은 바로 쓴다 (`tuning`)
    crate::tuning::apply(&cfg);
    drop(cfg);
    log::info!("config.json 저장 완료: {}", path.display());
    // 캐시 상한을 바꿨으면 바로 적용한다 (줄였으면 지금 지운다)
    if cache_changed {
        state.apply_cache_limit().await;
    }
    Ok(())
}


// ─── 로컬 캐시 ──────────────────────────────────────────────

/// 로컬 캐시가 얼마나 쓰고 있나 (설정 창)
#[derive(serde::Serialize)]
pub struct CacheInfo {
    pub dir: String,
    /// 캐시 폴더 전체 (모든 콜렉터)
    pub total_bytes: u64,
    /// 콜렉터 파일 수
    pub files: usize,
    /// 지금 붙어 있는 콜렉터(여럿이면 합)의 파일이 쓰는 것. 붙어 있지 않으면 0
    pub current_bytes: u64,
}

#[tauri::command]
pub async fn get_cache_info(state: State<'_, AppState>) -> Result<CacheInfo, String> {
    let dir = state.cache_dir().await;
    let files = crate::cache::files(&dir);
    let mut current_bytes = 0;
    for l in state.links() {
        current_bytes += l.cache_handle().await.map(|db| db.used_bytes()).unwrap_or(0);
    }
    Ok(CacheInfo {
        dir: dir.display().to_string(),
        total_bytes: files.iter().map(|(_, n, _)| n).sum(),
        files: files.len(),
        current_bytes,
    })
}

/// 로컬 캐시를 다 비운다 — 지금 붙은 콜렉터들의 파일은 속을 비우고, 다른 콜렉터의 파일은 지운다.
/// 다음 조회부터 다시 콜렉터에서 받아 쌓는다
#[tauri::command]
pub async fn clear_cache(state: State<'_, AppState>) -> Result<CacheInfo, String> {
    let dir = state.cache_dir().await;
    let mut current = Vec::new();
    for l in state.links() {
        if let Some(db) = l.cache_handle().await {
            db.clear();
            current.push(db);
        }
    }
    for (p, _, _) in crate::cache::files(&dir) {
        if current.iter().any(|db| db.path() == p) {
            continue;
        }
        for ext in ["db", "db-wal", "db-shm"] {
            let _ = std::fs::remove_file(p.with_extension(ext));
        }
    }
    log::info!("로컬 캐시를 비웠다: {}", dir.display());
    get_cache_info(state).await
}

// ─── 프로파일 저장본 ──────────────────────────────────────────
//
// 파일 규칙과 봉투는 `profile_store` 가 안다. 여기서는 폴더를 정해 넘기기만 한다.

/// 지금 보고 있는 트랜잭션을 파일로 남긴다. 만들어진 경로를 돌려준다.
#[tauri::command]
pub async fn save_xlog_profile(
    input: crate::profile_store::SaveProfileInput,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let dir = state.profile_dir().await;
    let path = crate::profile_store::save(&dir, input)?;
    log::info!("프로파일 저장: {}", path.display());
    Ok(path.to_string_lossy().to_string())
}

/// 저장본 목록 (최신 저장 순).
#[tauri::command]
pub async fn list_saved_profiles(
    state: State<'_, AppState>,
) -> Result<Vec<crate::profile_store::SavedProfileEntry>, String> {
    Ok(crate::profile_store::list(&state.profile_dir().await))
}

/// 저장본 하나를 읽는다.
#[tauri::command]
pub async fn open_saved_profile(
    path: String,
) -> Result<crate::profile_store::SavedProfile, String> {
    crate::profile_store::read_file(std::path::Path::new(&path))
}

/// 저장본 폴더 경로. 화면에서 «폴더 열기» 에 쓴다.
#[tauri::command]
pub async fn get_profile_dir(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.profile_dir().await.to_string_lossy().to_string())
}

// ─── 오브젝트 기록 ────────────────────────────────────────────

/// 지금 붙은 서버의 기록 자리 — 화면이 아는 `server_id` 가 지금 서버와 다르면 `None`.
///
/// **서버를 갈아타는 사이에 온 저장을 버린다.** 옛 서버의 기록이 새 서버의 파일에 쓰이면
/// 다른 서버의 Task 가 «그때 살아 있었다» 로 끼어 교체/장애 판정이 틀린다. 합성 데이터도 안 남긴다.
///
/// 콜렉터 여럿을 함께 보면 그 묶음이 한 자리다 — 호스트 자리에 `host:port` 들을 `+` 로 잇는다.
/// 묶음이 바뀌면 다른 파일이다(오브젝트 해시가 묶음에 따라 달라질 수 있다, `crate::hub`).
async fn object_history_target(server_id: &str, state: &AppState) -> Option<(String, u16)> {
    let current = state.server_id.lock().await.clone()?;
    if current != server_id || current == DEMO_SERVER_ID {
        return None;
    }
    let links = state.links();
    match links.as_slice() {
        [] => None,
        [one] => Some((one.host.clone(), one.port)),
        many => Some((many.iter().map(|l| format!("{}:{}", l.host, l.port)).collect::<Vec<_>>().join("+"), 0)),
    }
}

/// 지금 서버의 오브젝트 기록 (`objectTimeline.ts`). 없으면 null
#[tauri::command]
pub async fn load_object_history(
    server_id: String,
    state: State<'_, AppState>,
) -> Result<Option<serde_json::Value>, String> {
    let Some((host, port)) = object_history_target(&server_id, &state).await else {
        return Ok(None);
    };
    let dir = state.object_history_dir().await;
    Ok(crate::object_history_store::load(&dir, &host, port, &server_id))
}

/// 지금 서버의 오브젝트 기록을 남긴다. 서버가 바뀐 뒤에 온 것이면 조용히 버린다
#[tauri::command]
pub async fn save_object_history(
    server_id: String,
    objects: serde_json::Value,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let Some((host, port)) = object_history_target(&server_id, &state).await else {
        return Ok(());
    };
    let dir = state.object_history_dir().await;
    crate::object_history_store::save(&dir, &host, port, &server_id, objects)?;
    Ok(())
}

// ─── 표 내보내기 ──────────────────────────────────────────────

/// 화면이 만든 CSV 를 파일로 남긴다. 만들어진 경로를 돌려준다.
///
/// **서버에 다시 묻지 않는다**(ASIS 는 EXPORT_APP_SUMMARY 를 쓴다).
/// 표에 그린 행을 화면이 이미 다 갖고 있다.
#[tauri::command]
pub async fn save_csv_export(
    input: crate::export_store::SaveCsvInput,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let dir = state.export_dir().await;
    let path = crate::export_store::save(&dir, input)?;
    log::info!("표 내보내기: {}", path.display());
    Ok(path.to_string_lossy().to_string())
}

/// 내보내기 폴더 경로.
#[tauri::command]
pub async fn get_export_dir(state: State<'_, AppState>) -> Result<String, String> {
    Ok(state.export_dir().await.to_string_lossy().to_string())
}

#[cfg(test)]
mod stream_retry_tests {
    use super::*;

    #[test]
    fn 다시_붙는_간격은_두_배씩_늘고_10초에서_멈춘다() {
        let mut ms = STREAM_RETRY_MIN_MS;
        let mut seen = vec![ms];
        for _ in 0..5 {
            ms = next_backoff(ms);
            seen.push(ms);
        }
        assert_eq!(seen, vec![1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
    }
}

#[cfg(test)]
mod hub_merge_tests {
    use super::*;

    #[test]
    fn 같은_서비스_그룹은_하나로_건수로_가중한_평균을_낸다() {
        let r = |name: &str, count, elapsed, error| ServiceGroupRow { name: name.into(), count, elapsed, error };
        let m = merge_service_groups(vec![r("order", 100, 10.0, 1), r("pay", 5, 50.0, 0), r("order", 300, 30.0, 2)]);
        assert_eq!(m.len(), 2);
        assert_eq!((m[0].count, m[0].error), (400, 3));
        assert!((m[0].elapsed - 25.0).abs() < 1e-9, "(100×10 + 300×30) / 400 = 25");
        let z = merge_service_groups(vec![r("x", 0, 0.0, 0), r("x", 0, 0.0, 0)]);
        assert_eq!(z[0].elapsed, 0.0, "건수가 0 이면 0 으로 나누지 않는다");
    }

    #[test]
    fn 시계_차는_둘_이상일_때만_가장_큰_폭을_준다() {
        assert_eq!(clock_skew(&[]), None);
        assert_eq!(clock_skew(&[300]), None);
        assert_eq!(clock_skew(&[300, -2_000, 100]), Some(2_300));
    }
}

#[cfg(test)]
mod hub_cursor_tests {
    use super::*;

    fn part(link: usize, t: i64, done: bool) -> PartCursor {
        PartCursor { link, cursor: PastCursor { has_more: !done, last_txid: 1, last_xlog_time: t }, done }
    }

    #[test]
    fn 콜렉터_하나면_예전_모양_그대로다() {
        let c = HubCursor { base: PastCursor { has_more: true, last_txid: 7, last_xlog_time: 100 }, parts: Vec::new() };
        let v = serde_json::to_value(&c).unwrap();
        assert_eq!(v, serde_json::json!({ "has_more": true, "last_txid": 7, "last_xlog_time": 100 }));
        // 화면이 예전 모양으로 돌려줘도 읽는다
        let back: HubCursor = serde_json::from_value(v).unwrap();
        assert_eq!(back, c);
    }

    #[test]
    fn 콜렉터_여럿이면_자리를_실어_보내고_그대로_돌려받는다() {
        let c = combine_parts(vec![part(1, 200, false), part(0, 100, true)]);
        let back: HubCursor = serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert_eq!(back, c);
        assert_eq!(back.parts[0].link, 0, "콜렉터 번호 순");
    }

    #[test]
    fn 하나라도_안_끝났으면_더_있고_자리는_합이라_하나만_밀려도_바뀐다() {
        let a = combine_parts(vec![part(0, 100, true), part(1, 200, false)]);
        assert!(a.base.has_more);
        assert_eq!(a.base.last_xlog_time, 300);
        let b = combine_parts(vec![part(0, 100, true), part(1, 250, false)]);
        assert_ne!(a.base.last_xlog_time, b.base.last_xlog_time, "화면의 «안 밀렸다» 판정에 안 걸린다");
        let done = combine_parts(vec![part(0, 100, true), part(1, 250, true)]);
        assert!(!done.base.has_more);
    }
}

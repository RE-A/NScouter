// 통계 비교 — 서비스 묶음 하나의 기준 구간과 기준(과거) 구간들을 서비스별로 견준다
//
// 화면의 «통계» 탭이 쓴다. 작업은 길다(하루치를 훑는다) — **백그라운드에서 돌고** 진행 상황을 이벤트로
// 알리며(`stats-progress`), 일시정지·취소할 수 있고, 끝난 결과는 파일로 남아 나중에 다시 연다.
//
//   · `engine` — 구간을 훑어 서비스별로 센다 (멀티스레드, 여러 콜렉터)
//   · `model`  — 요청 · 서비스별 집계 · 결과의 모양
//   · `hist`   — 응답시간 히스토그램(1% 폭 로그 구간)
//
// **결과는 둘로 나눠 넘긴다.** 서비스가 수백 개면 5분 추이·분포까지 실은 결과가 수 MB 가 된다(CLAUDE.md 3.3).
// 비교 표에는 추이·분포를 뺀 것(`stats_result`)을, 서비스 하나를 펼칠 때 그 서비스의 전부(`stats_service`)를 준다.

pub mod engine;
pub mod hist;
pub mod model;
pub mod raw;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use engine::{Control, Estimate, Progress};
use model::{ServiceStats, StatsRequest, StatsResult};

use crate::scouter::connection::local_now_ms;
use crate::state::AppState;

/// 결과 폴더 이름 (`{data_dir}/stats/`)
pub const DIR_NAME: &str = "stats";
/// 메모리에 들고 있는 끝난 결과 수 — 넘으면 파일에서 다시 읽는다
const KEEP_IN_MEMORY: usize = 4;

/// 작업 하나
struct Job {
    request: StatsRequest,
    control: Control,
    progress: Mutex<Progress>,
    /// `running` · `done` · `cancelled` · `failed`
    status: Mutex<String>,
    result: Mutex<Option<Arc<StatsResult>>>,
}

pub struct StatsState {
    jobs: Mutex<HashMap<String, Arc<Job>>>,
    seq: AtomicU64,
    /// **한 번에 하나만 돈다.** 작업 하나가 콜렉터마다 연결 `stats_parallel` 개로 지난 데이터를 훑는다 —
    /// 여럿을 겹치면 운영 콜렉터에 그 곱만큼 붙어 실시간 수집이 밀린다. 나머지는 «대기» 로 줄 선다
    runner: Arc<tokio::sync::Semaphore>,
    /// 앱을 닫는 중 — 취소된 작업의 까닭을 «앱을 닫아 중단» 으로 남긴다
    closing: AtomicBool,
}

impl Default for StatsState {
    fn default() -> Self {
        Self {
            jobs: Mutex::default(),
            seq: AtomicU64::default(),
            runner: Arc::new(tokio::sync::Semaphore::new(1)),
            closing: AtomicBool::new(false),
        }
    }
}

/// 작업 목록 한 줄 (화면용) — 돌고 있는 것과 파일로 남은 것
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JobInfo {
    pub id: String,
    pub title: String,
    pub status: String,
    pub started_at: i64,
    pub finished_at: i64,
    pub request: StatsRequest,
    /// 돌고 있을 때만
    pub progress: Option<Progress>,
    pub services: usize,
}

/// 비교 표에 쓸 결과 — 서비스마다 5분 추이·분포를 뺀다
fn compact(r: &StatsResult) -> StatsResult {
    let strip = |s: &Option<model::Summary>| {
        s.as_ref().map(|s| model::Summary { series: Vec::new(), dist: Vec::new(), ..s.clone() })
    };
    StatsResult {
        services: r
            .services
            .iter()
            // 일자별 요약은 가벼워서 그대로 — 비교 표가 일자별 평균과 «과거 최악» 판정에 쓴다
            .map(|s| ServiceStats {
                service: s.service.clone(),
                current: strip(&s.current),
                baseline: strip(&s.baseline),
                baseline_days: s.baseline_days.clone(),
                days: s.days.clone(),
            })
            .collect(),
        ..r.clone()
    }
}

fn info_of(id: &str, r: &StatsResult) -> JobInfo {
    JobInfo {
        id: id.to_string(),
        title: r.request.title.clone(),
        status: r.status.clone(),
        started_at: r.started_at,
        finished_at: r.finished_at,
        request: r.request.clone(),
        progress: None,
        services: r.services.len(),
    }
}

// ─── 파일 ────────────────────────────────────────────────────

fn result_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.json"))
}

fn meta_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.meta.json"))
}

/// 결과와 목록용 머리(작은 파일)를 남긴다. **임시 파일에 쓰고 바꿔 끼운다**
fn save(dir: &Path, r: &StatsResult) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("통계 폴더를 만들 수 없음: {e}"))?;
    let write = |p: PathBuf, body: String| -> Result<(), String> {
        let tmp = p.with_extension("tmp");
        std::fs::write(&tmp, body).map_err(|e| format!("통계 결과를 쓸 수 없음: {e}"))?;
        std::fs::rename(&tmp, &p).map_err(|e| format!("통계 결과를 쓸 수 없음: {e}"))
    };
    write(result_path(dir, &r.id), serde_json::to_string(r).map_err(|e| e.to_string())?)?;
    write(meta_path(dir, &r.id), serde_json::to_string(&info_of(&r.id, r)).map_err(|e| e.to_string())?)
}

fn load(dir: &Path, id: &str) -> Result<StatsResult, String> {
    // 이름에 경로가 섞이면 폴더 밖을 읽는다 — 숫자·영문·`-` 만 받는다
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("잘못된 통계 결과 이름: {id}"));
    }
    let body = std::fs::read_to_string(result_path(dir, id)).map_err(|e| format!("통계 결과를 읽을 수 없음 ({id}): {e}"))?;
    serde_json::from_str(&body).map_err(|e| format!("통계 결과가 깨졌다 ({id}): {e}"))
}

fn list_saved(dir: &Path) -> Vec<JobInfo> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    rd.flatten()
        .filter(|e| e.file_name().to_string_lossy().ends_with(".meta.json"))
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|b| serde_json::from_str::<JobInfo>(&b).ok())
        .collect()
}

async fn stats_dir(app: &AppHandle) -> PathBuf {
    app.state::<AppState>().stats_dir().await
}

// ─── 명령 ────────────────────────────────────────────────────

/// 예상 규모 — 구간별 대상 서버와 서비스 요약 건수 합. 시작 전에 «얼마나 걸릴 작업인가» 를 본다
#[tauri::command]
pub async fn stats_estimate(app: AppHandle, request: StatsRequest) -> Result<Estimate, String> {
    let app2 = app.clone();
    tokio::task::spawn_blocking(move || engine::estimate(&app2.state::<AppState>(), &request))
        .await
        .map_err(|e| format!("예상 작업 실패: {e}"))?
}

/// 통계 작업을 시작한다 — 작업 이름(id)을 돌려준다. 진행은 `stats-progress`, 끝은 `stats-done` 이벤트로 온다
#[tauri::command]
pub async fn stats_start(app: AppHandle, request: StatsRequest) -> Result<String, String> {
    request.validate()?;
    let st = app.state::<StatsState>();
    let id = format!("{}-{}", local_now_ms(), st.seq.fetch_add(1, Ordering::Relaxed));
    let job = Arc::new(Job {
        request: request.clone(),
        control: Control::default(),
        progress: Mutex::new(Progress { phase: "queue".into(), started_at: local_now_ms(), ..Progress::default() }),
        status: Mutex::new("running".into()),
        result: Mutex::new(None),
    });
    st.jobs.lock().unwrap_or_else(|p| p.into_inner()).insert(id.clone(), job.clone());
    let dir = stats_dir(&app).await;
    let export_dir = app.state::<AppState>().export_dir().await;

    let runner = st.runner.clone();

    let (app2, id2) = (app.clone(), id.clone());
    tauri::async_runtime::spawn(async move {
        let (app3, id3, job3) = (app2.clone(), id2.clone(), job.clone());
        // 앞 작업이 끝날 때까지 기다린다 — 기다리는 중에도 취소할 수 있다
        let queued = job.progress.lock().unwrap_or_else(|e| e.into_inner()).clone();
        let _ = app2.emit("stats-progress", serde_json::json!({ "id": id2, "progress": queued }));
        let _permit = loop {
            if job.control.cancel.load(Ordering::Relaxed) {
                break None;
            }
            if let Ok(p) = runner.clone().try_acquire_owned() {
                break Some(p);
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        };
        let started_at = local_now_ms();
        // 원본 CSV — 파일을 못 만들면 통계는 그대로 돌리고 까닭만 남긴다
        let (sink, sink_error) = if job.request.raw {
            match raw::RawSink::create(&export_dir.join(raw_file_name(&job.request, started_at))) {
                Ok(s) => (Some(Arc::new(s)), None),
                Err(e) => (None, Some(e)),
            }
        } else {
            (None, None)
        };
        let sink3 = sink.clone();
        let outcome = if _permit.is_none() {
            Err("대기 중에 취소했습니다".to_string())
        } else {
            tokio::task::spawn_blocking(move || {
            let state = app3.state::<AppState>();
            engine::run(&state, &job3.request, &job3.control, sink3.as_deref(), &|p: Progress| {
                *job3.progress.lock().unwrap_or_else(|e| e.into_inner()) = p.clone();
                let _ = app3.emit("stats-progress", serde_json::json!({ "id": id3, "progress": p }));
            })
        })
            .await
            .unwrap_or_else(|e| Err(format!("통계 작업이 중간에 끝났습니다: {e}")))
        };

        let cancelled = job.control.cancel.load(Ordering::Relaxed);
        let closing = app2.state::<StatsState>().closing.load(Ordering::Relaxed);
        let req = &job.request;
        // TPS 는 **실제로 받은 시간**으로 나눈다 — 못 받은 조각·취소로 빠진 시간까지 나누면 TPS 가 낮게 나와
        // «호출량 급변» 이 잘못 뜬다
        let secs_of = |ranges: &[model::RangeCoverage], kind: &str| {
            ranges.iter().filter(|c| c.kind == kind).map(covered_secs).sum::<f64>()
        };
        let result = match outcome {
            Ok((ranges, book, collectors)) => {
                let folded = book.folded;
                let services = if req.is_period() {
                    // 날마다 받은 시간 — 창이 하루에 하나라 날 순번 = 창 순번이지만, 순번으로 모아 둔다
                    let n = ranges.iter().map(|c| c.day + 1).max().unwrap_or(0);
                    let mut day_secs = vec![0.0; n];
                    for c in ranges.iter().filter(|c| c.kind == "period") {
                        day_secs[c.day] += covered_secs(c);
                    }
                    book.finish_period(secs_of(&ranges, "period"), &day_secs)
                } else {
                    let day_secs: Vec<f64> = ranges.iter().filter(|c| c.kind == "baseline").map(covered_secs).collect();
                    book.finish(secs_of(&ranges, "current"), secs_of(&ranges, "baseline"), &day_secs)
                };
                StatsResult {
                id: id2.clone(),
                request: req.clone(),
                started_at,
                finished_at: local_now_ms(),
                status: if cancelled { "cancelled" } else { "done" }.into(),
                message: (cancelled && closing).then(|| "앱을 닫아 중단했습니다".to_string()),
                collectors,
                ranges,
                services,
                folded,
                ..StatsResult::default()
                }
            }
            Err(e) => StatsResult {
                id: id2.clone(),
                request: req.clone(),
                started_at,
                finished_at: local_now_ms(),
                status: if cancelled { "cancelled" } else { "failed" }.into(),
                message: Some(e),
                ..StatsResult::default()
            },
        };
        let mut result = result;
        if let Some(sink) = &sink {
            let (path, rows, files, err) = sink.finish();
            result.raw_path = Some(path);
            result.raw_rows = rows;
            result.raw_files = files;
            result.raw_error = err;
        } else {
            result.raw_error = sink_error;
        }
        if let Err(e) = save(&dir, &result) {
            log::error!("통계 결과 저장 실패: {e}");
        }
        log::info!("통계 작업 {id2}: {} · 서비스 {}개", result.status, result.services.len());
        *job.status.lock().unwrap_or_else(|p| p.into_inner()) = result.status.clone();
        *job.result.lock().unwrap_or_else(|p| p.into_inner()) = Some(Arc::new(result.clone()));
        let _ = app2.emit("stats-done", serde_json::json!({ "id": id2, "status": result.status, "message": result.message }));
        trim_memory(&app2.state::<StatsState>());
    });
    Ok(id)
}

/// 통계 탭 설정(판정 기준·보관 일수·조건 묶음)을 갈아 끼운다
#[tauri::command]
pub async fn stats_save_prefs(app: AppHandle, prefs: crate::config::StatsPrefs) -> Result<(), String> {
    let state = app.state::<AppState>();
    let path = state.config_path.clone();
    let mut cfg = state.config.lock().await;
    cfg.stats = prefs;
    cfg.save(&path)
}

/// 보관 일수가 지난 결과를 지운다. 지운 수를 돌려준다
fn prune(dir: &Path, keep_days: u32, now: i64) -> usize {
    if keep_days == 0 {
        return 0;
    }
    let cutoff = now - keep_days as i64 * 86_400_000;
    let mut n = 0;
    for j in list_saved(dir) {
        let at = if j.finished_at > 0 { j.finished_at } else { j.started_at };
        if at < cutoff && remove_files(dir, &j.id).is_ok() {
            n += 1;
        }
    }
    n
}

fn remove_files(dir: &Path, id: &str) -> Result<(), String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("잘못된 통계 결과 이름: {id}"));
    }
    let _ = std::fs::remove_file(result_path(dir, id));
    std::fs::remove_file(meta_path(dir, id)).map_err(|e| e.to_string())
}

/// HTML 보고서를 내보내기 폴더에 남긴다 — `20261112-095012_stats-report-shop.html`. 만든 경로를 돌려준다
#[tauri::command]
pub async fn stats_save_report(app: AppHandle, name: String, stamp: String, html: String) -> Result<String, String> {
    if html.is_empty() {
        return Err("내보낼 내용이 없습니다".into());
    }
    let dir = app.state::<AppState>().export_dir().await;
    std::fs::create_dir_all(&dir).map_err(|e| format!("{} 폴더를 만들지 못했습니다: {e}", dir.display()))?;
    let sanitize = crate::profile_store::sanitize;
    let path = dir.join(format!("{}_{}.html", sanitize(&stamp), sanitize(&name)));
    std::fs::write(&path, html.as_bytes()).map_err(|e| format!("{} 에 쓰지 못했습니다: {e}", path.display()))?;
    Ok(path.to_string_lossy().to_string())
}

/// 앱을 닫기 전에 — 돌거나 기다리는 작업을 모두 취소하고, 그때까지 모은 것이 파일로 남을 때까지 기다린다(최대 20초).
/// 남긴 작업 수를 돌려준다
#[tauri::command]
pub async fn stats_shutdown(app: AppHandle) -> Result<usize, String> {
    let st = app.state::<StatsState>();
    st.closing.store(true, Ordering::Relaxed);
    let live: Vec<Arc<Job>> = st
        .jobs
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .values()
        .filter(|j| j.result.lock().unwrap_or_else(|p| p.into_inner()).is_none())
        .cloned()
        .collect();
    for j in &live {
        j.control.cancel.store(true, Ordering::Relaxed);
        j.control.pause.store(false, Ordering::Relaxed);
    }
    let deadline = std::time::Instant::now() + Duration::from_secs(20);
    while std::time::Instant::now() < deadline {
        if live.iter().all(|j| j.result.lock().unwrap_or_else(|p| p.into_inner()).is_some()) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    Ok(live.len())
}

/// 구간에서 못 받은 조각을 뺀 시간(초). 조각은 콜렉터마다 따로라 겹칠 수 있어 합집합으로 뺀다
fn covered_secs(c: &model::RangeCoverage) -> f64 {
    let mut miss: Vec<(i64, i64)> = c.missing.iter().map(|(s, e)| ((*s).max(c.stime), (*e).min(c.etime))).filter(|(s, e)| e > s).collect();
    miss.sort_unstable();
    let (mut gone, mut end) = (0i64, i64::MIN);
    for (s, e) in miss {
        let s = s.max(end);
        if e > s {
            gone += e - s;
            end = e;
        }
    }
    ((c.etime - c.stime - gone).max(0) as f64) / 1000.0
}

/// 저장해 둔 Task 이름 규칙을 통째로 갈아 끼운다 (설정 전체를 덮지 않는다 — `save_workspaces` 와 같은 이유)
#[tauri::command]
pub async fn stats_save_rules(app: AppHandle, rules: Vec<crate::config::StatsTaskRule>) -> Result<(), String> {
    let state = app.state::<AppState>();
    let path = state.config_path.clone();
    let mut cfg = state.config.lock().await;
    cfg.stats_rules = rules
        .into_iter()
        .map(|r| crate::config::StatsTaskRule {
            name: r.name.trim().to_string(),
            patterns: r.patterns.into_iter().map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).collect(),
        })
        .filter(|r| !r.name.is_empty() && !r.patterns.is_empty())
        .collect();
    cfg.save(&path)
}

/// 원본 CSV 파일 이름 — `20261112-095012_stats-raw-shop-app.csv` (요약 CSV 와 같은 폴더·규칙)
fn raw_file_name(req: &StatsRequest, started_at: i64) -> String {
    let stamp = raw::file_stamp(started_at, req.tz_offset_ms);
    let target = req.groups.first().or(req.servers.first()).map(String::as_str).unwrap_or("target");
    format!("{stamp}_{}.csv", crate::profile_store::sanitize(&format!("stats-raw-{target}")))
}

/// 끝난 결과는 몇 개만 메모리에 둔다 — 나머지는 파일에서 다시 읽는다
fn trim_memory(st: &StatsState) {
    let mut jobs = st.jobs.lock().unwrap_or_else(|p| p.into_inner());
    let mut done: Vec<(String, i64)> = jobs
        .iter()
        .filter(|(_, j)| j.result.lock().unwrap_or_else(|p| p.into_inner()).is_some())
        .map(|(id, j)| (id.clone(), j.result.lock().unwrap_or_else(|p| p.into_inner()).as_ref().map(|r| r.finished_at).unwrap_or(0)))
        .collect();
    if done.len() <= KEEP_IN_MEMORY {
        return;
    }
    done.sort_by_key(|(_, t)| std::cmp::Reverse(*t));
    for (id, _) in done.into_iter().skip(KEEP_IN_MEMORY) {
        jobs.remove(&id);
    }
}

/// 일시정지 · 다시 · 취소
#[tauri::command]
pub async fn stats_control(app: AppHandle, id: String, action: String) -> Result<(), String> {
    let job = app.state::<StatsState>().jobs.lock().unwrap_or_else(|p| p.into_inner()).get(&id).cloned().ok_or("돌고 있는 작업이 아닙니다")?;
    match action.as_str() {
        "pause" => job.control.pause.store(true, Ordering::Relaxed),
        "resume" => job.control.pause.store(false, Ordering::Relaxed),
        "cancel" => {
            job.control.cancel.store(true, Ordering::Relaxed);
            job.control.pause.store(false, Ordering::Relaxed);
        }
        other => return Err(format!("모르는 동작: {other}")),
    }
    Ok(())
}

/// 작업 목록 — 돌고 있는 것 + 파일로 남은 것 (최근 것부터)
#[tauri::command]
pub async fn stats_jobs(app: AppHandle) -> Result<Vec<JobInfo>, String> {
    let dir = stats_dir(&app).await;
    let keep = app.state::<AppState>().config.lock().await.stats.keep_days;
    let pruned = prune(&dir, keep, local_now_ms());
    if pruned > 0 {
        log::info!("통계: 보관 {keep}일이 지난 결과 {pruned}개를 지웠다");
    }
    let mut out = list_saved(&dir);
    let st = app.state::<StatsState>();
    for (id, job) in st.jobs.lock().unwrap_or_else(|p| p.into_inner()).iter() {
        if job.result.lock().unwrap_or_else(|p| p.into_inner()).is_some() || out.iter().any(|j| j.id == *id) {
            continue;
        }
        let p = job.progress.lock().unwrap_or_else(|e| e.into_inner()).clone();
        out.push(JobInfo {
            id: id.clone(),
            title: job.request.title.clone(),
            status: job.status.lock().unwrap_or_else(|e| e.into_inner()).clone(),
            started_at: p.started_at,
            finished_at: 0,
            request: job.request.clone(),
            progress: Some(p),
            services: 0,
        });
    }
    out.sort_by_key(|j| std::cmp::Reverse(j.started_at));
    Ok(out)
}

async fn result_of(app: &AppHandle, id: &str) -> Result<Arc<StatsResult>, String> {
    if let Some(r) = app
        .state::<StatsState>()
        .jobs
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(id)
        .and_then(|j| j.result.lock().unwrap_or_else(|p| p.into_inner()).clone())
    {
        return Ok(r);
    }
    let dir = stats_dir(app).await;
    let id = id.to_string();
    let r = tokio::task::spawn_blocking(move || load(&dir, &id)).await.map_err(|e| e.to_string())??;
    Ok(Arc::new(r))
}

/// 비교 표용 결과 — 서비스마다 5분 추이·분포를 뺀 것
#[tauri::command]
pub async fn stats_result(app: AppHandle, id: String) -> Result<StatsResult, String> {
    Ok(compact(&*result_of(&app, &id).await?))
}

/// 서비스 하나의 전부 — 5분 추이·분포까지 (펼쳐 볼 때)
#[tauri::command]
pub async fn stats_service(app: AppHandle, id: String, service: String) -> Result<ServiceStats, String> {
    let r = result_of(&app, &id).await?;
    r.services.iter().find(|s| s.service == service).cloned().ok_or_else(|| format!("결과에 없는 서비스: {service}"))
}

/// 서비스 하나의 트랜잭션 CSV — 어디서 꺼냈나
#[derive(Debug, Clone, Serialize)]
pub struct RowsExport {
    /// 첫 파일 경로 (100만 줄이 넘으면 `_2.csv` … 로 이어진다)
    pub path: String,
    pub rows: u64,
    pub files: u32,
    /// `raw` = 통계 때 남긴 원본 CSV 에서 뽑음 · `collector` = 콜렉터에 다시 물음
    pub source: String,
}

/// 결과의 서비스 하나를 **트랜잭션 한 건 한 줄**로 내보낸다 (열은 원본 CSV 와 같다).
///
/// 통계 결과에는 건마다의 값이 없다(분포·표본만). 그래서
///   · 시작할 때 원본 CSV 를 남겼으면 그 파일에서 이 서비스 줄만 옮긴다 — 연결이 없어도 된다
///   · 없으면 **같은 조건으로 이 서비스만** 콜렉터에 다시 묻는다 — 통계를 돌린 콜렉터에 붙어 있어야 한다
#[tauri::command]
pub async fn stats_service_rows(app: AppHandle, id: String, service: String) -> Result<RowsExport, String> {
    let r = result_of(&app, &id).await?;
    if service == model::OTHER_SERVICE {
        return Err("여러 서비스를 합친 줄이라 트랜잭션을 가려낼 수 없습니다".into());
    }
    if r.request.is_period() {
        return Err("기간 통계는 트랜잭션 CSV 를 다시 받지 않습니다 — 기간 전체를 다시 훑어야 합니다. XLog 탭에서 시간을 좁혀 받으세요".into());
    }
    if !r.services.iter().any(|s| s.service == service) {
        return Err(format!("결과에 없는 서비스: {service}"));
    }
    let state = app.state::<AppState>();
    let export_dir = state.export_dir().await;
    let stamp = raw::file_stamp(local_now_ms(), r.request.tz_offset_ms);
    let out = export_dir.join(format!("{stamp}_{}.csv", crate::profile_store::sanitize(&format!("stats-rows-{service}"))));

    // 1) 원본 CSV 가 있으면 거기서
    if let Some(first) = r.raw_path.as_deref().map(PathBuf::from).filter(|p| p.exists()) {
        let (files, svc, out2) = (r.raw_files, service.clone(), out.clone());
        let rows = tokio::task::spawn_blocking(move || raw::extract_service(&first, files, &svc, &out2))
            .await
            .map_err(|e| e.to_string())??;
        return Ok(RowsExport { path: out.to_string_lossy().to_string(), rows, files: 1, source: "raw".into() });
    }

    // 2) 없으면 콜렉터에 — 다른 콜렉터에 붙어 있으면 엉뚱한 것을 받는다
    let now: Vec<String> = state.links().iter().map(|l| l.name.clone()).collect();
    if now.is_empty() {
        return Err("원본 CSV 가 없는 결과라 콜렉터에 다시 물어야 합니다 — 먼저 연결하세요".into());
    }
    if let Some(miss) = r.collectors.iter().find(|c| !now.contains(c)) {
        return Err(format!("통계를 돌린 콜렉터({miss})에 붙어 있지 않습니다 — 그 콜렉터에 연결한 뒤 다시 받으세요"));
    }
    let mut req = r.request.clone();
    req.services = vec![service];
    req.raw = true;
    let sink = Arc::new(raw::RawSink::create(&out)?);
    let sink2 = sink.clone();
    let app2 = app.clone();
    let run = tokio::task::spawn_blocking(move || {
        let state = app2.state::<AppState>();
        engine::run(&state, &req, &Control::default(), Some(&sink2), &|_p: Progress| {}).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?;
    let (path, rows, files, err) = sink.finish();
    run?;
    if let Some(e) = err {
        return Err(e);
    }
    Ok(RowsExport { path, rows, files, source: "collector".into() })
}

/// 남긴 결과를 지운다 (돌고 있는 작업은 지우지 않는다 — 먼저 취소한다)
#[tauri::command]
pub async fn stats_delete(app: AppHandle, id: String) -> Result<(), String> {
    let st = app.state::<StatsState>();
    {
        let mut jobs = st.jobs.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(j) = jobs.get(&id) {
            if j.result.lock().unwrap_or_else(|p| p.into_inner()).is_none() {
                return Err("돌고 있는 작업입니다 — 먼저 취소하세요".into());
            }
        }
        jobs.remove(&id);
    }
    if !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err(format!("잘못된 통계 결과 이름: {id}"));
    }
    let dir = stats_dir(&app).await;
    for p in [result_path(&dir, &id), meta_path(&dir, &id)] {
        let _ = std::fs::remove_file(p);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn 보관_일수가_지난_결과만_지운다() {
        let dir = std::env::temp_dir().join(format!("nscouter-stats-prune-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let day = 86_400_000i64;
        let now = 100 * day;
        for (id, at) in [("old-1", now - 40 * day), ("new-1", now - 10 * day)] {
            let r = super::model::StatsResult { id: id.into(), started_at: at, finished_at: at, ..Default::default() };
            super::save(&dir, &r).unwrap();
        }
        assert_eq!(super::prune(&dir, 0, now), 0, "0 이면 지우지 않는다");
        assert_eq!(super::prune(&dir, 30, now), 1);
        let left: Vec<String> = super::list_saved(&dir).into_iter().map(|j| j.id).collect();
        assert_eq!(left, vec!["new-1".to_string()]);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn 받은_시간은_못_받은_조각의_합집합을_뺀다() {
        let c = super::model::RangeCoverage {
            stime: 0,
            etime: 600_000,
            missing: vec![(0, 300_000), (0, 300_000), (200_000, 400_000)],
            ..Default::default()
        };
        assert_eq!(super::covered_secs(&c), 200.0, "0~400초가 빠졌다 — 두 콜렉터가 같은 조각을 놓쳐도 한 번만");
        assert_eq!(super::covered_secs(&super::model::RangeCoverage { stime: 0, etime: 60_000, ..Default::default() }), 60.0);
    }

    use super::*;

    fn sample_result(id: &str) -> StatsResult {
        let mut book = model::Book::default();
        let x = crate::scouter::pack::XLogPack { txid: 1, end_time: 600_000, elapsed: 120, ..Default::default() };
        book.by_service.entry("/a".into()).or_default().0.add(&x, || model::Sample {
            txid: "1".into(),
            date: "20261112".into(),
            end_time: 600_000,
            elapsed: 120,
            error: false,
            obj_hash: 7,
        });
        StatsResult { id: id.into(), status: "done".into(), services: book.finish(60.0, 60.0, &[60.0]), ..StatsResult::default() }
    }

    #[test]
    fn 남긴_결과를_다시_읽고_목록에_보인다() {
        let dir = std::env::temp_dir().join(format!("nscouter-stats-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let r = sample_result("123-0");
        save(&dir, &r).unwrap();
        assert_eq!(load(&dir, "123-0").unwrap(), r);
        let list = list_saved(&dir);
        assert_eq!(list.len(), 1);
        assert_eq!((list[0].id.as_str(), list[0].services), ("123-0", 1));
        assert!(load(&dir, "../etc").is_err(), "경로가 섞인 이름은 안 받는다");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn 비교_표용_결과는_추이와_분포를_뺀다() {
        let r = sample_result("1-0");
        assert!(!r.services[0].current.as_ref().unwrap().series.is_empty());
        let c = compact(&r);
        let s = c.services[0].current.as_ref().unwrap();
        assert!(s.series.is_empty() && s.dist.is_empty());
        assert_eq!(s.count, 1, "숫자는 그대로");
        assert_eq!(s.slowest.len(), 1, "느린 트랜잭션은 표에서 바로 연다 — 남긴다");
    }
}

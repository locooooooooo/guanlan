//! REST 路由与统一错误包络（REST、SSE 与静态资源）。
//!
//! 路由清单见 `contract-query-api.md` §1（核心只读端点）与 §2（写入、长任务与检索端点）。
//! 处理器解析请求参数（query string / path）→ 调 `core::query` /
//! `core::application` → `Json(响应 DTO)`；错误经 [`ApiError`] 统一转包络
//! （契约 §0.2 六个错误码加本地扩展码，index_generation 按当前代际补齐）。`guanlan-core`
//! 不依赖 HTTP 框架，故 IntoResponse 在本模块用本地新类型 [`ApiError`]
//! 实现，而非直接为 `GuanlanError` 实现（避免违反孤儿规则）。
//!
//! 查询执行形态（有界查询通道）：rusqlite 连接是 `Send + !Sync`，
//! 不再全局共享一把互斥锁——[`query_exec::QueryExecutor`] 维护独立只读连接池，
//! 许可数 = 连接数，排队长度/排队 deadline 双上限，饱和确定性返回 INDEX_BUSY；
//! 查询在 `tokio::task::spawn_blocking` 的阻塞线程池执行；请求断开/执行超时
//! 经 progress handler + interrupt 打断；错误包络 generation 取执行器缓存
//! （异步线程不抢数据库锁）。详见 [`query_exec`] 模块注释。
//!
//! 静态资源：`dist` 目录存在才挂载（`GUANLAN_DIST_DIR` → 可执行文件同级 `dist/`，
//! 见 runtime::resolve_dist_dir）；未挂载或未知 `/api/*` 路径一律走统一错误包络
//! 的 404。SSE（/api/v1/stream）与索引任务端点（/api/v1/index-jobs、/api/v1/jobs/{job_id}）
//! 均已就位（契约 §2.1、§2.2）；仅 /api/v1/graph 预留为 501 桩（契约 §2.3）。

mod projects_api;
pub mod query_exec;
pub mod range;
pub mod response_budget;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use axum::body::Body;
use axum::extract::rejection::JsonRejection;
use axum::extract::{Path, Query, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use tokio_util::io::ReaderStream;
use tower::ServiceExt;
use tower_http::cors::{AllowOrigin, CorsLayer};
use tower_http::services::{ServeDir, ServeFile};

use guanlan_core::application;
use guanlan_core::application::BootstrapQuery;
use guanlan_core::dto::{
    BatchFileMutationResponse, BootstrapResponse, CheckpointAccepted, CheckpointsPage,
    ContextResponse, CreateDispatchRequest, CreateDocumentResponse, CrossSearchResponse,
    DecisionsResponse, DispatchDetailResponse, DispatchesListResponse, DraftContentResponse,
    DraftsPage, EventDaysResult, EventPage, EventTimeRangeResponse, FileDetailResponse,
    FileMutationResponse, FileRevisionsResponse, FileSummaryPage, FileSummaryResponse,
    FolderListResponse, FolderMutationResponse, IndexJobAccepted, IndexJobRequest,
    IndexJobStatusResponse, InstallSkillRequest, InstallSkillResponse, JobAccepted, MountAccepted,
    MountListResponse, MountedFilesResponse, PendingDecisionsResponse, ProposalAccepted,
    RelationsResponse, ReportDispatchResultRequest, ResolveAccepted, ResumeContextResponse,
    ReviewBoardResponse, StateOverviewResponse, StatementsResponse, StorageStatsResponse,
    TasksResponse, TransitionDispatchRequest, UpdateStoragePolicyResponse,
    WorkspaceConstitutionResponse, WorkspaceResumeContextResponse,
};
use guanlan_core::error::GuanlanError;
use guanlan_core::index::collector;
use guanlan_core::index::file_format::{FileFormat, FormatClass};
use guanlan_core::index::file_ops::{
    BatchMoveFilesInput, BatchTrashFilesInput, CreateDocumentInput, CreateFolderInput,
    MoveFileInput, MoveFolderInput, RenameFileInput, RenameFolderInput, TrashFileInput,
    TrashFolderInput,
};
use guanlan_core::query;

use crate::index_jobs::{BatchFileOpCommand, FileOpCommand, FolderOpCommand, JobKind};

pub use query_exec::QueryExecutor;
pub use response_budget::ResponseBudget;

/// 运行时控制状态：记录实例模式、最近活动时间及无头礼让停机触发器。
pub struct RuntimeControl {
    pub mode: crate::runtime::registry::RuntimeMode,
    pub endpoint: String,
    pub started_at_ms: u64,
    pub last_activity_ms: std::sync::atomic::AtomicU64,
    pub yield_tx: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    pub deep_link_tx: Option<tokio::sync::mpsc::UnboundedSender<crate::deep_link::GuanlanDeepLink>>,
}

tokio::task_local! {
    static REQUEST_ROOT_KEY: Option<String>;
}

fn current_request_root_key() -> Option<String> {
    REQUEST_ROOT_KEY.try_with(|v| v.clone()).ok().flatten()
}

/// 应用状态：有界查询执行器（连接池）+ 实例身份 + dist 目录（None=不挂静态资源）
#[derive(Clone)]
pub struct AppState {
    /// 有界查询执行通道（独立只读连接池 + 准入/取消/generation 缓存）
    pub exec: Arc<QueryExecutor>,
    /// 响应字节预算（内联正文的读取/转换/序列化/发送全生命周期）
    pub budget: Arc<ResponseBudget>,
    pub(crate) instance_id: String,
    pub(crate) dist: Option<PathBuf>,
    pub(crate) jobs: crate::index_jobs::IndexJobManager,
    pub(crate) watcher: Option<crate::watcher::WatcherHandle>,
    pub(crate) notices: Option<crate::runtime::NoticeHub>,
    pub(crate) mounts: Arc<crate::mounts::MountRegistry>,
    pub(crate) projects: Option<Arc<crate::projects::ProjectHub>>,
    pub(crate) runtime_ctl: Option<Arc<RuntimeControl>>,
}

impl AppState {
    pub(crate) fn active_exec(&self) -> Arc<QueryExecutor> {
        if let Some(hub) = &self.projects {
            if let Some(rk) = current_request_root_key() {
                if let Ok((rt, _)) = hub.get_runtime(&rk) {
                    return Arc::clone(&rt.exec);
                }
            }
            if let Some(rt) = hub.active_runtime() {
                return Arc::clone(&rt.exec);
            }
        }
        Arc::clone(&self.exec)
    }

    pub(crate) fn active_jobs(&self) -> crate::index_jobs::IndexJobManager {
        if let Some(hub) = &self.projects {
            if let Some(rk) = current_request_root_key() {
                if let Ok((rt, _)) = hub.get_runtime(&rk) {
                    return rt.jobs.clone();
                }
            }
            if let Some(rt) = hub.active_runtime() {
                return rt.jobs.clone();
            }
        }
        self.jobs.clone()
    }

    pub(crate) fn active_watcher(&self) -> Option<crate::watcher::WatcherHandle> {
        if let Some(hub) = &self.projects {
            if let Some(rk) = current_request_root_key() {
                if let Ok((rt, _)) = hub.get_runtime(&rk) {
                    return rt.watcher.clone();
                }
            }
            if let Some(rt) = hub.active_runtime() {
                return rt.watcher.clone();
            }
        }
        self.watcher.clone()
    }

    pub(crate) fn active_mounts(&self) -> Arc<crate::mounts::MountRegistry> {
        if let Some(hub) = &self.projects {
            if let Some(rk) = current_request_root_key() {
                if let Ok((rt, _)) = hub.get_runtime(&rk) {
                    return Arc::clone(&rt.mounts);
                }
            }
            if let Some(rt) = hub.active_runtime() {
                return Arc::clone(&rt.mounts);
            }
        }
        Arc::clone(&self.mounts)
    }

    pub(crate) fn require_active_writable(&self) -> Result<(), ApiError> {
        if let Some(hub) = &self.projects {
            let readonly = if let Some(rk) = current_request_root_key() {
                hub.get_runtime(&rk).map(|(_, ro)| ro).unwrap_or(false)
            } else {
                hub.is_active_readonly()
            };
            if readonly {
                return Err(ApiError::with_generation(
                    GuanlanError::CrossWorkspaceForbidden(
                        "当前项目已开启只读归档保护，禁止写入/重命名/移动/回收站操作（可在项目菜单关闭只读保护）"
                            .to_owned(),
                    ),
                    self,
                ));
            }
        }
        Ok(())
    }
}

/// 业务错误 → HTTP 响应的本地包裹（统一错误包络，契约 §0.2）。
pub struct ApiError {
    err: GuanlanError,
    index_generation: Option<u64>,
}

impl From<GuanlanError> for ApiError {
    fn from(e: GuanlanError) -> Self {
        Self {
            err: e,
            index_generation: None,
        }
    }
}

impl ApiError {
    fn with_generation(err: GuanlanError, state: &AppState) -> Self {
        Self {
            err,
            index_generation: state.active_exec().cached_generation(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = StatusCode::from_u16(self.err.http_status())
            .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response =
            (status, Json(self.err.to_envelope(self.index_generation))).into_response();
        if matches!(self.err, GuanlanError::IndexBusy) {
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from_static("2"));
        }
        response
    }
}

async fn run_query<T, F>(state: &AppState, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce(&guanlan_core::storage::ReadonlyStore) -> Result<T, GuanlanError> + Send + 'static,
{
    let exec = state.active_exec();
    exec.run(f).await.map_err(|err| ApiError {
        err,
        index_generation: exec.cached_generation(),
    })
}

/// 组装 /api/v1 路由（业务、长任务与检索端点齐备，仅 graph 维持 501 桩；
/// dist 存在才挂静态资源）。
pub fn build_router(state: AppState) -> Router {
    let api: Router<AppState> = Router::new()
        .route("/api/v1/bootstrap", get(bootstrap))
        .route("/api/v1/status", get(status))
        .route("/api/v1/files", get(files))
        .route("/api/v1/events", get(events))
        .route("/api/v1/events/days", get(event_days))
        .route("/api/v1/events/range", get(event_range))
        .route("/api/v1/files/{file_id}/revisions", get(file_revisions))
        .route("/api/v1/files/{file_id}/detail", get(file_detail))
        .route("/api/v1/files/{file_id}/rename", post(file_rename))
        .route("/api/v1/files/{file_id}/move", post(file_move))
        .route("/api/v1/files/{file_id}/trash", post(file_trash))
        .route("/api/v1/files/create", post(file_create))
        .route("/api/v1/files/batch-move", post(files_batch_move))
        .route("/api/v1/files/batch-trash", post(files_batch_trash))
        .route("/api/v1/files/{file_id}/poster", get(file_poster))
        .route(
            "/api/v1/files/{file_id}/current-media",
            get(file_current_media),
        )
        .route("/api/v1/folders", get(folders_list).post(folder_create))
        .route("/api/v1/folders/rename", post(folder_rename))
        .route("/api/v1/folders/move", post(folder_move))
        .route("/api/v1/folders/trash", post(folder_trash))
        .route(
            "/api/v1/revisions/{revision_id}/content",
            get(revision_content),
        )
        .route(
            "/api/v1/revisions/{revision_id}/preview",
            get(revision_preview),
        )
        .route(
            "/api/v1/revisions/{revision_id}/thumbnail",
            get(revision_thumbnail),
        )
        .route(
            "/api/v1/revisions/{revision_id}/office",
            get(revision_office),
        )
        .route("/api/v1/revisions/{revision_id}/pdf", get(revision_pdf))
        .route("/api/v1/decisions", get(decisions))
        .route("/api/v1/relations", get(relations))
        .route("/api/v1/git/commits", get(git_commits))
        .route("/api/v1/reading-state", get(reading_state_list))
        .route("/api/v1/reading-state/batch", post(reading_state_batch))
        .route("/api/v1/storage/stats", get(storage_stats))
        .route("/api/v1/storage/policy", post(storage_policy_update))
        .route("/api/v1/storage/integrity", get(storage_integrity))
        .route("/api/v1/storage/backups", get(storage_backups))
        .route("/api/v1/storage/gc", post(storage_gc))
        .route(
            "/api/v1/storage/diagnostic-zip",
            get(storage_diagnostic_zip_download).post(storage_diagnostic_zip_export),
        )
        .route("/api/v1/export/workspace", post(export_workspace_open))
        .route("/api/v1/stream", get(stream))
        .route("/api/v1/state-overview", get(state_overview))
        .route("/api/v1/statements", get(statements_list))
        .route(
            "/api/v1/decisions/{statement_id}/resolve",
            post(decision_resolve),
        )
        .route(
            "/api/v1/revision-proposals",
            get(revision_proposals_list).post(revision_proposals_create),
        )
        .route(
            "/api/v1/revision-proposals/{draft_id}/content",
            get(revision_proposals_content),
        )
        .route(
            "/api/v1/revision-proposals/{draft_id}/adopt",
            post(revision_proposals_adopt),
        )
        .route(
            "/api/v1/revision-proposals/{draft_id}/dismiss",
            post(revision_proposals_dismiss),
        )
        .route(
            "/api/v1/checkpoints",
            get(checkpoints_list).post(checkpoint_commit),
        )
        .route(
            "/api/v1/initiatives/{initiative_id}/tasks",
            get(initiative_tasks),
        )
        .route(
            "/api/v1/initiatives/{initiative_id}/resume-context",
            get(resume_context),
        )
        .route(
            "/api/v1/initiatives/{initiative_id}/archive",
            post(initiative_archive),
        )
        .route(
            "/api/v1/initiatives/{initiative_id}/reopen",
            post(initiative_reopen),
        )
        .route(
            "/api/v1/initiative-candidates",
            get(initiative_candidates_list),
        )
        .route(
            "/api/v1/initiative-candidates/{candidate_id}/adopt",
            post(initiative_candidate_adopt),
        )
        .route(
            "/api/v1/initiative-candidates/{candidate_id}/dismiss",
            post(initiative_candidate_dismiss),
        )
        .route(
            "/api/v1/initiative-candidates/{candidate_id}/members/{file_id}/exclude",
            post(initiative_candidate_exclude),
        )
        .route("/api/v1/diff", post(diff))
        .route("/api/v1/context", post(context))
        .route("/api/v1/mcp/host-config", post(mcp_host_config))
        .route("/api/v1/mcp/install-skill", post(mcp_install_skill))
        .route(
            "/api/v1/dispatches",
            get(dispatches_list).post(dispatches_create),
        )
        .route("/api/v1/dispatches/{dispatch_id}", get(dispatches_detail))
        .route(
            "/api/v1/dispatches/{dispatch_id}/transition",
            post(dispatches_transition),
        )
        .route(
            "/api/v1/dispatches/{dispatch_id}/report",
            post(dispatches_report),
        )
        .route(
            "/api/v1/dispatches/{dispatch_id}/launch",
            post(dispatches_launch),
        )
        .route(
            "/api/v1/dispatches/{dispatch_id}/wake",
            post(dispatches_wake),
        )
        .route(
            "/api/v1/dispatches/{dispatch_id}/open-in-orca",
            post(dispatches_open_in_orca),
        )
        .route("/api/v1/orca/status", get(orca_status_get))
        .route("/api/v1/dispatch/adapters", get(dispatch_adapters_list))
        .route(
            "/api/v1/workspace/resume-context",
            get(workspace_resume_context_handler),
        )
        .route(
            "/api/v1/workspace/pending-decisions",
            get(workspace_pending_decisions_handler),
        )
        .route(
            "/api/v1/workspace/constitution",
            get(workspace_constitution_handler),
        )
        .route("/api/v1/review-board", get(review_board))
        .route(
            "/api/v1/review-board/{initiative_id}/repair-orphan",
            post(review_board_repair_orphan),
        )
        .route("/api/v1/audit/ledger", get(audit_ledger))
        .route("/api/v1/capsules/preview", post(capsule_preview))
        .route("/api/v1/capsules/export", post(capsule_export))
        .route("/api/v1/capsules/inspect", post(capsule_inspect))
        .route("/api/v1/capsules/file", post(capsule_file))
        .route("/api/v1/summary/{file_id}", get(file_summary))
        .route("/api/v1/index-jobs", post(index_jobs))
        .route("/api/v1/jobs/{job_id}", get(job_status))
        .route("/api/v1/jobs/{job_id}/cancel", post(job_cancel))
        .route("/api/v1/jobs/{job_id}/result", get(job_result))
        .route("/api/v1/search", get(search))
        .route("/api/v1/search/rebuild", post(search_rebuild))
        .route("/api/v1/mounts", get(mounts_list).post(mounts_mount))
        .route(
            "/api/v1/mounts/{mount_id}",
            axum::routing::delete(mounts_unmount),
        )
        .route("/api/v1/mounts/{mount_id}/files", get(mounts_files))
        .route("/api/v1/search/cross", get(search_cross))
        .route("/api/v1/graph", get(graph))
        .route(
            "/api/v1/workspaces/ensure-mounted",
            post(workspaces_ensure_mounted),
        )
        .route(
            "/api/v1/runtime/yield-headless",
            post(runtime_yield_headless),
        )
        .route("/api/v1/runtime/deep-link", post(runtime_deep_link))
        .merge(projects_api::projects_routes());

    let dist = state.dist.clone();
    let router: Router<AppState> = match dist.as_deref() {
        Some(dist_dir) if dist_dir.is_dir() => {
            let serve = ServeDir::new(dist_dir)
                .append_index_html_on_directories(true)
                .fallback(ServeFile::new(dist_dir.join("index.html")));
            let state_for_fallback = state.clone();
            api.fallback_service(tower::service_fn(move |req: Request| {
                let serve = serve.clone();
                let state = state_for_fallback.clone();
                async move {
                    if req.uri().path().starts_with("/api/") || req.uri().path() == "/api" {
                        return Ok(ApiError::with_generation(
                            GuanlanError::NotFound("未知路由".to_owned()),
                            &state,
                        )
                        .into_response());
                    }
                    serve
                        .oneshot(req)
                        .await
                        .map(|resp| resp.map(Body::new))
                        .map_err(|e| match e {})
                }
            }))
        }
        _ => api.fallback(fallback_not_found),
    };
    router
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            scope_root_key_middleware,
        ))
        .with_state(state)
}

async fn scope_root_key_middleware(
    State(state): State<AppState>,
    req: Request,
    next: axum::middleware::Next,
) -> Response {
    if let Some(ctl) = &state.runtime_ctl {
        ctl.last_activity_ms.store(
            crate::runtime::registry::now_epoch_ms_u64(),
            std::sync::atomic::Ordering::Relaxed,
        );
    }
    let path = req.uri().path();
    let is_control_route = path == "/api/v1/workspaces/ensure-mounted"
        || path == "/api/v1/runtime/yield-headless"
        || path == "/api/v1/runtime/deep-link";
    if is_control_route {
        return next.run(req).await;
    }
    let raw_key = req
        .headers()
        .get("x-guanlan-root-key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let Some(rk) = raw_key else {
        return next.run(req).await;
    };
    if rk.len() != 16 || !rk.bytes().all(|b| b.is_ascii_hexdigit()) {
        return ApiError::from(GuanlanError::BadRequest(format!(
            "X-Guanlan-Root-Key 格式无效，期望 16 位十六进制：{rk}"
        )))
        .into_response();
    }
    if let Some(hub) = &state.projects {
        if hub.get_runtime(&rk).is_err() {
            return ApiError::from(GuanlanError::NotFound(format!(
                "WORKSPACE_NOT_MOUNTED: 工作区 {rk} 未在当前实例挂载"
            )))
            .into_response();
        }
    } else {
        let primary_key = state
            .exec
            .run(|store| Ok(store.workspace()?.root_key.clone()))
            .await;
        match primary_key {
            Ok(actual) if actual == rk => {}
            Ok(_) => {
                return ApiError::from(GuanlanError::NotFound(format!(
                    "WORKSPACE_NOT_MOUNTED: 工作区 {rk} 未在当前实例挂载"
                )))
                .into_response();
            }
            Err(err) => return ApiError::from(err).into_response(),
        }
    }
    REQUEST_ROOT_KEY.scope(Some(rk), next.run(req)).await
}

async fn fallback_not_found(State(state): State<AppState>) -> ApiError {
    ApiError::with_generation(GuanlanError::NotFound("未知路由".to_owned()), &state)
}

/// 桌面壳模式路由：在 [`build_router`] 之上放行跨源读取——WebView 页面源是
/// `http(s)://tauri.localhost`（Tauri v2 Windows 缺省），API 在 `127.0.0.1` 环回端口，
/// 属跨源；开发期 Vite (localhost:*) 代理也一并放行便于调试。
/// 只读语义对应的方法集；不带凭据（凭据不放进命令行或 URL）。
pub fn build_router_with_desktop_cors(state: AppState) -> Router {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::predicate(|origin, _| {
            let Ok(o) = origin.to_str() else { return false };
            o == "http://tauri.localhost"
                || o == "https://tauri.localhost"
                || o.starts_with("http://localhost:")
                || o.starts_with("http://127.0.0.1:")
        }))
        .allow_methods([
            axum::http::Method::GET,
            axum::http::Method::HEAD,
            axum::http::Method::POST,
            axum::http::Method::OPTIONS,
        ])
        .allow_headers([
            header::ACCEPT,
            header::CONTENT_TYPE,
            header::RANGE,
            header::IF_NONE_MATCH,
            header::IF_RANGE,
        ])
        .expose_headers([
            header::CONTENT_RANGE,
            header::CONTENT_LENGTH,
            header::ACCEPT_RANGES,
            header::ETAG,
        ]);
    build_router(state).layer(cors)
}

fn param<'m>(params: &'m HashMap<String, String>, key: &str) -> Option<&'m str> {
    params
        .get(key)
        .map(String::as_str)
        .filter(|v| !v.is_empty())
}

fn parse_kinds(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect()
}

fn parse_format(raw: Option<&str>) -> Option<String> {
    raw.map(|s| s.trim().to_ascii_lowercase()).filter(|s| {
        !s.is_empty()
            && s.len() <= 32
            && s.bytes().all(|b| {
                b.is_ascii_lowercase()
                    || b.is_ascii_digit()
                    || matches!(b, b'_' | b'-' | b'+' | b':')
            })
    })
}

fn parse_order(raw: Option<&str>) -> query::EventOrder {
    if raw == Some("observed") {
        query::EventOrder::Observed
    } else {
        query::EventOrder::Occurred
    }
}

fn parse_granularity(raw: Option<&str>) -> query::EventGranularity {
    match raw {
        Some("week") => query::EventGranularity::Week,
        Some("month") => query::EventGranularity::Month,
        _ => query::EventGranularity::Day,
    }
}

fn parse_revision_order(raw: Option<&str>) -> query::RevisionOrder {
    if raw == Some("seq_asc") {
        query::RevisionOrder::SeqAsc
    } else {
        query::RevisionOrder::SeqDesc
    }
}

fn parse_limit(params: &HashMap<String, String>, key: &str) -> Option<u32> {
    param(params, key)
        .and_then(|v| v.parse::<i64>().ok())
        .map(|v| v.max(0) as u32)
}

fn parse_undated(raw: Option<&str>) -> bool {
    raw == Some("1")
}

fn parse_include(raw: Option<&str>) -> Vec<query::RevisionIncludeSection> {
    raw.unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter_map(|s| match s {
            "events" => Some(query::RevisionIncludeSection::Events),
            "statements" => Some(query::RevisionIncludeSection::Statements),
            "edges" => Some(query::RevisionIncludeSection::Edges),
            "aliases" => Some(query::RevisionIncludeSection::Aliases),
            _ => None,
        })
        .collect()
}

async fn bootstrap(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<BootstrapResponse>, ApiError> {
    let mut q = BootstrapQuery::default();
    if let Some(v) = parse_limit(&params, "days_limit") {
        q.days_limit = v;
    }
    if let Some(v) = parse_limit(&params, "days_samples") {
        q.days_samples = v;
    }
    q.days_granularity = parse_granularity(param(&params, "days_granularity"));
    if let Some(v) = parse_limit(&params, "files_page_size") {
        q.files_page_size = v;
    }
    if let Some(v) = parse_limit(&params, "events_limit") {
        q.events_limit = v;
    }
    let mut resp = run_query(&state, move |store| application::bootstrap(store, &q)).await?;
    if state.active_jobs().has_active() {
        resp.config.runtime_status.service_state = "reconciling".to_owned();
    }
    Ok(Json(resp))
}

async fn status(State(state): State<AppState>) -> Result<Response, ApiError> {
    let mut resp = run_query(&state, application::status).await?;
    resp.instance_id = state.instance_id.clone();
    let active = state.active_jobs().active_jobs();
    resp.active_jobs = active
        .iter()
        .filter_map(|job| serde_json::to_value(job.to_response()).ok())
        .collect();
    resp.skipped_dirs = state.active_jobs().latest_skipped_dirs();
    let l4a = run_query(&state, query::l4a_progress).await?;
    resp.l4a_progress = guanlan_core::dto::L4aProgress {
        done: l4a.done,
        total: l4a.total,
        percent: l4a.percent,
        queue_depth: l4a.queue_depth,
    };
    match state.active_watcher().as_ref() {
        Some(handle) => {
            resp.watcher = guanlan_core::dto::WatcherStatus {
                enabled: handle.enabled,
                last_poll_at: handle.last_poll_at(),
                changed_paths_pending: handle.changed_paths_pending() as u32,
                l4a_queue_depth: l4a.queue_depth,
            };
        }
        None => {
            resp.watcher = guanlan_core::dto::WatcherStatus {
                enabled: false,
                last_poll_at: None,
                changed_paths_pending: 0,
                l4a_queue_depth: l4a.queue_depth,
            };
        }
    }
    let mut response = Json(resp).into_response();
    response.headers_mut().insert(
        header::HeaderName::from_static("x-guanlan-service"),
        HeaderValue::from_static("1"),
    );
    if let Ok(pid_val) = HeaderValue::from_str(&std::process::id().to_string()) {
        response
            .headers_mut()
            .insert(header::HeaderName::from_static("x-guanlan-pid"), pid_val);
    }
    Ok(response)
}

#[derive(Debug, serde::Deserialize)]
struct EnsureMountedBody {
    root_path: String,
}

async fn workspaces_ensure_mounted(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    body: Result<Json<EnsureMountedBody>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let secret = headers
        .get("x-guanlan-runtime-secret")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !crate::runtime::registry::verify_runtime_secret(secret) {
        return Err(ApiError::from(GuanlanError::CrossWorkspaceForbidden(
            "RUNTIME_SECRET_INVALID: 缺少或无效的 X-Guanlan-Runtime-Secret".to_owned(),
        )));
    }
    let Json(req) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let Some(hub) = &state.projects else {
        return Err(ApiError::from(GuanlanError::NotImplemented(
            "当前服务未启用多项目并存中枢",
        )));
    };
    let (root_key, already_mounted) = hub.ensure_mounted(&req.root_path).await?;
    if let Some(ctl) = &state.runtime_ctl {
        let _ = crate::runtime::registry::register_or_update_instance(
            crate::runtime::registry::RuntimeInstanceEntry {
                instance_id: state.instance_id.clone(),
                pid: std::process::id(),
                mode: ctl.mode,
                endpoint: ctl.endpoint.clone(),
                started_at_ms: ctl.started_at_ms,
                heartbeat_at_ms: crate::runtime::registry::now_epoch_ms_u64(),
                workspaces: hub.mounted_workspaces(),
            },
        );
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "root_key": root_key,
        "already_mounted": already_mounted,
    })))
}

async fn runtime_yield_headless(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let secret = headers
        .get("x-guanlan-runtime-secret")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !crate::runtime::registry::verify_runtime_secret(secret) {
        return Err(ApiError::from(GuanlanError::CrossWorkspaceForbidden(
            "RUNTIME_SECRET_INVALID: 缺少或无效的 X-Guanlan-Runtime-Secret".to_owned(),
        )));
    }
    let Some(ctl) = &state.runtime_ctl else {
        return Err(ApiError::from(GuanlanError::Conflict(
            "当前实例不是可礼让的后台无头服务".to_owned(),
        )));
    };
    if ctl.mode != crate::runtime::registry::RuntimeMode::HeadlessServe {
        return Err(ApiError::from(GuanlanError::Conflict(
            "当前实例不是 headless_serve 模式，拒绝礼让退出".to_owned(),
        )));
    }
    if let Some(tx) = ctl.yield_tx.lock().expect("礼让信号锁").take() {
        let _ = tx.send(());
    }
    Ok(Json(serde_json::json!({
        "ok": true,
        "yielding": true,
        "instance_id": state.instance_id,
    })))
}

#[derive(Debug, serde::Deserialize)]
struct DeepLinkForwardBody {
    url: String,
}

async fn runtime_deep_link(
    State(state): State<AppState>,
    headers: axum::http::HeaderMap,
    body: Result<Json<DeepLinkForwardBody>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let secret = headers
        .get("x-guanlan-runtime-secret")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !crate::runtime::registry::verify_runtime_secret(secret) {
        return Err(ApiError::from(GuanlanError::CrossWorkspaceForbidden(
            "RUNTIME_SECRET_INVALID: 缺少或无效的 X-Guanlan-Runtime-Secret".to_owned(),
        )));
    }
    let Json(req) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let parsed = crate::deep_link::parse_guanlan_deep_link(&req.url)?;
    let Some(ctl) = &state.runtime_ctl else {
        return Err(ApiError::from(GuanlanError::Conflict(
            "当前服务实例未开启深链控制".to_owned(),
        )));
    };
    let Some(tx) = &ctl.deep_link_tx else {
        return Err(ApiError::from(GuanlanError::Conflict(
            "当前实例不是带桌面窗口的运行模式".to_owned(),
        )));
    };
    tx.send(parsed.clone())
        .map_err(|_| ApiError::from(GuanlanError::Internal("桌面窗口深链通道已关闭".to_owned())))?;
    Ok(Json(serde_json::json!({
        "ok": true,
        "deep_link": parsed,
    })))
}

async fn storage_stats(
    State(state): State<AppState>,
) -> Result<Json<StorageStatsResponse>, ApiError> {
    let resp = run_query(&state, application::storage_stats).await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct UpdateStoragePolicyBody {
    text_max_mib: u64,
    binary_max_mib: u64,
}

async fn storage_policy_update(
    State(state): State<AppState>,
    body: Result<Json<UpdateStoragePolicyBody>, JsonRejection>,
) -> Result<Json<UpdateStoragePolicyResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let reply_rx = state
        .active_jobs()
        .update_storage_policy(req.text_max_mib, req.binary_max_mib)
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(5))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("存储策略更新任务失败: {e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn storage_integrity(
    State(state): State<AppState>,
) -> Result<Json<guanlan_core::storage::maintenance::BlobIntegrityReport>, ApiError> {
    let report = run_query(
        &state,
        guanlan_core::storage::maintenance::verify_blobs_integrity,
    )
    .await?;
    Ok(Json(report))
}

async fn storage_backups(
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let payload = run_query(&state, |store| {
        let items = guanlan_core::storage::migration::list_migration_backups(store.data_dir())?;
        Ok(serde_json::json!({
            "ok": true,
            "schema_version": store.schema_version()?,
            "supported_max_schema_version": guanlan_core::storage::migration::CURRENT_SCHEMA_VERSION,
            "max_retained": guanlan_core::storage::migration::MAX_MIGRATION_BACKUPS,
            "items": items,
        }))
    })
    .await?;
    Ok(Json(payload))
}

async fn storage_gc(
    State(state): State<AppState>,
    body: Result<Json<guanlan_core::storage::maintenance::StorageGcRequest>, JsonRejection>,
) -> Result<Json<guanlan_core::storage::maintenance::StorageGcResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    if req.dry_run {
        let resp = run_query(&state, move |store| {
            guanlan_core::storage::maintenance::plan_storage_gc(store, &req)
        })
        .await?;
        return Ok(Json(resp));
    }
    let reply_rx = state
        .active_jobs()
        .run_storage_gc(req)
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(30))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("存储瘦身任务失败: {e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn export_workspace_open(
    State(state): State<AppState>,
    body: Result<
        Json<guanlan_core::storage::maintenance::WorkspaceOpenExportRequest>,
        JsonRejection,
    >,
) -> Result<Json<guanlan_core::storage::maintenance::WorkspaceOpenExportResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let resp = run_query(&state, move |store| {
        guanlan_core::storage::maintenance::export_workspace_open_archive(store, &req)
    })
    .await?;
    Ok(Json(resp))
}

async fn reading_state_list(
    State(state): State<AppState>,
) -> Result<Json<guanlan_core::dto::ReadingStateListResponse>, ApiError> {
    let resp = run_query(&state, query::reading_states).await?;
    Ok(Json(resp))
}

async fn reading_state_batch(
    State(state): State<AppState>,
    body: Result<Json<guanlan_core::dto::ReadingStateBatchRequest>, JsonRejection>,
) -> Result<Json<guanlan_core::dto::ReadingStateBatchResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let reply_rx = state
        .active_jobs()
        .batch_reading_state(req)
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(30))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("批量更新已读基线失败: {e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

#[derive(Debug, serde::Deserialize, Default)]
struct DiagnosticZipBody {
    #[serde(default)]
    output_path: Option<String>,
}

async fn storage_diagnostic_zip_export(
    State(state): State<AppState>,
    body: Option<Json<DiagnosticZipBody>>,
) -> Result<Json<guanlan_core::storage::maintenance::DiagnosticZipResponse>, ApiError> {
    let out = body.and_then(|Json(b)| b.output_path);
    let resp = run_query(&state, move |store| {
        guanlan_core::storage::maintenance::export_diagnostic_zip(store, out.as_deref())
    })
    .await?;
    Ok(Json(resp))
}

async fn storage_diagnostic_zip_download(
    State(state): State<AppState>,
) -> Result<Response, ApiError> {
    let (zip_bytes, _receipt) = run_query(
        &state,
        guanlan_core::storage::maintenance::build_diagnostic_zip_bytes,
    )
    .await?;
    let mut resp = Response::new(Body::from(zip_bytes));
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/zip"),
    );
    resp.headers_mut().insert(
        header::CONTENT_DISPOSITION,
        header::HeaderValue::from_static("attachment; filename=\"guanlan-diagnostic.zip\""),
    );
    Ok(resp)
}

async fn files(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<FileSummaryPage>, ApiError> {
    let q = query::FileListQuery {
        omit_facets: param(&params, "facets") == Some("0"),
        cursor: param(&params, "cursor").map(str::to_owned),
        limit: parse_limit(&params, "limit"),
        dir: param(&params, "dir").map(str::to_owned),
        format: parse_format(param(&params, "format")),
        matter: param(&params, "matter").map(str::to_owned),
        q: param(&params, "q").map(str::to_owned),
        status: param(&params, "status").map(str::to_owned),
    };
    let resp = run_query(&state, move |store| query::list_files(store, &q)).await?;
    Ok(Json(resp))
}

async fn events(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<EventPage>, ApiError> {
    let q = query::EventQuery {
        from: param(&params, "from").map(str::to_owned),
        to: param(&params, "to").map(str::to_owned),
        kinds: parse_kinds(param(&params, "kinds")),
        format: parse_format(param(&params, "format")),
        order: parse_order(param(&params, "order")),
        undated: parse_undated(param(&params, "undated")),
        q: param(&params, "q").map(str::to_owned),
        limit: parse_limit(&params, "limit"),
        cursor: param(&params, "cursor").map(str::to_owned),
    };
    let resp = run_query(&state, move |store| query::query_events(store, &q)).await?;
    Ok(Json(resp))
}

async fn event_days(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<EventDaysResult>, ApiError> {
    let q = query::EventDaysQuery {
        from: param(&params, "from").map(str::to_owned),
        to: param(&params, "to").map(str::to_owned),
        kinds: parse_kinds(param(&params, "kinds")),
        format: parse_format(param(&params, "format")),
        order: parse_order(param(&params, "order")),
        granularity: parse_granularity(param(&params, "granularity")),
        limit_days: parse_limit(&params, "limit_days"),
        samples: parse_limit(&params, "samples"),
    };
    let resp = run_query(&state, move |store| query::query_event_days(store, &q)).await?;
    Ok(Json(resp))
}

async fn event_range(
    State(state): State<AppState>,
) -> Result<Json<EventTimeRangeResponse>, ApiError> {
    let resp = run_query(&state, query::event_time_range).await?;
    Ok(Json(resp))
}

async fn file_revisions(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<FileRevisionsResponse>, ApiError> {
    let q = query::FileRevisionsQuery {
        cursor: param(&params, "cursor").map(str::to_owned),
        limit: parse_limit(&params, "limit"),
        order: parse_revision_order(param(&params, "order")),
        include: parse_include(param(&params, "include")),
    };
    let resp = run_query(&state, move |store| {
        query::file_revisions(store, &file_id, &q)
    })
    .await?;
    Ok(Json(resp))
}

async fn file_detail(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
) -> Result<Json<FileDetailResponse>, ApiError> {
    let resp = run_query(&state, move |store| query::file_detail(store, &file_id)).await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct RenameFileBody {
    pub(super) new_name: String,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct MoveFileBody {
    pub(super) target_dir: String,
    #[serde(default)]
    pub(super) new_name: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct TrashFileBody {
    #[serde(default)]
    pub(super) confirm: bool,
}

async fn run_file_op_sync(
    state: &AppState,
    op: FileOpCommand,
) -> Result<Json<FileMutationResponse>, ApiError> {
    state.require_active_writable()?;
    let reply_rx = state
        .active_jobs()
        .execute_file_op(op)
        .map_err(|err| ApiError::with_generation(err, state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(5))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("文件操作回执任务失败: {e}")),
            state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, state)),
    }
}

async fn file_rename(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
    body: Result<Json<RenameFileBody>, JsonRejection>,
) -> Result<Json<FileMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    cross_write_preflight(&state, &file_id).await?;
    run_file_op_sync(
        &state,
        FileOpCommand::Rename(RenameFileInput {
            file_id,
            new_name: req.new_name,
        }),
    )
    .await
}

async fn file_move(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
    body: Result<Json<MoveFileBody>, JsonRejection>,
) -> Result<Json<FileMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    cross_write_preflight(&state, &file_id).await?;
    run_file_op_sync(
        &state,
        FileOpCommand::Move(MoveFileInput {
            file_id,
            target_dir: req.target_dir,
            new_name: req.new_name,
        }),
    )
    .await
}

async fn file_trash(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
    body: Result<Json<TrashFileBody>, JsonRejection>,
) -> Result<Json<FileMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    cross_write_preflight(&state, &file_id).await?;
    run_file_op_sync(
        &state,
        FileOpCommand::Trash(TrashFileInput {
            file_id,
            confirm: req.confirm,
        }),
    )
    .await
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct CreateFolderBody {
    #[serde(default)]
    pub(super) parent_dir: String,
    pub(super) name: String,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct RenameFolderBody {
    pub(super) folder_path: String,
    pub(super) new_name: String,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct MoveFolderBody {
    pub(super) folder_path: String,
    #[serde(default)]
    pub(super) target_parent_dir: String,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct TrashFolderBody {
    pub(super) folder_path: String,
    #[serde(default)]
    pub(super) confirm: bool,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct CreateDocumentBody {
    #[serde(default)]
    pub(super) target_dir: String,
    pub(super) name: String,
    #[serde(default)]
    pub(super) initial_content: Option<String>,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct BatchMoveFilesBody {
    pub(super) file_ids: Vec<String>,
    #[serde(default)]
    pub(super) target_dir: String,
}

#[derive(Debug, serde::Deserialize)]
pub(super) struct BatchTrashFilesBody {
    pub(super) file_ids: Vec<String>,
    #[serde(default)]
    pub(super) confirm: bool,
}

async fn run_folder_op_sync(
    state: &AppState,
    op: FolderOpCommand,
) -> Result<Json<FolderMutationResponse>, ApiError> {
    state.require_active_writable()?;
    let reply_rx = state
        .active_jobs()
        .execute_folder_op(op)
        .map_err(|err| ApiError::with_generation(err, state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(10))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("文件夹操作回执任务失败: {e}")),
            state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => {
            if let Some(hub) = &state.projects {
                if let Some(rt) = hub.active_runtime() {
                    rt.invalidate_folder_listing();
                }
            }
            Ok(Json(resp))
        }
        Ok(Err(err)) => Err(ApiError::with_generation(err, state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, state)),
    }
}

async fn folders_list(State(state): State<AppState>) -> Result<Json<FolderListResponse>, ApiError> {
    if let Some(hub) = &state.projects {
        if let Some(rt) = hub.active_runtime() {
            let generation =
                run_query(&state, |store| Ok(store.workspace()?.index_generation)).await?;
            let listing = tokio::task::spawn_blocking(move || rt.folder_listing())
                .await
                .unwrap_or_default();
            return Ok(Json(FolderListResponse {
                ok: true,
                index_generation: generation,
                folders: listing.folders,
                truncated: listing.truncated,
            }));
        }
    }
    let resp = run_query(&state, move |store| {
        let ws = store.workspace()?;
        let listing = collector::collect_workspace_folders(
            std::path::Path::new(&ws.root_path),
            &[],
            collector::DEFAULT_MAX_FOLDERS,
            collector::DEFAULT_MAX_DEPTH,
        );
        Ok(FolderListResponse {
            ok: true,
            index_generation: ws.index_generation,
            folders: listing.folders,
            truncated: listing.truncated,
        })
    })
    .await?;
    Ok(Json(resp))
}

async fn folder_create(
    State(state): State<AppState>,
    body: Result<Json<CreateFolderBody>, JsonRejection>,
) -> Result<Json<FolderMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    run_folder_op_sync(
        &state,
        FolderOpCommand::Create(CreateFolderInput {
            parent_dir: req.parent_dir,
            name: req.name,
        }),
    )
    .await
}

async fn folder_rename(
    State(state): State<AppState>,
    body: Result<Json<RenameFolderBody>, JsonRejection>,
) -> Result<Json<FolderMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    run_folder_op_sync(
        &state,
        FolderOpCommand::Rename(RenameFolderInput {
            folder_path: req.folder_path,
            new_name: req.new_name,
        }),
    )
    .await
}

async fn folder_move(
    State(state): State<AppState>,
    body: Result<Json<MoveFolderBody>, JsonRejection>,
) -> Result<Json<FolderMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    run_folder_op_sync(
        &state,
        FolderOpCommand::Move(MoveFolderInput {
            folder_path: req.folder_path,
            target_parent_dir: req.target_parent_dir,
        }),
    )
    .await
}

async fn folder_trash(
    State(state): State<AppState>,
    body: Result<Json<TrashFolderBody>, JsonRejection>,
) -> Result<Json<FolderMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    run_folder_op_sync(
        &state,
        FolderOpCommand::Trash(TrashFolderInput {
            folder_path: req.folder_path,
            confirm: req.confirm,
        }),
    )
    .await
}

async fn file_create(
    State(state): State<AppState>,
    body: Result<Json<CreateDocumentBody>, JsonRejection>,
) -> Result<Json<CreateDocumentResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    state.require_active_writable()?;
    let reply_rx = state
        .active_jobs()
        .execute_create_doc(CreateDocumentInput {
            target_dir: req.target_dir,
            name: req.name,
            initial_content: req.initial_content,
        })
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(10))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("新建文档回执任务失败: {e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn files_batch_move(
    State(state): State<AppState>,
    body: Result<Json<BatchMoveFilesBody>, JsonRejection>,
) -> Result<Json<BatchFileMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    state.require_active_writable()?;
    for fid in &req.file_ids {
        cross_write_preflight(&state, fid).await?;
    }
    let reply_rx = state
        .active_jobs()
        .execute_batch_file_op(BatchFileOpCommand::Move(BatchMoveFilesInput {
            file_ids: req.file_ids,
            target_dir: req.target_dir,
        }))
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(15))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("批量移动回执任务失败: {e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn files_batch_trash(
    State(state): State<AppState>,
    body: Result<Json<BatchTrashFilesBody>, JsonRejection>,
) -> Result<Json<BatchFileMutationResponse>, ApiError> {
    let Json(req) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    state.require_active_writable()?;
    for fid in &req.file_ids {
        cross_write_preflight(&state, fid).await?;
    }
    let reply_rx = state
        .active_jobs()
        .execute_batch_file_op(BatchFileOpCommand::Trash(BatchTrashFilesInput {
            file_ids: req.file_ids,
            confirm: req.confirm,
        }))
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(15))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("批量回收站回执任务失败: {e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(resp)) => Ok(Json(resp)),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn revision_content(
    State(state): State<AppState>,
    Path(revision_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let raw = param(&params, "raw") == Some("1");
    let q = query::RevisionContentQuery { raw };
    let located = run_revision_query(&state, &revision_id, move |store, rid| {
        query::revision_content(store, rid, &q)
    })
    .await?;
    let etag = range::etag_for_content_hash(&located.content_hash);
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let if_range = headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok());
    match located.snapshot_path.clone() {
        Some(path) if located.format == "pdf" => Ok(serve_snapshot_stream(
            path,
            "application/pdf",
            &etag,
            if_none_match,
            range_header,
            if_range,
        )
        .await),
        Some(path) if raw => {
            let parsed = FileFormat::parse(&located.format);
            let mime = match parsed {
                Some(ref f) if f.is_utf8_text() && f.as_str() != "svg" => {
                    "text/plain; charset=utf-8"
                }
                Some(ref f) => f.mime_type(),
                None => "application/octet-stream",
            };
            Ok(
                serve_snapshot_stream(path, mime, &etag, if_none_match, range_header, if_range)
                    .await,
            )
        }
        Some(path) => {
            let file = tokio::fs::File::open(&path).await.map_err(|e| {
                ApiError::from(GuanlanError::SnapshotUnavailable(format!(
                    "快照读取失败 {}：{e}",
                    path.display()
                )))
            })?;
            let actual_len = file
                .metadata()
                .await
                .map(|m| m.len() as usize)
                .map_err(|e| {
                    ApiError::from(GuanlanError::SnapshotUnavailable(format!(
                        "快照元数据读取失败 {}：{e}",
                        path.display()
                    )))
                })?;
            if actual_len > state.budget.max_single() {
                return Err(ApiError::with_generation(
                    GuanlanError::UnsupportedContent(format!(
                        "正文快照 {actual_len} 字节超过内联上限 {} 字节；请用 raw=1 流式读取",
                        state.budget.max_single()
                    )),
                    &state,
                ));
            }
            let permit = state
                .budget
                .acquire(actual_len)
                .await
                .map_err(|e| ApiError {
                    err: e,
                    index_generation: state.active_exec().cached_generation(),
                })?;
            let mut resp = located;
            let path_for_read = path.clone();
            let bytes = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, GuanlanError> {
                let mut raw = Vec::with_capacity(actual_len);
                let mut f = std::fs::File::open(&path_for_read).map_err(|e| {
                    GuanlanError::SnapshotUnavailable(format!(
                        "快照读取失败 {}：{e}",
                        path_for_read.display()
                    ))
                })?;
                use std::io::Read;
                (&mut f)
                    .take(actual_len as u64)
                    .read_to_end(&mut raw)
                    .map_err(|e| {
                        GuanlanError::SnapshotUnavailable(format!(
                            "快照读取失败 {}：{e}",
                            path_for_read.display()
                        ))
                    })?;
                resp.text = Some(String::from_utf8_lossy(&raw).into_owned());
                drop(raw);
                serde_json::to_vec(&resp)
                    .map_err(|e| GuanlanError::Internal(format!("正文响应序列化失败: {e}")))
            })
            .await
            .map_err(|e| {
                ApiError::from(GuanlanError::Internal(format!("序列化任务失败: {e}")))
            })??;
            let body = Body::new(response_budget::BudgetedBody::new(
                Body::from(bytes),
                permit.into_guard(),
            ));
            Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
        }
        None => Ok(Json(located).into_response()),
    }
}

async fn revision_preview(
    State(state): State<AppState>,
    Path(revision_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let offset = param(&params, "offset")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let max_bytes = param(&params, "max_bytes")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(query::DEFAULT_PREVIEW_SLICE_BYTES);
    let q = query::RevisionPreviewQuery { offset, max_bytes };
    let clamped_max = q.clamped_max_bytes();

    let mut resp = run_revision_query(&state, &revision_id, move |store, rid| {
        query::revision_preview(store, rid, &q)
    })
    .await?;

    let etag = format!(
        "\"prev-{}-g{}-o{}-m{}\"",
        resp.content_hash, resp.index_generation, offset, clamped_max
    );
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if range::if_none_match_hits(if_none_match, &etag) {
        return Ok(build_stream_response(
            StatusCode::NOT_MODIFIED,
            vec![
                (header::ETAG, etag),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=0, must-revalidate".to_owned(),
                ),
            ],
            Body::empty(),
        ));
    }

    if let Some(path) = resp.snapshot_path.clone() {
        let preview_kind = resp.preview_kind.clone();
        let format_token = resp.format.clone();
        let inspected = tokio::task::spawn_blocking(move || {
            use std::io::{Read, Seek};
            let mut file = match std::fs::File::open(&path) {
                Ok(f) => f,
                Err(_) => return Err(()),
            };
            let total_len = match file.metadata() {
                Ok(m) => m.len(),
                Err(_) => return Err(()),
            };

            let mut text_slice: Option<String> = None;
            let mut slice_offset: u64 = 0;
            let mut slice_bytes: u64 = 0;
            let mut line_count: u64 = 0;
            let mut truncated = false;
            let mut image_meta = None;
            let mut magic_signature: Option<String> = None;
            let mut header_hex: Option<String> = None;

            match preview_kind.as_str() {
                "markdown" | "code" | "table" | "text" | "vector" => {
                    if offset < total_len {
                        let _ = file.seek(std::io::SeekFrom::Start(offset));
                        let mut buf = Vec::with_capacity(clamped_max.min(65_536) as usize);
                        if (&mut file).take(clamped_max).read_to_end(&mut buf).is_ok() {
                            let reached_eof = offset.saturating_add(buf.len() as u64) >= total_len;
                            let (txt, skipped, used_len, lines) =
                                query::slice_utf8_bounded(&buf, offset, reached_eof);
                            slice_offset = offset.saturating_add(skipped as u64);
                            slice_bytes = used_len as u64;
                            line_count = lines;
                            truncated = slice_offset.saturating_add(slice_bytes) < total_len;
                            if preview_kind == "vector" && offset == 0 {
                                image_meta = query::inspect_image_dimensions(&buf, &format_token);
                            }
                            text_slice = Some(txt);
                        }
                    } else {
                        slice_offset = total_len;
                    }
                }
                "image" => {
                    let mut buf = Vec::with_capacity(65_536);
                    if (&mut file).take(65_536).read_to_end(&mut buf).is_ok() {
                        image_meta = query::inspect_image_dimensions(&buf, &format_token);
                    }
                }
                _ => {
                    let mut buf = Vec::with_capacity(64);
                    if (&mut file).take(64).read_to_end(&mut buf).is_ok() && !buf.is_empty() {
                        magic_signature = query::detect_magic_signature(&buf).map(str::to_owned);
                        header_hex = Some(query::format_hex_head(&buf));
                    }
                }
            }

            Ok((
                total_len,
                text_slice,
                slice_offset,
                slice_bytes,
                line_count,
                truncated,
                image_meta,
                magic_signature,
                header_hex,
            ))
        })
        .await
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("轻预览读取失败: {e}"))))?;

        match inspected {
            Ok((
                total_len,
                text_slice,
                slice_offset,
                slice_bytes,
                line_count,
                truncated,
                image_meta,
                magic_signature,
                header_hex,
            )) => {
                resp.total_bytes = total_len;
                resp.text_slice = text_slice;
                resp.slice_offset = slice_offset;
                resp.slice_bytes = slice_bytes;
                resp.line_count = line_count;
                resp.truncated = truncated;
                resp.image_meta = image_meta;
                resp.magic_signature = magic_signature;
                resp.header_hex = header_hex;
            }
            Err(()) => {
                resp.snapshot_available = false;
                resp.blob_missing = true;
                resp.raw_url = None;
                resp.thumbnail_url = None;
            }
        }
    }

    let bytes = serde_json::to_vec(&resp)
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("轻预览序列化失败: {e}"))))?;
    Ok(build_stream_response(
        StatusCode::OK,
        vec![
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (header::ETAG, etag),
            (
                header::CACHE_CONTROL,
                "private, max-age=0, must-revalidate".to_owned(),
            ),
        ],
        Body::from(bytes),
    ))
}

async fn revision_office(
    State(state): State<AppState>,
    Path(revision_id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let resp = run_revision_query(&state, &revision_id, |store, rid| {
        query::revision_office(store, rid)
    })
    .await?;
    let etag = format!("\"office-{}-{}\"", resp.content_hash, resp.index_generation);
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if range::if_none_match_hits(if_none_match, &etag) {
        return Ok(build_stream_response(
            StatusCode::NOT_MODIFIED,
            vec![
                (header::ETAG, etag),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=0, must-revalidate".to_owned(),
                ),
            ],
            Body::empty(),
        ));
    }
    let bytes = serde_json::to_vec(&resp).map_err(|e| {
        ApiError::from(GuanlanError::Internal(format!(
            "Office 阅读序列化失败: {e}"
        )))
    })?;
    Ok(build_stream_response(
        StatusCode::OK,
        vec![
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (header::ETAG, etag),
            (
                header::CACHE_CONTROL,
                "private, max-age=0, must-revalidate".to_owned(),
            ),
        ],
        Body::from(bytes),
    ))
}

async fn revision_pdf(
    State(state): State<AppState>,
    Path(revision_id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let resp = run_revision_query(&state, &revision_id, |store, rid| {
        query::revision_pdf(store, rid)
    })
    .await?;
    let etag = format!("\"pdf-{}-{}\"", resp.content_hash, resp.index_generation);
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    if range::if_none_match_hits(if_none_match, &etag) {
        return Ok(build_stream_response(
            StatusCode::NOT_MODIFIED,
            vec![
                (header::ETAG, etag),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=0, must-revalidate".to_owned(),
                ),
            ],
            Body::empty(),
        ));
    }
    let bytes = serde_json::to_vec(&resp)
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("PDF 阅读序列化失败: {e}"))))?;
    Ok(build_stream_response(
        StatusCode::OK,
        vec![
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (header::ETAG, etag),
            (
                header::CACHE_CONTROL,
                "private, max-age=0, must-revalidate".to_owned(),
            ),
        ],
        Body::from(bytes),
    ))
}

async fn revision_thumbnail(
    State(state): State<AppState>,
    Path(revision_id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let rev_id_for_err = revision_id.clone();
    let located = run_revision_query(&state, &revision_id, |store, rid| {
        query::revision_content(store, rid, &query::RevisionContentQuery { raw: true })
    })
    .await?;

    let parsed = FileFormat::parse(&located.format);
    let is_image_or_vector = parsed
        .as_ref()
        .is_some_and(|f| matches!(f.class(), FormatClass::Image | FormatClass::Vector));
    if !is_image_or_vector {
        return Err(ApiError::with_generation(
            GuanlanError::UnsupportedContent(format!("格式 {} 不支持图像缩略预览", located.format)),
            &state,
        ));
    }

    let Some(path) = located.snapshot_path else {
        return Err(ApiError::with_generation(
            GuanlanError::SnapshotUnavailable(format!("版本 {rev_id_for_err} 无可用图像快照")),
            &state,
        ));
    };

    let mime = parsed
        .as_ref()
        .map(|f| f.mime_type())
        .unwrap_or("application/octet-stream");
    let etag = range::etag_for_content_hash(&located.content_hash);
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let if_range = headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok());

    Ok(serve_snapshot_stream(path, mime, &etag, if_none_match, range_header, if_range).await)
}

async fn file_poster(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let located = run_file_query(&state, &file_id, move |store, fid| {
        let ctx = query::media::current_media_context(store, fid)?;
        if !query::media::poster_ready(store, &ctx.content_hash) {
            return Ok(None);
        }
        let path = query::media::poster_artifact(store, &ctx.content_hash)?;
        Ok(Some((path, ctx.content_hash)))
    })
    .await?;
    let Some((path, hash)) = located else {
        return Err(ApiError::with_generation(
            GuanlanError::NotFound(format!("文件 {file_id} 的封面尚未生成")),
            &state,
        ));
    };
    let etag = range::etag_for_content_hash(&hash);
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let if_range = headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok());
    Ok(serve_snapshot_stream(
        path,
        "image/webp",
        &etag,
        if_none_match,
        range_header,
        if_range,
    )
    .await)
}

async fn file_current_media(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
    headers: axum::http::HeaderMap,
) -> Result<Response, ApiError> {
    let located = run_file_query(&state, &file_id, move |store, fid| {
        let ctx = query::media::current_media_context(store, fid)?;
        if !ctx.is_video() {
            return Err(GuanlanError::UnsupportedContent(format!(
                "格式 {} 不支持流式播放",
                ctx.format_token
            )));
        }
        let rel = guanlan_core::storage::sandbox::validate_workspace_rel_path(&ctx.relative_path)?;
        let abs = std::path::Path::new(&ctx.root_path).join(rel);
        let meta = std::fs::metadata(&abs).map_err(|_| {
            GuanlanError::NotFound(format!(
                "当前文件不在磁盘上：{}（读取问题不算缺失）",
                ctx.relative_path
            ))
        })?;
        let mtime_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let etag = format!("\"current-{}-{mtime_ms}\"", ctx.content_hash);
        Ok((abs, ctx.mime_type(), etag))
    })
    .await?;
    let (path, mime, etag) = located;
    let if_none_match = headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok());
    let range_header = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let if_range = headers.get(header::IF_RANGE).and_then(|v| v.to_str().ok());
    Ok(serve_snapshot_stream(path, mime, &etag, if_none_match, range_header, if_range).await)
}

async fn serve_snapshot_stream(
    path: PathBuf,
    content_type: &'static str,
    etag: &str,
    if_none_match: Option<&str>,
    range_header: Option<&str>,
    if_range: Option<&str>,
) -> Response {
    use tokio::io::AsyncSeekExt;

    let snapshot_unavailable = |e: std::io::Error| {
        ApiError::from(GuanlanError::SnapshotUnavailable(format!(
            "快照读取失败 {}：{e}",
            path.display()
        )))
        .into_response()
    };

    let mut file = match tokio::fs::File::open(&path).await {
        Ok(file) => file,
        Err(e) => return snapshot_unavailable(e),
    };
    let len = match file.metadata().await {
        Ok(meta) => meta.len(),
        Err(e) => return snapshot_unavailable(e),
    };

    if range::if_none_match_hits(if_none_match, etag) {
        return build_stream_response(
            StatusCode::NOT_MODIFIED,
            vec![
                (header::ETAG, etag.to_owned()),
                (header::ACCEPT_RANGES, "bytes".to_owned()),
                (
                    header::CACHE_CONTROL,
                    "private, max-age=0, must-revalidate".to_owned(),
                ),
            ],
            Body::empty(),
        );
    }

    let effective_range = if range::if_range_matches(if_range, etag) {
        range_header
    } else {
        None
    };

    let mut common: Vec<(axum::http::HeaderName, String)> = vec![
        (header::CONTENT_TYPE, content_type.to_owned()),
        (header::ETAG, etag.to_owned()),
        (header::ACCEPT_RANGES, "bytes".to_owned()),
        (
            header::CACHE_CONTROL,
            "private, max-age=0, must-revalidate".to_owned(),
        ),
    ];

    match range::parse_range(effective_range, len) {
        range::RangeOutcome::Unsatisfiable => {
            common.push((header::CONTENT_RANGE, format!("bytes */{len}")));
            build_stream_response(StatusCode::RANGE_NOT_SATISFIABLE, common, Body::empty())
        }
        range::RangeOutcome::Partial { start, end } => {
            let span = end - start + 1;
            common.push((header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}")));
            common.push((header::CONTENT_LENGTH, span.to_string()));
            if let Err(e) = file.seek(std::io::SeekFrom::Start(start)).await {
                return snapshot_unavailable(e);
            }
            let stream =
                ReaderStream::with_capacity(tokio::io::AsyncReadExt::take(file, span), 64 * 1024);
            build_stream_response(
                StatusCode::PARTIAL_CONTENT,
                common,
                Body::from_stream(stream),
            )
        }
        range::RangeOutcome::Full => {
            common.push((header::CONTENT_LENGTH, len.to_string()));
            let stream = ReaderStream::with_capacity(file, 64 * 1024);
            build_stream_response(StatusCode::OK, common, Body::from_stream(stream))
        }
    }
}

fn build_stream_response(
    status: StatusCode,
    headers: Vec<(axum::http::HeaderName, String)>,
    body: Body,
) -> Response {
    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    for (name, value) in headers {
        if let Ok(parsed) = HeaderValue::from_str(&value) {
            resp.headers_mut().insert(name, parsed);
        }
    }
    resp
}

async fn decisions(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<DecisionsResponse>, ApiError> {
    let q = query::DecisionsQuery {
        cursor: param(&params, "cursor").map(str::to_owned),
        limit: parse_limit(&params, "limit"),
        status: param(&params, "status").map(str::to_owned),
        code: param(&params, "code").map(str::to_owned),
        q: param(&params, "q").map(str::to_owned),
    };
    let resp = run_query(&state, move |store| query::decisions(store, &q)).await?;
    Ok(Json(resp))
}

async fn relations(State(state): State<AppState>) -> Result<Json<RelationsResponse>, ApiError> {
    let resp = run_query(&state, query::relations).await?;
    Ok(Json(resp))
}

async fn state_overview(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<StateOverviewResponse>, ApiError> {
    let initiative_id = param(&params, "initiative_id").map(str::to_owned);
    let include_artifacts = param(&params, "artifacts") != Some("0");
    let resp = run_query(&state, move |store| {
        let ws = store.workspace()?;
        let overview = query::state_overview(
            store,
            &ws.workspace_id,
            initiative_id.as_deref(),
            include_artifacts,
        )?;
        Ok(StateOverviewResponse {
            ok: true,
            index_generation: ws.index_generation,
            generated_at: guanlan_core::index::clock::now_iso(),
            initiatives: overview.initiatives,
            artifacts: overview.artifacts,
        })
    })
    .await?;
    Ok(Json(resp))
}

async fn statements_list(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<StatementsResponse>, ApiError> {
    let file_id = param(&params, "file_id")
        .map(str::to_owned)
        .ok_or_else(|| {
            ApiError::from(GuanlanError::BadRequest(
                "statements 需要 file_id".to_owned(),
            ))
        })?;
    let status = param(&params, "status").map(str::to_owned);
    let limit = parse_limit(&params, "limit");
    let resp = run_query(&state, move |store| {
        query::statements(store, &file_id, status.as_deref(), limit)
    })
    .await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct ResolveRequest {
    decision: String,
    confirmer: String,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    effective_scope: Option<String>,
    #[serde(default)]
    effective_date: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    inscribe_memory: bool,
}

async fn decision_resolve(
    State(state): State<AppState>,
    Path(statement_id): Path<String>,
    body: Result<Json<ResolveRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ResolveAccepted>), ApiError> {
    state.require_active_writable()?;
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    if request.decision.trim().is_empty() || request.confirmer.trim().is_empty() {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "resolve 需要 decision 与 confirmer".to_owned(),
        )));
    }
    let statement_lookup = statement_id.clone();
    let (decision_id, evidence_file_id, archived) = run_query(&state, move |store| {
        let brief = query::statement_brief(store, &statement_lookup)?
            .ok_or_else(|| GuanlanError::NotFound(format!("未找到陈述 {statement_lookup}")))?;
        let archived = query::file_initiative_archived(store, &brief.file_id)?;
        Ok((brief.decision_id, brief.file_id, archived))
    })
    .await?;
    cross_write_preflight(&state, &evidence_file_id).await?;
    if archived {
        return Err(ApiError::from(GuanlanError::Conflict(
            "已归档文档需先人工重开".to_owned(),
        )));
    }
    let decision_id = decision_id.ok_or_else(|| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "陈述 {statement_id} 没有 decision_id（不可拍板）"
        )))
    })?;
    let (job_id, _, _) = state.active_jobs().submit_kind(JobKind::DecisionWriteback {
        statement_id: statement_id.clone(),
        decision: request.decision,
        confirmer: request.confirmer,
        role: request.role,
        effective_scope: request.effective_scope,
        effective_date: request.effective_date,
        note: request.note,
        inscribe_memory: request.inscribe_memory,
    });
    Ok((
        StatusCode::ACCEPTED,
        Json(ResolveAccepted {
            ok: true,
            job_id,
            statement_id,
            decision_id,
        }),
    ))
}

#[derive(Debug, serde::Deserialize)]
struct ProposeRequest {
    file_id: String,
    base_revision_id: String,
    content: String,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    input_context_hashes: Vec<String>,
    #[serde(default)]
    receipt_summary: Option<String>,
}

#[derive(Debug, Default, serde::Deserialize)]
struct DismissRequest {
    #[serde(default)]
    reason: Option<String>,
}

async fn revision_proposals_create(
    State(state): State<AppState>,
    body: Result<Json<ProposeRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<ProposalAccepted>), ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    if request.content.is_empty() {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "revision-proposals 需要 content".to_owned(),
        )));
    }
    let proposed_hash = guanlan_core::domain::sha256_hex(request.content.as_bytes());
    let (conflict, draft_id, draft_version_label) = run_query(&state, {
        let file_id = request.file_id.clone();
        let base_revision_id = request.base_revision_id.clone();
        let content_hash = proposed_hash.clone();
        move |store| {
            let archived = query::file_initiative_archived(store, &file_id)?;
            if archived {
                return Err(GuanlanError::Conflict("已归档文档需先人工重开".to_owned()));
            }
            let ws = store.workspace()?;
            let base = store
                .snapshot_path_for_revision(&base_revision_id)
                .ok()
                .map(|(_, row)| row)
                .ok_or_else(|| {
                    GuanlanError::NotFound(format!("未找到基准版本 {base_revision_id}"))
                })?;
            let latest_seq = store
                .snapshot_path_for_file(&file_id)
                .ok()
                .map(|(_, row)| row.seq)
                .unwrap_or(base.seq);
            let version_label =
                guanlan_core::application::proposals::draft_version_label(latest_seq.max(base.seq));
            let rel_disk = disk_path_of(store, &file_id)?;
            let disk_hash = match guanlan_core::storage::sandbox::resolve_workspace_file_in_jail(
                &ws.root_path,
                &rel_disk,
            ) {
                Ok(disk_path) => std::fs::read(disk_path)
                    .map(|bytes| guanlan_core::domain::sha256_hex(&bytes))
                    .unwrap_or_default(),
                Err(GuanlanError::NotFound(_)) => String::new(),
                Err(err) => return Err(err),
            };
            let conflict = disk_hash != base.content_hash;
            let draft_id = format!(
                "draft_{}",
                guanlan_core::index::ident::stable_key(&format!(
                    "{file_id}|{base_revision_id}|{content_hash}"
                ))
            );
            Ok((conflict, draft_id, version_label))
        }
    })
    .await?;
    let input_context_hashes = guanlan_core::application::proposals::normalize_context_hashes(
        &request.input_context_hashes,
    );
    let receipt_summary = guanlan_core::application::proposals::normalize_receipt_summary(
        request.receipt_summary.as_deref(),
    );
    let (job_id, _, _) = state.active_jobs().submit_kind(JobKind::ProposeRevision {
        file_id: request.file_id,
        base_revision_id: request.base_revision_id,
        content: request.content,
        note: request.note,
        input_context_hashes,
        receipt_summary,
    });
    Ok((
        StatusCode::ACCEPTED,
        Json(ProposalAccepted {
            ok: true,
            job_id,
            draft_id,
            conflict,
            draft_version_label,
        }),
    ))
}

fn disk_path_of(
    store: &guanlan_core::storage::ReadonlyStore,
    file_id: &str,
) -> Result<String, GuanlanError> {
    query::file_current_path(store, file_id)
        .ok_or_else(|| GuanlanError::NotFound(format!("未找到文件 {file_id}")))
}

async fn revision_proposals_list(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<DraftsPage>, ApiError> {
    let status = param(&params, "status").map(str::to_owned);
    let cursor = param(&params, "cursor").map(str::to_owned);
    let limit = parse_limit(&params, "limit");
    let resp = run_query(&state, move |store| {
        query::revision_drafts(store, status.as_deref(), cursor.as_deref(), limit)
    })
    .await?;
    Ok(Json(resp))
}

async fn revision_proposals_content(
    State(state): State<AppState>,
    Path(draft_id): Path<String>,
) -> Result<Json<DraftContentResponse>, ApiError> {
    let resp = run_query(&state, move |store| {
        query::revision_draft_content(store, &draft_id)
    })
    .await?;
    Ok(Json(resp))
}

async fn revision_proposals_adopt(
    State(state): State<AppState>,
    Path(draft_id): Path<String>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    state.require_active_writable()?;
    let (job_id, _, _) = state
        .active_jobs()
        .submit_kind(JobKind::AdoptDraft { draft_id });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn revision_proposals_dismiss(
    State(state): State<AppState>,
    Path(draft_id): Path<String>,
    body: axum::body::Bytes,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    let reason = if body.is_empty() {
        None
    } else {
        serde_json::from_slice::<DismissRequest>(&body)
            .ok()
            .and_then(|req| req.reason)
            .map(|r| r.trim().to_owned())
            .filter(|r| !r.is_empty())
    };
    let (job_id, _, _) = state
        .active_jobs()
        .submit_kind(JobKind::DismissDraft { draft_id, reason });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

#[derive(Debug, serde::Deserialize)]
struct CheckpointRequest {
    #[serde(default)]
    node_id: Option<String>,
    initiative_id: String,
    stage: String,
    status: String,
    input_context_hash: String,
    #[serde(default)]
    output_revision_id: Option<String>,
    #[serde(default)]
    token_usage: Option<i64>,
    #[serde(default)]
    elapsed_ms: Option<i64>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    agent_platform: Option<String>,
    #[serde(default)]
    agent_name: Option<String>,
    #[serde(default)]
    dispatch_id: Option<String>,
    #[serde(default)]
    worktree_path: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    session_id: Option<String>,
    #[serde(default)]
    ai_recommendation: Option<serde_json::Value>,
}

async fn checkpoint_commit(
    State(state): State<AppState>,
    body: Result<Json<CheckpointRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<CheckpointAccepted>), ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let workspace_id = run_query(&state, {
        let initiative_id = request.initiative_id.clone();
        move |store| {
            let state_str = query::initiative_state(store, &initiative_id)?
                .ok_or_else(|| GuanlanError::NotFound(format!("未找到专项 {initiative_id}")))?;
            if state_str == "archived" {
                return Err(GuanlanError::Conflict("已归档文档需先人工重开".to_owned()));
            }
            Ok(store.workspace()?.workspace_id)
        }
    })
    .await?;
    let payload = guanlan_core::index::writer::CheckpointInput {
        node_id: request.node_id,
        workspace_id,
        initiative_id: request.initiative_id,
        stage: request.stage,
        status: request.status,
        input_context_hash: request.input_context_hash,
        output_revision_id: request.output_revision_id,
        token_usage: request.token_usage,
        elapsed_ms: request.elapsed_ms,
        note: request.note,
        agent_platform: request.agent_platform,
        agent_name: request.agent_name,
        dispatch_id: request.dispatch_id,
        worktree_path: request.worktree_path,
        branch: request.branch,
        session_id: request.session_id,
        ai_recommendation_json: request.ai_recommendation.map(|v| v.to_string()),
        created_at: guanlan_core::index::clock::now_iso(),
    };
    let reply_rx = state
        .active_jobs()
        .commit_checkpoint(payload)
        .map_err(|err| ApiError {
            err,
            index_generation: state.active_exec().cached_generation(),
        })?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(5))
    })
    .await
    .map_err(|e| {
        ApiError::from(GuanlanError::Internal(format!(
            "checkpoint 回执任务失败: {e}"
        )))
    })?;
    match outcome {
        Ok(Ok(commit)) => Ok((
            StatusCode::CREATED,
            Json(CheckpointAccepted {
                ok: true,
                checkpoint_id: commit.checkpoint_id,
                node_state: commit.node_state,
            }),
        )),
        Ok(Err(err)) => Err(ApiError {
            err,
            index_generation: state.active_exec().cached_generation(),
        }),
        Err(_timeout) => Err(ApiError {
            err: GuanlanError::IndexBusy,
            index_generation: state.active_exec().cached_generation(),
        }),
    }
}

async fn checkpoints_list(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<CheckpointsPage>, ApiError> {
    let initiative_id = param(&params, "initiative_id")
        .map(str::to_owned)
        .ok_or_else(|| {
            ApiError::from(GuanlanError::BadRequest(
                "checkpoints 需要 initiative_id".to_owned(),
            ))
        })?;
    let node_id = param(&params, "node_id").map(str::to_owned);
    let status = param(&params, "status").map(str::to_owned);
    let limit = parse_limit(&params, "limit");
    let resp = run_query(&state, move |store| {
        query::checkpoints(
            store,
            &initiative_id,
            node_id.as_deref(),
            status.as_deref(),
            limit,
        )
    })
    .await?;
    Ok(Json(resp))
}

async fn initiative_tasks(
    State(state): State<AppState>,
    Path(initiative_id): Path<String>,
) -> Result<Json<TasksResponse>, ApiError> {
    let resp = run_query(&state, move |store| {
        query::task_nodes(store, &initiative_id)
    })
    .await?;
    Ok(Json(resp))
}

async fn resume_context(
    State(state): State<AppState>,
    Path(initiative_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<ResumeContextResponse>, ApiError> {
    let stage = param(&params, "stage").map(str::to_owned);
    let resp = run_query(&state, move |store| {
        let ws = store.workspace()?;
        query::resume_context(store, &ws.workspace_id, &initiative_id, stage.as_deref())
    })
    .await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct ArchiveRequest {
    #[serde(default)]
    note: Option<String>,
}

async fn initiative_archive(
    State(state): State<AppState>,
    Path(initiative_id): Path<String>,
    body: Result<Json<ArchiveRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    let note = match body {
        Ok(Json(request)) => request.note,
        Err(_) => None,
    };
    run_query(&state, {
        let initiative_id = initiative_id.clone();
        move |store| {
            query::initiative_state(store, &initiative_id)?
                .ok_or_else(|| GuanlanError::NotFound(format!("未找到专项 {initiative_id}")))?;
            Ok(())
        }
    })
    .await?;
    let (job_id, _, _) = state.active_jobs().submit_kind(JobKind::ArchiveInitiative {
        initiative_id,
        note,
    });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn initiative_reopen(
    State(state): State<AppState>,
    Path(initiative_id): Path<String>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    run_query(&state, {
        let initiative_id = initiative_id.clone();
        move |store| {
            query::initiative_state(store, &initiative_id)?
                .ok_or_else(|| GuanlanError::NotFound(format!("未找到专项 {initiative_id}")))?;
            Ok(())
        }
    })
    .await?;
    let (job_id, _, _) = state
        .active_jobs()
        .submit_kind(JobKind::ReopenInitiative { initiative_id });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn initiative_candidates_list(
    State(state): State<AppState>,
) -> Result<Json<guanlan_core::dto::InitiativeCandidatesResponse>, ApiError> {
    let resp = run_query(&state, query::list_candidates).await?;
    Ok(Json(resp))
}

async fn candidate_exists_preflight(state: &AppState, candidate_id: &str) -> Result<(), ApiError> {
    run_query(state, {
        let candidate_id = candidate_id.to_owned();
        move |store| {
            if !query::candidate_exists(store, &candidate_id)? {
                return Err(GuanlanError::NotFound(format!(
                    "未找到候选事项 {candidate_id}"
                )));
            }
            Ok(())
        }
    })
    .await
}

async fn initiative_candidate_adopt(
    State(state): State<AppState>,
    Path(candidate_id): Path<String>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    candidate_exists_preflight(&state, &candidate_id).await?;
    let (job_id, _, _) = state
        .active_jobs()
        .submit_kind(JobKind::AdoptCandidate { candidate_id });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn initiative_candidate_dismiss(
    State(state): State<AppState>,
    Path(candidate_id): Path<String>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    candidate_exists_preflight(&state, &candidate_id).await?;
    let (job_id, _, _) = state
        .active_jobs()
        .submit_kind(JobKind::DismissCandidate { candidate_id });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn initiative_candidate_exclude(
    State(state): State<AppState>,
    Path((candidate_id, file_id)): Path<(String, String)>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    candidate_exists_preflight(&state, &candidate_id).await?;
    let (job_id, _, _) = state
        .active_jobs()
        .submit_kind(JobKind::ExcludeCandidateMember {
            candidate_id,
            file_id,
        });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

#[derive(Debug, serde::Deserialize)]
struct DiffRequest {
    file_id: String,
    baseline_revision_id: String,
    target_revision_id: String,
}

async fn diff(
    State(state): State<AppState>,
    body: Result<Json<DiffRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let (job_id, _, _) = state.active_jobs().submit_kind(JobKind::Diff {
        file_id: request.file_id,
        baseline_revision_id: request.baseline_revision_id,
        target_revision_id: request.target_revision_id,
    });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

#[derive(Debug, serde::Deserialize)]
struct ContextRequest {
    intent: String,
    #[serde(default)]
    focus_file_id: Option<String>,
    #[serde(default)]
    initiative_id: Option<String>,
    #[serde(default)]
    items: Option<Vec<ContextItemRequest>>,
    #[serde(default)]
    mode: Option<String>,
    #[serde(default)]
    budget_tokens: Option<u64>,
}

#[derive(Debug, serde::Deserialize)]
struct ContextItemRequest {
    file_id: String,
    #[serde(default)]
    revision_id: Option<String>,
    #[serde(default)]
    granularity: Option<String>,
}

async fn context(
    State(state): State<AppState>,
    body: Result<Json<ContextRequest>, JsonRejection>,
) -> Result<Json<ContextResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let intent = guanlan_core::application::context::ContextIntent::parse(&request.intent)
        .ok_or_else(|| {
            ApiError::from(GuanlanError::BadRequest(format!(
                "未知 intent「{}」（允许 document|initiative|global）",
                request.intent
            )))
        })?;
    let mode = match request.mode.as_deref() {
        None => guanlan_core::application::context::ContextMode::Both,
        Some(raw) => {
            guanlan_core::application::context::ContextMode::parse(raw).ok_or_else(|| {
                ApiError::from(GuanlanError::BadRequest(format!(
                    "未知 mode「{raw}」（允许 structured|markdown|both）"
                )))
            })?
        }
    };
    let mut items = Vec::new();
    for raw in request.items.unwrap_or_default() {
        let granularity = match raw.granularity.as_deref() {
            None => guanlan_core::application::context::ContextGranularity::Full,
            Some(g) => guanlan_core::application::context::ContextGranularity::parse(g)
                .ok_or_else(|| {
                    ApiError::from(GuanlanError::BadRequest(format!(
                        "未知 granularity「{g}」（允许 full|summary|diff_only|metadata_only|decisions_only）"
                    )))
                })?,
        };
        items.push(guanlan_core::application::context::ContextItemInput {
            file_id: raw.file_id,
            revision_id: raw.revision_id,
            granularity,
        });
    }
    let core_request = guanlan_core::application::context::ContextRequest {
        intent,
        focus_file_id: request.focus_file_id,
        initiative_id: request.initiative_id,
        items,
        mode,
        budget_tokens: request.budget_tokens.unwrap_or(65536).max(1),
        max_inline_bytes: state.budget.max_single(),
    };
    let resp = run_query(&state, move |store| {
        guanlan_core::application::context::assemble_context(store, &core_request)
    })
    .await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct McpHostConfigRequest {
    host: String,
    /// 回环端点（缺省 http://127.0.0.1:39120；强校验仅允许 127.0.0.1 / localhost）
    #[serde(default)]
    endpoint: Option<String>,
    #[serde(default)]
    dry_run: bool,
    #[serde(default)]
    confirm: bool,
    #[serde(default)]
    include_hooks: bool,
    #[serde(default)]
    uninstall_hooks: bool,
}

#[derive(Debug, serde::Serialize)]
struct McpHostConfigResponse {
    ok: bool,
    host: String,
    target_relative_path: String,
    target_absolute_path: String,
    endpoint: String,
    merged_existing: bool,
    written: bool,
    config_json: String,
    hooks_target_relative_path: Option<String>,
    hooks_written: bool,
    hooks_removed: bool,
    hooks_config_json: Option<String>,
}

fn validate_loopback_mcp_endpoint(raw: Option<&str>) -> Result<Option<String>, GuanlanError> {
    let Some(trimmed) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let (normalized, _, _) = crate::runtime::registry::is_loopback_http_endpoint(trimmed)?;
    Ok(Some(normalized))
}

fn host_target_relative_path(host: &str) -> Result<&'static str, GuanlanError> {
    match host {
        "zcode" | "claude_code" | "orca" | "antigravity" => Ok(".mcp.json"),
        "cursor" => Ok(".cursor/mcp.json"),
        "codex" => Ok(".codex/config.toml"),
        other => Err(GuanlanError::BadRequest(format!(
            "不支持的宿主「{other}」（支持 orca | claude_code | codex | cursor | zcode | antigravity）"
        ))),
    }
}

fn resolve_host_command(explicit_endpoint: Option<&str>) -> String {
    if explicit_endpoint.is_some() {
        return "guanlan".to_owned();
    }
    match crate::runtime::registry::ensure_stable_cli_shim(None) {
        Ok(shim) => shim.to_string_lossy().into_owned(),
        Err(_) => "guanlan".to_owned(),
    }
}

fn merge_host_mcp_config_json(
    existing_raw: Option<&str>,
    host: &str,
    endpoint: Option<&str>,
) -> Result<(String, bool), GuanlanError> {
    let command = resolve_host_command(endpoint);
    let mut root_obj = match existing_raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match serde_json::from_str::<serde_json::Value>(raw) {
            Ok(serde_json::Value::Object(map)) => (map, true),
            Ok(_) => {
                return Err(GuanlanError::Conflict(
                    "现有宿主配置文件根节点不是 JSON 对象，已安全中止以避免覆写损坏".to_owned(),
                ));
            }
            Err(err) => {
                return Err(GuanlanError::Conflict(format!(
                    "现有宿主配置文件 JSON 解析失败（{err}），已安全中止以避免覆写人工配置"
                )));
            }
        },
        None => (serde_json::Map::new(), false),
    };
    let servers = root_obj
        .0
        .entry("mcpServers".to_owned())
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    let Some(servers_map) = servers.as_object_mut() else {
        return Err(GuanlanError::Conflict(
            "现有宿主配置中的 mcpServers 不是对象，已安全中止".to_owned(),
        ));
    };
    let entry = if let Some(ep) = endpoint {
        if host == "claude_code" {
            serde_json::json!({
                "type": "stdio",
                "command": command,
                "args": ["mcp"],
                "env": {
                    "GUANLAN_ENDPOINT": ep,
                }
            })
        } else {
            serde_json::json!({
                "command": command,
                "args": ["mcp"],
                "env": {
                    "GUANLAN_ENDPOINT": ep,
                }
            })
        }
    } else if host == "claude_code" {
        serde_json::json!({
            "type": "stdio",
            "command": command,
            "args": ["mcp", "--workspace", "auto", "--mode", "collaborate"],
        })
    } else {
        serde_json::json!({
            "command": command,
            "args": ["mcp", "--workspace", "auto", "--mode", "collaborate"],
        })
    };
    servers_map.insert("guanlan".to_owned(), entry);
    let formatted = serde_json::to_string_pretty(&serde_json::Value::Object(root_obj.0))
        .map_err(|e| GuanlanError::Internal(format!("序列化宿主配置失败：{e}")))?;
    Ok((format!("{formatted}\n"), root_obj.1))
}

fn toml_escape_basic(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out
}

fn merge_codex_mcp_config_toml(
    existing_raw: Option<&str>,
    endpoint: Option<&str>,
) -> Result<(String, bool), GuanlanError> {
    let command = resolve_host_command(endpoint);
    let mut kept_lines: Vec<String> = Vec::new();
    let mut merged_existing = false;
    if let Some(raw) = existing_raw.map(str::trim).filter(|s| !s.is_empty()) {
        merged_existing = true;
        let mut skipping_guanlan = false;
        for line in raw.lines() {
            let trimmed = line.trim();
            if trimmed.starts_with('[') {
                if !trimmed.ends_with(']') {
                    return Err(GuanlanError::Conflict(
                        "现有 .codex/config.toml 节头未闭合，已安全中止以避免覆写损坏".to_owned(),
                    ));
                }
                let section = trimmed[1..trimmed.len() - 1].trim();
                skipping_guanlan =
                    section == "mcp_servers.guanlan" || section.starts_with("mcp_servers.guanlan.");
                if !skipping_guanlan {
                    kept_lines.push(line.to_owned());
                }
                continue;
            }
            if !skipping_guanlan {
                kept_lines.push(line.to_owned());
            }
        }
    }
    while kept_lines.last().is_some_and(|l| l.trim().is_empty()) {
        kept_lines.pop();
    }
    let mut out = if kept_lines.is_empty() {
        String::new()
    } else {
        format!("{}\n\n", kept_lines.join("\n"))
    };
    out.push_str("[mcp_servers.guanlan]\n");
    out.push_str(&format!("command = \"{}\"\n", toml_escape_basic(&command)));
    if let Some(ep) = endpoint {
        out.push_str("args = [\"mcp\"]\n\n[mcp_servers.guanlan.env]\n");
        out.push_str(&format!(
            "GUANLAN_ENDPOINT = \"{}\"\n",
            toml_escape_basic(ep)
        ));
    } else {
        out.push_str("args = [\"mcp\", \"--workspace\", \"auto\", \"--mode\", \"collaborate\"]\n");
    }
    Ok((out, merged_existing))
}

fn host_hooks_relative_path(host: &str) -> &'static str {
    if host == "cursor" {
        ".cursor/hooks.json"
    } else {
        ".claude/settings.local.json"
    }
}

fn is_guanlan_hook_entry(entry: &serde_json::Value) -> bool {
    if let Some(cmd) = entry.get("command").and_then(|v| v.as_str()) {
        if cmd.contains("agent hook")
            && (cmd.contains("guanlan") || cmd.contains("guanlan-service"))
        {
            return true;
        }
    }
    if let Some(arr) = entry.get("hooks").and_then(|v| v.as_array()) {
        for sub in arr {
            if let Some(cmd) = sub.get("command").and_then(|v| v.as_str()) {
                if cmd.contains("agent hook")
                    && (cmd.contains("guanlan") || cmd.contains("guanlan-service"))
                {
                    return true;
                }
            }
        }
    }
    false
}

fn format_hook_command(command: &str, event: &str) -> String {
    if command.contains(' ') {
        format!(
            "\"{command}\" agent hook {event} --workspace auto --no-auto-spawn --timeout-ms 1000"
        )
    } else {
        format!("{command} agent hook {event} --workspace auto --no-auto-spawn --timeout-ms 1000")
    }
}

fn merge_host_hooks_config_json(
    existing_raw: Option<&str>,
    command: &str,
    remove_only: bool,
) -> Result<(String, bool), GuanlanError> {
    let mut root_map = match existing_raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => match serde_json::from_str::<serde_json::Value>(raw) {
            Ok(serde_json::Value::Object(map)) => map,
            Ok(_) => {
                return Err(GuanlanError::Conflict(
                    "现有宿主 Hook 配置文件根节点不是 JSON 对象，已安全中止以避免覆写损坏"
                        .to_owned(),
                ));
            }
            Err(err) => {
                return Err(GuanlanError::Conflict(format!(
                    "现有宿主 Hook 配置文件 JSON 解析失败（{err}），已安全中止"
                )));
            }
        },
        None => serde_json::Map::new(),
    };

    let mut hooks_map = match root_map.remove("hooks") {
        Some(serde_json::Value::Object(m)) => m,
        Some(_) => {
            return Err(GuanlanError::Conflict(
                "现有宿主 Hook 配置中的 hooks 不是对象，已安全中止".to_owned(),
            ));
        }
        None => serde_json::Map::new(),
    };

    let specs = [
        ("SessionStart", "session-start"),
        ("Notification", "notification-idle"),
        ("Stop", "stop"),
    ];
    let mut changed = false;

    for (key, subcmd) in specs {
        let existing_entries = match hooks_map.remove(key) {
            Some(serde_json::Value::Array(arr)) => arr,
            Some(other) => {
                hooks_map.insert(key.to_owned(), other);
                continue;
            }
            None => Vec::new(),
        };
        let mut kept: Vec<serde_json::Value> = Vec::with_capacity(existing_entries.len() + 1);
        for item in existing_entries {
            if is_guanlan_hook_entry(&item) {
                changed = true;
            } else {
                kept.push(item);
            }
        }
        if !remove_only {
            kept.push(serde_json::json!({
                "matcher": "*",
                "hooks": [
                    {
                        "type": "command",
                        "command": format_hook_command(command, subcmd),
                    }
                ]
            }));
            changed = true;
        }
        if !kept.is_empty() {
            hooks_map.insert(key.to_owned(), serde_json::Value::Array(kept));
        }
    }

    if !hooks_map.is_empty() {
        root_map.insert("hooks".to_owned(), serde_json::Value::Object(hooks_map));
    }

    let formatted = serde_json::to_string_pretty(&serde_json::Value::Object(root_map))
        .map_err(|e| GuanlanError::Internal(format!("序列化宿主 Hook 配置失败：{e}")))?;
    Ok((format!("{formatted}\n"), changed))
}

fn atomic_write_config_file(
    target_abs: &std::path::Path,
    existing_raw: Option<&str>,
    new_content: &str,
    label: &str,
) -> Result<(), GuanlanError> {
    if let Some(parent) = target_abs.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| GuanlanError::Internal(format!("创建{label}目录失败：{e}")))?;
    }
    if let Some(old_bytes) = existing_raw {
        let bak_path = PathBuf::from(format!("{}.bak", target_abs.display()));
        std::fs::write(&bak_path, old_bytes.as_bytes())
            .map_err(|e| GuanlanError::Internal(format!("写入{label}备份失败：{e}")))?;
    }
    let tmp_path = PathBuf::from(format!("{}.guanlan.tmp", target_abs.display()));
    std::fs::write(&tmp_path, new_content.as_bytes())
        .map_err(|e| GuanlanError::Internal(format!("写入{label}临时文件失败：{e}")))?;
    std::fs::rename(&tmp_path, target_abs).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        GuanlanError::Internal(format!("原子替换{label}失败：{e}"))
    })?;
    Ok(())
}

async fn mcp_host_config(
    State(state): State<AppState>,
    body: Result<Json<McpHostConfigRequest>, JsonRejection>,
) -> Result<Json<McpHostConfigResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    if request.include_hooks && request.uninstall_hooks {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "include_hooks 与 uninstall_hooks 不可同时为 true".to_owned(),
        )));
    }
    let host = request.host.trim().to_ascii_lowercase();
    let rel_path = host_target_relative_path(&host)?;
    let endpoint = validate_loopback_mcp_endpoint(request.endpoint.as_deref())?;
    if !request.dry_run && !request.confirm {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "写入工作区宿主配置需显式 confirm=true（或设 dry_run=true 仅预览）".to_owned(),
        )));
    }
    if !request.dry_run {
        state.require_active_writable()?;
    }
    let root_path = run_query(&state, |store| Ok(store.workspace()?.root_path.clone())).await?;
    let target_abs = PathBuf::from(&root_path).join(rel_path);
    let existing_raw = if target_abs.exists() {
        Some(std::fs::read_to_string(&target_abs).map_err(|e| {
            ApiError::from(GuanlanError::Internal(format!("读取现有宿主配置失败：{e}")))
        })?)
    } else {
        None
    };
    let (config_json, merged_existing) = if host == "codex" {
        merge_codex_mcp_config_toml(existing_raw.as_deref(), endpoint.as_deref())?
    } else {
        merge_host_mcp_config_json(existing_raw.as_deref(), &host, endpoint.as_deref())?
    };

    let mut hooks_target_relative_path = None;
    let mut hooks_written = false;
    let mut hooks_removed = false;
    let mut hooks_config_json = None;

    if request.include_hooks || request.uninstall_hooks {
        let hooks_rel = host_hooks_relative_path(&host);
        let hooks_abs = PathBuf::from(&root_path).join(hooks_rel);
        let hooks_existing = if hooks_abs.exists() {
            Some(std::fs::read_to_string(&hooks_abs).map_err(|e| {
                ApiError::from(GuanlanError::Internal(format!(
                    "读取现有宿主 Hook 配置失败：{e}"
                )))
            })?)
        } else {
            None
        };
        let command = resolve_host_command(None);
        if request.uninstall_hooks && hooks_existing.is_none() {
            hooks_target_relative_path = Some(hooks_rel.to_owned());
            hooks_config_json = Some("{}\n".to_owned());
        } else {
            let (merged_hooks_json, changed) = merge_host_hooks_config_json(
                hooks_existing.as_deref(),
                &command,
                request.uninstall_hooks,
            )?;
            if !request.dry_run && changed {
                atomic_write_config_file(
                    &hooks_abs,
                    hooks_existing.as_deref(),
                    &merged_hooks_json,
                    "宿主 Hook 配置",
                )?;
                if request.uninstall_hooks {
                    hooks_removed = true;
                } else {
                    hooks_written = true;
                }
            }
            hooks_target_relative_path = Some(hooks_rel.to_owned());
            hooks_config_json = Some(merged_hooks_json);
        }
    }

    if !request.dry_run && !request.uninstall_hooks {
        atomic_write_config_file(
            &target_abs,
            existing_raw.as_deref(),
            &config_json,
            "宿主配置",
        )?;
    }
    Ok(Json(McpHostConfigResponse {
        ok: true,
        host,
        target_relative_path: rel_path.to_owned(),
        target_absolute_path: target_abs.to_string_lossy().into_owned(),
        endpoint: endpoint.unwrap_or_else(|| "auto".to_owned()),
        merged_existing,
        written: !request.dry_run && !request.uninstall_hooks,
        config_json,
        hooks_target_relative_path,
        hooks_written,
        hooks_removed,
        hooks_config_json,
    }))
}

const GUANLAN_SKILL_MD: &str = include_str!("../../../../../skills/guanlan/SKILL.md");

async fn mcp_install_skill(
    State(state): State<AppState>,
    body: Result<Json<InstallSkillRequest>, JsonRejection>,
) -> Result<Json<InstallSkillResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let target = request.target.trim().to_ascii_lowercase();
    let rel_path = match target.as_str() {
        "claude" | "claude_code" => ".claude/skills/guanlan/SKILL.md",
        "agents" | "universal" => ".agents/skills/guanlan/SKILL.md",
        other => {
            return Err(ApiError::from(GuanlanError::BadRequest(format!(
                "不支持的 Skill 安装目标「{other}」（支持 claude | agents）"
            ))))
        }
    };
    if !request.dry_run && !request.confirm {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "向工作区写入协作 Skill 需显式 confirm=true（或设 dry_run=true 仅预览）".to_owned(),
        )));
    }
    if !request.dry_run {
        state.require_active_writable()?;
    }
    let root_path = run_query(&state, |store| Ok(store.workspace()?.root_path.clone())).await?;
    let target_abs = PathBuf::from(&root_path).join(rel_path);
    let template_sha256 = guanlan_core::domain::sha256_hex(GUANLAN_SKILL_MD.as_bytes());
    let existing_raw = if target_abs.exists() {
        Some(std::fs::read(&target_abs).map_err(|e| {
            ApiError::from(GuanlanError::Internal(format!("读取已有 Skill 失败：{e}")))
        })?)
    } else {
        None
    };
    let existing_sha256 = existing_raw
        .as_deref()
        .map(guanlan_core::domain::sha256_hex);
    if let Some(expected) = request
        .expected_sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let actual = existing_sha256.as_deref().unwrap_or("");
        if !actual.eq_ignore_ascii_case(expected) {
            return Err(ApiError::from(GuanlanError::Conflict(format!(
                "Skill 文件内容已在外部变更（expected={expected}, actual={actual}）"
            ))));
        }
    }
    let already_up_to_date = existing_sha256
        .as_deref()
        .is_some_and(|h| h.eq_ignore_ascii_case(&template_sha256));
    let mut written = false;
    if !request.dry_run && !already_up_to_date {
        if let Some(parent) = target_abs.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                ApiError::from(GuanlanError::Internal(format!("创建 Skill 目录失败：{e}")))
            })?;
        }
        if let Some(old_bytes) = existing_raw.as_ref() {
            let bak_path = PathBuf::from(format!("{}.bak", target_abs.display()));
            std::fs::write(&bak_path, old_bytes).map_err(|e| {
                ApiError::from(GuanlanError::Internal(format!("写入 Skill 备份失败：{e}")))
            })?;
        }
        let tmp_path = PathBuf::from(format!("{}.guanlan.tmp", target_abs.display()));
        std::fs::write(&tmp_path, GUANLAN_SKILL_MD.as_bytes()).map_err(|e| {
            ApiError::from(GuanlanError::Internal(format!(
                "写入 Skill 临时文件失败：{e}"
            )))
        })?;
        std::fs::rename(&tmp_path, &target_abs).map_err(|e| {
            let _ = std::fs::remove_file(&tmp_path);
            ApiError::from(GuanlanError::Internal(format!("原子落盘 Skill 失败：{e}")))
        })?;
        written = true;
    }
    Ok(Json(InstallSkillResponse {
        ok: true,
        target,
        target_relative_path: rel_path.to_owned(),
        target_absolute_path: target_abs.to_string_lossy().into_owned(),
        already_up_to_date,
        existing_sha256,
        template_sha256,
        written,
        content: GUANLAN_SKILL_MD.to_owned(),
    }))
}

async fn dispatches_list(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<DispatchesListResponse>, ApiError> {
    let status = param(&params, "status").map(str::to_owned);
    let initiative_id = param(&params, "initiative_id").map(str::to_owned);
    let limit = parse_limit(&params, "limit");
    let stall_threshold_secs = params
        .get("stall_threshold_secs")
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&v| v > 0);
    let resp = run_query(&state, move |store| {
        query::list_dispatches(
            store,
            status.as_deref(),
            initiative_id.as_deref(),
            limit,
            None,
            stall_threshold_secs,
        )
    })
    .await?;
    Ok(Json(resp))
}

async fn dispatches_create(
    State(state): State<AppState>,
    body: Result<Json<CreateDispatchRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    state.require_active_writable()?;
    let reply_rx = state
        .active_jobs()
        .create_dispatch(request)
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(5))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("签发任务单回执失败：{e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(dispatch)) => Ok((
            StatusCode::CREATED,
            Json(serde_json::json!({ "ok": true, "dispatch": dispatch })),
        )),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn dispatches_detail(
    State(state): State<AppState>,
    Path(dispatch_id): Path<String>,
) -> Result<Json<DispatchDetailResponse>, ApiError> {
    let resp = run_query(&state, move |store| {
        query::get_dispatch_detail(store, &dispatch_id, None, None)
    })
    .await?;
    Ok(Json(resp))
}

async fn dispatches_transition(
    State(state): State<AppState>,
    Path(dispatch_id): Path<String>,
    body: Result<Json<TransitionDispatchRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    state.require_active_writable()?;
    let reply_rx = state
        .active_jobs()
        .transition_dispatch(dispatch_id, request)
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(5))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("推进任务单回执失败：{e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(dispatch)) => Ok(Json(
            serde_json::json!({ "ok": true, "dispatch": dispatch }),
        )),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn dispatches_report(
    State(state): State<AppState>,
    Path(dispatch_id): Path<String>,
    body: Result<Json<ReportDispatchResultRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    state.require_active_writable()?;
    let reply_rx = state
        .active_jobs()
        .report_dispatch_result(dispatch_id, request)
        .map_err(|err| ApiError::with_generation(err, &state))?;
    let outcome = tokio::task::spawn_blocking(move || {
        reply_rx.recv_timeout(std::time::Duration::from_secs(5))
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("上报任务单回执失败：{e}")),
            &state,
        )
    })?;
    match outcome {
        Ok(Ok(dispatch)) => Ok(Json(
            serde_json::json!({ "ok": true, "dispatch": dispatch }),
        )),
        Ok(Err(err)) => Err(ApiError::with_generation(err, &state)),
        Err(_timeout) => Err(ApiError::with_generation(GuanlanError::IndexBusy, &state)),
    }
}

async fn dispatch_adapters_list(
    Query(params): Query<HashMap<String, String>>,
) -> Json<crate::dispatch_adapters::DispatchAdaptersResponse> {
    let force_refresh = matches!(
        param(&params, "refresh")
            .map(|v| v.to_ascii_lowercase())
            .as_deref(),
        Some("1" | "true" | "yes")
    );
    let resp = tokio::task::spawn_blocking(move || {
        crate::dispatch_adapters::probe_adapters(force_refresh)
    })
    .await
    .unwrap_or_else(|_| crate::dispatch_adapters::DispatchAdaptersResponse {
        ok: false,
        cached: false,
        adapters: Vec::new(),
    });
    Json(resp)
}

async fn dispatches_launch(
    State(state): State<AppState>,
    Path(dispatch_id): Path<String>,
    body: Result<Json<crate::dispatch_adapters::LaunchDispatchRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let did_for_query = dispatch_id.clone();
    let (detail, ws_root) = run_query(&state, move |store| {
        let ws_path = store.workspace()?.root_path;
        let d = query::get_dispatch_detail(store, &did_for_query, None, None)?;
        Ok((d, ws_path))
    })
    .await?;

    let (program, args, branch_slug, brief_file, short_command) =
        crate::dispatch_adapters::prepare_launch_plan(&detail, &ws_root, &request)
            .map_err(|err| ApiError::with_generation(err, &state))?;
    let brief_str = brief_file.to_string_lossy().into_owned();

    if request.dry_run {
        return Ok(Json(serde_json::json!({
            "ok": true,
            "launched": false,
            "dry_run": true,
            "adapter": request.adapter,
            "program": program,
            "args": args,
            "branch_slug": branch_slug,
            "brief_file": brief_str,
            "fallback_command": short_command,
            "dispatch": detail.dispatch,
        })));
    }

    state.require_active_writable()?;
    let cwd = std::path::PathBuf::from(&ws_root);
    let prog_for_exec = program.clone();
    let args_for_exec = args.clone();
    let exec_out = tokio::task::spawn_blocking(move || {
        crate::dispatch_adapters::execute_launch_process(&prog_for_exec, &args_for_exec, &cwd)
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("执行派发适配器任务异常：{e}")),
            &state,
        )
    })?;

    if !exec_out.exit_ok {
        let code = if exec_out.timed_out {
            "LAUNCH_TIMEOUT"
        } else {
            "LAUNCH_FAILED"
        };
        return Ok(Json(serde_json::json!({
            "ok": false,
            "launched": false,
            "code": code,
            "message": exec_out.error_message.unwrap_or_else(|| "派发器执行失败".to_owned()),
            "exit_code": exec_out.exit_code,
            "stdout": exec_out.stdout,
            "stderr": exec_out.stderr,
            "branch_slug": branch_slug,
            "brief_file": brief_str,
            "fallback_command": short_command,
            "dispatch": detail.dispatch,
        })));
    }

    let updated_dispatch = if detail.dispatch.status == "issued" {
        let trans_req = crate::dispatch_adapters::build_in_progress_transition(
            &request.adapter,
            &branch_slug,
            &exec_out,
        );
        let reply_rx = state
            .active_jobs()
            .transition_dispatch(dispatch_id, trans_req)
            .map_err(|err| ApiError::with_generation(err, &state))?;
        let outcome = tokio::task::spawn_blocking(move || {
            reply_rx.recv_timeout(std::time::Duration::from_secs(5))
        })
        .await
        .map_err(|e| {
            ApiError::with_generation(
                GuanlanError::Internal(format!("推进任务单至执行中失败：{e}")),
                &state,
            )
        })?;
        match outcome {
            Ok(Ok(d)) => d,
            Ok(Err(err)) => return Err(ApiError::with_generation(err, &state)),
            Err(_timeout) => {
                return Err(ApiError::with_generation(GuanlanError::IndexBusy, &state))
            }
        }
    } else {
        detail.dispatch
    };

    Ok(Json(serde_json::json!({
        "ok": true,
        "launched": true,
        "adapter": request.adapter,
        "program": program,
        "branch_slug": branch_slug,
        "brief_file": brief_str,
        "stdout": exec_out.stdout,
        "fallback_command": short_command,
        "dispatch": updated_dispatch,
    })))
}

async fn dispatches_wake(
    State(state): State<AppState>,
    Path(dispatch_id): Path<String>,
    body: Option<Json<crate::dispatch_adapters::WakeDispatchRequest>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let req = body.map(|Json(v)| v).unwrap_or_default();
    let did_lookup = dispatch_id.clone();
    let detail = run_query(&state, move |store| {
        query::get_dispatch_detail(store, &did_lookup, None, None)
    })
    .await?;

    let platform = detail.dispatch.target_platform.trim().to_ascii_lowercase();
    if platform != "orca" {
        return Err(ApiError::with_generation(
            GuanlanError::BadRequest(format!(
                "任务单 {dispatch_id} 的目标平台为「{}」，当前仅支持自动唤醒 orca 终端",
                detail.dispatch.target_platform
            )),
            &state,
        ));
    }

    if !req.dry_run {
        state.require_active_writable()?;
    }

    let did_for_wake = dispatch_id.clone();
    let worktree = detail.dispatch.worktree_path.clone();
    let session = detail.dispatch.session_id.clone();
    let dry_run = req.dry_run;
    let outcome = tokio::task::spawn_blocking(move || {
        crate::dispatch_adapters::wake_orca_session(
            &did_for_wake,
            worktree.as_deref(),
            session.as_deref(),
            dry_run,
        )
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("执行 Orca 唤醒任务异常：{e}")),
            &state,
        )
    })?;

    let updated_dispatch =
        if outcome.delivered && !req.dry_run && detail.dispatch.status == "suspended_hitl" {
            let trans_req = guanlan_core::dto::TransitionDispatchRequest {
                status: "in_progress".to_owned(),
                agent_platform: Some("orca".to_owned()),
                agent_name: detail.dispatch.agent_name.clone(),
                worktree_path: detail.dispatch.worktree_path.clone(),
                branch: detail.dispatch.branch.clone(),
                session_id: detail.dispatch.session_id.clone(),
                delivery_summary: Some("人工拍板清零阻塞，已唤醒 Orca 终端恢复执行".to_owned()),
            };
            let reply_rx = state
                .active_jobs()
                .transition_dispatch(dispatch_id.clone(), trans_req)
                .map_err(|err| ApiError::with_generation(err, &state))?;
            let trans_out = tokio::task::spawn_blocking(move || {
                reply_rx.recv_timeout(std::time::Duration::from_secs(5))
            })
            .await
            .map_err(|e| {
                ApiError::with_generation(
                    GuanlanError::Internal(format!("唤醒后切回执行中失败：{e}")),
                    &state,
                )
            })?;
            match trans_out {
                Ok(Ok(d)) => d,
                Ok(Err(err)) => return Err(ApiError::with_generation(err, &state)),
                Err(_timeout) => {
                    return Err(ApiError::with_generation(GuanlanError::IndexBusy, &state))
                }
            }
        } else {
            detail.dispatch
        };

    Ok(Json(serde_json::json!({
        "ok": outcome.ok,
        "delivered": outcome.delivered,
        "idempotent_skipped": outcome.idempotent_skipped,
        "dry_run": outcome.dry_run,
        "adapter": outcome.adapter,
        "dispatch_id": outcome.dispatch_id,
        "detail": outcome.detail,
        "fallback_prompt": outcome.fallback_prompt,
        "dispatch": updated_dispatch,
    })))
}

async fn orca_status_get(
    Query(params): Query<HashMap<String, String>>,
) -> Json<crate::dispatch_adapters::OrcaStatusResponse> {
    let force_refresh = matches!(
        param(&params, "refresh")
            .map(|v| v.to_ascii_lowercase())
            .as_deref(),
        Some("1" | "true" | "yes")
    );
    let resp = tokio::task::spawn_blocking(move || {
        crate::dispatch_adapters::probe_orca_status(force_refresh)
    })
    .await
    .unwrap_or_else(|_| crate::dispatch_adapters::OrcaStatusResponse {
        ok: false,
        cached: false,
        installed: false,
        running: false,
        runtime_ready: false,
        executable: None,
        app_version: None,
        default_agent: None,
        agents: Vec::new(),
        hint: "探活 Orca 状态失败".to_owned(),
    });
    Json(resp)
}

async fn dispatches_open_in_orca(
    State(state): State<AppState>,
    Path(dispatch_id): Path<String>,
    body: Option<Json<crate::dispatch_adapters::OpenInOrcaRequest>>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let req = body.map(|Json(v)| v).unwrap_or_default();
    let did_lookup = dispatch_id.clone();
    let detail = run_query(&state, move |store| {
        query::get_dispatch_detail(store, &did_lookup, None, None)
    })
    .await?;

    let worktree = detail.dispatch.worktree_path.clone();
    let branch = detail.dispatch.branch.clone();
    let mode = req.mode.clone();
    let dry_run = req.dry_run;
    let outcome = tokio::task::spawn_blocking(move || {
        crate::dispatch_adapters::open_dispatch_in_orca(
            worktree.as_deref(),
            branch.as_deref(),
            mode.as_deref(),
            dry_run,
        )
    })
    .await
    .map_err(|e| {
        ApiError::with_generation(
            GuanlanError::Internal(format!("执行 Orca 工作树聚焦异常：{e}")),
            &state,
        )
    })?;

    Ok(Json(serde_json::json!({
        "ok": outcome.ok,
        "opened": outcome.opened,
        "dry_run": outcome.dry_run,
        "command_preview": outcome.command_preview,
        "detail": outcome.detail,
        "dispatch_id": detail.dispatch.dispatch_id,
    })))
}

async fn workspace_resume_context_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<WorkspaceResumeContextResponse>, ApiError> {
    let initiative_id = param(&params, "initiative_id").map(str::to_owned);
    let max_changed_files = parse_limit(&params, "max_changed_files");
    let resp = run_query(&state, move |store| {
        query::workspace_resume_context(store, initiative_id.as_deref(), max_changed_files)
    })
    .await?;
    Ok(Json(resp))
}

async fn workspace_pending_decisions_handler(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<PendingDecisionsResponse>, ApiError> {
    let initiative_id = param(&params, "initiative_id").map(str::to_owned);
    let priority_filter = param(&params, "priority_filter").map(str::to_owned);
    let resp = run_query(&state, move |store| {
        query::list_pending_decisions(store, initiative_id.as_deref(), priority_filter.as_deref())
    })
    .await?;
    Ok(Json(resp))
}

async fn workspace_constitution_handler(
    State(state): State<AppState>,
) -> Result<Json<WorkspaceConstitutionResponse>, ApiError> {
    let resp = run_query(&state, query::workspace_constitution).await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct ReviewBoardQuery {
    #[serde(default)]
    now: Option<String>,
    #[serde(default)]
    stall_threshold_secs: Option<i64>,
}

async fn review_board(
    State(state): State<AppState>,
    Query(query): Query<ReviewBoardQuery>,
) -> Result<Json<ReviewBoardResponse>, ApiError> {
    let now = query.now;
    let threshold = query.stall_threshold_secs;
    let resp = run_query(&state, move |store| {
        guanlan_core::application::review_board::query_review_board(
            store,
            now.as_deref(),
            threshold,
        )
    })
    .await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct RepairOrphanRequest {
    action: String,
    #[serde(default)]
    node_id: Option<String>,
    #[serde(default)]
    note: Option<String>,
}

async fn review_board_repair_orphan(
    State(state): State<AppState>,
    Path(initiative_id): Path<String>,
    body: Result<Json<RepairOrphanRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let valid_action =
        guanlan_core::application::review_board::validate_orphan_repair_action(&request.action)?
            .to_owned();
    let init_check = initiative_id.clone();
    let exists = run_query(&state, move |store| {
        guanlan_core::application::review_board::initiative_exists(store, &init_check)
    })
    .await?;
    if !exists {
        return Err(ApiError::from(GuanlanError::NotFound(format!(
            "未找到专项 {initiative_id}"
        ))));
    }
    let (job_id, _, _) = state.active_jobs().submit_kind(JobKind::RepairOrphan {
        initiative_id,
        node_id: request.node_id,
        action: valid_action,
        note: request.note,
    });
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn file_summary(
    State(state): State<AppState>,
    Path(file_id): Path<String>,
) -> Result<Json<FileSummaryResponse>, ApiError> {
    let resp = run_query(&state, move |store| query::file_summary(store, &file_id)).await?;
    Ok(Json(resp))
}

async fn stream(State(state): State<AppState>) -> Response {
    let hello = serde_json::json!({
        "type": "hello",
        "instance_id": state.instance_id,
        "notice_seq": state.notices.as_ref().map(|hub| hub.next_seq()).unwrap_or(0),
        "index_generation": state.active_exec().cached_generation(),
    });
    let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<crate::index_jobs::SseNotice>();
    if let Some(hub) = state.notices.clone() {
        let (_, mut broadcast_rx) = hub.subscribe();
        tokio::spawn(async move {
            loop {
                match broadcast_rx.recv().await {
                    Ok(notice) => {
                        if tx.send(notice).is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }
    let inner = SseNoticeStream {
        rx,
        hello: Some(hello.to_string()),
    };
    Sse::new(inner)
        .keep_alive(
            KeepAlive::new()
                .interval(std::time::Duration::from_secs(15))
                .text("ping"),
        )
        .into_response()
}

struct SseNoticeStream {
    rx: tokio::sync::mpsc::UnboundedReceiver<crate::index_jobs::SseNotice>,
    hello: Option<String>,
}

impl futures_core::Stream for SseNoticeStream {
    type Item = Result<SseEvent, std::convert::Infallible>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        use std::task::Poll;
        if let Some(hello) = self.hello.take() {
            return Poll::Ready(Some(Ok(SseEvent::default().event("hello").data(hello))));
        }
        match self.rx.poll_recv(cx) {
            Poll::Ready(Some(notice)) => {
                if let Some(event_name) = notice.event_name {
                    let data = notice.dispatch.unwrap_or_else(|| {
                        serde_json::json!({
                            "type": event_name,
                            "at": notice.at,
                            "kinds": notice.kinds,
                        })
                    });
                    Poll::Ready(Some(Ok(SseEvent::default()
                        .event(event_name)
                        .data(data.to_string()))))
                } else {
                    let payload = serde_json::json!({
                        "type": "workspace-change",
                        "index_generation": notice.index_generation,
                        "new_events": notice.new_events,
                        "new_revisions": notice.new_revisions,
                        "at": notice.at,
                        "kinds": notice.kinds,
                    });
                    Poll::Ready(Some(Ok(SseEvent::default()
                        .event("workspace-change")
                        .data(payload.to_string()))))
                }
            }
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

async fn search(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<guanlan_core::dto::SearchResponse>, ApiError> {
    let q = param(&params, "q")
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            ApiError::from(GuanlanError::BadRequest(
                "检索需要非空 q 参数（关键词 / 编号 / 文件名缩写）".to_owned(),
            ))
        })?;
    let dir = match param(&params, "dir")
        .map(|v| v.trim().trim_end_matches(['/', '\\']))
        .filter(|v| !v.is_empty())
    {
        Some(raw) => Some(
            guanlan_core::storage::sandbox::validate_workspace_rel_path(raw)
                .map_err(ApiError::from)?,
        ),
        None => None,
    };
    let query = guanlan_core::query::SearchQuery {
        q: q.to_owned(),
        format: parse_format(param(&params, "format")),
        dir,
        limit: parse_limit(&params, "limit"),
    };
    let resp = run_query(&state, move |store| query::search(store, &query)).await?;
    Ok(Json(resp))
}

async fn audit_ledger(State(state): State<AppState>) -> Result<Json<serde_json::Value>, ApiError> {
    let max_single_bytes = state.budget.max_single();
    let in_use_bytes = state.budget.in_use_bytes();
    let payload = run_query(&state, move |store| {
        let ws = store.workspace()?;
        let ledger = guanlan_core::storage::ledger::verify_decision_ledger(store)?;
        let sandbox = guanlan_core::storage::sandbox::audit_workspace_file_paths(store)?;
        let ok = ledger.ok && sandbox.ok;
        Ok(serde_json::json!({
            "ok": ok,
            "index_generation": ws.index_generation,
            "workspace_id": ws.workspace_id,
            "ledger": ledger,
            "sandbox": sandbox,
            "response_budget": {
                "max_single_bytes": max_single_bytes,
                "in_use_bytes": in_use_bytes,
            },
        }))
    })
    .await?;
    Ok(Json(payload))
}

async fn capsule_preview(
    State(state): State<AppState>,
    body: Result<Json<guanlan_core::application::capsule::CapsulePreviewRequest>, JsonRejection>,
) -> Result<Json<guanlan_core::application::capsule::CapsulePreviewResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let resp = run_query(&state, move |store| {
        guanlan_core::application::capsule::preview_capsule(store, &request)
    })
    .await?;
    Ok(Json(resp))
}

async fn capsule_export(
    State(state): State<AppState>,
    body: Result<Json<guanlan_core::application::capsule::CapsuleExportRequest>, JsonRejection>,
) -> Result<Json<guanlan_core::application::capsule::CapsuleExportResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let resp = run_query(&state, move |store| {
        guanlan_core::application::capsule::export_capsule(store, &request)
    })
    .await?;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct CapsuleInspectRequest {
    capsule_dir: String,
}

async fn capsule_inspect(
    State(state): State<AppState>,
    body: Result<Json<CapsuleInspectRequest>, JsonRejection>,
) -> Result<Json<guanlan_core::application::capsule::CapsuleInspectResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let dir = request.capsule_dir.trim().to_owned();
    if dir.is_empty() {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "capsule_dir 不能为空".to_owned(),
        )));
    }
    let resp = tokio::task::spawn_blocking(move || {
        guanlan_core::application::capsule::inspect_capsule_dir(std::path::Path::new(&dir))
    })
    .await
    .map_err(|e| ApiError::from(GuanlanError::Internal(format!("胶囊核验任务失败：{e}"))))??;
    Ok(Json(resp))
}

#[derive(Debug, serde::Deserialize)]
struct CapsuleFileRequest {
    capsule_dir: String,
    bundled_rel_path: String,
}

async fn capsule_file(
    State(state): State<AppState>,
    body: Result<Json<CapsuleFileRequest>, JsonRejection>,
) -> Result<Json<guanlan_core::application::capsule::CapsuleFileContentResponse>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    let dir = request.capsule_dir.trim().to_owned();
    let rel = request.bundled_rel_path.trim().to_owned();
    if dir.is_empty() || rel.is_empty() {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "capsule_dir 与 bundled_rel_path 均不能为空".to_owned(),
        )));
    }
    let resp = tokio::task::spawn_blocking(move || {
        guanlan_core::application::capsule::read_capsule_file(std::path::Path::new(&dir), &rel)
    })
    .await
    .map_err(|e| ApiError::from(GuanlanError::Internal(format!("胶囊快照读取失败：{e}"))))??;
    Ok(Json(resp))
}

async fn search_rebuild(
    State(state): State<AppState>,
) -> Result<(StatusCode, Json<JobAccepted>), ApiError> {
    let (job_id, _, _) = state.active_jobs().submit_kind(JobKind::RebuildSearchIndex);
    Ok((StatusCode::ACCEPTED, Json(JobAccepted { ok: true, job_id })))
}

async fn mounts_list(State(state): State<AppState>) -> Json<MountListResponse> {
    let registry = state.active_mounts();
    let items = tokio::task::spawn_blocking(move || registry.list())
        .await
        .unwrap_or_default();
    Json(MountListResponse {
        ok: true,
        index_generation: state.active_exec().cached_generation().unwrap_or(0),
        items,
    })
}

#[derive(Debug, serde::Deserialize)]
struct MountRequest {
    root_path: String,
}

async fn mounts_mount(
    State(state): State<AppState>,
    body: Result<Json<MountRequest>, JsonRejection>,
) -> Result<Json<MountAccepted>, ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::with_generation(
            GuanlanError::BadRequest(format!("请求体不是合法 JSON：{rejection}")),
            &state,
        )
    })?;
    if request.root_path.trim().is_empty() {
        return Err(ApiError::from(GuanlanError::BadRequest(
            "挂载需要非空 root_path".to_owned(),
        )));
    }
    let registry = state.active_mounts();
    let info = tokio::task::spawn_blocking(move || registry.mount(&request.root_path))
        .await
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("挂载任务失败: {e}"))))??;
    Ok(Json(MountAccepted {
        ok: true,
        mount: info,
    }))
}

async fn mounts_unmount(
    State(state): State<AppState>,
    Path(mount_id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let registry = state.active_mounts();
    let rid = mount_id.clone();
    tokio::task::spawn_blocking(move || registry.unmount(&rid))
        .await
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("卸载任务失败: {e}"))))??;
    Ok(Json(
        serde_json::json!({ "ok": true, "mount_id": mount_id }),
    ))
}

async fn mounts_files(
    State(state): State<AppState>,
    Path(mount_id): Path<String>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<MountedFilesResponse>, ApiError> {
    let limit = parse_limit(&params, "limit").unwrap_or(1000).clamp(1, 5000) as usize;
    let registry = state.active_mounts();
    let resp = tokio::task::spawn_blocking(move || registry.list_mount_files(&mount_id, limit))
        .await
        .map_err(|e| {
            ApiError::from(GuanlanError::Internal(format!("读取挂载目录树失败: {e}")))
        })??;
    Ok(Json(resp))
}

async fn search_cross(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<CrossSearchResponse>, ApiError> {
    let q = param(&params, "q")
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| {
            ApiError::from(GuanlanError::BadRequest(
                "检索需要非空 q 参数（关键词 / 编号 / 文件名缩写）".to_owned(),
            ))
        })?;
    let query = guanlan_core::query::SearchQuery {
        q: q.to_owned(),
        format: parse_format(param(&params, "format")),
        dir: param(&params, "dir").map(str::to_owned),
        limit: parse_limit(&params, "limit"),
    };
    let primary_query = query.clone();
    let primary = run_query(&state, move |store| {
        guanlan_core::query::search(store, &primary_query)
    })
    .await?;
    let registry = state.active_mounts();
    let mounted = tokio::task::spawn_blocking(move || registry.search_mounts(&query))
        .await
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("挂载区检索任务失败: {e}"))))?;
    let limit = parse_limit(&params, "limit").unwrap_or(30).clamp(1, 100) as usize;
    Ok(Json(guanlan_core::query::cross_search::merge_cross_search(
        primary, mounted, limit,
    )))
}

async fn run_revision_query<T, F>(state: &AppState, revision_id: &str, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: Fn(&guanlan_core::storage::ReadonlyStore, &str) -> Result<T, GuanlanError>
        + Clone
        + Send
        + 'static,
{
    let registry = state.active_mounts();
    let rid = revision_id.to_owned();
    let mount_probe = tokio::task::spawn_blocking(move || registry.find_revision(&rid))
        .await
        .ok()
        .and_then(|probed| probed.ok())
        .flatten();
    if let Some(mount_id) = mount_probe {
        let registry = state.active_mounts();
        let rid = revision_id.to_owned();
        let closure = f.clone();
        return tokio::task::spawn_blocking(move || {
            registry.run_on_mount(&mount_id, |store| closure(store, &rid))
        })
        .await
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("挂载区查询任务失败: {e}"))))?
        .map_err(ApiError::from);
    }
    let rid = revision_id.to_owned();
    run_query(state, move |store| f(store, &rid)).await
}

async fn run_file_query<T, F>(state: &AppState, file_id: &str, f: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: Fn(&guanlan_core::storage::ReadonlyStore, &str) -> Result<T, GuanlanError>
        + Clone
        + Send
        + 'static,
{
    let registry = state.active_mounts();
    let fid = file_id.to_owned();
    let mount_probe = tokio::task::spawn_blocking(move || registry.find_file(&fid))
        .await
        .ok()
        .and_then(|probed| probed.ok())
        .flatten();
    if let Some(mount_id) = mount_probe {
        let registry = state.active_mounts();
        let fid = file_id.to_owned();
        let closure = f.clone();
        return tokio::task::spawn_blocking(move || {
            registry.run_on_mount(&mount_id, |store| closure(store, &fid))
        })
        .await
        .map_err(|e| ApiError::from(GuanlanError::Internal(format!("挂载区查询任务失败: {e}"))))?
        .map_err(ApiError::from);
    }
    let fid = file_id.to_owned();
    run_query(state, move |store| f(store, &fid)).await
}

async fn cross_write_preflight(state: &AppState, file_id: &str) -> Result<(), ApiError> {
    let registry = state.active_mounts();
    let fid = file_id.to_owned();
    let provenance = tokio::task::spawn_blocking(move || registry.provenance_file(&fid))
        .await
        .ok()
        .and_then(|probed| probed.ok())
        .unwrap_or(None);
    if let Some(mount) = provenance {
        return Err(ApiError::from(GuanlanError::CrossWorkspaceForbidden(format!(
            "文件 {file_id} 属于参考工作区「{}」（{}）：参考工作区只读，主/挂载区之间禁止改名、移动与删除",
            mount.name, mount.root_path
        ))));
    }
    Ok(())
}

async fn graph(Query(_params): Query<HashMap<String, String>>) -> ApiError {
    GuanlanError::NotImplemented("graph").into()
}

#[derive(Debug, Clone, serde::Serialize)]
pub(crate) struct GitCommitItem {
    pub sha: String,
    pub date: String,
    pub subject: String,
}

#[derive(Debug, serde::Serialize)]
struct GitCommitsResponse {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    commits: Option<Vec<GitCommitItem>>,
}

const GIT_LOG_TIMEOUT_SECS: u64 = 5;
const GIT_LOG_CACHE_TTL_SECS: u64 = 60;

type GitLogCache = std::collections::HashMap<String, (std::time::Instant, Vec<GitCommitItem>)>;

fn git_log_cache() -> &'static std::sync::Mutex<GitLogCache> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<GitLogCache>> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn run_git_log(
    root: &str,
    since: Option<&str>,
    limit: u32,
) -> Result<Vec<GitCommitItem>, &'static str> {
    use std::io::Read;
    use std::process::{Command, Stdio};

    let mut command = Command::new("git");
    command
        .args([
            "-C",
            root,
            "log",
            "--max-count",
            &limit.to_string(),
            "--format=%H%x1f%cI%x1f%s",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    if let Some(since_iso) = since {
        command.arg(format!("--since={since_iso}"));
    }
    let mut child = command.spawn().map_err(|_| "git_unavailable")?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(GIT_LOG_TIMEOUT_SECS);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err("git_timeout");
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(_) => return Err("git_error"),
        }
    };
    if !status.success() {
        return Err("git_error");
    }
    let mut stdout = Vec::new();
    child
        .stdout
        .take()
        .expect("stdout 已管道化")
        .read_to_end(&mut stdout)
        .map_err(|_| "git_error")?;
    let text = String::from_utf8_lossy(&stdout);
    let items = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .filter_map(|line| {
            let mut parts = line.split('\u{1f}');
            let sha = parts.next()?.trim().to_owned();
            let date = parts.next()?.trim().to_owned();
            let subject = parts.next()?.trim().to_owned();
            if sha.is_empty() || date.is_empty() {
                return None;
            }
            Some(GitCommitItem { sha, date, subject })
        })
        .collect();
    Ok(items)
}

async fn git_commits(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<GitCommitsResponse>, ApiError> {
    let limit = params
        .get("limit")
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(20)
        .clamp(1, 50);
    let since = params
        .get("since")
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty());
    let root = run_query(&state, |store| Ok(store.workspace()?.root_path.clone())).await?;
    if !PathBuf::from(&root).join(".git").exists() {
        return Ok(Json(GitCommitsResponse {
            ok: false,
            reason: Some("not_a_repository".to_owned()),
            commits: None,
        }));
    }
    let cache_key = format!("{root}|{since:?}|{limit}");
    if let Ok(cache) = git_log_cache().lock() {
        if let Some((stored_at, items)) = cache.get(&cache_key) {
            if stored_at.elapsed() < std::time::Duration::from_secs(GIT_LOG_CACHE_TTL_SECS) {
                return Ok(Json(GitCommitsResponse {
                    ok: true,
                    reason: None,
                    commits: Some(items.clone()),
                }));
            }
        }
    }
    let root_for_task = root.clone();
    let spawned =
        tokio::task::spawn_blocking(move || run_git_log(&root_for_task, since.as_deref(), limit))
            .await;
    match spawned {
        Err(join) => Err(ApiError::with_generation(
            GuanlanError::Internal(format!("git log 任务失败：{join}")),
            &state,
        )),
        Ok(Err(reason)) => Ok(Json(GitCommitsResponse {
            ok: false,
            reason: Some(reason.to_owned()),
            commits: None,
        })),
        Ok(Ok(items)) => {
            if let Ok(mut cache) = git_log_cache().lock() {
                cache.insert(cache_key, (std::time::Instant::now(), items.clone()));
            }
            Ok(Json(GitCommitsResponse {
                ok: true,
                reason: None,
                commits: Some(items),
            }))
        }
    }
}

async fn index_jobs(
    State(state): State<AppState>,
    body: Result<Json<IndexJobRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<IndexJobAccepted>), ApiError> {
    let Json(request) = body.map_err(|rejection| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "请求体不是合法 JSON：{rejection}"
        )))
    })?;
    let kind = JobKind::parse(&request.kind).ok_or_else(|| {
        ApiError::from(GuanlanError::BadRequest(format!(
            "未知任务类型「{}」：外部可提 verify_all|changed_paths|l4a_summary|set_initiative_dirs",
            request.kind
        )))
    })?;
    let kind = match kind {
        JobKind::ChangedPaths(_) => {
            let paths = request.paths.clone().unwrap_or_default();
            if paths.is_empty() {
                return Err(ApiError::from(GuanlanError::BadRequest(
                    "changed_paths 任务需要 paths（≤2000 条相对路径）".to_owned(),
                )));
            }
            if paths.len() > 2000 {
                return Err(ApiError::from(GuanlanError::BadRequest(format!(
                    "paths 超过 2000 条上限（{} 条）",
                    paths.len()
                ))));
            }
            JobKind::ChangedPaths(paths)
        }
        JobKind::SetInitiativeDirs(_) => {
            let dirs = request.dirs.clone().unwrap_or_default();
            if dirs.is_empty() {
                return Err(ApiError::from(GuanlanError::BadRequest(
                    "set_initiative_dirs 任务需要 dirs（≤64 条目录名）".to_owned(),
                )));
            }
            if dirs.len() > 64 {
                return Err(ApiError::from(GuanlanError::BadRequest(format!(
                    "dirs 超过 64 条上限（{} 条）",
                    dirs.len()
                ))));
            }
            JobKind::SetInitiativeDirs(dirs)
        }
        other => other,
    };
    let (job_id, merged, index_generation) = state.active_jobs().submit_external(kind)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(IndexJobAccepted {
            ok: true,
            job_id,
            state: "queued".to_owned(),
            merged,
            index_generation,
        }),
    ))
}

async fn job_status(
    State(state): State<AppState>,
    Path(job_id): Path<String>,
) -> Result<Json<IndexJobStatusResponse>, ApiError> {
    let job = state.active_jobs().get(&job_id).ok_or_else(|| {
        ApiError::from(GuanlanError::NotFound(format!("索引任务不存在：{job_id}")))
    })?;
    Ok(Json(job.to_response()))
}

async fn job_cancel(
    State(state): State<AppState>,
    Path(job_id): Path<String>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let response_state = state
        .active_jobs()
        .cancel(&job_id)
        .map_err(ApiError::from)?;
    Ok((
        StatusCode::ACCEPTED,
        Json(serde_json::json!({
            "ok": true,
            "job_id": job_id,
            "state": response_state,
        })),
    ))
}

async fn job_result(
    State(state): State<AppState>,
    Path(job_id): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let job = state.active_jobs().get(&job_id).ok_or_else(|| {
        ApiError::from(GuanlanError::NotFound(format!("索引任务不存在：{job_id}")))
    })?;
    let response = job.to_response();
    let next_cursor = response
        .result
        .as_ref()
        .and_then(|result| result.get("next_cursor"))
        .and_then(|cursor| cursor.as_str())
        .map(str::to_owned);
    Ok(Json(serde_json::json!({
        "ok": true,
        "job_id": job.job_id,
        "state": response.state,
        "kind": response.kind,
        "result": response.result,
        "next_cursor": next_cursor,
    })))
}

#[cfg(test)]
#[path = "longtask_tests.rs"]
mod longtask_tests;
#[cfg(test)]
#[path = "http_tests.rs"]
mod tests;

//! 面向脚本与外部智能体的结构化命令行代理（`guanlan agent <cmd> --json`）。
//!
//! 职责与约束：
//! - 纯本地回环 HTTP 代理，复用 [`crate::mcp`] 的服务发现、Worktree 权威 root_key
//!   解析与双根路径沙箱——绝不直接打开 SQLite、不争抢服务锁、不直读业务文件；
//! - 所有成功与失败响应严格向 stdout 输出单行 JSON 包络，诊断日志一律走 stderr；
//! - 退出码确定性分级：`0` 成功、`2` 参数错误、`3` 服务不可达/超时、
//!   `4` 路径越界或凭据/权限拒绝、`5` `--assert-no-p0` 命中 P0 卡点、`6` 任务单不存在或状态非法。

pub mod hook;

use std::collections::BTreeMap;
use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde_json::{json, Value};

use guanlan_core::application::context::is_sensitive_secret_path;
use guanlan_core::error::GuanlanError;

use crate::mcp::{
    attach_worktree_fields, poll_job_until_settled, resolve_file, sanitize_dual_root_rel_path,
    urlencode, validate_identifier_segment, worktree, DynamicHttpBackend, HttpBackend, McpBackend,
    McpHttpRequest, McpHttpResponse,
};

pub const EXIT_OK: i32 = 0;
pub const EXIT_BAD_ARGS: i32 = 2;
pub const EXIT_SERVICE_UNAVAILABLE: i32 = 3;
pub const EXIT_PERMISSION_OR_SANDBOX: i32 = 4;
pub const EXIT_P0_BLOCKED: i32 = 5;
pub const EXIT_DISPATCH_INVALID: i32 = 6;

const DEFAULT_TIMEOUT_MS: u64 = 5_000;
const DEFAULT_CONTEXT_BUDGET_CHARS: usize = 12_000;
const MIN_CONTEXT_BUDGET_CHARS: usize = 500;

pub(super) struct GlobalOptions {
    pub(super) workspace: Option<String>,
    pub(super) endpoint: Option<String>,
    pub(super) exact_root: bool,
    pub(super) allow_auto_spawn: bool,
    pub(super) timeout_ms: u64,
    pub(super) subcommand: Option<String>,
    pub(super) sub_args: Vec<String>,
}

pub(super) struct AgentOutcomeError {
    pub(super) exit_code: i32,
    pub(super) code: &'static str,
    pub(super) message: String,
    pub(super) retryable: bool,
    pub(super) extra_data: Option<Value>,
}

impl AgentOutcomeError {
    fn bad_args(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_BAD_ARGS,
            code: "INVALID_ARGS",
            message: message.into(),
            retryable: false,
            extra_data: None,
        }
    }

    fn unavailable(message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_SERVICE_UNAVAILABLE,
            code: "SERVICE_UNAVAILABLE",
            message: message.into(),
            retryable: true,
            extra_data: None,
        }
    }

    fn sandbox(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_PERMISSION_OR_SANDBOX,
            code,
            message: message.into(),
            retryable: false,
            extra_data: None,
        }
    }

    fn dispatch(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            exit_code: EXIT_DISPATCH_INVALID,
            code,
            message: message.into(),
            retryable: false,
            extra_data: None,
        }
    }
}

pub(super) enum ResolvedBackend {
    Dynamic(DynamicHttpBackend),
    Explicit { endpoint: String, timeout: Duration },
}

impl McpBackend for ResolvedBackend {
    fn call(&self, req: McpHttpRequest) -> Result<McpHttpResponse, String> {
        match self {
            Self::Dynamic(inner) => inner.call(req),
            Self::Explicit { endpoint, timeout } => {
                HttpBackend::with_timeout(endpoint.clone(), *timeout).call_with_headers(&req, &[])
            }
        }
    }

    fn workspace_target(&self) -> Option<&worktree::ResolvedWorkspaceTarget> {
        match self {
            Self::Dynamic(inner) => Some(&inner.target),
            Self::Explicit { .. } => None,
        }
    }
}

impl ResolvedBackend {
    fn endpoint_str(&self) -> String {
        match self {
            Self::Dynamic(inner) => inner.current_endpoint(),
            Self::Explicit { endpoint, .. } => endpoint.clone(),
        }
    }

    fn workspace_envelope(&self) -> Value {
        match self {
            Self::Dynamic(inner) => {
                let wt = inner.target.worktree_meta.as_ref();
                json!({
                    "root_key": inner.target.root_key,
                    "is_worktree": wt.is_some(),
                    "branch": wt.and_then(|m| m.branch.clone()),
                    "worktree_path": wt.map(|m| m.worktree_root.to_string_lossy().into_owned()),
                })
            }
            Self::Explicit { .. } => json!({
                "root_key": null,
                "is_worktree": false,
                "branch": null,
                "worktree_path": null,
            }),
        }
    }

    fn work_dir_for_git(&self) -> PathBuf {
        match self {
            Self::Dynamic(inner) => inner
                .target
                .worktree_meta
                .as_ref()
                .map(|m| m.worktree_root.clone())
                .unwrap_or_else(|| inner.target.main_repo_root.clone()),
            Self::Explicit { .. } => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        }
    }
}

/// CLI 子入口：执行 `guanlan agent <subcommand>`，向 stdout 打印单行 JSON 并以确定性退出码退出。
pub fn run(args: &[String]) -> ! {
    let stdin_buf = if args.iter().any(|a| a == "hook") {
        read_stdin_bounded_nonblocking(Duration::from_millis(120))
    } else if wants_stdin(args) {
        let mut buf = Vec::new();
        match std::io::stdin().read_to_end(&mut buf) {
            Ok(_) => Some(buf),
            Err(err) => {
                let out = error_envelope(&AgentOutcomeError::bad_args(format!(
                    "读取 stdin 失败：{err}"
                )));
                println!("{out}");
                std::process::exit(EXIT_BAD_ARGS);
            }
        }
    } else {
        None
    };

    let (code, payload) = run_to_outcome(args, stdin_buf.as_deref());
    println!("{payload}");
    std::process::exit(code);
}

fn read_stdin_bounded_nonblocking(wait: Duration) -> Option<Vec<u8>> {
    if std::io::stdin().is_terminal() {
        return None;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    let _ = std::thread::Builder::new()
        .name("guanlan-hook-stdin".to_owned())
        .spawn(move || {
            let mut buf = Vec::new();
            let _ = std::io::stdin().take(64 * 1024).read_to_end(&mut buf);
            let _ = tx.send(buf);
        });
    rx.recv_timeout(wait).ok().filter(|v| !v.is_empty())
}

/// 纯函数执行器（供单元与集成测试复用，不触发进程退出）。
pub fn run_to_outcome(args: &[String], stdin_bytes: Option<&[u8]>) -> (i32, Value) {
    let opts = match parse_global_options(args) {
        Ok(parsed) => parsed,
        Err(err) => {
            if args.iter().any(|a| a == "hook") {
                return (hook::fail_open_exit_code(), json!({}));
            }
            return (err.exit_code, error_envelope(&err));
        }
    };

    let Some(subcmd) = opts.subcommand.as_deref() else {
        let err = AgentOutcomeError::bad_args(
            "缺少子命令（支持 status | resume | context | decisions | checkpoint | propose | dispatch-report | watch-bridge | hook）",
        );
        return (err.exit_code, error_envelope(&err));
    };

    if subcmd == "hook" {
        return hook::run_hook(&opts, stdin_bytes);
    }

    if !matches!(
        subcmd,
        "status"
            | "resume"
            | "context"
            | "decisions"
            | "checkpoint"
            | "propose"
            | "dispatch-report"
            | "watch-bridge"
    ) {
        let err = AgentOutcomeError::bad_args(format!("未知子命令「{subcmd}」"));
        return (err.exit_code, error_envelope(&err));
    }

    let backend = match connect_backend(&opts) {
        Ok(b) => b,
        Err(err) => return (err.exit_code, error_envelope(&err)),
    };

    let result = match subcmd {
        "status" => cmd_status(&opts.sub_args, &backend),
        "resume" => cmd_resume(&opts.sub_args, &backend),
        "context" => cmd_context(&opts.sub_args, &backend),
        "decisions" => cmd_decisions(&opts.sub_args, &backend),
        "checkpoint" => cmd_checkpoint(&opts.sub_args, &backend),
        "propose" => cmd_propose(&opts.sub_args, &backend, stdin_bytes),
        "dispatch-report" => cmd_dispatch_report(&opts.sub_args, &backend),
        "watch-bridge" => cmd_watch_bridge(&opts.sub_args, &backend, opts.timeout_ms),
        _ => Err(AgentOutcomeError::bad_args("未知子命令")),
    };

    match result {
        Ok(data) => (
            EXIT_OK,
            json!({
                "ok": true,
                "schema_version": "1.0",
                "workspace": backend.workspace_envelope(),
                "data": data,
            }),
        ),
        Err(err) => (err.exit_code, error_envelope(&err)),
    }
}

fn wants_stdin(args: &[String]) -> bool {
    args.iter().any(|a| a == "--stdin")
}

fn error_envelope(err: &AgentOutcomeError) -> Value {
    let mut base = json!({
        "ok": false,
        "schema_version": "1.0",
        "error": {
            "code": err.code,
            "message": err.message,
            "retryable": err.retryable,
        }
    });
    if let Some(extra) = &err.extra_data {
        base["data"] = extra.clone();
    }
    base
}

fn parse_global_options(args: &[String]) -> Result<GlobalOptions, AgentOutcomeError> {
    let mut workspace: Option<String> = None;
    let mut endpoint: Option<String> = None;
    let mut exact_root = false;
    let mut allow_auto_spawn = true;
    let mut timeout_ms = DEFAULT_TIMEOUT_MS;
    let mut subcommand: Option<String> = None;
    let mut sub_args: Vec<String> = Vec::new();

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "--workspace" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--workspace 缺少参数"))?;
                workspace = Some(val.clone());
                i += 2;
            }
            "--endpoint" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--endpoint 缺少参数"))?;
                endpoint = Some(val.clone());
                i += 2;
            }
            "--timeout-ms" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--timeout-ms 缺少参数"))?;
                timeout_ms = raw
                    .parse::<u64>()
                    .map_err(|_| AgentOutcomeError::bad_args("--timeout-ms 必须为正整数"))?
                    .max(100);
                i += 2;
            }
            "--exact-root" => {
                exact_root = true;
                i += 1;
            }
            "--no-auto-spawn" => {
                allow_auto_spawn = false;
                i += 1;
            }
            "--auto-spawn" => {
                allow_auto_spawn = true;
                i += 1;
            }
            "--json" => {
                i += 1;
            }
            other => {
                if let Some(val) = other.strip_prefix("--workspace=") {
                    workspace = Some(val.to_owned());
                } else if let Some(val) = other.strip_prefix("--endpoint=") {
                    endpoint = Some(val.to_owned());
                } else if let Some(val) = other.strip_prefix("--timeout-ms=") {
                    timeout_ms = val
                        .parse::<u64>()
                        .map_err(|_| AgentOutcomeError::bad_args("--timeout-ms 必须为正整数"))?
                        .max(100);
                } else if subcommand.is_none() && !other.starts_with('-') {
                    subcommand = Some(other.to_owned());
                } else {
                    sub_args.push(other.to_owned());
                }
                i += 1;
            }
        }
    }

    Ok(GlobalOptions {
        workspace,
        endpoint,
        exact_root,
        allow_auto_spawn,
        timeout_ms,
        subcommand,
        sub_args,
    })
}

pub(super) fn connect_backend(opts: &GlobalOptions) -> Result<ResolvedBackend, AgentOutcomeError> {
    let timeout = Duration::from_millis(opts.timeout_ms);
    if let Some(ep_raw) = opts
        .endpoint
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let (normalized, _, _) = crate::runtime::registry::is_loopback_http_endpoint(ep_raw)
            .map_err(|e| AgentOutcomeError::bad_args(e.to_string()))?;
        return Ok(ResolvedBackend::Explicit {
            endpoint: normalized,
            timeout,
        });
    }

    let ws_str = opts.workspace.as_deref().unwrap_or("auto");
    let backend = DynamicHttpBackend::connect(ws_str, opts.exact_root, opts.allow_auto_spawn)
        .map_err(map_guanlan_error_to_outcome)?;
    Ok(ResolvedBackend::Dynamic(backend.with_timeout(timeout)))
}

fn map_guanlan_error_to_outcome(err: GuanlanError) -> AgentOutcomeError {
    match &err {
        GuanlanError::NotFound(_) | GuanlanError::IndexBusy => {
            AgentOutcomeError::unavailable(err.to_string())
        }
        GuanlanError::BadRequest(msg) => {
            let classified = classify_sandbox_message(msg);
            if classified.exit_code == EXIT_PERMISSION_OR_SANDBOX {
                classified
            } else {
                AgentOutcomeError::bad_args(msg.clone())
            }
        }
        _ => AgentOutcomeError::unavailable(err.to_string()),
    }
}

fn classify_sandbox_message(msg: &str) -> AgentOutcomeError {
    if msg.contains("SECRET_PATH_DENIED") {
        return AgentOutcomeError::sandbox("SECRET_PATH_DENIED", msg.to_owned());
    }
    if msg.contains("PATH_ESCAPE_DENIED") {
        return AgentOutcomeError::sandbox("PATH_ESCAPE_DENIED", msg.to_owned());
    }
    if msg.contains("PATH_OUTSIDE_WORKSPACE") {
        return AgentOutcomeError::sandbox("PATH_OUTSIDE_WORKSPACE", msg.to_owned());
    }
    if msg.contains("PERMISSION_DENIED") {
        return AgentOutcomeError::sandbox("PERMISSION_DENIED", msg.to_owned());
    }
    AgentOutcomeError::bad_args(msg.to_owned())
}

fn call_backend_json(
    backend: &dyn McpBackend,
    method: &'static str,
    path: String,
    body: Option<Value>,
) -> Result<Value, AgentOutcomeError> {
    let resp = backend
        .call(McpHttpRequest { method, path, body })
        .map_err(AgentOutcomeError::unavailable)?;
    if resp.is_success() {
        return Ok(resp.body);
    }
    let code = resp
        .body
        .get("code")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_owned();
    let msg = resp.error_text();
    if resp.status == 404 {
        if msg.contains("dispatch") || msg.contains("任务单") || code == "NOT_FOUND" {
            return Err(AgentOutcomeError::dispatch("DISPATCH_NOT_FOUND", msg));
        }
        return Err(AgentOutcomeError::dispatch("NOT_FOUND", msg));
    }
    if resp.status == 409 || resp.status == 422 {
        return Err(AgentOutcomeError::dispatch("INVALID_TRANSITION", msg));
    }
    if resp.status == 403 {
        return Err(AgentOutcomeError::sandbox("PERMISSION_DENIED", msg));
    }
    if resp.status == 400 {
        return Err(classify_sandbox_message(&msg));
    }
    Err(AgentOutcomeError::unavailable(msg))
}

fn cmd_status(args: &[String], backend: &ResolvedBackend) -> Result<Value, AgentOutcomeError> {
    if !args.is_empty() {
        return Err(AgentOutcomeError::bad_args(format!(
            "status 不接受额外参数：{}",
            args.join(" ")
        )));
    }
    let status_body = call_backend_json(backend, "GET", "/api/v1/status".to_owned(), None)?;
    let pending = call_backend_json(
        backend,
        "GET",
        "/api/v1/workspace/pending-decisions".to_owned(),
        None,
    )?;
    let dispatches = call_backend_json(
        backend,
        "GET",
        "/api/v1/dispatches?limit=50".to_owned(),
        None,
    )?;

    let active_dispatch_count = dispatches
        .get("items")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|d| {
                    matches!(
                        d.get("status").and_then(Value::as_str),
                        Some("issued" | "in_progress" | "suspended_hitl" | "ready_for_review")
                    )
                })
                .count()
        })
        .unwrap_or(0);

    Ok(json!({
        "endpoint": backend.endpoint_str(),
        "instance_id": status_body.get("instance_id").cloned().unwrap_or(Value::Null),
        "root_key": backend
            .workspace_target()
            .map(|t| Value::String(t.root_key.clone()))
            .or_else(|| status_body.get("root_key").cloned())
            .unwrap_or(Value::Null),
        "index_generation": status_body.get("index_generation").cloned().unwrap_or(Value::Null),
        "worktree_meta": backend.workspace_envelope(),
        "pending_p0_count": pending.get("p0_count").and_then(Value::as_u64).unwrap_or(0),
        "pending_p1_count": pending.get("p1_count").and_then(Value::as_u64).unwrap_or(0),
        "pending_total": pending.get("total").and_then(Value::as_u64).unwrap_or(0),
        "active_dispatch_count": active_dispatch_count,
    }))
}

fn cmd_resume(args: &[String], backend: &dyn McpBackend) -> Result<Value, AgentOutcomeError> {
    let mut initiative_id: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--initiative" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--initiative 缺少参数"))?;
                initiative_id = Some(
                    validate_identifier_segment("initiative_id", val)
                        .map_err(AgentOutcomeError::bad_args)?,
                );
                i += 2;
            }
            other => {
                if let Some(val) = other.strip_prefix("--initiative=") {
                    initiative_id = Some(
                        validate_identifier_segment("initiative_id", val)
                            .map_err(AgentOutcomeError::bad_args)?,
                    );
                    i += 1;
                } else {
                    return Err(AgentOutcomeError::bad_args(format!(
                        "resume 未知参数：{other}"
                    )));
                }
            }
        }
    }
    let path = match initiative_id {
        Some(id) => format!(
            "/api/v1/workspace/resume-context?initiative_id={}",
            urlencode(&id)
        ),
        None => "/api/v1/workspace/resume-context".to_owned(),
    };
    call_backend_json(backend, "GET", path, None)
}

fn cmd_context(args: &[String], backend: &dyn McpBackend) -> Result<Value, AgentOutcomeError> {
    let mut dispatch_id: Option<String> = None;
    let mut initiative_id: Option<String> = None;
    let mut budget_chars = DEFAULT_CONTEXT_BUDGET_CHARS;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--dispatch" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--dispatch 缺少参数"))?;
                dispatch_id = Some(
                    validate_identifier_segment("dispatch_id", val)
                        .map_err(AgentOutcomeError::bad_args)?,
                );
                i += 2;
            }
            "--initiative" => {
                let val = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--initiative 缺少参数"))?;
                initiative_id = Some(
                    validate_identifier_segment("initiative_id", val)
                        .map_err(AgentOutcomeError::bad_args)?,
                );
                i += 2;
            }
            "--budget" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--budget 缺少参数"))?;
                budget_chars = raw
                    .parse::<usize>()
                    .map_err(|_| AgentOutcomeError::bad_args("--budget 必须为正整数"))?
                    .max(MIN_CONTEXT_BUDGET_CHARS);
                i += 2;
            }
            other => {
                if let Some(val) = other.strip_prefix("--dispatch=") {
                    dispatch_id = Some(
                        validate_identifier_segment("dispatch_id", val)
                            .map_err(AgentOutcomeError::bad_args)?,
                    );
                } else if let Some(val) = other.strip_prefix("--initiative=") {
                    initiative_id = Some(
                        validate_identifier_segment("initiative_id", val)
                            .map_err(AgentOutcomeError::bad_args)?,
                    );
                } else if let Some(val) = other.strip_prefix("--budget=") {
                    budget_chars = val
                        .parse::<usize>()
                        .map_err(|_| AgentOutcomeError::bad_args("--budget 必须为正整数"))?
                        .max(MIN_CONTEXT_BUDGET_CHARS);
                } else {
                    return Err(AgentOutcomeError::bad_args(format!(
                        "context 未知参数：{other}"
                    )));
                }
                i += 1;
            }
        }
    }

    let mut payload = if let Some(did) = dispatch_id {
        let mut detail = call_backend_json(
            backend,
            "GET",
            format!("/api/v1/dispatches/{}", urlencode(&did)),
            None,
        )?;
        let resume = call_backend_json(
            backend,
            "GET",
            "/api/v1/workspace/resume-context".to_owned(),
            None,
        )?;
        if let Some(obj) = detail.as_object_mut() {
            if let Some(files) = resume.get("recent_changed_files") {
                obj.insert("recent_changed_files".to_owned(), files.clone());
            }
            if let Some(decs) = resume.get("recent_decisions") {
                obj.insert("recent_decisions".to_owned(), decs.clone());
            }
        }
        detail
    } else {
        let path = match initiative_id {
            Some(id) => format!(
                "/api/v1/workspace/resume-context?initiative_id={}",
                urlencode(&id)
            ),
            None => "/api/v1/workspace/resume-context".to_owned(),
        };
        call_backend_json(backend, "GET", path, None)?
    };

    apply_context_char_budget(&mut payload, budget_chars);
    Ok(payload)
}

fn apply_context_char_budget(payload: &mut Value, budget_chars: usize) {
    let initial_len = payload.to_string().chars().count();
    let mut truncated = false;

    if initial_len > budget_chars {
        if let Some(files) = payload
            .get_mut("recent_changed_files")
            .and_then(Value::as_array_mut)
        {
            let compact: Vec<Value> = files
                .iter()
                .map(|f| {
                    let rel = f
                        .get("rel_path")
                        .or_else(|| f.get("relative_path"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let title = f.get("title").and_then(Value::as_str).unwrap_or("");
                    json!(format!("{rel}#L1 · {title}"))
                })
                .collect();
            *files = compact;
            truncated = true;
        }
    }

    if payload.to_string().chars().count() > budget_chars {
        if let Some(files) = payload.get_mut("bound_files").and_then(Value::as_array_mut) {
            for item in files.iter_mut() {
                if let Some(obj) = item.as_object_mut() {
                    let rel = obj
                        .get("relative_path")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let title = obj
                        .get("title")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    obj.clear();
                    obj.insert(
                        "index_line".to_owned(),
                        json!(format!("{rel}#L1 · {title}")),
                    );
                }
            }
            truncated = true;
        }
    }

    if payload.to_string().chars().count() > budget_chars {
        if let Some(md) = payload.get("markdown").and_then(Value::as_str) {
            let trimmed: String = md.chars().take(budget_chars / 2).collect();
            payload["markdown"] = json!(trimmed);
            truncated = true;
        }
    }

    let final_len = payload.to_string().chars().count();
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("budget_chars".to_owned(), json!(budget_chars));
        obj.insert("used_chars".to_owned(), json!(final_len));
        obj.insert("budget_truncated".to_owned(), json!(truncated));
    }
}

fn cmd_decisions(args: &[String], backend: &dyn McpBackend) -> Result<Value, AgentOutcomeError> {
    let mut priority_filter: Option<&'static str> = None;
    let mut initiative_id: Option<String> = None;
    let mut assert_no_p0 = false;
    let mut i = 0;

    while i < args.len() {
        match args[i].as_str() {
            "--pending-only" => {
                i += 1;
            }
            "--assert-no-p0" => {
                assert_no_p0 = true;
                i += 1;
            }
            "--priority" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--priority 缺少参数"))?;
                priority_filter = Some(parse_priority_filter(raw)?);
                i += 2;
            }
            "--initiative" => {
                let raw = args
                    .get(i + 1)
                    .ok_or_else(|| AgentOutcomeError::bad_args("--initiative 缺少参数"))?;
                initiative_id = Some(
                    validate_identifier_segment("initiative_id", raw)
                        .map_err(AgentOutcomeError::bad_args)?,
                );
                i += 2;
            }
            other => {
                if let Some(raw) = other.strip_prefix("--priority=") {
                    priority_filter = Some(parse_priority_filter(raw)?);
                } else if let Some(raw) = other.strip_prefix("--initiative=") {
                    initiative_id = Some(
                        validate_identifier_segment("initiative_id", raw)
                            .map_err(AgentOutcomeError::bad_args)?,
                    );
                } else {
                    return Err(AgentOutcomeError::bad_args(format!(
                        "decisions 未知参数：{other}"
                    )));
                }
                i += 1;
            }
        }
    }

    let mut qp: Vec<String> = Vec::new();
    if let Some(init) = initiative_id {
        qp.push(format!("initiative_id={}", urlencode(&init)));
    }
    if let Some(pf) = priority_filter {
        qp.push(format!("priority_filter={pf}"));
    }
    let path = if qp.is_empty() {
        "/api/v1/workspace/pending-decisions".to_owned()
    } else {
        format!("/api/v1/workspace/pending-decisions?{}", qp.join("&"))
    };
    let resp = call_backend_json(backend, "GET", path, None)?;
    let p0_count = resp.get("p0_count").and_then(Value::as_u64).unwrap_or(0);
    if assert_no_p0 && p0_count > 0 {
        return Err(AgentOutcomeError {
            exit_code: EXIT_P0_BLOCKED,
            code: "P0_BLOCKERS_PRESENT",
            message: format!("存在 {p0_count} 个未决 P0 卡点，请先由人类拍板后继续"),
            retryable: false,
            extra_data: Some(resp),
        });
    }
    Ok(resp)
}

fn parse_priority_filter(raw: &str) -> Result<&'static str, AgentOutcomeError> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "P0" | "P0_ONLY" => Ok("P0_ONLY"),
        "P0_P1" => Ok("P0_P1"),
        "ALL" => Ok("ALL"),
        other => Err(AgentOutcomeError::bad_args(format!(
            "未知 priority「{other}」（支持 P0 | P0_ONLY | P0_P1 | ALL）"
        ))),
    }
}

fn cmd_checkpoint(args: &[String], backend: &dyn McpBackend) -> Result<Value, AgentOutcomeError> {
    let mut initiative_id: Option<String> = None;
    let mut dispatch_id: Option<String> = None;
    let mut stage: Option<String> = None;
    let mut status: Option<String> = None;
    let mut input_hash: Option<String> = None;
    let mut output_rev: Option<String> = None;
    let mut note: Option<String> = None;
    let mut agent_platform: Option<String> = None;
    let mut agent_name: Option<String> = None;
    let mut candidates: Option<Value> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--initiative" => {
                initiative_id = Some(next_arg(args, &mut i, "--initiative")?);
            }
            "--dispatch" => {
                dispatch_id = Some(next_arg(args, &mut i, "--dispatch")?);
            }
            "--stage" => {
                stage = Some(next_arg(args, &mut i, "--stage")?);
            }
            "--status" => {
                status = Some(next_arg(args, &mut i, "--status")?);
            }
            "--input-context-hash" => {
                input_hash = Some(next_arg(args, &mut i, "--input-context-hash")?);
            }
            "--output-revision-id" => {
                output_rev = Some(next_arg(args, &mut i, "--output-revision-id")?);
            }
            "--note" => {
                note = Some(next_arg(args, &mut i, "--note")?);
            }
            "--agent-platform" => {
                agent_platform = Some(next_arg(args, &mut i, "--agent-platform")?);
            }
            "--agent-name" => {
                agent_name = Some(next_arg(args, &mut i, "--agent-name")?);
            }
            "--candidates" => {
                let raw = next_arg(args, &mut i, "--candidates")?;
                candidates = Some(parse_candidates_value(&raw));
            }
            other => {
                return Err(AgentOutcomeError::bad_args(format!(
                    "checkpoint 未知参数：{other}"
                )));
            }
        }
    }

    let init_id =
        initiative_id.ok_or_else(|| AgentOutcomeError::bad_args("checkpoint 需要 --initiative"))?;
    let init_clean = validate_identifier_segment("initiative_id", &init_id)
        .map_err(AgentOutcomeError::bad_args)?;
    let raw_stage = stage.ok_or_else(|| AgentOutcomeError::bad_args("checkpoint 需要 --stage"))?;
    let wire_stage = normalize_stage(&raw_stage)?;
    let raw_status =
        status.ok_or_else(|| AgentOutcomeError::bad_args("checkpoint 需要 --status"))?;
    let wire_status = raw_status.trim().to_ascii_uppercase();
    if !matches!(
        wire_status.as_str(),
        "SUCCESS" | "FAILED_RETRYABLE" | "SUSPENDED_HITL"
    ) {
        return Err(AgentOutcomeError::bad_args(format!(
            "未知 checkpoint 状态「{wire_status}」（支持 SUCCESS | FAILED_RETRYABLE | SUSPENDED_HITL）"
        )));
    }

    let (detected_platform, detected_session) = detect_agent_env();
    let platform = agent_platform.unwrap_or(detected_platform);

    let mut body = json!({
        "initiative_id": init_clean,
        "stage": wire_stage,
        "status": wire_status,
        "input_context_hash": input_hash.unwrap_or_else(|| "agent-cli-auto".to_owned()),
        "agent_platform": platform,
    });
    if let Some(did) = dispatch_id {
        let clean_did = validate_identifier_segment("dispatch_id", &did)
            .map_err(AgentOutcomeError::bad_args)?;
        body["dispatch_id"] = json!(clean_did);
    }
    if let Some(rev) = output_rev {
        body["output_revision_id"] = json!(rev);
    }
    if let Some(n) = note {
        body["note"] = json!(n);
    }
    if let Some(name) = agent_name {
        body["agent_name"] = json!(name);
    }
    if let Some(sess) = detected_session {
        body["session_id"] = json!(sess);
    }
    if let Some(cand) = candidates {
        body["ai_recommendation"] = cand;
    }
    if let Some(target) = backend.workspace_target() {
        attach_worktree_fields(target, &mut body);
    }

    call_backend_json(
        backend,
        "POST",
        "/api/v1/checkpoints".to_owned(),
        Some(body),
    )
}

fn normalize_stage(raw: &str) -> Result<&'static str, AgentOutcomeError> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "blueprint" | "derive" | "蓝图" => Ok("蓝图"),
        "plan" | "计划" => Ok("计划"),
        "decision" | "决策" => Ok("决策"),
        "exec" | "executing" | "执行" => Ok("执行"),
        "deliver" | "delivery" | "交付" => Ok("交付"),
        _ => Err(AgentOutcomeError::bad_args(format!(
            "未知阶段「{raw}」（支持 derive/blueprint/plan/decision/exec/deliver 或 蓝图/计划/决策/执行/交付）"
        ))),
    }
}

fn detect_agent_env() -> (String, Option<String>) {
    if let Ok(sess) = std::env::var("ORCA_SESSION_ID") {
        let trimmed = sess.trim().to_owned();
        if !trimmed.is_empty() {
            return ("orca".to_owned(), Some(trimmed));
        }
    }
    if std::env::var("CLAUDE_CODE").is_ok() || std::env::var("CLAUDECODE").is_ok() {
        return (
            "claude_code".to_owned(),
            std::env::var("CLAUDE_SESSION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty()),
        );
    }
    if std::env::var("CODEX_ENV").is_ok() || std::env::var("CODEX_SESSION_ID").is_ok() {
        return (
            "codex".to_owned(),
            std::env::var("CODEX_SESSION_ID")
                .ok()
                .filter(|s| !s.trim().is_empty()),
        );
    }
    if let Ok(trace) = std::env::var("CURSOR_TRACE_ID") {
        let trimmed = trace.trim().to_owned();
        if !trimmed.is_empty() {
            return ("cursor".to_owned(), Some(trimmed));
        }
    }
    ("agent_cli".to_owned(), None)
}

fn cmd_propose(
    args: &[String],
    backend: &dyn McpBackend,
    stdin_bytes: Option<&[u8]>,
) -> Result<Value, AgentOutcomeError> {
    let mut target_path: Option<String> = None;
    let mut from_stdin = false;
    let mut from_file: Option<String> = None;
    let mut dispatch_id: Option<String> = None;
    let mut base_rev: Option<String> = None;
    let mut input_hashes_raw: Option<String> = None;
    let mut note: Option<String> = None;
    let mut receipt_summary: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--path" => target_path = Some(next_arg(args, &mut i, "--path")?),
            "--stdin" => {
                from_stdin = true;
                i += 1;
            }
            "--from-file" => from_file = Some(next_arg(args, &mut i, "--from-file")?),
            "--dispatch" => dispatch_id = Some(next_arg(args, &mut i, "--dispatch")?),
            "--base-rev" => base_rev = Some(next_arg(args, &mut i, "--base-rev")?),
            "--input-hashes" => input_hashes_raw = Some(next_arg(args, &mut i, "--input-hashes")?),
            "--note" => note = Some(next_arg(args, &mut i, "--note")?),
            "--receipt-summary" => {
                receipt_summary = Some(next_arg(args, &mut i, "--receipt-summary")?)
            }
            other => {
                return Err(AgentOutcomeError::bad_args(format!(
                    "propose 未知参数：{other}"
                )));
            }
        }
    }

    let raw_target = target_path
        .ok_or_else(|| AgentOutcomeError::bad_args("propose 需要 --path <相对或工作区内路径>"))?;
    let clean_rel = validate_propose_target_path(&raw_target, backend)?;

    if from_stdin && from_file.is_some() {
        return Err(AgentOutcomeError::bad_args(
            "--stdin 与 --from-file 不可同时指定",
        ));
    }
    if !from_stdin && from_file.is_none() {
        return Err(AgentOutcomeError::bad_args(
            "propose 需要指定 --stdin 或 --from-file <本地路径>",
        ));
    }

    let raw_bytes: Vec<u8> = if from_stdin {
        stdin_bytes
            .map(|b| b.to_vec())
            .ok_or_else(|| AgentOutcomeError::bad_args("--stdin 未读取到输入"))?
    } else {
        let local_path = from_file.expect("from_file checked");
        std::fs::read(&local_path)
            .map_err(|e| AgentOutcomeError::bad_args(format!("读取 --from-file 失败：{e}")))?
    };

    let content = String::from_utf8(raw_bytes)
        .map_err(|_| AgentOutcomeError::bad_args("修订内容必须为合法 UTF-8 编码文本"))?;
    if content.trim().is_empty() {
        return Err(AgentOutcomeError::bad_args("修订内容不能为空"));
    }

    let mut input_hashes: Vec<String> = Vec::new();
    if let Some(raw_hashes) = input_hashes_raw {
        let parsed: Value = serde_json::from_str(&raw_hashes)
            .map_err(|e| AgentOutcomeError::bad_args(format!("--input-hashes 非法 JSON：{e}")))?;
        match parsed {
            Value::Array(arr) => {
                for item in arr {
                    if let Some(s) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        input_hashes.push(s.to_owned());
                    }
                }
            }
            Value::Object(map) => {
                for (p, h) in map {
                    if let Some(hs) = h.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                        input_hashes.push(format!("{p}:{hs}"));
                    }
                }
            }
            _ => {
                return Err(AgentOutcomeError::bad_args(
                    "--input-hashes 需要 JSON 数组或对象",
                ));
            }
        }
    }

    let (file_id, resolved_rel, current_rev) = resolve_file(&json!({ "path": clean_rel }), backend)
        .map_err(AgentOutcomeError::bad_args)?;
    let chosen_base = match base_rev {
        Some(b) => b,
        None if current_rev.is_empty() => {
            return Err(AgentOutcomeError::bad_args(format!(
                "文件「{resolved_rel}」没有当前版本可作基准，请显式传入 --base-rev"
            )));
        }
        None => current_rev,
    };

    let mut payload = json!({
        "file_id": file_id,
        "base_revision_id": chosen_base,
        "content": content,
        "note": note,
    });
    if let Some(did) = dispatch_id {
        let clean_did = validate_identifier_segment("dispatch_id", &did)
            .map_err(AgentOutcomeError::bad_args)?;
        payload["dispatch_id"] = json!(clean_did);
    }
    if !input_hashes.is_empty() {
        payload["input_context_hashes"] = json!(input_hashes);
    }
    if let Some(summary) = receipt_summary {
        payload["receipt_summary"] = json!(summary);
    }

    let accepted = call_backend_json(
        backend,
        "POST",
        "/api/v1/revision-proposals".to_owned(),
        Some(payload),
    )?;
    let job_id = accepted
        .get("job_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let job = poll_job_until_settled(backend, &job_id).map_err(AgentOutcomeError::unavailable)?;

    Ok(json!({
        "path": resolved_rel,
        "draft_id": accepted.get("draft_id").cloned().unwrap_or(Value::Null),
        "draft_version_label": accepted.get("draft_version_label").cloned().unwrap_or(Value::Null),
        "job_id": job_id,
        "accepted_conflict": accepted.get("conflict").cloned().unwrap_or(Value::Null),
        "job_state": job.get("state").cloned().unwrap_or(Value::Null),
        "report": job.get("result").cloned().unwrap_or(Value::Null),
    }))
}

fn validate_propose_target_path(
    raw_target: &str,
    backend: &dyn McpBackend,
) -> Result<String, AgentOutcomeError> {
    let normalized = sanitize_dual_root_rel_path(raw_target, backend)
        .map_err(|msg| classify_sandbox_message(&msg))?;
    if is_sensitive_secret_path(&normalized) {
        return Err(AgentOutcomeError::sandbox(
            "SECRET_PATH_DENIED",
            format!("SECRET_PATH_DENIED: 禁止针对敏感凭据路径提交修订或读取：{normalized}"),
        ));
    }
    Ok(normalized)
}

fn cmd_dispatch_report(
    args: &[String],
    backend: &ResolvedBackend,
) -> Result<Value, AgentOutcomeError> {
    let mut dispatch_id: Option<String> = None;
    let mut status: Option<String> = None;
    let mut summary: Option<String> = None;
    let mut blocker_note: Option<String> = None;
    let mut changed_csv: Option<String> = None;
    let mut from_git_status = false;
    let mut input_hashes_raw: Option<String> = None;
    let mut candidates_raw: Option<String> = None;
    let mut ai_rec_raw: Option<String> = None;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--id" => dispatch_id = Some(next_arg(args, &mut i, "--id")?),
            "--status" => status = Some(next_arg(args, &mut i, "--status")?),
            "--summary" => summary = Some(next_arg(args, &mut i, "--summary")?),
            "--blocker-note" => blocker_note = Some(next_arg(args, &mut i, "--blocker-note")?),
            "--changed" => changed_csv = Some(next_arg(args, &mut i, "--changed")?),
            "--from-git-status" => {
                from_git_status = true;
                i += 1;
            }
            "--input-hashes" => input_hashes_raw = Some(next_arg(args, &mut i, "--input-hashes")?),
            "--candidates" => candidates_raw = Some(next_arg(args, &mut i, "--candidates")?),
            "--ai-recommendation" => {
                ai_rec_raw = Some(next_arg(args, &mut i, "--ai-recommendation")?)
            }
            other => {
                return Err(AgentOutcomeError::bad_args(format!(
                    "dispatch-report 未知参数：{other}"
                )));
            }
        }
    }

    let raw_id =
        dispatch_id.ok_or_else(|| AgentOutcomeError::bad_args("dispatch-report 需要 --id"))?;
    let clean_id =
        validate_identifier_segment("dispatch_id", &raw_id).map_err(AgentOutcomeError::bad_args)?;
    let raw_status =
        status.ok_or_else(|| AgentOutcomeError::bad_args("dispatch-report 需要 --status"))?;
    if !matches!(
        raw_status.as_str(),
        "in_progress" | "suspended_hitl" | "ready_for_review"
    ) {
        return Err(AgentOutcomeError::bad_args(format!(
            "--status 仅允许 in_progress | suspended_hitl | ready_for_review（实得 {raw_status}）"
        )));
    }

    let mut changed_paths: Vec<Value> = Vec::new();
    if from_git_status {
        let dir = backend.work_dir_for_git();
        changed_paths.extend(collect_changed_from_git_status(&dir, backend)?);
    }
    if let Some(csv) = changed_csv {
        for raw_p in csv.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let clean = validate_propose_target_path(raw_p, backend)?;
            changed_paths.push(json!({
                "path": clean,
                "change_kind": "modified",
            }));
        }
    }

    let mut clean_hashes: BTreeMap<String, String> = BTreeMap::new();
    if let Some(raw_hashes) = input_hashes_raw {
        let map: BTreeMap<String, String> = serde_json::from_str(&raw_hashes)
            .map_err(|e| AgentOutcomeError::bad_args(format!("--input-hashes 非法 JSON：{e}")))?;
        for (raw_p, h) in map {
            let clean = validate_propose_target_path(&raw_p, backend)?;
            clean_hashes.insert(clean, h);
        }
    }

    let (detected_platform, detected_session) = detect_agent_env();
    let mut body = json!({
        "status": raw_status,
        "changed_paths": changed_paths,
        "input_context_hashes": clean_hashes,
        "agent_platform": detected_platform,
    });
    if let Some(s) = summary {
        body["delivery_summary"] = json!(s);
    }
    if let Some(b) = blocker_note {
        body["blocker_note"] = json!(b);
    }
    if let Some(sess) = detected_session {
        body["session_id"] = json!(sess);
    }
    if let Some(rec_raw) = ai_rec_raw {
        let parsed: Value = serde_json::from_str(&rec_raw).map_err(|e| {
            AgentOutcomeError::bad_args(format!("--ai-recommendation 非法 JSON：{e}"))
        })?;
        body["ai_recommendation"] = parsed;
    } else if let Some(cand_raw) = candidates_raw {
        body["ai_recommendation"] = parse_candidates_value(&cand_raw);
    }
    if let Some(target) = backend.workspace_target() {
        attach_worktree_fields(target, &mut body);
    }

    call_backend_json(
        backend,
        "POST",
        format!("/api/v1/dispatches/{}/report", urlencode(&clean_id)),
        Some(body),
    )
}

fn collect_changed_from_git_status(
    work_dir: &Path,
    backend: &dyn McpBackend,
) -> Result<Vec<Value>, AgentOutcomeError> {
    let output = Command::new("git")
        .args(["-C"])
        .arg(work_dir)
        .args(["status", "--porcelain=v1", "-z", "-uall"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| AgentOutcomeError::bad_args(format!("执行 git status 失败：{e}")))?;
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        return Err(AgentOutcomeError::bad_args(format!(
            "git status 返回非零状态：{}",
            err.trim()
        )));
    }
    Ok(parse_git_porcelain_z(&output.stdout, backend))
}

fn parse_git_porcelain_z(raw: &[u8], backend: &dyn McpBackend) -> Vec<Value> {
    let mut out = Vec::new();
    let mut chunks = raw.split(|&b| b == 0).filter(|c| !c.is_empty());
    while let Some(entry) = chunks.next() {
        let text = String::from_utf8_lossy(entry);
        if text.len() < 4 {
            continue;
        }
        let xy = &text[..2];
        let raw_path = &text[3..];
        if xy.starts_with('R') || xy.starts_with('C') {
            let _ = chunks.next();
        }
        let change_kind = if xy == "??" || xy.contains('A') {
            "added"
        } else if xy.contains('D') {
            "deleted"
        } else {
            "modified"
        };
        let trimmed = raw_path.trim();
        if trimmed == ".git" || trimmed.starts_with(".git/") {
            continue;
        }
        if let Ok(rel) = sanitize_dual_root_rel_path(trimmed, backend) {
            if !is_sensitive_secret_path(&rel) {
                out.push(json!({
                    "path": rel,
                    "change_kind": change_kind,
                }));
            }
        }
    }
    out
}

fn parse_candidates_value(raw: &str) -> Value {
    let trimmed = raw.trim();
    if trimmed.starts_with('[') || trimmed.starts_with('{') {
        if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
            return parsed;
        }
    }
    let list: Vec<String> = trimmed
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    json!({ "candidates": list })
}

fn next_arg(args: &[String], idx: &mut usize, flag: &str) -> Result<String, AgentOutcomeError> {
    let val = args
        .get(*idx + 1)
        .ok_or_else(|| AgentOutcomeError::bad_args(format!("{flag} 缺少参数")))?
        .clone();
    *idx += 2;
    Ok(val)
}

fn cmd_watch_bridge(
    args: &[String],
    backend: &ResolvedBackend,
    timeout_ms: u64,
) -> Result<Value, AgentOutcomeError> {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpStream;

    let mut platform = "orca".to_owned();
    let mut once = false;
    let mut dry_run = false;
    let mut max_events: usize = 10;
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--platform" => platform = next_arg(args, &mut i, "--platform")?.to_ascii_lowercase(),
            "--once" => {
                once = true;
                max_events = 1;
                i += 1;
            }
            "--dry-run" => {
                dry_run = true;
                i += 1;
            }
            "--max-events" => {
                let raw = next_arg(args, &mut i, "--max-events")?;
                max_events = raw
                    .parse::<usize>()
                    .map_err(|_| AgentOutcomeError::bad_args("--max-events 必须为正整数"))?
                    .max(1);
            }
            other => {
                return Err(AgentOutcomeError::bad_args(format!(
                    "watch-bridge 未知参数：{other}"
                )));
            }
        }
    }

    let ep = backend.endpoint_str();
    let addr = ep
        .trim()
        .trim_start_matches("http://")
        .trim_start_matches("https://")
        .split('/')
        .next()
        .unwrap_or("")
        .to_owned();
    if addr.is_empty() {
        return Err(AgentOutcomeError::unavailable("服务端点地址无效"));
    }

    let mut stream = TcpStream::connect(&addr)
        .map_err(|e| AgentOutcomeError::unavailable(format!("连接 SSE 流失败：{e}")))?;
    let read_timeout = Duration::from_millis(timeout_ms.max(500));
    let _ = stream.set_read_timeout(Some(read_timeout));
    let root_header = backend
        .workspace_target()
        .map(|t| format!("X-Guanlan-Root-Key: {}\r\n", t.root_key))
        .unwrap_or_default();
    let req_text = format!(
        "GET /api/v1/stream HTTP/1.1\r\nHost: {addr}\r\nAccept: text/event-stream\r\n{root_header}Connection: close\r\n\r\n"
    );
    stream
        .write_all(req_text.as_bytes())
        .map_err(|e| AgentOutcomeError::unavailable(format!("发送 SSE 订阅请求失败：{e}")))?;

    let mut reader = BufReader::new(stream);
    let mut header_line = String::new();
    let mut in_body = false;
    while !in_body {
        header_line.clear();
        let n = reader
            .read_line(&mut header_line)
            .map_err(|e| AgentOutcomeError::unavailable(format!("读取 SSE 响应头失败：{e}")))?;
        if n == 0 {
            return Err(AgentOutcomeError::unavailable("SSE 连接提前关闭"));
        }
        if header_line == "\r\n" || header_line == "\n" {
            in_body = true;
        }
    }

    let mut cur_event = String::new();
    let mut cur_data = String::new();
    let mut processed: Vec<Value> = Vec::new();
    let mut recent_ids: std::collections::HashMap<String, std::time::Instant> =
        std::collections::HashMap::new();
    let mut line = String::new();
    loop {
        line.clear();
        let n = match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => break,
        };
        let _ = n;
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            if cur_event == "dispatch.unblocked" && !cur_data.is_empty() {
                if let Ok(payload) = serde_json::from_str::<Value>(&cur_data) {
                    let evt_platform = payload
                        .get("target_platform")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    let dispatch_id = payload
                        .get("dispatch_id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_owned();
                    let cooldown_ok = recent_ids
                        .get(&dispatch_id)
                        .map(|t| t.elapsed() >= Duration::from_secs(10))
                        .unwrap_or(true);
                    if !dispatch_id.is_empty() && evt_platform == platform && cooldown_ok {
                        recent_ids.insert(dispatch_id.clone(), std::time::Instant::now());
                        let clean_id = validate_identifier_segment("dispatch_id", &dispatch_id)
                            .map_err(AgentOutcomeError::bad_args)?;
                        let wake_resp = backend
                            .call(McpHttpRequest {
                                method: "POST",
                                path: format!("/api/v1/dispatches/{clean_id}/wake"),
                                body: Some(json!({ "dry_run": dry_run })),
                            })
                            .map_err(AgentOutcomeError::unavailable)?;
                        processed.push(json!({
                            "dispatch_id": clean_id,
                            "target_platform": evt_platform,
                            "wake_status": wake_resp.status,
                            "wake": wake_resp.body,
                        }));
                        if once || processed.len() >= max_events {
                            break;
                        }
                    }
                }
            }
            cur_event.clear();
            cur_data.clear();
            continue;
        }
        if let Some(ev) = trimmed.strip_prefix("event:") {
            cur_event = ev.trim().to_owned();
        } else if let Some(dt) = trimmed.strip_prefix("data:") {
            if !cur_data.is_empty() {
                cur_data.push('\n');
            }
            cur_data.push_str(dt.trim_start());
        }
    }

    Ok(json!({
        "platform": platform,
        "dry_run": dry_run,
        "handled_count": processed.len(),
        "events": processed,
    }))
}

//! MCP stdio 代理（contract-query-api.md §2.2；外部智能体通过 MCP 读取与回写的承载实现）。
//!
//! 设计约定：
//! - 手写 JSON-RPC 2.0 over stdio（无 SDK；stdio 传输 = 按行分隔的 JSON 消息）；
//! - 端点 = `--endpoint` 参数或 `GUANLAN_ENDPOINT` env，两者皆缺 → stderr 一行
//!   统一错误包络 + 退出码 1（不猜端口：serve 缺省 port=0 内核随机分配，端点
//!   权威值仅在启动 stdout 的 GUANLAN_ENDPOINT 行）；
//! - 6 工具：四个基础读写与检查点工具（`guanlan.read_artifact` /
//!   `guanlan.propose_revision` / `guanlan.resolve_decision` / `guanlan.commit_checkpoint`）
//!   加上下文包组装 `guanlan.get_context_bundle` 与全文检索 `guanlan.search_workspace`，
//!   全部转发到同一工作区服务的 HTTP 等价端点——代理不开数据库、
//!   不扫目录、不维护另一套历史；
//! - HTTP 客户端同样手写（std::net::TcpStream 阻塞 + Connection: close）：
//!   端点恒为本地 http（127.0.0.1），不引入额外第三方 crate。
//!
//! 工具语义（与服务端 HTTP 端点一一对应）：
//! - read_artifact：path/uri（guanlan://<相对路径>）→ GET /files?q= 精确匹配 →
//!   GET /revisions/{id}/content（md/svg 内联 text；413 超预算回退 raw=1 纯文本；
//!   pdf 返回 raw_url 指引）；
//! - propose_revision：content + file_id|path（base 缺省取当前版）→ POST
//!   /revision-proposals（202）→ 有界轮询 /jobs/{id} 至终态，回报 report.proposal；
//! - resolve_decision：statement_id/decision/confirmer → POST
//!   /decisions/{id}/resolve（恒 202）→ 轮询至终态，回报 report.writeback（含 CAS）；
//! - commit_checkpoint：载荷直传 → POST /checkpoints（同步 201）；
//! - get_context_bundle：path/uri 先解析为 file_id → POST /context（Token 预算感知
//!   上下文包，与观澜前端预览区同源）；
//! - search_workspace：q + path_prefix/format/limit → GET /search（path_prefix 经
//!   沙箱校验，结果里的敏感凭据路径再过滤一遍）。
//!
//! 协议面：initialize（回显客户端 protocolVersion，缺省钉 2024-11-05——stdio 传输
//! 逐行 JSON 与版本无关，回显为最大兼容口径）/ initialized 通知忽略 / tools/list /
//! tools/call / ping；未知方法 → -32601，未知工具名 → -32602，解析失败 → -32700。
//! 工具级失败（HTTP 4xx/5xx、路径未命中、任务失败）以 isError 结果回传，不断协议。

pub mod worktree;

use std::io::{BufRead, Write};
use std::net::ToSocketAddrs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};

use guanlan_core::error::GuanlanError;

pub(crate) const TOOL_NAMES: [&str; 10] = [
    "guanlan.read_artifact",
    "guanlan.propose_revision",
    "guanlan.resolve_decision",
    "guanlan.commit_checkpoint",
    "guanlan.get_context_bundle",
    "guanlan.search_workspace",
    "guanlan.get_resume_context",
    "guanlan.list_pending_decisions",
    "guanlan.get_dispatch_brief",
    "guanlan.report_dispatch_result",
];

const MCP_MAX_HTTP_RESPONSE_BYTES: u64 = 16 * 1024 * 1024;
const MCP_MAX_READ_TEXT_BYTES: usize = 256 * 1024;

const DEFAULT_PROTOCOL_VERSION: &str = "2024-11-05";

const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const JOB_POLL_ATTEMPTS: u32 = 33;
const JOB_POLL_INTERVAL: Duration = Duration::from_millis(300);

#[cfg(test)]
fn resolve_endpoint(args: &[String], env: Option<&str>) -> Result<String, GuanlanError> {
    let mut from_args: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "--endpoint" {
            from_args = args.get(i + 1).cloned();
            i += 2;
            continue;
        }
        if let Some(rest) = arg.strip_prefix("--endpoint=") {
            from_args = Some(rest.to_owned());
        }
        i += 1;
    }
    let raw = from_args
        .or_else(|| env.map(str::to_owned))
        .filter(|v| !v.trim().is_empty())
        .ok_or_else(|| {
            GuanlanError::BadRequest(
                "guanlan mcp 需要服务端点：--endpoint / GUANLAN_ENDPOINT 或 --workspace auto"
                    .to_owned(),
            )
        })?;
    let (normalized, _, _) = crate::runtime::registry::is_loopback_http_endpoint(&raw)?;
    Ok(normalized)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum McpPermissionMode {
    Readonly,
    Collaborate,
    Privileged,
}

impl McpPermissionMode {
    fn parse(raw: &str) -> Result<Self, GuanlanError> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "readonly" => Ok(Self::Readonly),
            "collaborate" => Ok(Self::Collaborate),
            "privileged" => Ok(Self::Privileged),
            other => Err(GuanlanError::BadRequest(format!(
                "未知的 --mode「{other}」（支持 readonly | collaborate | privileged）"
            ))),
        }
    }

    pub(crate) fn allows_tool(self, name: &str) -> bool {
        match self {
            Self::Readonly => matches!(
                name,
                "guanlan.read_artifact"
                    | "guanlan.get_context_bundle"
                    | "guanlan.search_workspace"
                    | "guanlan.get_resume_context"
                    | "guanlan.list_pending_decisions"
                    | "guanlan.get_dispatch_brief"
            ),
            Self::Collaborate => name != "guanlan.resolve_decision",
            Self::Privileged => true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum McpCliTarget {
    Endpoint(String),
    Workspace {
        workspace: String,
        exact_root: bool,
        allow_auto_spawn: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct McpCliConfig {
    pub target: McpCliTarget,
    pub mode: McpPermissionMode,
}

pub(crate) fn parse_mcp_cli_args(
    args: &[String],
    env_endpoint: Option<&str>,
    env_mode: Option<&str>,
) -> Result<McpCliConfig, (i32, GuanlanError)> {
    let mut explicit_endpoint: Option<String> = None;
    let mut workspace: Option<String> = None;
    let mut exact_root = false;
    let mut allow_auto_spawn = true;
    let mut mode_raw: Option<String> = env_mode.map(str::to_owned);

    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        match arg {
            "--endpoint" => {
                let Some(val) = args.get(i + 1) else {
                    return Err((
                        2,
                        GuanlanError::BadRequest("--endpoint 缺少参数".to_owned()),
                    ));
                };
                explicit_endpoint = Some(val.clone());
                i += 2;
            }
            "--workspace" => {
                let Some(val) = args.get(i + 1) else {
                    return Err((
                        2,
                        GuanlanError::BadRequest("--workspace 缺少参数".to_owned()),
                    ));
                };
                workspace = Some(val.clone());
                i += 2;
            }
            "--mode" => {
                let Some(val) = args.get(i + 1) else {
                    return Err((2, GuanlanError::BadRequest("--mode 缺少参数".to_owned())));
                };
                mode_raw = Some(val.clone());
                i += 2;
            }
            "--exact-root" => {
                exact_root = true;
                i += 1;
            }
            "--auto-spawn" => {
                allow_auto_spawn = true;
                i += 1;
            }
            "--no-auto-spawn" => {
                allow_auto_spawn = false;
                i += 1;
            }
            other => {
                if let Some(rest) = other.strip_prefix("--endpoint=") {
                    explicit_endpoint = Some(rest.to_owned());
                } else if let Some(rest) = other.strip_prefix("--workspace=") {
                    workspace = Some(rest.to_owned());
                } else if let Some(rest) = other.strip_prefix("--mode=") {
                    mode_raw = Some(rest.to_owned());
                } else {
                    return Err((
                        2,
                        GuanlanError::BadRequest(format!("guanlan mcp 未知参数：{other}")),
                    ));
                }
                i += 1;
            }
        }
    }

    let mode = match mode_raw.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => McpPermissionMode::parse(raw).map_err(|e| (2, e))?,
        None => McpPermissionMode::Collaborate,
    };

    if let Some(ep) = explicit_endpoint.filter(|v| !v.trim().is_empty()) {
        let (normalized, _, _) =
            crate::runtime::registry::is_loopback_http_endpoint(&ep).map_err(|e| (1, e))?;
        return Ok(McpCliConfig {
            target: McpCliTarget::Endpoint(normalized),
            mode,
        });
    }

    if let Some(ws) = workspace.filter(|v| !v.trim().is_empty()) {
        return Ok(McpCliConfig {
            target: McpCliTarget::Workspace {
                workspace: ws,
                exact_root,
                allow_auto_spawn,
            },
            mode,
        });
    }

    if let Some(env_ep) = env_endpoint.map(str::trim).filter(|v| !v.is_empty()) {
        let (normalized, _, _) =
            crate::runtime::registry::is_loopback_http_endpoint(env_ep).map_err(|e| (1, e))?;
        return Ok(McpCliConfig {
            target: McpCliTarget::Endpoint(normalized),
            mode,
        });
    }

    Err((
        1,
        GuanlanError::BadRequest(
            "guanlan mcp 需要 --endpoint / GUANLAN_ENDPOINT 或 --workspace auto".to_owned(),
        ),
    ))
}

#[derive(Debug, Clone)]
pub(crate) struct McpHttpRequest {
    pub method: &'static str,
    /// 含查询串，如 `/api/v1/files?q=...`
    pub path: String,
    pub body: Option<Value>,
}

#[derive(Debug, Clone)]
pub(crate) struct McpHttpResponse {
    pub status: u16,
    pub body: Value,
    /// 响应体原文（JSON 解析失败时工具层可用，如 raw=1 纯文本）
    pub raw_text: String,
}

impl McpHttpResponse {
    pub(crate) fn is_success(&self) -> bool {
        (200..300).contains(&self.status)
    }

    pub(crate) fn error_text(&self) -> String {
        let code = self.body.get("code").and_then(Value::as_str).unwrap_or("");
        let error = self.body.get("error").and_then(Value::as_str).unwrap_or("");
        if code.is_empty() && error.is_empty() {
            format!("HTTP {}", self.status)
        } else {
            format!("HTTP {} {}: {}", self.status, code, error)
        }
    }
}

pub(crate) trait McpBackend {
    fn call(&self, req: McpHttpRequest) -> Result<McpHttpResponse, String>;
    fn workspace_target(&self) -> Option<&worktree::ResolvedWorkspaceTarget> {
        None
    }
}

pub(crate) struct HttpBackend {
    endpoint: String,
    timeout: Duration,
}

impl HttpBackend {
    pub(crate) fn new(endpoint: String) -> Self {
        Self {
            endpoint,
            timeout: HTTP_TIMEOUT,
        }
    }

    pub(crate) fn with_timeout(endpoint: String, timeout: Duration) -> Self {
        Self { endpoint, timeout }
    }

    fn host_port(&self) -> Result<(String, u16), String> {
        let (_, host, port) = crate::runtime::registry::is_loopback_http_endpoint(&self.endpoint)
            .map_err(|e| e.to_string())?;
        Ok((host, port))
    }

    pub(crate) fn call_with_headers(
        &self,
        req: &McpHttpRequest,
        extra_headers: &[(&str, &str)],
    ) -> Result<McpHttpResponse, String> {
        let (host, port) = self.host_port()?;
        let body_bytes = match &req.body {
            Some(value) => serde_json::to_vec(value).map_err(|e| e.to_string())?,
            None => Vec::new(),
        };
        let addr = format!("{host}:{port}")
            .to_socket_addrs()
            .map_err(|e| format!("端点解析失败：{e}"))?
            .find(|a| a.ip().is_loopback())
            .ok_or_else(|| format!("未解析出有效的本地回环地址：{host}:{port}"))?;
        let connect_timeout = self.timeout.min(CONNECT_TIMEOUT);
        let mut stream = std::net::TcpStream::connect_timeout(&addr, connect_timeout)
            .map_err(|e| format!("连接服务失败 {host}:{port}：{e}"))?;
        stream
            .set_read_timeout(Some(self.timeout))
            .map_err(|e| e.to_string())?;
        stream
            .set_write_timeout(Some(self.timeout))
            .map_err(|e| e.to_string())?;

        let mut head = format!(
            "{} {} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nConnection: close\r\n",
            req.method, req.path
        );
        for (k, v) in extra_headers {
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        if !body_bytes.is_empty() {
            head.push_str("Content-Type: application/json\r\n");
            head.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
        }
        head.push_str("\r\n");
        stream
            .write_all(head.as_bytes())
            .map_err(|e| format!("请求发送失败：{e}"))?;
        if !body_bytes.is_empty() {
            stream
                .write_all(&body_bytes)
                .map_err(|e| format!("请求体发送失败：{e}"))?;
        }

        let mut raw = Vec::new();
        std::io::Read::read_to_end(
            &mut std::io::Read::take(&mut stream, MCP_MAX_HTTP_RESPONSE_BYTES + 1),
            &mut raw,
        )
        .map_err(|e| format!("响应读取失败：{e}"))?;
        if raw.len() as u64 > MCP_MAX_HTTP_RESPONSE_BYTES {
            return Err(format!(
                "MCP 响应体超过单次代理预算上限 {} 字节（已截断拒绝，请缩小请求范围）",
                MCP_MAX_HTTP_RESPONSE_BYTES
            ));
        }
        parse_http_response(&raw)
    }
}

impl McpBackend for HttpBackend {
    fn call(&self, req: McpHttpRequest) -> Result<McpHttpResponse, String> {
        self.call_with_headers(&req, &[])
    }
}

pub(crate) struct DynamicHttpBackend {
    pub target: worktree::ResolvedWorkspaceTarget,
    allow_auto_spawn: bool,
    exe_override: Option<PathBuf>,
    endpoint: Mutex<String>,
    timeout: Duration,
}

impl DynamicHttpBackend {
    pub(crate) fn connect(
        workspace: &str,
        exact_root: bool,
        allow_auto_spawn: bool,
    ) -> Result<Self, GuanlanError> {
        let cwd = if workspace.eq_ignore_ascii_case("auto") {
            std::env::current_dir()
                .map_err(|e| GuanlanError::Internal(format!("读取当前工作目录失败：{e}")))?
        } else {
            PathBuf::from(workspace)
        };
        let target = worktree::resolve_workspace_target(&cwd, exact_root)?;
        Self::connect_target(target, allow_auto_spawn, None)
    }

    pub(crate) fn connect_target(
        target: worktree::ResolvedWorkspaceTarget,
        allow_auto_spawn: bool,
        exe_override: Option<PathBuf>,
    ) -> Result<Self, GuanlanError> {
        let endpoint =
            discover_or_spawn_endpoint(&target, allow_auto_spawn, exe_override.as_deref())?;
        Ok(Self {
            target,
            allow_auto_spawn,
            exe_override,
            endpoint: Mutex::new(endpoint),
            timeout: HTTP_TIMEOUT,
        })
    }

    pub(crate) fn with_timeout(mut self, timeout: Duration) -> Self {
        self.timeout = timeout;
        self
    }

    pub(crate) fn current_endpoint(&self) -> String {
        self.endpoint.lock().expect("动态端点锁").clone()
    }
}

impl McpBackend for DynamicHttpBackend {
    fn call(&self, req: McpHttpRequest) -> Result<McpHttpResponse, String> {
        let headers = [("X-Guanlan-Root-Key", self.target.root_key.as_str())];
        let ep = self.current_endpoint();
        match HttpBackend::with_timeout(ep, self.timeout).call_with_headers(&req, &headers) {
            Ok(resp) => Ok(resp),
            Err(first_err) => {
                let refreshed = discover_or_spawn_endpoint(
                    &self.target,
                    self.allow_auto_spawn,
                    self.exe_override.as_deref(),
                )
                .map_err(|e| format!("{first_err}；重连发现失败：{e}"))?;
                *self.endpoint.lock().expect("动态端点锁") = refreshed.clone();
                HttpBackend::with_timeout(refreshed, self.timeout).call_with_headers(&req, &headers)
            }
        }
    }

    fn workspace_target(&self) -> Option<&worktree::ResolvedWorkspaceTarget> {
        Some(&self.target)
    }
}

fn find_probed_endpoint_for_root(root_key: &str) -> Option<String> {
    let reg = crate::runtime::registry::read_registry().ok()?;
    for inst in reg.instances {
        if inst.workspaces.iter().any(|w| w.root_key == root_key)
            && crate::runtime::registry::probe_instance_status(
                &inst.endpoint,
                &inst.instance_id,
                inst.pid,
                Duration::from_millis(800),
            )
            .is_ok()
        {
            return Some(inst.endpoint);
        }
    }
    None
}

fn try_mount_on_existing_instance(target: &worktree::ResolvedWorkspaceTarget) -> Option<String> {
    let reg = crate::runtime::registry::read_registry().ok()?;
    let secret = crate::runtime::registry::ensure_runtime_secret().ok()?;
    let body = json!({
        "root_path": target.main_repo_root.to_string_lossy().into_owned(),
    });
    for inst in reg.instances {
        if crate::runtime::registry::probe_instance_status(
            &inst.endpoint,
            &inst.instance_id,
            inst.pid,
            Duration::from_millis(800),
        )
        .is_err()
        {
            continue;
        }
        if let Ok(resp) = crate::runtime::registry::post_runtime_control(
            &inst.endpoint,
            "/api/v1/workspaces/ensure-mounted",
            &secret,
            Some(&body),
            Duration::from_millis(3000),
        ) {
            if (200..300).contains(&resp.status) {
                return Some(inst.endpoint);
            }
        }
    }
    None
}

fn discover_or_spawn_endpoint(
    target: &worktree::ResolvedWorkspaceTarget,
    allow_auto_spawn: bool,
    exe_override: Option<&Path>,
) -> Result<String, GuanlanError> {
    if let Some(ep) = find_probed_endpoint_for_root(&target.root_key) {
        return Ok(ep);
    }
    if let Some(ep) = try_mount_on_existing_instance(target) {
        return Ok(ep);
    }
    if !allow_auto_spawn {
        return Err(GuanlanError::NotFound(format!(
            "未发现托管工作区 {}（root_key={}）的活跃服务，且已指定 --no-auto-spawn",
            target.main_repo_root.display(),
            target.root_key
        )));
    }

    let _spawn_guard = crate::runtime::registry::acquire_spawn_lock(5000)?;
    if let Some(ep) = find_probed_endpoint_for_root(&target.root_key) {
        return Ok(ep);
    }
    if let Some(ep) = try_mount_on_existing_instance(target) {
        return Ok(ep);
    }

    let exe = match exe_override {
        Some(p) => p.to_path_buf(),
        None => std::env::current_exe()
            .map_err(|e| GuanlanError::Internal(format!("解析 current_exe 失败：{e}")))?,
    };
    let mut cmd = Command::new(&exe);
    cmd.args([
        "serve",
        "--headless",
        "--idle-timeout-secs",
        "1800",
        "--root",
    ])
    .arg(&target.main_repo_root)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| GuanlanError::Internal(format!("按需拉起无头观澜服务失败：{e}")))?;

    for _ in 0..25 {
        if let Some(ep) = find_probed_endpoint_for_root(&target.root_key) {
            return Ok(ep);
        }
        if let Ok(Some(status)) = child.try_wait() {
            if let Some(ep) = find_probed_endpoint_for_root(&target.root_key) {
                return Ok(ep);
            }
            return Err(GuanlanError::Internal(format!(
                "无头观澜服务提前退出（exit={status}）"
            )));
        }
        std::thread::sleep(Duration::from_millis(150));
    }

    Err(GuanlanError::Internal(
        "等待按需自启的无头观澜服务就绪超时（3.75s）".to_owned(),
    ))
}

fn parse_http_response(raw: &[u8]) -> Result<McpHttpResponse, String> {
    let body_start = find_header_end(raw).ok_or_else(|| "响应缺少头部分隔符".to_owned())?;
    let head = String::from_utf8_lossy(&raw[..body_start]).to_string();
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("状态行无法解析：{status_line}"))?;
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        let value = value.trim();
        if name == "content-length" {
            content_length = value.parse::<usize>().ok();
        } else if name == "transfer-encoding" && value.eq_ignore_ascii_case("chunked") {
            chunked = true;
        }
    }
    let body_bytes = &raw[body_start..];
    let chunked_body;
    let body_bytes = if chunked {
        chunked_body = decode_chunked(body_bytes);
        chunked_body.as_slice()
    } else if let Some(len) = content_length {
        &body_bytes[..len.min(body_bytes.len())]
    } else {
        body_bytes
    };
    let text = String::from_utf8_lossy(body_bytes).into_owned();
    let body = serde_json::from_str(&text).unwrap_or(Value::Null);
    Ok(McpHttpResponse {
        status,
        body,
        raw_text: text,
    })
}

fn find_header_end(raw: &[u8]) -> Option<usize> {
    let needle = b"\r\n\r\n";
    (0..=raw.len().saturating_sub(needle.len()))
        .find(|&i| &raw[i..i + 4] == needle)
        .map(|i| i + 4)
}

fn decode_chunked(mut body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(line_end) = find_crlf(body) {
        let size_line = String::from_utf8_lossy(&body[..line_end]).into_owned();
        let size_text = size_line.split(';').next().unwrap_or("").trim().to_owned();
        let Ok(size) = usize::from_str_radix(&size_text, 16) else {
            break;
        };
        body = &body[line_end + 2..];
        if size == 0 || body.len() < size {
            break;
        }
        out.extend_from_slice(&body[..size]);
        body = &body[size..];
        if body.starts_with(b"\r\n") {
            body = &body[2..];
        }
    }
    out
}

fn find_crlf(raw: &[u8]) -> Option<usize> {
    (0..raw.len().saturating_sub(1)).find(|&i| raw[i] == b'\r' && raw[i + 1] == b'\n')
}

/// `guanlan mcp` 子命令入口（main.rs 调用）：支持 `--endpoint` 显式端点或 `--workspace auto` 动态发现；
/// 参数错误以退出码 2 退出，连接/端点缺失以 stderr 包络 + 退出码 1 退出。
pub fn run(args: &[String]) {
    let config = match parse_mcp_cli_args(
        args,
        std::env::var("GUANLAN_ENDPOINT").ok().as_deref(),
        std::env::var("GUANLAN_MCP_MODE").ok().as_deref(),
    ) {
        Ok(cfg) => cfg,
        Err((exit_code, err)) => {
            let envelope = err.to_envelope(None);
            eprintln!(
                "{}",
                serde_json::to_string(&envelope).unwrap_or_else(|_| format!(
                    "{{\"ok\":false,\"code\":\"{}\",\"error\":\"MCP 启动失败\"}}",
                    err.code()
                ))
            );
            std::process::exit(exit_code);
        }
    };
    let res = match config.target {
        McpCliTarget::Endpoint(endpoint) => {
            eprintln!(
                "guanlan mcp stdio 代理就绪：endpoint={endpoint} mode={:?}",
                config.mode
            );
            let backend = HttpBackend::new(endpoint);
            serve_stdio(&backend, config.mode)
        }
        McpCliTarget::Workspace {
            workspace,
            exact_root,
            allow_auto_spawn,
        } => {
            let backend =
                match DynamicHttpBackend::connect(&workspace, exact_root, allow_auto_spawn) {
                    Ok(b) => b,
                    Err(err) => {
                        let envelope = err.to_envelope(None);
                        eprintln!(
                            "{}",
                            serde_json::to_string(&envelope).unwrap_or_else(|_| format!(
                                "{{\"ok\":false,\"code\":\"{}\",\"error\":\"MCP 启动失败\"}}",
                                err.code()
                            ))
                        );
                        std::process::exit(1);
                    }
                };
            eprintln!(
                "guanlan mcp stdio 代理就绪：endpoint={} root_key={} mode={:?}",
                backend.current_endpoint(),
                backend.target.root_key,
                config.mode
            );
            serve_stdio(&backend, config.mode)
        }
    };
    if let Err(e) = res {
        eprintln!("MCP stdio 通道结束：{e}");
        std::process::exit(1);
    }
}

pub(crate) fn serve_stdio<B: McpBackend>(
    backend: &B,
    mode: McpPermissionMode,
) -> std::io::Result<()> {
    let stdin = std::io::stdin();
    let stdout = std::io::stdout();
    let mut reader = stdin.lock();
    let mut out = stdout.lock();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line)?;
        if n == 0 {
            return Ok(());
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(trimmed) {
            Ok(msg) => handle_message_with_mode(&msg, backend, mode),
            Err(err) => Some(rpc_error(
                Value::Null,
                -32700,
                format!("JSON 解析失败：{err}"),
            )),
        };
        if let Some(response) = response {
            writeln!(out, "{response}")?;
            out.flush()?;
        }
    }
}

fn rpc_error(id: Value, code: i64, message: String) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": code, "message": message },
    })
}

fn rpc_result(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

#[cfg(test)]
pub(crate) fn handle_message(msg: &Value, backend: &dyn McpBackend) -> Option<Value> {
    handle_message_with_mode(msg, backend, McpPermissionMode::Collaborate)
}

pub(crate) fn handle_message_with_mode(
    msg: &Value,
    backend: &dyn McpBackend,
    mode: McpPermissionMode,
) -> Option<Value> {
    let obj = match msg.as_object() {
        Some(obj) => obj,
        None => {
            return Some(rpc_error(
                Value::Null,
                -32600,
                "消息不是 JSON 对象".to_owned(),
            ))
        }
    };
    let method = obj.get("method").and_then(Value::as_str);
    let has_id = obj.contains_key("id");
    match (method, has_id) {
        (Some(_), false) => None,
        (None, true) => None,
        (None, false) => Some(rpc_error(
            Value::Null,
            -32600,
            "消息缺少 method 与 id".to_owned(),
        )),
        (Some(method), true) => {
            let id = obj.get("id").cloned().unwrap_or(Value::Null);
            let params = obj.get("params").cloned().unwrap_or(Value::Null);
            Some(dispatch_request(method, &params, &id, backend, mode))
        }
    }
}

fn dispatch_request(
    method: &str,
    params: &Value,
    id: &Value,
    backend: &dyn McpBackend,
    mode: McpPermissionMode,
) -> Value {
    match method {
        "initialize" => {
            let version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
                .unwrap_or(DEFAULT_PROTOCOL_VERSION)
                .to_owned();
            rpc_result(
                id.clone(),
                json!({
                    "protocolVersion": version,
                    "capabilities": {
                        "tools": { "listChanged": false },
                        "resources": { "subscribe": false, "listChanged": false }
                    },
                    "serverInfo": {
                        "name": "guanlan-mcp",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                }),
            )
        }
        "ping" => rpc_result(id.clone(), json!({})),
        "tools/list" => {
            let visible: Vec<Value> = tool_definitions()
                .into_iter()
                .filter(|def| {
                    def.get("name")
                        .and_then(Value::as_str)
                        .is_some_and(|n| mode.allows_tool(n))
                })
                .collect();
            rpc_result(id.clone(), json!({ "tools": visible }))
        }
        "tools/call" => {
            let raw_name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
            let Some(name) = TOOL_NAMES.iter().find(|t| **t == raw_name) else {
                return rpc_error(
                    id.clone(),
                    -32602,
                    format!("未知工具「{raw_name}」，可用：{}", TOOL_NAMES.join(" / ")),
                );
            };
            if !mode.allows_tool(name) {
                let message = if *name == "guanlan.resolve_decision" {
                    "PERMISSION_DENIED_HITL_GATE: guanlan.resolve_decision requires human confirmation in GuanLan UI or --mode privileged. Use commit_checkpoint(SUSPENDED_HITL) or propose_revision instead.".to_owned()
                } else {
                    format!(
                        "PERMISSION_DENIED_READONLY_MODE: {name} is disabled under --mode readonly"
                    )
                };
                return rpc_error(id.clone(), -32043, message);
            }
            let outcome = match *name {
                "guanlan.read_artifact" => tool_read_artifact(&arguments, backend),
                "guanlan.propose_revision" => tool_propose_revision(&arguments, backend),
                "guanlan.resolve_decision" => tool_resolve_decision(&arguments, backend),
                "guanlan.commit_checkpoint" => tool_commit_checkpoint(&arguments, backend),
                "guanlan.get_context_bundle" => tool_get_context_bundle(&arguments, backend),
                "guanlan.search_workspace" => tool_search_workspace(&arguments, backend),
                "guanlan.get_resume_context" => tool_get_resume_context(&arguments, backend),
                "guanlan.list_pending_decisions" => {
                    tool_list_pending_decisions(&arguments, backend)
                }
                "guanlan.get_dispatch_brief" => tool_get_dispatch_brief(&arguments, backend, mode),
                _ => tool_report_dispatch_result(&arguments, backend),
            };
            match outcome {
                Ok(result) => rpc_result(
                    id.clone(),
                    json!({
                        "content": [{ "type": "text", "text": serde_json::to_string_pretty(&result).unwrap_or_default() }],
                    }),
                ),
                Err(message) => rpc_result(
                    id.clone(),
                    json!({
                        "content": [{ "type": "text", "text": message }],
                        "isError": true,
                    }),
                ),
            }
        }
        "resources/list" => rpc_result(id.clone(), json!({ "resources": resource_definitions() })),
        "resources/templates/list" => rpc_result(
            id.clone(),
            json!({
                "resourceTemplates": [{
                    "uriTemplate": "guanlan://dispatches/{dispatch_id}/brief",
                    "name": "观澜任务单摘要（按单号）",
                    "description": "只读拉取指定 DISP-xxx 任务单的目标、绑定决策、基线版本与主库现行长期记忆铁律",
                    "mimeType": "text/markdown"
                }]
            }),
        ),
        "resources/read" => {
            let uri = params
                .get("uri")
                .and_then(Value::as_str)
                .map(str::trim)
                .unwrap_or("");
            match read_mcp_resource(uri, backend) {
                Ok(contents) => rpc_result(id.clone(), json!({ "contents": contents })),
                Err((code, msg)) => rpc_error(id.clone(), code, msg),
            }
        }
        other => rpc_error(id.clone(), -32601, format!("未知方法「{other}」")),
    }
}

fn tool_definitions() -> Vec<Value> {
    vec![
        json!({
            "name": "guanlan.read_artifact",
            "description": "读取观澜工作区中一个文档（md/svg/pdf）当前版本或指定版本的正文。path 或 uri（guanlan://<相对路径>）二选一；给 revision_id 则直接读该版本。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "工作区相对路径，如 docs/04-智能体代码/03-待确认事项.md" },
                    "uri": { "type": "string", "description": "guanlan://<相对路径>（模式 B context_bundle 的 uri 形态）" },
                    "revision_id": { "type": "string", "description": "指定版本 id（缺省读当前版）" },
                },
            },
        }),
        json!({
            "name": "guanlan.propose_revision",
            "description": "向观澜提交修订草案（默认落入独立草案分支 v(N+1)-agent-draft，不直接覆盖工作树正式定稿；异步任务在代理内有界轮询至终态并回报 CAS 结果；磁盘哈希与基准不符时标 conflict=true 交由人类比对采纳）。file_id 或 path 二选一；base_revision_id 缺省取当前版；建议附带 input_context_hashes 与 receipt_summary 以便采纳后记录 derived_from_context 因果边。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "content": { "type": "string", "description": "完整修订后正文（UTF-8 全文，非增量 patch）" },
                    "file_id": { "type": "string", "description": "目标文件 id（与 path 二选一）" },
                    "path": { "type": "string", "description": "目标文件工作区相对路径（与 file_id 二选一）" },
                    "base_revision_id": { "type": "string", "description": "基准版本 id（缺省 = 当前版）" },
                    "note": { "type": "string", "description": "变更说明（展示给用户）" },
                    "input_context_hashes": {
                        "type": "array",
                        "items": { "type": "string" },
                        "description": "本次修订所依据的输入上下文内容哈希清单（采纳后自动记录 derived_from_context 因果边）"
                    },
                    "receipt_summary": { "type": "string", "description": "Agent 回执摘要（一句话概括修改内容与自检结论，供观澜批阅条直接展示）" },
                },
                "required": ["content"],
            },
        }),
        json!({
            "name": "guanlan.resolve_decision",
            "description": "代表用户对一条待确认陈述提交拍板（异步任务，代理内有界轮询至终态并回报回写结果与 CAS 冲突分支）。注意：拍板会写入本地 .md 文件，仅在上下文协议明确授权时调用。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "statement_id": { "type": "string", "description": "待确认陈述 id" },
                    "decision": { "type": "string", "description": "拍板决定（下拉预设或自定义文本）" },
                    "confirmer": { "type": "string", "description": "确认人" },
                    "role": { "type": "string", "description": "角色（可选）" },
                    "effective_scope": { "type": "string", "description": "生效范围（可选，如 全量专项/仅当前分支）" },
                    "effective_date": { "type": "string", "description": "生效日期 YYYY-MM-DD（可选）" },
                    "note": { "type": "string", "description": "备注（可选）" },
                },
                "required": ["statement_id", "decision", "confirmer"],
            },
        }),
        json!({
            "name": "guanlan.commit_checkpoint",
            "description": "提交长任务执行槽位 Checkpoint（同步受理 201；SUCCESS 是执行槽唯一完成通道）。node_id 缺省时服务端按 (initiative_id, stage) 反查槽位推进。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "initiative_id": { "type": "string", "description": "专项 id（init_…）" },
                    "stage": { "type": "string", "description": "蓝图|计划|决策|执行|交付" },
                    "status": { "type": "string", "description": "SUCCESS|FAILED_RETRYABLE|SUSPENDED_HITL" },
                    "input_context_hash": { "type": "string", "description": "本轮输入上下文哈希" },
                    "node_id": { "type": "string", "description": "槽位节点 id（缺省按 initiative+stage 反查）" },
                    "output_revision_id": { "type": "string", "description": "产出版本 id（可选）" },
                    "token_usage": { "type": "integer", "description": "token 用量（可选）" },
                    "elapsed_ms": { "type": "integer", "description": "耗时毫秒（可选）" },
                    "note": { "type": "string", "description": "备注（可选）" },
                },
                "required": ["initiative_id", "stage", "status", "input_context_hash"],
            },
        }),
        json!({
            "name": "guanlan.get_context_bundle",
            "description": "获取 Token 预算感知上下文包（与观澜 UI 预览区/一键复制逐字节同源一致）。支持按 document / initiative / global 意图自动预选定稿全文、关联决定摘要、上游规范引用片段与未决问题清单，支持按文件指定 full / summary / diff_only / metadata_only / decisions_only 粒度，并经密钥与环境变量脱敏护栏过滤。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "intent": { "type": "string", "description": "document | initiative | global（缺省按 focus_file_id/path/initiative_id 自动推导）" },
                    "focus_file_id": { "type": "string", "description": "焦点文件 id（document/initiative 入口可选）" },
                    "path": { "type": "string", "description": "焦点文件相对路径（自动解析为 focus_file_id）" },
                    "uri": { "type": "string", "description": "guanlan://<相对路径>（自动解析为 focus_file_id）" },
                    "initiative_id": { "type": "string", "description": "专项 id（initiative 入口可选）" },
                    "items": {
                        "type": "array",
                        "description": "显式条目清单（缺省/空数组时按意图自动预选）",
                        "items": {
                            "type": "object",
                            "properties": {
                                "file_id": { "type": "string" },
                                "path": { "type": "string" },
                                "uri": { "type": "string" },
                                "revision_id": { "type": "string" },
                                "granularity": { "type": "string", "description": "full | summary | diff_only | metadata_only | decisions_only" },
                            },
                        },
                    },
                    "mode": { "type": "string", "description": "both（默认）| markdown | structured" },
                    "budget_tokens": { "type": "integer", "description": "Token 推荐预算阈值（默认 65536）" },
                },
            },
        }),
        json!({
            "name": "guanlan.search_workspace",
            "description": "在观澜授权工作区内检索全文、路径、符号与决定编号（自动遵守路径沙箱并过滤敏感凭据路径）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "q": { "type": "string", "description": "检索关键词、编号或文件名缩写" },
                    "path_prefix": { "type": "string", "description": "可选工作区子目录前缀（严禁越界逃逸）" },
                    "format": { "type": "string", "description": "可选格式过滤，如 md / svg / pdf / code" },
                    "limit": { "type": "integer", "description": "返回文件数上限（1..=50，默认 20）" },
                },
                "required": ["q"],
            },
        }),
        json!({
            "name": "guanlan.get_resume_context",
            "description": "获取工作区或指定专项的恢复上下文（最近 SUCCESS checkpoint、主库非噪音演进文件、近期已拍板决定、现行长期记忆铁律与活跃 DISP-xxx 列表）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "initiative_id": { "type": "string", "description": "可选专项 id（缺省返回工作区级恢复上下文）" },
                    "max_changed_files": { "type": "integer", "description": "最多返回演进文件条数（默认 25，上限 100）" },
                },
            },
        }),
        json!({
            "name": "guanlan.list_pending_decisions",
            "description": "按 P0→P1→P2 优先级返回当前未决卡点清单与候选项，P0/P1 项附带 blocks_execution=true 标记。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "initiative_id": { "type": "string", "description": "可选专项 id 过滤" },
                    "priority_filter": { "type": "string", "description": "P0_ONLY | P0_P1 | ALL（默认 ALL）" },
                },
            },
        }),
        json!({
            "name": "guanlan.get_dispatch_brief",
            "description": "拉取指定 DISP-xxx 任务单摘要、绑定决策全文、主库实时现行长期记忆铁律（自动剔除 ~~已废止~~ 项）与基线哈希；非 readonly 模式默认认领任务进入 in_progress 并写入当前 worktree/branch。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "dispatch_id": { "type": "string", "description": "任务单编号，如 DISP-001" },
                    "claim_execution": { "type": "boolean", "description": "是否同时认领执行（默认 true）" },
                },
                "required": ["dispatch_id"],
            },
        }),
        json!({
            "name": "guanlan.report_dispatch_result",
            "description": "向观澜上报任务单阶段进展、挂起卡点（suspended_hitl）或完成交卷（ready_for_review），附带变更文件列表与所读上下文哈希以便检查过期跑偏（stale_read vs concurrent_update）及自动写入 SUSPENDED_HITL 检查点。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "dispatch_id": { "type": "string", "description": "任务单编号，如 DISP-001" },
                    "status": { "type": "string", "description": "in_progress | suspended_hitl | ready_for_review" },
                    "changed_paths": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "path": { "type": "string" },
                                "change_kind": { "type": "string", "description": "added | modified | deleted" },
                                "reported_sha256": { "type": "string" },
                            },
                            "required": ["path"],
                        },
                    },
                    "input_context_hashes": {
                        "type": "object",
                        "additionalProperties": { "type": "string" },
                        "description": "路径 → 本次执行所依据规范的 revision_id 或 sha256",
                    },
                    "delivery_summary": { "type": "string", "description": "交付结论摘要" },
                    "blocker_note": { "type": "string", "description": "挂起阻塞说明" },
                    "ai_recommendation": { "type": "object", "description": "结构化预审建议 {recommended_option, rationale, candidates}" },
                    "agent_platform": { "type": "string" },
                    "agent_name": { "type": "string" },
                    "worktree_path": { "type": "string" },
                    "branch": { "type": "string" },
                    "session_id": { "type": "string" },
                },
                "required": ["dispatch_id", "status"],
            },
        }),
    ]
}

pub(crate) fn validate_identifier_segment(field: &str, raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(format!("{field} 不能为空"));
    }
    if trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('?')
        || trimmed.contains('#')
        || trimmed.contains('\0')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(format!(
            "PATH_ESCAPE_DENIED: {field} 包含非法路径分隔或控制字符：{trimmed}"
        ));
    }
    Ok(trimmed.to_owned())
}

fn truncate_utf8_bytes(text: &str, max_bytes: usize) -> (&str, bool) {
    if text.len() <= max_bytes {
        return (text, false);
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    (&text[..end], true)
}

pub(crate) fn resolve_file(
    args: &Value,
    backend: &dyn McpBackend,
) -> Result<(String, String, String), String> {
    if let Some(file_id) = args
        .get("file_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        let clean_id = validate_identifier_segment("file_id", file_id)?;
        return Ok((clean_id, String::new(), String::new()));
    }
    let raw_ref = args
        .get("path")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| args.get("uri").and_then(Value::as_str))
        .ok_or_else(|| "需要 file_id 或 path/uri 定位目标文件".to_owned())?
        .trim()
        .to_owned();
    let path = match backend.workspace_target() {
        Some(target) => {
            worktree::remap_dual_root_path(&raw_ref, target).map_err(|e| e.to_string())?
        }
        None => guanlan_core::storage::sandbox::validate_mcp_rel_path(&raw_ref)
            .map_err(|e| e.to_string())?,
    };
    let response = backend.call(McpHttpRequest {
        method: "GET",
        path: format!("/api/v1/files?q={}", urlencode(&path)),
        body: None,
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    let items = response
        .body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let matched = items.iter().find(|item| {
        item.get("relative_path").and_then(Value::as_str) == Some(path.as_str())
            && item.get("status").and_then(Value::as_str) != Some("missing")
    });
    let matched = matched.ok_or_else(|| format!("工作区未找到文件「{path}」（精确路径匹配）"))?;
    let file_id = matched
        .get("file_id")
        .and_then(Value::as_str)
        .ok_or_else(|| "文件行缺 file_id".to_owned())?
        .to_owned();
    let current = matched
        .get("current_revision_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    Ok((file_id, path, current))
}

pub(crate) fn poll_job_until_settled(
    backend: &dyn McpBackend,
    job_id: &str,
) -> Result<Value, String> {
    for _ in 0..JOB_POLL_ATTEMPTS {
        let response = backend.call(McpHttpRequest {
            method: "GET",
            path: format!("/api/v1/jobs/{}", urlencode(job_id)),
            body: None,
        })?;
        if !response.is_success() {
            return Err(response.error_text());
        }
        let state = response
            .body
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        if matches!(state.as_str(), "completed" | "failed" | "cancelled") {
            return Ok(response.body);
        }
        std::thread::sleep(JOB_POLL_INTERVAL);
    }
    Err(format!(
        "任务 {job_id} 轮询超时（仍在进行中；可用 guanlan 前端或 /jobs/{job_id} 查询终态）"
    ))
}

fn tool_read_artifact(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let (file_id, path, current) = resolve_file(args, backend)?;
    let explicit_revision = args
        .get("revision_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let revision_id = match explicit_revision {
        Some(id) => validate_identifier_segment("revision_id", &id)?,
        None if !file_id.is_empty() && path.is_empty() => {
            return Err(
                "file_id 直通读正文需要 revision_id（或改用 path/uri 定位当前版）".to_owned(),
            );
        }
        None if current.is_empty() => {
            return Err(format!("文件「{path}」没有当前版本（从未索引出修订）"));
        }
        None => validate_identifier_segment("revision_id", &current)?,
    };
    let mut response = backend.call(McpHttpRequest {
        method: "GET",
        path: format!("/api/v1/revisions/{}/content", urlencode(&revision_id)),
        body: None,
    })?;
    if response.status == 413 {
        response = backend.call(McpHttpRequest {
            method: "GET",
            path: format!(
                "/api/v1/revisions/{}/content?raw=1",
                urlencode(&revision_id)
            ),
            body: None,
        })?;
        if !response.is_success() {
            return Err(response.error_text());
        }
        let total_bytes = response.raw_text.len();
        let (bounded, was_cut) = truncate_utf8_bytes(&response.raw_text, MCP_MAX_READ_TEXT_BYTES);
        let hint = if was_cut {
            format!(
                "响应为 raw=1 纯文本并按 MCP 上限 {} 字节截断（原文共 {} 字节）",
                MCP_MAX_READ_TEXT_BYTES, total_bytes
            )
        } else {
            "响应为 raw=1 纯文本（原文超出内联预算）".to_owned()
        };
        return Ok(json!({
            "ok": true,
            "file_id": file_id,
            "path": path,
            "revision_id": revision_id,
            "text": bounded,
            "truncated": true,
            "total_bytes": total_bytes,
            "returned_bytes": bounded.len(),
            "truncated_hint": hint,
        }));
    }
    if !response.is_success() {
        return Err(response.error_text());
    }
    let format = response
        .body
        .get("format")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if format == "pdf" {
        let raw_url = response.body.get("raw_url").cloned().unwrap_or(Value::Null);
        return Ok(json!({
            "ok": true,
            "file_id": file_id,
            "path": path,
            "revision_id": revision_id,
            "format": format,
            "raw_url": raw_url,
            "text": Value::Null,
            "note": "PDF 正文不走内联文本；raw_url 返回原始字节流",
        }));
    }
    let raw_text_val = response.body.get("text").cloned().unwrap_or(Value::Null);
    if let Some(full_str) = raw_text_val.as_str() {
        let total_bytes = full_str.len();
        let (bounded, was_cut) = truncate_utf8_bytes(full_str, MCP_MAX_READ_TEXT_BYTES);
        if was_cut {
            return Ok(json!({
                "ok": true,
                "file_id": file_id,
                "path": path,
                "revision_id": revision_id,
                "format": format,
                "text": bounded,
                "truncated": true,
                "total_bytes": total_bytes,
                "returned_bytes": bounded.len(),
                "truncated_hint": format!(
                    "正文已按 MCP 上限 {} 字节安全截断（原文共 {} 字节）",
                    MCP_MAX_READ_TEXT_BYTES, total_bytes
                ),
            }));
        }
    }
    Ok(json!({
        "ok": true,
        "file_id": file_id,
        "path": path,
        "revision_id": revision_id,
        "format": format,
        "text": raw_text_val,
    }))
}

fn tool_propose_revision(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let content = args
        .get("content")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "content 为必填（完整修订后正文）".to_owned())?
        .to_owned();
    let (file_id, path, current) = resolve_file(args, backend)?;
    let base_revision_id = match args
        .get("base_revision_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(base) => base.to_owned(),
        None if current.is_empty() => {
            return Err(format!(
                "文件「{path}」没有当前版本可作基准（显式传 base_revision_id）"
            ));
        }
        None => current,
    };
    let note = args.get("note").and_then(Value::as_str).map(str::to_owned);
    let input_context_hashes: Vec<String> = args
        .get("input_context_hashes")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    let receipt_summary = args
        .get("receipt_summary")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let mut payload = json!({
        "file_id": file_id,
        "base_revision_id": base_revision_id,
        "content": content,
        "note": note,
    });
    if !input_context_hashes.is_empty() {
        payload["input_context_hashes"] = json!(input_context_hashes);
    }
    if let Some(summary) = receipt_summary {
        payload["receipt_summary"] = json!(summary);
    }
    let accepted = backend.call(McpHttpRequest {
        method: "POST",
        path: "/api/v1/revision-proposals".to_owned(),
        body: Some(payload),
    })?;
    if !accepted.is_success() {
        return Err(accepted.error_text());
    }
    let job_id = accepted
        .body
        .get("job_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let draft_id = accepted
        .body
        .get("draft_id")
        .cloned()
        .unwrap_or(Value::Null);
    let accepted_conflict = accepted
        .body
        .get("conflict")
        .cloned()
        .unwrap_or(Value::Null);
    let draft_version_label = accepted
        .body
        .get("draft_version_label")
        .cloned()
        .unwrap_or(Value::Null);
    let job = poll_job_until_settled(backend, &job_id)?;
    Ok(json!({
        "ok": true,
        "draft_id": draft_id,
        "draft_version_label": draft_version_label,
        "job_id": job_id,
        "accepted_conflict": accepted_conflict,
        "job_state": job.get("state").cloned().unwrap_or(Value::Null),
        "job_error": job.get("error").cloned().unwrap_or(Value::Null),
        "report": job.get("result").cloned().unwrap_or(Value::Null),
    }))
}

fn tool_resolve_decision(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let raw_statement_id = args
        .get("statement_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "statement_id 为必填".to_owned())?;
    let statement_id = validate_identifier_segment("statement_id", raw_statement_id)?;
    let decision = args
        .get("decision")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "decision 为必填".to_owned())?
        .to_owned();
    let confirmer = args
        .get("confirmer")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "confirmer 为必填".to_owned())?
        .to_owned();
    let str_field = |key: &str| args.get(key).and_then(Value::as_str).map(str::to_owned);
    let accepted = backend.call(McpHttpRequest {
        method: "POST",
        path: format!("/api/v1/decisions/{}/resolve", urlencode(&statement_id)),
        body: Some(json!({
            "decision": decision,
            "confirmer": confirmer,
            "role": str_field("role"),
            "effective_scope": str_field("effective_scope"),
            "effective_date": str_field("effective_date"),
            "note": str_field("note"),
        })),
    })?;
    if !accepted.is_success() {
        return Err(accepted.error_text());
    }
    let job_id = accepted
        .body
        .get("job_id")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let decision_id = accepted
        .body
        .get("decision_id")
        .cloned()
        .unwrap_or(Value::Null);
    let job = poll_job_until_settled(backend, &job_id)?;
    Ok(json!({
        "ok": true,
        "statement_id": statement_id,
        "decision_id": decision_id,
        "job_id": job_id,
        "job_state": job.get("state").cloned().unwrap_or(Value::Null),
        "job_error": job.get("error").cloned().unwrap_or(Value::Null),
        "report": job.get("result").cloned().unwrap_or(Value::Null),
    }))
}

fn tool_commit_checkpoint(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let required = ["initiative_id", "stage", "status", "input_context_hash"];
    for key in required {
        let missing = args
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .map(str::is_empty)
            .unwrap_or(true);
        if missing {
            return Err(format!("{key} 为必填"));
        }
    }
    let int_field = |key: &str| {
        args.get(key)
            .and_then(Value::as_i64)
            .map(|v| json!(v))
            .unwrap_or(Value::Null)
    };
    let mut payload = json!({
        "node_id": args.get("node_id").and_then(Value::as_str).map(str::to_owned),
        "initiative_id": args.get("initiative_id").and_then(Value::as_str).unwrap_or_default(),
        "stage": args.get("stage").and_then(Value::as_str).unwrap_or_default(),
        "status": args.get("status").and_then(Value::as_str).unwrap_or_default(),
        "input_context_hash": args.get("input_context_hash").and_then(Value::as_str).unwrap_or_default(),
        "output_revision_id": args.get("output_revision_id").and_then(Value::as_str).map(str::to_owned),
        "token_usage": int_field("token_usage"),
        "elapsed_ms": int_field("elapsed_ms"),
        "note": args.get("note").and_then(Value::as_str).map(str::to_owned),
    });
    for key in [
        "agent_platform",
        "agent_name",
        "dispatch_id",
        "worktree_path",
        "branch",
        "session_id",
    ] {
        if let Some(val) = args
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            payload[key] = json!(val);
        }
    }
    if let Some(ai_rec) = args.get("ai_recommendation").filter(|v| !v.is_null()) {
        payload["ai_recommendation"] = ai_rec.clone();
    }
    if payload.get("worktree_path").is_none() {
        if let Some(target) = backend.workspace_target() {
            attach_worktree_fields(target, &mut payload);
        }
    }
    let response = backend.call(McpHttpRequest {
        method: "POST",
        path: "/api/v1/checkpoints".to_owned(),
        body: Some(payload),
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    Ok(response.body)
}

fn tool_get_context_bundle(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let mut focus_file_id = args
        .get("focus_file_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    if focus_file_id.is_none()
        && (args.get("path").and_then(Value::as_str).is_some()
            || args.get("uri").and_then(Value::as_str).is_some())
    {
        let (resolved_id, _, _) = resolve_file(args, backend)?;
        focus_file_id = Some(resolved_id);
    }
    let initiative_id = args
        .get("initiative_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let intent = args
        .get("intent")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| {
            if focus_file_id.is_some() {
                "document".to_owned()
            } else if initiative_id.is_some() {
                "initiative".to_owned()
            } else {
                "global".to_owned()
            }
        });
    let mut resolved_items: Vec<Value> = Vec::new();
    if let Some(arr) = args.get("items").and_then(Value::as_array) {
        for raw in arr {
            let file_id = if let Some(fid) = raw
                .get("file_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                fid.to_owned()
            } else {
                let (fid, _, _) = resolve_file(raw, backend)?;
                fid
            };
            let mut item = json!({
                "file_id": file_id,
                "granularity": raw.get("granularity").and_then(Value::as_str).unwrap_or("full"),
            });
            if let Some(rev) = raw
                .get("revision_id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                item["revision_id"] = json!(rev);
            }
            resolved_items.push(item);
        }
    }
    let mut body = json!({
        "intent": intent,
        "mode": args.get("mode").and_then(Value::as_str).unwrap_or("both"),
    });
    if let Some(fid) = focus_file_id {
        body["focus_file_id"] = json!(fid);
    }
    if let Some(init) = initiative_id {
        body["initiative_id"] = json!(init);
    }
    if !resolved_items.is_empty() {
        body["items"] = Value::Array(resolved_items);
    }
    if let Some(budget) = args.get("budget_tokens").and_then(Value::as_u64) {
        body["budget_tokens"] = json!(budget);
    }
    let response = backend.call(McpHttpRequest {
        method: "POST",
        path: "/api/v1/context".to_owned(),
        body: Some(body),
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    Ok(response.body)
}

fn tool_search_workspace(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let q = args
        .get("q")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "q 为必填（检索关键词、编号或文件名缩写）".to_owned())?;
    let raw_prefix = args
        .get("path_prefix")
        .and_then(Value::as_str)
        .or_else(|| args.get("dir").and_then(Value::as_str))
        .unwrap_or("");
    let clean_prefix = match backend.workspace_target() {
        Some(target) => {
            worktree::remap_dual_root_dir_prefix(raw_prefix, target).map_err(|e| e.to_string())?
        }
        None => guanlan_core::storage::sandbox::validate_mcp_dir_prefix(raw_prefix)
            .map_err(|e| e.to_string())?,
    };
    let limit = args
        .get("limit")
        .and_then(Value::as_u64)
        .map(|v| v.clamp(1, 50))
        .unwrap_or(20);
    let mut query_parts = vec![format!("q={}", urlencode(q)), format!("limit={limit}")];
    if !clean_prefix.is_empty() {
        query_parts.push(format!("dir={}", urlencode(&clean_prefix)));
    }
    if let Some(fmt) = args
        .get("format")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let clean_fmt = validate_identifier_segment("format", fmt)?;
        query_parts.push(format!("format={}", urlencode(&clean_fmt)));
    }
    let response = backend.call(McpHttpRequest {
        method: "GET",
        path: format!("/api/v1/search?{}", query_parts.join("&")),
        body: None,
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    let mut body = response.body;
    if let Some(items) = body.get_mut("items").and_then(Value::as_array_mut) {
        items.retain(|item| {
            let rel = item
                .get("relative_path")
                .or_else(|| item.get("relativePath"))
                .and_then(Value::as_str)
                .unwrap_or("");
            !guanlan_core::application::context::is_sensitive_secret_path(rel)
        });
    }
    Ok(body)
}

pub(crate) fn attach_worktree_fields(target: &worktree::ResolvedWorkspaceTarget, obj: &mut Value) {
    let wt_root = target
        .worktree_meta
        .as_ref()
        .map(|m| &m.worktree_root)
        .unwrap_or(&target.main_repo_root);
    if obj.get("worktree_path").is_none() {
        obj["worktree_path"] = json!(wt_root.to_string_lossy().into_owned());
    }
    if obj.get("branch").is_none() {
        if let Some(branch) = target
            .worktree_meta
            .as_ref()
            .and_then(|m| m.branch.as_ref())
        {
            obj["branch"] = json!(branch);
        }
    }
}

pub(crate) fn sanitize_dual_root_rel_path(
    raw: &str,
    backend: &dyn McpBackend,
) -> Result<String, String> {
    match backend.workspace_target() {
        Some(target) => worktree::remap_dual_root_path(raw, target).map_err(|e| e.to_string()),
        None => {
            guanlan_core::storage::sandbox::validate_mcp_rel_path(raw).map_err(|e| e.to_string())
        }
    }
}

fn tool_get_resume_context(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let mut query_parts: Vec<String> = Vec::new();
    if let Some(init_id) = args
        .get("initiative_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let clean = validate_identifier_segment("initiative_id", init_id)?;
        query_parts.push(format!("initiative_id={}", urlencode(&clean)));
    }
    if let Some(limit) = args.get("max_changed_files").and_then(Value::as_u64) {
        query_parts.push(format!("max_changed_files={}", limit.clamp(1, 100)));
    }
    let path = if query_parts.is_empty() {
        "/api/v1/workspace/resume-context".to_owned()
    } else {
        format!("/api/v1/workspace/resume-context?{}", query_parts.join("&"))
    };
    let response = backend.call(McpHttpRequest {
        method: "GET",
        path,
        body: None,
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    Ok(response.body)
}

fn tool_list_pending_decisions(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let mut query_parts: Vec<String> = Vec::new();
    if let Some(init_id) = args
        .get("initiative_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let clean = validate_identifier_segment("initiative_id", init_id)?;
        query_parts.push(format!("initiative_id={}", urlencode(&clean)));
    }
    if let Some(filter) = args
        .get("priority_filter")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let upper = filter.to_ascii_uppercase();
        if !matches!(upper.as_str(), "ALL" | "P0_ONLY" | "P0_P1") {
            return Err(format!(
                "未知 priority_filter「{filter}」（支持 P0_ONLY | P0_P1 | ALL）"
            ));
        }
        query_parts.push(format!("priority_filter={}", urlencode(&upper)));
    }
    let path = if query_parts.is_empty() {
        "/api/v1/workspace/pending-decisions".to_owned()
    } else {
        format!(
            "/api/v1/workspace/pending-decisions?{}",
            query_parts.join("&")
        )
    };
    let response = backend.call(McpHttpRequest {
        method: "GET",
        path,
        body: None,
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    Ok(response.body)
}

fn tool_get_dispatch_brief(
    args: &Value,
    backend: &dyn McpBackend,
    mode: McpPermissionMode,
) -> Result<Value, String> {
    let raw_id = args
        .get("dispatch_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "dispatch_id 为必填".to_owned())?;
    let dispatch_id = validate_identifier_segment("dispatch_id", raw_id)?;
    let claim_execution = args
        .get("claim_execution")
        .and_then(Value::as_bool)
        .unwrap_or(true);

    let mut detail = backend.call(McpHttpRequest {
        method: "GET",
        path: format!("/api/v1/dispatches/{}", urlencode(&dispatch_id)),
        body: None,
    })?;
    if !detail.is_success() {
        return Err(detail.error_text());
    }

    let cur_status = detail
        .body
        .get("dispatch")
        .and_then(|d| d.get("status"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if claim_execution && mode != McpPermissionMode::Readonly && cur_status == "issued" {
        let mut trans_body = json!({ "status": "in_progress" });
        if let Some(target) = backend.workspace_target() {
            attach_worktree_fields(target, &mut trans_body);
        }
        let trans = backend.call(McpHttpRequest {
            method: "POST",
            path: format!("/api/v1/dispatches/{}/transition", urlencode(&dispatch_id)),
            body: Some(trans_body),
        })?;
        if !trans.is_success() {
            return Err(trans.error_text());
        }
        if let Some(updated_dispatch) = trans.body.get("dispatch").cloned() {
            detail.body["dispatch"] = updated_dispatch;
        }
    }
    Ok(detail.body)
}

fn tool_report_dispatch_result(args: &Value, backend: &dyn McpBackend) -> Result<Value, String> {
    let raw_id = args
        .get("dispatch_id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "dispatch_id 为必填".to_owned())?;
    let dispatch_id = validate_identifier_segment("dispatch_id", raw_id)?;
    let status = args
        .get("status")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "status 为必填".to_owned())?;
    if !matches!(
        status,
        "in_progress" | "suspended_hitl" | "ready_for_review"
    ) {
        return Err(format!(
            "report_dispatch_result 的 status 仅允许 in_progress | suspended_hitl | ready_for_review（实得 {status}）"
        ));
    }

    let mut clean_changed: Vec<Value> = Vec::new();
    if let Some(arr) = args.get("changed_paths").and_then(Value::as_array) {
        for item in arr {
            let raw_path = item
                .get("path")
                .and_then(Value::as_str)
                .ok_or_else(|| "changed_paths 每项必须包含 path".to_owned())?;
            let rel = sanitize_dual_root_rel_path(raw_path, backend)?;
            let mut obj = json!({
                "path": rel,
                "change_kind": item.get("change_kind").and_then(Value::as_str).unwrap_or("modified"),
            });
            if let Some(sha) = item.get("reported_sha256").and_then(Value::as_str) {
                obj["reported_sha256"] = json!(sha);
            }
            clean_changed.push(obj);
        }
    }

    let mut clean_hashes = serde_json::Map::new();
    if let Some(map) = args.get("input_context_hashes").and_then(Value::as_object) {
        for (raw_path, val) in map {
            let rel = sanitize_dual_root_rel_path(raw_path, backend)?;
            let hash_str = val
                .as_str()
                .ok_or_else(|| "input_context_hashes 的值必须为字符串".to_owned())?;
            clean_hashes.insert(rel, json!(hash_str));
        }
    }

    let mut body = json!({
        "status": status,
        "changed_paths": clean_changed,
        "input_context_hashes": clean_hashes,
    });
    for key in [
        "delivery_summary",
        "blocker_note",
        "agent_platform",
        "agent_name",
        "worktree_path",
        "branch",
        "session_id",
    ] {
        if let Some(val) = args
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            body[key] = json!(val);
        }
    }
    if let Some(rec) = args.get("ai_recommendation").filter(|v| !v.is_null()) {
        body["ai_recommendation"] = rec.clone();
    }
    if let Some(target) = backend.workspace_target() {
        attach_worktree_fields(target, &mut body);
    }

    let response = backend.call(McpHttpRequest {
        method: "POST",
        path: format!("/api/v1/dispatches/{}/report", urlencode(&dispatch_id)),
        body: Some(body),
    })?;
    if !response.is_success() {
        return Err(response.error_text());
    }
    Ok(response.body)
}

fn resource_definitions() -> Vec<Value> {
    vec![
        json!({
            "uri": "guanlan://workspace/resume-context",
            "name": "观澜工作区恢复上下文",
            "description": "最近 SUCCESS 检查点、近期非噪音变更文件、近期已拍板决定与现行长期记忆摘要",
            "mimeType": "text/markdown",
        }),
        json!({
            "uri": "guanlan://workspace/pending-decisions",
            "name": "观澜未决卡点清单",
            "description": "按 P0→P1→P2 排序的当前工作区全部待拍板与来源冲突项",
            "mimeType": "text/markdown",
        }),
        json!({
            "uri": "guanlan://workspace/constitution",
            "name": "观澜主库现行长期记忆铁律",
            "description": "主库 AGENTS.md / CLAUDE.md 中当前生效的工程决策与规则（自动剔除 ~~已废止~~ 条目）",
            "mimeType": "text/markdown",
        }),
        json!({
            "uri": "guanlan://dispatches/active",
            "name": "观澜活跃协同任务单",
            "description": "处于 issued / in_progress / suspended_hitl / ready_for_review 状态的任务单总览",
            "mimeType": "text/markdown",
        }),
    ]
}

fn read_mcp_resource(uri: &str, backend: &dyn McpBackend) -> Result<Vec<Value>, (i64, String)> {
    match uri {
        "guanlan://workspace/resume-context" => {
            let resp = backend
                .call(McpHttpRequest {
                    method: "GET",
                    path: "/api/v1/workspace/resume-context".to_owned(),
                    body: None,
                })
                .map_err(|e| (-32603, e))?;
            if !resp.is_success() {
                return Err((-32603, resp.error_text()));
            }
            let text = resp
                .body
                .get("markdown")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Ok(vec![json!({
                "uri": uri,
                "mimeType": "text/markdown",
                "text": text,
            })])
        }
        "guanlan://workspace/pending-decisions" => {
            let resp = backend
                .call(McpHttpRequest {
                    method: "GET",
                    path: "/api/v1/workspace/pending-decisions".to_owned(),
                    body: None,
                })
                .map_err(|e| (-32603, e))?;
            if !resp.is_success() {
                return Err((-32603, resp.error_text()));
            }
            let mut md = String::from("# 当前未决卡点清单\n\n");
            if let Some(items) = resp.body.get("items").and_then(Value::as_array) {
                if items.is_empty() {
                    md.push_str("当前无未决卡点。\n");
                } else {
                    for item in items {
                        let prio = item.get("priority").and_then(Value::as_str).unwrap_or("P2");
                        let code = item.get("code").and_then(Value::as_str).unwrap_or("");
                        let title = item.get("title").and_then(Value::as_str).unwrap_or("");
                        let doc = item
                            .get("doc_rel_path")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let line = item.get("line_anchor").and_then(Value::as_i64).unwrap_or(1);
                        let sid = item
                            .get("statement_id")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        md.push_str(&format!(
                            "- [{prio}] {code} {title}（`{doc}#L{line}`，id=`{sid}`）\n"
                        ));
                    }
                }
            }
            Ok(vec![json!({
                "uri": uri,
                "mimeType": "text/markdown",
                "text": md,
            })])
        }
        "guanlan://workspace/constitution" => {
            let resp = backend
                .call(McpHttpRequest {
                    method: "GET",
                    path: "/api/v1/workspace/constitution".to_owned(),
                    body: None,
                })
                .map_err(|e| (-32603, e))?;
            if !resp.is_success() {
                return Err((-32603, resp.error_text()));
            }
            let text = resp
                .body
                .get("markdown")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            Ok(vec![json!({
                "uri": uri,
                "mimeType": "text/markdown",
                "text": text,
            })])
        }
        "guanlan://dispatches/active" => {
            let resp = backend
                .call(McpHttpRequest {
                    method: "GET",
                    path: "/api/v1/dispatches?limit=50".to_owned(),
                    body: None,
                })
                .map_err(|e| (-32603, e))?;
            if !resp.is_success() {
                return Err((-32603, resp.error_text()));
            }
            let mut md = String::from("# 观澜活跃任务单\n\n");
            let mut count = 0usize;
            if let Some(items) = resp.body.get("items").and_then(Value::as_array) {
                for item in items {
                    let st = item.get("status").and_then(Value::as_str).unwrap_or("");
                    if matches!(
                        st,
                        "issued" | "in_progress" | "suspended_hitl" | "ready_for_review"
                    ) {
                        count += 1;
                        let did = item
                            .get("dispatch_id")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let title = item.get("title").and_then(Value::as_str).unwrap_or("");
                        let branch = item.get("branch").and_then(Value::as_str).unwrap_or("主干");
                        md.push_str(&format!("- `{did}` [{st}] {title}（branch: {branch}）\n"));
                    }
                }
            }
            if count == 0 {
                md.push_str("当前无活跃任务单。\n");
            }
            Ok(vec![json!({
                "uri": uri,
                "mimeType": "text/markdown",
                "text": md,
            })])
        }
        other => {
            if let Some(rest) = other.strip_prefix("guanlan://dispatches/") {
                if let Some(raw_id) = rest.strip_suffix("/brief") {
                    let clean_id = validate_identifier_segment("dispatch_id", raw_id)
                        .map_err(|e| (-32602, e))?;
                    let resp = backend
                        .call(McpHttpRequest {
                            method: "GET",
                            path: format!("/api/v1/dispatches/{}", urlencode(&clean_id)),
                            body: None,
                        })
                        .map_err(|e| (-32603, e))?;
                    if !resp.is_success() {
                        return Err((-32603, resp.error_text()));
                    }
                    let title = resp
                        .body
                        .get("dispatch")
                        .and_then(|d| d.get("title"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let goal = resp
                        .body
                        .get("dispatch")
                        .and_then(|d| d.get("goal_summary"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let status = resp
                        .body
                        .get("dispatch")
                        .and_then(|d| d.get("status"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let constitution_md = resp
                        .body
                        .get("constitution")
                        .and_then(|c| c.get("markdown"))
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let md = format!(
                        "# 任务单 `{clean_id}` · {title}\n\n- 状态：{status}\n- 目标：{goal}\n\n## 主库现行铁律\n\n{constitution_md}\n"
                    );
                    return Ok(vec![json!({
                        "uri": uri,
                        "mimeType": "text/markdown",
                        "text": md,
                    })]);
                }
            }
            Err((-32602, format!("未知资源 URI：{uri}")))
        }
    }
}

pub(crate) fn urlencode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
#[path = "mcp_tests.rs"]
mod tests;

//! 本地活跃服务注册表（`runtime.json`）、防伪探活、管理密钥与无头礼让协议。
//!
//! 让 `guanlan mcp` 与 `guanlan agent` 无需硬编码随机端口，在多进程与多 Worktree
//! 并发启动下稳定汇聚到同一活跃服务实例，并支持无头实例向桌面壳平滑移交工作区锁。

use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fs2::FileExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use guanlan_core::error::GuanlanError;

const REGISTRY_FILE_NAME: &str = "runtime.json";
const REGISTRY_CORRUPT_FILE_NAME: &str = "runtime.corrupt.json";
const REGISTRY_LOCK_FILE_NAME: &str = "runtime.registry.lock";
const SPAWN_LOCK_FILE_NAME: &str = "runtime.spawn.lock";
const SECRET_FILE_NAME: &str = "runtime.secret";
const HEARTBEAT_STALE_MS: u64 = 120_000;
const REGISTRY_LOCK_TIMEOUT_MS: u64 = 2000;
const MAX_CONTROL_RESPONSE_BYTES: u64 = 2 * 1024 * 1024;

/// 运行实例模式：桌面内嵌、前台 CLI、无头按需自启。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeMode {
    Desktop,
    Serve,
    HeadlessServe,
}

/// 注册表中单条托管工作区记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeWorkspaceEntry {
    /// 权威 16 位小写十六进制 `rootKey`。
    pub root_key: String,
    /// 规范化后的工作区主根路径。
    pub canonical_root: String,
}

/// 注册表中单个活跃服务实例记录。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeInstanceEntry {
    pub instance_id: String,
    pub pid: u32,
    pub mode: RuntimeMode,
    pub endpoint: String,
    pub started_at_ms: u64,
    pub heartbeat_at_ms: u64,
    #[serde(default)]
    pub workspaces: Vec<RuntimeWorkspaceEntry>,
}

/// `runtime.json` 顶层结构。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuntimeRegistry {
    pub schema_version: u32,
    pub updated_at_ms: u64,
    #[serde(default)]
    pub instances: Vec<RuntimeInstanceEntry>,
}

impl Default for RuntimeRegistry {
    fn default() -> Self {
        Self {
            schema_version: 1,
            updated_at_ms: now_epoch_ms_u64(),
            instances: Vec::new(),
        }
    }
}

/// 探活与本地控制返回的 HTTP 原始响应。
#[derive(Debug, Clone)]
pub struct LocalHttpResponse {
    pub status: u16,
    pub headers: HashMap<String, String>,
    pub body: Value,
    pub raw_text: String,
}

/// 解析运行时注册表与管理密钥所在目录。
/// 显式设置 `GUANLAN_DATA_DIR` 时全部隔离落于该目录（测试与沙箱生命线）。
pub fn runtime_dir() -> Result<PathBuf, GuanlanError> {
    if let Ok(override_dir) = std::env::var("GUANLAN_DATA_DIR") {
        let trimmed = override_dir.trim();
        if !trimmed.is_empty() {
            return Ok(PathBuf::from(trimmed));
        }
    }
    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let trimmed = local_app_data.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("Guanlan"));
            }
        }
        if let Ok(profile) = std::env::var("USERPROFILE") {
            let trimmed = profile.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed)
                    .join("AppData")
                    .join("Local")
                    .join("Guanlan"));
            }
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed)
                    .join("Library")
                    .join("Application Support")
                    .join("Guanlan"));
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
            let trimmed = xdg.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed).join("guanlan"));
            }
        }
        if let Ok(home) = std::env::var("HOME") {
            let trimmed = home.trim();
            if !trimmed.is_empty() {
                return Ok(PathBuf::from(trimmed)
                    .join(".local")
                    .join("share")
                    .join("guanlan"));
            }
        }
    }
    Err(GuanlanError::Internal(
        "无法解析观澜运行时目录（缺少 LOCALAPPDATA / HOME）".to_owned(),
    ))
}

/// 校验并返回当前 64 位本地控制密钥（不存在时自动生成）。
pub fn ensure_runtime_secret() -> Result<String, GuanlanError> {
    let dir = runtime_dir()?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| GuanlanError::Internal(format!("创建运行时目录失败：{e}")))?;
    let secret_path = dir.join(SECRET_FILE_NAME);
    if let Ok(existing) = std::fs::read_to_string(&secret_path) {
        let trimmed = existing.trim();
        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(trimmed.to_ascii_lowercase());
        }
    }
    let _lock = acquire_file_lock(&dir.join(REGISTRY_LOCK_FILE_NAME), REGISTRY_LOCK_TIMEOUT_MS)?;
    if let Ok(existing) = std::fs::read_to_string(&secret_path) {
        let trimmed = existing.trim();
        if trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(trimmed.to_ascii_lowercase());
        }
    }
    let generated = generate_secret_hex();
    let tmp = dir.join(format!("{SECRET_FILE_NAME}.tmp.{}", std::process::id()));
    write_secret_file(&tmp, &generated)?;
    std::fs::rename(&tmp, &secret_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        GuanlanError::Internal(format!("落盘运行时密钥失败：{e}"))
    })?;
    Ok(generated)
}

/// 以恒定时间校验外部请求头传入的 `X-Guanlan-Runtime-Secret`。
pub fn verify_runtime_secret(candidate: &str) -> bool {
    let Ok(expected) = ensure_runtime_secret() else {
        return false;
    };
    let a = candidate.trim().as_bytes();
    let b = expected.as_bytes();
    if a.len() != b.len() || a.is_empty() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub(crate) fn read_registry_in(dir: &Path) -> Result<RuntimeRegistry, GuanlanError> {
    let path = dir.join(REGISTRY_FILE_NAME);
    if !path.exists() {
        return Ok(RuntimeRegistry::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| GuanlanError::Internal(format!("读取 runtime.json 失败：{e}")))?;
    let Ok(mut reg) = serde_json::from_str::<RuntimeRegistry>(&raw) else {
        return Ok(RuntimeRegistry::default());
    };
    let now = now_epoch_ms_u64();
    prune_dead_instances(&mut reg, now, None);
    Ok(reg)
}

/// 读取当前 `runtime.json` 并自动剔除已退出的僵尸条目（只读视图，损坏时回退空表）。
pub fn read_registry() -> Result<RuntimeRegistry, GuanlanError> {
    let dir = runtime_dir()?;
    read_registry_in(&dir)
}

pub(crate) fn register_or_update_instance_in(
    dir: &Path,
    entry: RuntimeInstanceEntry,
) -> Result<(), GuanlanError> {
    std::fs::create_dir_all(dir)
        .map_err(|e| GuanlanError::Internal(format!("创建运行时目录失败：{e}")))?;
    let _lock = acquire_file_lock(&dir.join(REGISTRY_LOCK_FILE_NAME), REGISTRY_LOCK_TIMEOUT_MS)?;
    let mut reg = load_registry_or_quarantine(dir)?;
    let now = now_epoch_ms_u64();
    prune_dead_instances(&mut reg, now, Some(&entry.instance_id));
    reg.instances
        .retain(|item| item.instance_id != entry.instance_id);
    reg.instances.push(entry);
    reg.schema_version = 1;
    reg.updated_at_ms = now;
    write_registry_atomic(dir, &reg)
}

/// 在文件锁与原子写盘保护下登记或刷新服务实例条目，并清理僵尸条目。
pub fn register_or_update_instance(entry: RuntimeInstanceEntry) -> Result<(), GuanlanError> {
    let dir = runtime_dir()?;
    register_or_update_instance_in(&dir, entry)
}

/// 服务停机时从 `runtime.json` 注销自身实例条目。
pub fn unregister_instance(instance_id: &str) -> Result<(), GuanlanError> {
    let dir = runtime_dir()?;
    let path = dir.join(REGISTRY_FILE_NAME);
    if !path.exists() {
        return Ok(());
    }
    let _lock = acquire_file_lock(&dir.join(REGISTRY_LOCK_FILE_NAME), REGISTRY_LOCK_TIMEOUT_MS)?;
    let mut reg = load_registry_or_quarantine(&dir)?;
    let now = now_epoch_ms_u64();
    prune_dead_instances(&mut reg, now, None);
    reg.instances.retain(|item| item.instance_id != instance_id);
    reg.updated_at_ms = now;
    write_registry_atomic(&dir, &reg)
}

/// 严格校验端点必须为本地回环 `http://(127.0.0.1|localhost|[::1]):<port>`，防 SSRF 与凭据/路径注入。
pub fn is_loopback_http_endpoint(raw: &str) -> Result<(String, String, u16), GuanlanError> {
    let trimmed = raw.trim().trim_end_matches('/');
    let Some(rest) = trimmed.strip_prefix("http://") else {
        return Err(GuanlanError::BadRequest(format!(
            "仅支持本地回环 http:// 端点，收到「{raw}」"
        )));
    };
    if rest.contains('/') || rest.contains('?') || rest.contains('#') || rest.contains('@') {
        return Err(GuanlanError::BadRequest(format!(
            "端点禁止携带路径、查询串或凭据信息：{raw}"
        )));
    }
    let Some((host, port_str)) = rest.rsplit_once(':') else {
        return Err(GuanlanError::BadRequest(format!(
            "端点缺少端口号：{raw}（如 http://127.0.0.1:8787）"
        )));
    };
    let normalized_host = host.to_ascii_lowercase();
    if !matches!(
        normalized_host.as_str(),
        "127.0.0.1" | "localhost" | "[::1]"
    ) {
        return Err(GuanlanError::BadRequest(format!(
            "端点仅允许本地回环地址（127.0.0.1 / localhost / [::1]），拒绝「{host}」"
        )));
    }
    let port = port_str
        .parse::<u16>()
        .map_err(|_| GuanlanError::BadRequest(format!("端点端口无效：{raw}")))?;
    if port == 0 {
        return Err(GuanlanError::BadRequest(format!("端点端口不能为 0：{raw}")));
    }
    Ok((trimmed.to_owned(), normalized_host, port))
}

/// 向本地回环服务发 `GET /api/v1/status` 进行防伪探活，校验服务标识头、`pid` 与 `instance_id`。
pub fn probe_instance_status(
    endpoint: &str,
    expected_instance_id: &str,
    expected_pid: u32,
    timeout: Duration,
) -> Result<(), String> {
    let resp = local_http_request(endpoint, "GET", "/api/v1/status", &[], None, timeout)?;
    if !(200..300).contains(&resp.status) {
        return Err(format!("探活返回非 2xx 状态码：{}", resp.status));
    }
    let svc_header = resp
        .headers
        .get("x-guanlan-service")
        .map(String::as_str)
        .unwrap_or("");
    if svc_header != "1" {
        return Err("探活响应缺少 X-Guanlan-Service: 1 标识头".to_owned());
    }
    let pid_header = resp
        .headers
        .get("x-guanlan-pid")
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(0);
    if pid_header != expected_pid {
        return Err(format!(
            "探活响应 PID 不匹配：期望 {expected_pid}，实际 {pid_header}"
        ));
    }
    let actual_id = resp
        .body
        .get("instance_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    if actual_id != expected_instance_id {
        return Err(format!(
            "探活 instance_id 不匹配：期望 {expected_instance_id}，实际 {actual_id}"
        ));
    }
    Ok(())
}

/// 向已验真的本地服务发送带 `X-Guanlan-Runtime-Secret` 的管理请求。
pub fn post_runtime_control(
    endpoint: &str,
    path: &str,
    secret: &str,
    body: Option<&Value>,
    timeout: Duration,
) -> Result<LocalHttpResponse, String> {
    let headers = [("X-Guanlan-Runtime-Secret", secret)];
    local_http_request(endpoint, "POST", path, &headers, body, timeout)
}

/// 执行一次直连本地回环的 HTTP/1.1 请求（手写 `TcpStream`，不受 `HTTP_PROXY` 劫持）。
pub fn local_http_request(
    endpoint: &str,
    method: &str,
    path: &str,
    extra_headers: &[(&str, &str)],
    body: Option<&Value>,
    timeout: Duration,
) -> Result<LocalHttpResponse, String> {
    let (_, host, port) = is_loopback_http_endpoint(endpoint).map_err(|e| e.to_string())?;
    let addr = resolve_loopback_socket(&host, port)?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("连接本地服务 {host}:{port} 失败：{e}"))?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;

    let body_bytes = match body {
        Some(v) => serde_json::to_vec(v).map_err(|e| e.to_string())?,
        None => Vec::new(),
    };
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}:{port}\r\nAccept: application/json\r\nConnection: close\r\n"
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
        .map_err(|e| format!("发送请求头失败：{e}"))?;
    if !body_bytes.is_empty() {
        stream
            .write_all(&body_bytes)
            .map_err(|e| format!("发送请求体失败：{e}"))?;
    }

    let mut raw = Vec::new();
    stream
        .take(MAX_CONTROL_RESPONSE_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取本地服务响应失败：{e}"))?;
    if raw.len() as u64 > MAX_CONTROL_RESPONSE_BYTES {
        return Err("本地控制响应超过体积上限".to_owned());
    }
    parse_local_http_response(&raw)
}

/// 当桌面端遇 `ROOT_IN_USE` 时，尝试礼貌通知持有锁的 `headless_serve` 实例平滑让出锁并退出。
pub fn try_yield_headless_for_root(root_key: &str) -> bool {
    let Ok(reg) = read_registry() else {
        return false;
    };
    let Ok(secret) = ensure_runtime_secret() else {
        return false;
    };
    let candidates: Vec<RuntimeInstanceEntry> = reg
        .instances
        .into_iter()
        .filter(|inst| {
            inst.mode == RuntimeMode::HeadlessServe
                && inst.workspaces.iter().any(|w| w.root_key == root_key)
        })
        .collect();
    if candidates.is_empty() {
        return false;
    }
    let mut yielded_any = false;
    for inst in candidates {
        if probe_instance_status(
            &inst.endpoint,
            &inst.instance_id,
            inst.pid,
            Duration::from_millis(800),
        )
        .is_err()
        {
            continue;
        }
        let Ok(resp) = post_runtime_control(
            &inst.endpoint,
            "/api/v1/runtime/yield-headless",
            &secret,
            None,
            Duration::from_millis(800),
        ) else {
            continue;
        };
        if !(200..300).contains(&resp.status) {
            continue;
        }
        for _ in 0..30 {
            if !is_pid_alive(inst.pid) {
                yielded_any = true;
                break;
            }
            let still_registered = read_registry()
                .map(|r| {
                    r.instances
                        .iter()
                        .any(|item| item.instance_id == inst.instance_id)
                })
                .unwrap_or(false);
            if !still_registered {
                std::thread::sleep(Duration::from_millis(50));
                yielded_any = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    yielded_any
}

/// 获取 `runtime.spawn.lock` 排他锁，防止多个并发启动的 Agent 惊群同时拉起无头实例。
pub fn acquire_spawn_lock(timeout_ms: u64) -> Result<std::fs::File, GuanlanError> {
    let dir = runtime_dir()?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| GuanlanError::Internal(format!("创建运行时目录失败：{e}")))?;
    acquire_file_lock(&dir.join(SPAWN_LOCK_FILE_NAME), timeout_ms)
}

/// 在 `runtime_dir()/bin/` 下写入或刷新指向真实 `guanlan` 可执行文件的稳定命令入口（shim）。
pub fn ensure_stable_cli_shim(exe_override: Option<&Path>) -> Result<PathBuf, GuanlanError> {
    let dir = runtime_dir()?;
    let bin_dir = dir.join("bin");
    std::fs::create_dir_all(&bin_dir)
        .map_err(|e| GuanlanError::Internal(format!("创建 shim 目录失败：{e}")))?;
    let exe_path = resolve_guanlan_executable(exe_override)?;
    let exe_str = exe_path.to_string_lossy();
    #[cfg(windows)]
    let (shim_path, content) = (
        bin_dir.join("guanlan.cmd"),
        format!("@echo off\r\n\"{exe_str}\" %*\r\n"),
    );
    #[cfg(not(windows))]
    let (shim_path, content) = (
        bin_dir.join("guanlan"),
        format!("#!/bin/sh\nexec \"{exe_str}\" \"$@\"\n"),
    );

    let unchanged = std::fs::read_to_string(&shim_path)
        .map(|cur| cur == content)
        .unwrap_or(false);
    if !unchanged {
        let tmp = bin_dir.join(format!("guanlan.shim.tmp.{}", std::process::id()));
        std::fs::write(&tmp, content.as_bytes())
            .map_err(|e| GuanlanError::Internal(format!("写入 shim 临时文件失败：{e}")))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755));
        }
        std::fs::rename(&tmp, &shim_path).map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            GuanlanError::Internal(format!("替换 shim 文件失败：{e}"))
        })?;
    }
    Ok(shim_path)
}

fn resolve_guanlan_executable(exe_override: Option<&Path>) -> Result<PathBuf, GuanlanError> {
    if let Some(explicit) = exe_override {
        if explicit.is_file() {
            return Ok(explicit.to_path_buf());
        }
        return Err(GuanlanError::NotFound(format!(
            "指定的 guanlan 可执行文件不存在：{}",
            explicit.display()
        )));
    }
    let current = std::env::current_exe()
        .map_err(|e| GuanlanError::Internal(format!("读取 current_exe 失败：{e}")))?;
    let file_name = current
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if file_name == "guanlan.exe" || file_name == "guanlan" {
        return Ok(current);
    }
    if let Some(parent) = current.parent() {
        for candidate in [
            "guanlan.exe",
            "guanlan",
            "guanlan-x86_64-pc-windows-msvc.exe",
        ] {
            let probe = parent.join(candidate);
            if probe.is_file() {
                return Ok(probe);
            }
        }
        if let Some(grand) = parent.parent() {
            for candidate in ["guanlan.exe", "guanlan"] {
                let probe = grand.join(candidate);
                if probe.is_file() {
                    return Ok(probe);
                }
            }
        }
    }
    Err(GuanlanError::NotFound(
        "未在当前目录定位到 guanlan 可执行文件".to_owned(),
    ))
}

fn acquire_file_lock(path: &Path, timeout_ms: u64) -> Result<std::fs::File, GuanlanError> {
    let deadline = std::time::Instant::now() + Duration::from_millis(timeout_ms);
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)
        .map_err(|e| GuanlanError::Internal(format!("打开运行时锁失败 {}：{e}", path.display())))?;
    loop {
        match file.try_lock_exclusive() {
            Ok(()) => return Ok(file),
            Err(_) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(e) => {
                return Err(GuanlanError::Internal(format!(
                    "获取运行时锁超时 {}：{e}",
                    path.display()
                )));
            }
        }
    }
}

fn load_registry_or_quarantine(dir: &Path) -> Result<RuntimeRegistry, GuanlanError> {
    let path = dir.join(REGISTRY_FILE_NAME);
    if !path.exists() {
        return Ok(RuntimeRegistry::default());
    }
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| GuanlanError::Internal(format!("读取 runtime.json 失败：{e}")))?;
    if raw.trim().is_empty() {
        return Ok(RuntimeRegistry::default());
    }
    match serde_json::from_str::<RuntimeRegistry>(&raw) {
        Ok(reg) => Ok(reg),
        Err(_) => {
            let corrupt = dir.join(REGISTRY_CORRUPT_FILE_NAME);
            let _ = std::fs::copy(&path, &corrupt);
            Ok(RuntimeRegistry::default())
        }
    }
}

fn write_registry_atomic(dir: &Path, reg: &RuntimeRegistry) -> Result<(), GuanlanError> {
    let json = serde_json::to_string_pretty(reg)
        .map_err(|e| GuanlanError::Internal(format!("序列化 runtime.json 失败：{e}")))?;
    let tmp = dir.join(format!("{REGISTRY_FILE_NAME}.tmp.{}", std::process::id()));
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(&tmp)
        .map_err(|e| GuanlanError::Internal(format!("写入 runtime.json 临时文件失败：{e}")))?;
    file.write_all(json.as_bytes())
        .and_then(|_| file.write_all(b"\n"))
        .and_then(|_| file.sync_all())
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            GuanlanError::Internal(format!("刷盘 runtime.json 临时文件失败：{e}"))
        })?;
    drop(file);
    std::fs::rename(&tmp, dir.join(REGISTRY_FILE_NAME)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        GuanlanError::Internal(format!("原子替换 runtime.json 失败：{e}"))
    })
}

fn prune_dead_instances(reg: &mut RuntimeRegistry, now_ms: u64, self_instance_id: Option<&str>) {
    let self_pid = std::process::id();
    reg.instances.retain(|inst| {
        if self_instance_id == Some(inst.instance_id.as_str()) {
            return true;
        }
        if now_ms.saturating_sub(inst.heartbeat_at_ms) > HEARTBEAT_STALE_MS {
            return false;
        }
        if inst.pid == self_pid {
            return true;
        }
        is_pid_alive(inst.pid)
    });
}

fn generate_secret_hex() -> String {
    let mut hasher = Sha256::new();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    let stack_probe = 0u64;
    let addr = (&stack_probe as *const u64) as usize;
    hasher.update(addr.to_le_bytes());
    hex::encode(hasher.finalize())
}

fn write_secret_file(path: &Path, secret: &str) -> Result<(), GuanlanError> {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path)
        .map_err(|e| GuanlanError::Internal(format!("写入 runtime.secret 失败：{e}")))?;
    file.seek(SeekFrom::Start(0))
        .and_then(|_| file.write_all(secret.as_bytes()))
        .and_then(|_| file.sync_all())
        .map_err(|e| GuanlanError::Internal(format!("刷盘 runtime.secret 失败：{e}")))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

fn resolve_loopback_socket(host: &str, port: u16) -> Result<SocketAddr, String> {
    if host == "127.0.0.1" {
        return Ok(SocketAddr::from(([127, 0, 0, 1], port)));
    }
    if host == "[::1]" {
        return Ok(SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)));
    }
    format!("{host}:{port}")
        .to_socket_addrs()
        .map_err(|e| format!("解析回环地址 {host}:{port} 失败：{e}"))?
        .find(|addr| addr.ip().is_loopback())
        .ok_or_else(|| format!("未解析出有效的本地回环套接字：{host}:{port}"))
}

fn parse_local_http_response(raw: &[u8]) -> Result<LocalHttpResponse, String> {
    let needle = b"\r\n\r\n";
    let body_start = (0..=raw.len().saturating_sub(needle.len()))
        .find(|&i| &raw[i..i + 4] == needle)
        .map(|i| i + 4)
        .ok_or_else(|| "本地响应缺少 HTTP 头分隔符".to_owned())?;
    let head = String::from_utf8_lossy(&raw[..body_start]);
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or_default();
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| format!("本地响应状态行无法解析：{status_line}"))?;
    let mut headers = HashMap::new();
    let mut content_length: Option<usize> = None;
    let mut chunked = false;
    for line in lines {
        let Some((k, v)) = line.split_once(':') else {
            continue;
        };
        let key = k.trim().to_ascii_lowercase();
        let val = v.trim().to_owned();
        if key == "content-length" {
            content_length = val.parse::<usize>().ok();
        } else if key == "transfer-encoding" && val.eq_ignore_ascii_case("chunked") {
            chunked = true;
        }
        headers.insert(key, val);
    }
    let body_slice = &raw[body_start..];
    let decoded;
    let payload_bytes = if chunked {
        decoded = decode_chunked_bytes(body_slice);
        decoded.as_slice()
    } else if let Some(len) = content_length {
        &body_slice[..len.min(body_slice.len())]
    } else {
        body_slice
    };
    let raw_text = String::from_utf8_lossy(payload_bytes).into_owned();
    let body = serde_json::from_str(&raw_text).unwrap_or(Value::Null);
    Ok(LocalHttpResponse {
        status,
        headers,
        body,
        raw_text,
    })
}

fn decode_chunked_bytes(mut body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    while let Some(end) =
        (0..body.len().saturating_sub(1)).find(|&i| body[i] == b'\r' && body[i + 1] == b'\n')
    {
        let size_line = String::from_utf8_lossy(&body[..end]);
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let Ok(size) = usize::from_str_radix(hex_part, 16) else {
            break;
        };
        body = &body[end + 2..];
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

/// 当前毫秒时间戳（u64）。
pub fn now_epoch_ms_u64() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(windows)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut core::ffi::c_void;
        fn GetExitCodeProcess(h_process: *mut core::ffi::c_void, lp_exit_code: *mut u32) -> i32;
        fn CloseHandle(h_object: *mut core::ffi::c_void) -> i32;
    }
    // SAFETY: OpenProcess/GetExitCodeProcess/CloseHandle 为 kernel32 只读进程查询接口，句柄非空时必定在函数结束前释放。
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if handle.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = GetExitCodeProcess(handle, &mut exit_code);
        CloseHandle(handle);
        ok != 0 && exit_code == STILL_ACTIVE
    }
}

#[cfg(unix)]
fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    // SAFETY: kill(pid, 0) 仅探测进程存在性，不投递任何信号。
    unsafe {
        if kill(pid as i32, 0) == 0 {
            true
        } else {
            std::io::Error::last_os_error().raw_os_error() == Some(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let dir = std::env::temp_dir().join(format!(
                "guanlan-reg-{}-{}-{tag}",
                std::process::id(),
                now_epoch_ms_u64()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).expect("创建临时测试目录");
            Self(dir)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn corrupt_runtime_json_quarantines_and_recovers() {
        let dir = TempDir::new("corrupt");
        std::fs::write(dir.0.join(REGISTRY_FILE_NAME), "{broken json!!!").expect("写损坏配置");
        let now = now_epoch_ms_u64();
        let entry = RuntimeInstanceEntry {
            instance_id: "inst_recover_12345".to_owned(),
            pid: std::process::id(),
            mode: RuntimeMode::Serve,
            endpoint: "http://127.0.0.1:45678".to_owned(),
            started_at_ms: now,
            heartbeat_at_ms: now,
            workspaces: vec![RuntimeWorkspaceEntry {
                root_key: "0123456789abcdef".to_owned(),
                canonical_root: "D:\\demo".to_owned(),
            }],
        };
        register_or_update_instance_in(&dir.0, entry).expect("损坏表应自愈");
        assert!(dir.0.join(REGISTRY_CORRUPT_FILE_NAME).is_file());
        let reg = read_registry_in(&dir.0).expect("读修复后表");
        assert_eq!(reg.instances.len(), 1);
        assert_eq!(reg.instances[0].instance_id, "inst_recover_12345");
    }

    #[test]
    fn non_loopback_endpoints_are_rejected() {
        for bad in [
            "https://127.0.0.1:8787",
            "http://192.168.1.5:8787",
            "http://evil.example:8787",
            "http://user:pass@127.0.0.1:8787",
            "http://127.0.0.1:8787/api",
            "http://127.0.0.1:0",
        ] {
            assert!(
                is_loopback_http_endpoint(bad).is_err(),
                "应拒绝非法端点：{bad}"
            );
        }
        assert!(is_loopback_http_endpoint("http://127.0.0.1:8787").is_ok());
        assert!(is_loopback_http_endpoint("http://localhost:8787/").is_ok());
        assert!(is_loopback_http_endpoint("http://[::1]:8787").is_ok());
    }

    #[test]
    fn probe_instance_status_rejects_spoofed_http_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("绑定本地监听");
        let port = listener.local_addr().unwrap().port();
        let endpoint = format!("http://127.0.0.1:{port}");
        let expected_pid = std::process::id();

        let handle = std::thread::spawn(move || {
            for round in 0..3 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 1024];
                let _ = stream.read(&mut buf);
                let resp = match round {
                    0 => "HTTP/1.1 200 OK\r\nContent-Length: 27\r\nConnection: close\r\n\r\n{\"instance_id\":\"inst_good\"}".to_owned(),
                    1 => format!(
                        "HTTP/1.1 200 OK\r\nX-Guanlan-Service: 1\r\nX-Guanlan-Pid: {expected_pid}\r\nContent-Length: 27\r\nConnection: close\r\n\r\n{{\"instance_id\":\"inst_evil\"}}"
                    ),
                    _ => format!(
                        "HTTP/1.1 200 OK\r\nX-Guanlan-Service: 1\r\nX-Guanlan-Pid: {expected_pid}\r\nContent-Length: 27\r\nConnection: close\r\n\r\n{{\"instance_id\":\"inst_good\"}}"
                    ),
                };
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let r0 = probe_instance_status(
            &endpoint,
            "inst_good",
            expected_pid,
            Duration::from_millis(800),
        );
        assert!(r0.is_err(), "缺少 X-Guanlan-Service 头的假服务应被拒绝");
        let r1 = probe_instance_status(
            &endpoint,
            "inst_good",
            expected_pid,
            Duration::from_millis(800),
        );
        assert!(r1.is_err(), "instance_id 不匹配的假服务应被拒绝");
        let r2 = probe_instance_status(
            &endpoint,
            "inst_good",
            expected_pid,
            Duration::from_millis(800),
        );
        assert!(r2.is_ok(), "合法探活应通过：{r2:?}");
        handle.join().expect("server join");
    }
}

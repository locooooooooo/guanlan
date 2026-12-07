//! MA-11 内置 Fail-Open 生命周期 Hook（`guanlan agent hook`）与 `host-config` 挂载/卸载集成测试。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
use guanlan_service::agent::run_to_outcome;
use guanlan_service::{start_service_with_projects_file, ServeConfig};
use serde_json::{json, Value};

static SEQ: AtomicU64 = AtomicU64::new(0);
static ENV_IN_USE: AtomicBool = AtomicBool::new(false);

struct TempDirEnv {
    root: PathBuf,
    data_dir: PathBuf,
    prev_data_dir: Option<std::ffi::OsString>,
}

impl TempDirEnv {
    fn new(tag: &str) -> Self {
        while ENV_IN_USE
            .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
            .is_err()
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "guanlan-ma11-{tag}-{}-{seq}-{nanos}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let ws = root.join("ws");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&ws).expect("创建临时工作区");
        std::fs::create_dir_all(&data_dir).expect("创建临时数据目录");
        let prev_data_dir = std::env::var_os("GUANLAN_DATA_DIR");
        std::env::set_var("GUANLAN_DATA_DIR", &data_dir);
        Self {
            root,
            data_dir,
            prev_data_dir,
        }
    }

    fn ws_dir(&self) -> PathBuf {
        self.root.join("ws")
    }
}

impl Drop for TempDirEnv {
    fn drop(&mut self) {
        if let Some(prev) = &self.prev_data_dir {
            std::env::set_var("GUANLAN_DATA_DIR", prev);
        } else {
            std::env::remove_var("GUANLAN_DATA_DIR");
        }
        let _ = std::fs::remove_dir_all(&self.root);
        ENV_IN_USE.store(false, Ordering::Release);
    }
}

fn http_json(endpoint: &str, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
    let addr = endpoint
        .strip_prefix("http://")
        .expect("http loopback endpoint");
    let mut stream = TcpStream::connect(addr).expect("连接测试 HTTP 服务");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    let body_bytes = body
        .map(|v| serde_json::to_vec(v).expect("json"))
        .unwrap_or_default();
    let mut head = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nAccept: application/json\r\nConnection: close\r\n"
    );
    if !body_bytes.is_empty() {
        head.push_str("Content-Type: application/json\r\n");
        head.push_str(&format!("Content-Length: {}\r\n", body_bytes.len()));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).expect("写请求头");
    if !body_bytes.is_empty() {
        stream.write_all(&body_bytes).expect("写请求体");
    }
    let mut raw = String::new();
    stream.read_to_string(&mut raw).expect("读取响应");
    let (hdr, body_str) = raw.split_once("\r\n\r\n").unwrap_or((&raw, "{}"));
    let status = hdr
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    let parsed = serde_json::from_str::<Value>(body_str).unwrap_or_else(|_| json!({}));
    (status, parsed)
}

#[test]
fn fail_open_returns_zero_fast_when_service_unavailable_and_no_auto_spawn() {
    let env = TempDirEnv::new("fail-open");
    let ws = env.ws_dir();
    let ws_str = ws.to_string_lossy().into_owned();
    let stdin_json = json!({ "cwd": ws_str }).to_string();

    let started = Instant::now();
    let args = vec![
        "hook".to_owned(),
        "session-start".to_owned(),
        "--workspace".to_owned(),
        ws.to_string_lossy().into_owned(),
        "--no-auto-spawn".to_owned(),
        "--timeout-ms".to_owned(),
        "200".to_owned(),
    ];
    let (code, payload) = run_to_outcome(&args, Some(stdin_json.as_bytes()));
    let elapsed = started.elapsed();

    assert_eq!(code, 0, "服务未开时 Hook 必须 Fail-Open 返回退出码 0");
    assert_eq!(payload, json!({}));
    assert!(
        elapsed < Duration::from_millis(350),
        "Fail-Open 快速熔断超时过久: {elapsed:?}"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn live_hooks_and_host_config_hook_install_uninstall_roundtrip() {
    let env = TempDirEnv::new("live-hooks");
    let ws = env.ws_dir();
    std::fs::create_dir_all(ws.join("01-核心开发")).unwrap();
    std::fs::write(
        ws.join("AGENTS.md"),
        "# 观澜铁律\n- 严禁绕过双根路径沙箱。\n- 新建文档必须归档进 01-核心开发/。\n- 冲突一律保留草案。\n",
    )
    .unwrap();
    std::fs::write(
        ws.join("01-核心开发/01-方案.md"),
        "# 方案\n\n文档日期：2026-12-07\n\n[P0 - 待确认] 是否冻结 Hook 协议\n决定：___\n确认人：___\n可选方案：冻结 / 延后\n",
    )
    .unwrap();

    std::fs::create_dir_all(ws.join(".claude")).unwrap();
    std::fs::write(
        ws.join(".claude/settings.local.json"),
        serde_json::to_string_pretty(&json!({
            "customSetting": "keep-me",
            "hooks": {
                "SessionStart": [
                    {
                        "matcher": "*",
                        "hooks": [{ "type": "command", "command": "echo user-custom-hook" }]
                    }
                ]
            }
        }))
        .unwrap(),
    )
    .unwrap();

    let ws_str = ws.to_string_lossy().into_owned();
    let mut writer = Writer::open(&ws_str).unwrap();
    reconcile(&mut writer, &ReconcileOptions::default()).unwrap();
    drop(writer);

    let svc = start_service_with_projects_file(
        ServeConfig {
            root: ws_str.clone(),
            port: 0,
            cors_desktop: false,
            background_index: false,
        },
        Some(env.data_dir.join("projects.json")),
    )
    .await
    .unwrap();

    let (c_st, created) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/dispatches",
        Some(&json!({
            "title": "Hook 测试任务单",
            "goal_summary": "校验 session-start 与 notification-idle",
            "target_platform": "claude_code",
            "branch": "feat/hook-test"
        })),
    );
    assert_eq!(c_st, 201);
    let dispatch_id = created["dispatch"]["dispatch_id"]
        .as_str()
        .unwrap()
        .to_owned();
    let _ = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({ "status": "in_progress", "branch": "feat/hook-test" })),
    );

    let stdin_payload = json!({
        "cwd": ws_str,
        "branch": "feat/hook-test",
        "dispatch_id": dispatch_id,
    })
    .to_string();
    let (s_code, s_out) = run_to_outcome(
        &[
            "hook".to_owned(),
            "session-start".to_owned(),
            "--endpoint".to_owned(),
            svc.endpoint.clone(),
        ],
        Some(stdin_payload.as_bytes()),
    );
    assert_eq!(s_code, 0);
    assert_eq!(s_out["continue"], true);
    let ctx = s_out["hookSpecificOutput"]["additionalContext"]
        .as_str()
        .expect("应产出 SessionStart 上下文");
    assert!(ctx.contains("<guanlan_session_brief>"));
    assert!(ctx.contains(&dispatch_id));
    assert!(ctx.contains("P0=1"), "实际 ctx={ctx}");
    assert!(ctx.chars().count() <= 1_800, "上下文必须严格 ≤ 600 Tokens");

    let (n_code, n_out) = run_to_outcome(
        &[
            "hook".to_owned(),
            "notification-idle".to_owned(),
            "--endpoint".to_owned(),
            svc.endpoint.clone(),
        ],
        Some(stdin_payload.as_bytes()),
    );
    assert_eq!(n_code, 0);
    assert_eq!(n_out["continue"], true);

    let (inst_st, inst_body) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/host-config",
        Some(&json!({
            "host": "claude_code",
            "confirm": true,
            "include_hooks": true
        })),
    );
    assert_eq!(inst_st, 200);
    assert_eq!(inst_body["hooks_written"], true);
    let installed_text = std::fs::read_to_string(ws.join(".claude/settings.local.json")).unwrap();
    assert!(installed_text.contains("user-custom-hook"));
    assert!(installed_text.contains("agent hook session-start"));
    assert!(installed_text.contains("keep-me"));

    let (un_st, un_body) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/host-config",
        Some(&json!({
            "host": "claude_code",
            "confirm": true,
            "uninstall_hooks": true
        })),
    );
    assert_eq!(un_st, 200);
    assert_eq!(un_body["hooks_removed"], true);
    let restored_text = std::fs::read_to_string(ws.join(".claude/settings.local.json")).unwrap();
    assert!(restored_text.contains("user-custom-hook"));
    assert!(restored_text.contains("keep-me"));
    assert!(
        !restored_text.contains("agent hook session-start"),
        "卸载 Hook 后不应保留 guanlan agent hook 条目: {restored_text}"
    );

    svc.shutdown().await;
}

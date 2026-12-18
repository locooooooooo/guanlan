//! MA-07 派单适配器探测、防注入 slug 清洗、%TEMP% 简报隔离与安全派发集成测试。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
use guanlan_service::dispatch_adapters::{
    expand_launch_args, sanitize_branch_slug, LaunchTemplateVars,
};
use guanlan_service::{start_service_with_projects_file, ServeConfig};
use serde_json::{json, Value};

static SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDirEnv {
    root: PathBuf,
    data_dir: PathBuf,
    prev_data_dir: Option<std::ffi::OsString>,
}

impl TempDirEnv {
    fn new(tag: &str) -> Self {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "guanlan-ma07-{tag}-{}-{seq}-{nanos}",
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
    }
}

fn http_json(endpoint: &str, method: &str, path: &str, body: Option<&Value>) -> (u16, Value) {
    let addr = endpoint
        .strip_prefix("http://")
        .expect("http loopback endpoint");
    let mut stream = TcpStream::connect(addr).expect("连接测试 HTTP 服务");
    stream
        .set_read_timeout(Some(Duration::from_secs(15)))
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
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).expect("读 HTTP 响应");
    let sep = raw
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .expect("HTTP 响应分隔符");
    let header_str = std::str::from_utf8(&raw[..sep]).expect("utf8 head");
    let status = header_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .expect("status");
    let parsed: Value = serde_json::from_slice(&raw[sep + 4..]).expect("json body");
    (status, parsed)
}

#[test]
fn sanitize_branch_slug_strips_shell_injection_and_non_ascii() {
    let slug = sanitize_branch_slug("DISP-001", "\"; rm -rf / & calc.exe | whoami");
    assert!(slug.starts_with("guanlan/disp-001-"));
    assert!(slug.len() <= 48);
    assert!(
        slug.chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '/'),
        "branch_slug 必须严格受限为 [a-z0-9/-]，实得：{slug}"
    );
    assert!(!slug.contains(';'));
    assert!(!slug.contains('&'));
    assert!(!slug.contains('|'));
    assert!(!slug.contains(' '));

    let fallback = sanitize_branch_slug("DISP-002", "全中文标题！！！");
    assert_eq!(fallback, "guanlan/disp-002-task");
}

#[test]
fn expand_launch_args_rejects_shell_interpreters() {
    let vars = LaunchTemplateVars {
        dispatch_id: "DISP-001".to_owned(),
        root: "F:/GuanLan".to_owned(),
        branch_slug: "guanlan/disp-001-auth".to_owned(),
        brief_file: "C:/Temp/guanlan-dispatches/DISP-001.json".to_owned(),
    };
    for shell_bin in ["sh", "bash", "cmd", "cmd.exe", "powershell", "pwsh.exe"] {
        let err = expand_launch_args(&[shell_bin.to_owned(), "-c".to_owned()], &vars)
            .expect_err("必须拒绝壳解释器");
        assert!(err.to_string().contains("SECURITY_SHELL_BLOCKED"));
    }

    let (prog, args) = expand_launch_args(
        &[
            "orca".to_owned(),
            "worktree".to_owned(),
            "create".to_owned(),
            "--branch".to_owned(),
            "{{branch_slug}}".to_owned(),
            "--brief".to_owned(),
            "{{brief_file}}".to_owned(),
        ],
        &vars,
    )
    .expect("合法模板应成功展开");
    assert_eq!(prog, "orca");
    assert_eq!(
        args,
        vec![
            "worktree",
            "create",
            "--branch",
            "guanlan/disp-001-auth",
            "--brief",
            "C:/Temp/guanlan-dispatches/DISP-001.json",
        ]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn launch_endpoint_writes_temp_brief_and_handles_success_and_fallback() {
    let env = TempDirEnv::new("launch");
    let ws = env.ws_dir();
    std::fs::create_dir_all(ws.join("01-核心开发")).expect("mkdir");
    std::fs::write(
        ws.join("01-核心开发/01-设计方案.md"),
        "# 设计方案\n\n内容。\n",
    )
    .expect("write doc");

    let ws_str = ws.to_string_lossy().into_owned();
    {
        let mut writer = Writer::open(&ws_str).expect("open writer");
        reconcile(&mut writer, &ReconcileOptions::default()).expect("reconcile");
    }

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
    .expect("start service");

    let (ad_status, ad_body) = http_json(&svc.endpoint, "GET", "/api/v1/dispatch/adapters", None);
    assert_eq!(ad_status, 200);
    assert_eq!(ad_body["ok"], true);
    let ids: Vec<&str> = ad_body["adapters"]
        .as_array()
        .expect("adapters")
        .iter()
        .filter_map(|a| a["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["orca", "claude", "codex"]);

    let (c_st, c_body) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/dispatches",
        Some(&json!({
            "title": "\"; rm -rf / & Fix Auth",
            "goal_summary": "测试安全派发与临时简报路径",
            "directory_rules": ["文档放 docs/"],
        })),
    );
    assert_eq!(c_st, 201);
    let dispatch_id = c_body["dispatch"]["dispatch_id"]
        .as_str()
        .expect("dispatch_id")
        .to_owned();

    let (shell_st, shell_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/launch"),
        Some(&json!({
            "adapter": "custom",
            "custom_command": ["cmd.exe", "/c", "echo hack"],
            "dry_run": true,
        })),
    );
    assert_eq!(shell_st, 400);
    assert_eq!(shell_body["code"], "BAD_REQUEST");

    let (dry_st, dry_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/launch"),
        Some(&json!({
            "adapter": "orca",
            "agent": "codex",
            "dry_run": true,
        })),
    );
    assert_eq!(dry_st, 200);
    assert_eq!(dry_body["dry_run"], true);
    let dry_args: Vec<&str> = dry_body["args"]
        .as_array()
        .expect("orca launch args")
        .iter()
        .filter_map(|v| v.as_str())
        .collect();
    assert!(dry_args.contains(&"worktree"));
    assert!(dry_args.contains(&"create"));
    assert!(dry_args.contains(&"--name"));
    assert!(dry_args.contains(&"--no-parent"));
    assert!(dry_args.contains(&"--json"));
    assert!(dry_args.contains(&"--agent"));
    assert!(dry_args.contains(&"codex"));
    let slug = dry_body["branch_slug"].as_str().expect("branch_slug");
    assert!(!slug.contains(';'));
    assert!(!slug.contains('&'));
    let brief_path = PathBuf::from(dry_body["brief_file"].as_str().expect("brief_file"));
    assert!(brief_path.exists());
    assert!(
        !brief_path.starts_with(&ws),
        "{{brief_file}} 严禁落入用户工作区：{}",
        brief_path.display()
    );
    assert!(
        brief_path.starts_with(std::env::temp_dir().join("guanlan-dispatches")),
        "{{brief_file}} 必须落于系统临时目录：{}",
        brief_path.display()
    );

    let (orca_st, orca_body) = http_json(&svc.endpoint, "GET", "/api/v1/orca/status", None);
    assert_eq!(orca_st, 200);
    assert_eq!(orca_body["ok"], true);
    assert!(orca_body["installed"].is_boolean());
    assert!(orca_body["running"].is_boolean());

    let (open_miss_st, open_miss_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/open-in-orca"),
        Some(&json!({ "dry_run": true })),
    );
    assert_eq!(open_miss_st, 200);
    assert_eq!(open_miss_body["ok"], false);

    let (fail_st, fail_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/launch"),
        Some(&json!({
            "adapter": "custom",
            "custom_command": ["definitely-nonexistent-guanlan-binary-xyz", "--id", "{{dispatch_id}}"],
        })),
    );
    assert_eq!(fail_st, 200);
    assert_eq!(fail_body["ok"], false);
    assert_eq!(fail_body["launched"], false);
    assert_eq!(fail_body["dispatch"]["status"], "issued");
    assert!(fail_body["fallback_command"]
        .as_str()
        .is_some_and(|s| s.contains(&dispatch_id)));

    let (ok_st, ok_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/launch"),
        Some(&json!({
            "adapter": "custom",
            "custom_command": [
                env!("CARGO_BIN_EXE_guanlan"),
                "agent",
                "status",
                "--endpoint",
                &svc.endpoint,
                "--no-auto-spawn",
                "--json"
            ],
        })),
    );
    assert_eq!(ok_st, 200);
    assert_eq!(ok_body["ok"], true);
    assert_eq!(ok_body["launched"], true);
    assert_eq!(ok_body["dispatch"]["status"], "in_progress");

    let (tr_st, _) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({
            "status": "in_progress",
            "branch": slug,
        })),
    );
    assert_eq!(tr_st, 200);

    let (open_ok_st, open_ok_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/open-in-orca"),
        Some(&json!({ "mode": "diff", "dry_run": true })),
    );
    assert_eq!(open_ok_st, 200);
    assert_eq!(open_ok_body["ok"], true);
    assert_eq!(open_ok_body["dry_run"], true);
    assert!(open_ok_body["command_preview"]
        .as_str()
        .is_some_and(|s| s.contains("file open-changed") && s.contains("--focus")));

    let _ = std::fs::remove_file(&brief_path);
    svc.shutdown().await;
}

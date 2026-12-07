//! MA-06 `guanlan agent <cmd> --json` CLI 集成测试：覆盖全部 7 个子命令、
//! UTF-8 中文/Emoji `--stdin`、凭据路径拦截、预算裁剪与确定性退出码 `0/2/3/4/5/6`。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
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
            "guanlan-ma06-{tag}-{}-{seq}-{nanos}",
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

fn run_agent_cli(
    data_dir: &PathBuf,
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
    extra_env: &[(&str, &str)],
) -> (i32, Value) {
    let bin = env!("CARGO_BIN_EXE_guanlan");
    let mut cmd = Command::new(bin);
    cmd.arg("agent")
        .args(args)
        .env("GUANLAN_DATA_DIR", data_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    for (k, v) in extra_env {
        cmd.env(k, v);
    }
    if stdin_bytes.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    let mut child = cmd.spawn().expect("启动 guanlan agent 子进程");
    if let Some(bytes) = stdin_bytes {
        let mut stdin = child.stdin.take().expect("打开 stdin");
        stdin.write_all(bytes).expect("写入 stdin");
        drop(stdin);
    }
    let output = child.wait_with_output().expect("等待子进程结束");
    let code = output.status.code().unwrap_or(-1);
    let stdout_str = String::from_utf8(output.stdout).expect("stdout 必须为 UTF-8");
    let trimmed = stdout_str.trim();
    assert_eq!(
        trimmed.lines().count(),
        1,
        "stdout 必须严格为单行 JSON，实得：\n{stdout_str}"
    );
    let parsed: Value = serde_json::from_str(trimmed).expect("stdout 必须解析为合法 JSON");
    (code, parsed)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn agent_cli_covers_all_seven_subcommands_and_exit_codes() {
    let env = TempDirEnv::new("full");
    let ws = env.ws_dir();

    std::fs::create_dir_all(ws.join("01-核心开发")).expect("mkdir 01-核心开发");
    std::fs::write(
        ws.join("AGENTS.md"),
        "# 观澜工程规范\n- 新建文档必须放在 01-核心开发/ 目录。\n- ~~旧规则已作废。~~\n",
    )
    .expect("写 AGENTS.md");
    std::fs::write(
        ws.join("01-核心开发/01-设计方案.md"),
        "# 设计方案\n\n文档日期：2026-12-01\n\n[P0 - 待确认] 是否采用双根沙箱\n决定：___\n确认人：___\n可选方案：采用 / 暂缓\n\n## 背景\n原文保留内容。\n",
    )
    .expect("写 01-设计方案.md");
    std::fs::write(ws.join(".env.production"), "API_SECRET=top-secret\n")
        .expect("写 .env.production");

    let ws_str = ws.to_string_lossy().into_owned();
    let mut writer = Writer::open(&ws_str).expect("打开索引库");
    reconcile(&mut writer, &ReconcileOptions::default()).expect("对账扫描");
    drop(writer);

    let service = start_service_with_projects_file(
        ServeConfig {
            root: ws_str.clone(),
            port: 0,
            cors_desktop: false,
            background_index: false,
        },
        Some(env.data_dir.join("projects.json")),
    )
    .await
    .expect("启动服务");
    let endpoint = service.endpoint.clone();

    let (init_status, init_body) = http_json(&endpoint, "GET", "/api/v1/state-overview", None);
    assert_eq!(init_status, 200);
    let initiative_id = init_body["initiatives"][0]["initiative_id"]
        .as_str()
        .expect("initiative_id")
        .to_owned();

    let (create_status, create_body) = http_json(
        &endpoint,
        "POST",
        "/api/v1/dispatches",
        Some(&json!({
            "title": "实现双根沙箱",
            "goal_summary": "完成 agent CLI 与派单联调",
            "initiative_id": initiative_id,
            "file_paths": ["01-核心开发/01-设计方案.md"],
        })),
    );
    assert_eq!(create_status, 201);
    let dispatch_id = create_body["dispatch"]["dispatch_id"]
        .as_str()
        .expect("dispatch_id")
        .to_owned();

    let (code_status, out_status) = run_agent_cli(
        &env.data_dir,
        &["status", "--workspace", &ws_str, "--json"],
        None,
        &[],
    );
    assert_eq!(code_status, 0);
    assert_eq!(out_status["ok"], true);
    assert_eq!(out_status["data"]["pending_p0_count"], 1);
    assert_eq!(out_status["data"]["active_dispatch_count"], 1);

    let (code_resume, out_resume) = run_agent_cli(
        &env.data_dir,
        &["resume", "--workspace", &ws_str, "--json"],
        None,
        &[],
    );
    assert_eq!(code_resume, 0);
    assert_eq!(out_resume["ok"], true);
    assert!(out_resume["data"]["markdown"].as_str().is_some());

    let (code_ctx, out_ctx) = run_agent_cli(
        &env.data_dir,
        &[
            "context",
            "--workspace",
            &ws_str,
            "--dispatch",
            &dispatch_id,
            "--budget",
            "500",
            "--json",
        ],
        None,
        &[],
    );
    assert_eq!(code_ctx, 0);
    assert_eq!(out_ctx["ok"], true);
    assert_eq!(out_ctx["data"]["budget_truncated"], true);
    assert!(
        out_ctx["data"]["constitution"]["rules"]
            .as_array()
            .is_some_and(|r| !r.is_empty()),
        "预算裁剪后必须保留现行铁律"
    );

    let (code_p0, out_p0) = run_agent_cli(
        &env.data_dir,
        &[
            "decisions",
            "--workspace",
            &ws_str,
            "--priority",
            "P0",
            "--assert-no-p0",
            "--json",
        ],
        None,
        &[],
    );
    assert_eq!(code_p0, 5);
    assert_eq!(out_p0["ok"], false);
    assert_eq!(out_p0["error"]["code"], "P0_BLOCKERS_PRESENT");

    let (code_ckpt, out_ckpt) = run_agent_cli(
        &env.data_dir,
        &[
            "checkpoint",
            "--workspace",
            &ws_str,
            "--initiative",
            &initiative_id,
            "--dispatch",
            &dispatch_id,
            "--stage",
            "exec",
            "--status",
            "SUCCESS",
            "--note",
            "agent cli 测试节点",
            "--json",
        ],
        None,
        &[("ORCA_SESSION_ID", "orca-sess-99")],
    );
    assert_eq!(code_ckpt, 0);
    assert_eq!(out_ckpt["ok"], true);
    assert!(out_ckpt["data"]["checkpoint_id"].as_str().is_some());

    let (code_secret, out_secret) = run_agent_cli(
        &env.data_dir,
        &[
            "propose",
            "--workspace",
            &ws_str,
            "--path",
            ".env.production",
            "--stdin",
            "--json",
        ],
        Some(b"SECRET=leak"),
        &[],
    );
    assert_eq!(code_secret, 4);
    assert_eq!(out_secret["ok"], false);
    assert_eq!(out_secret["error"]["code"], "SECRET_PATH_DENIED");

    let utf8_draft = "# 设计方案\n\n## 背景\n观澜协同 🚀 UTF-8 草案内容。\n";
    let (code_propose, out_propose) = run_agent_cli(
        &env.data_dir,
        &[
            "propose",
            "--workspace",
            &ws_str,
            "--path",
            "01-核心开发/01-设计方案.md",
            "--stdin",
            "--dispatch",
            &dispatch_id,
            "--receipt-summary",
            "提交 UTF-8 草案",
            "--json",
        ],
        Some(utf8_draft.as_bytes()),
        &[],
    );
    assert_eq!(code_propose, 0);
    assert_eq!(out_propose["ok"], true);
    assert!(out_propose["data"]["draft_id"].as_str().is_some());
    let disk_after =
        std::fs::read_to_string(ws.join("01-核心开发/01-设计方案.md")).expect("read disk");
    assert!(
        disk_after.contains("原文保留内容"),
        "propose 绝不可直接覆写工作区文件"
    );

    let (code_report, out_report) = run_agent_cli(
        &env.data_dir,
        &[
            "dispatch-report",
            "--workspace",
            &ws_str,
            "--id",
            &dispatch_id,
            "--status",
            "ready_for_review",
            "--summary",
            "草案已备好",
            "--changed",
            "01-核心开发/01-设计方案.md",
            "--json",
        ],
        None,
        &[],
    );
    assert_eq!(code_report, 0);
    assert_eq!(out_report["ok"], true);
    assert_eq!(out_report["data"]["dispatch"]["status"], "ready_for_review");

    let (code_missing, out_missing) = run_agent_cli(
        &env.data_dir,
        &[
            "dispatch-report",
            "--workspace",
            &ws_str,
            "--id",
            "DISP-999",
            "--status",
            "ready_for_review",
            "--json",
        ],
        None,
        &[],
    );
    assert_eq!(code_missing, 6);
    assert_eq!(out_missing["ok"], false);
    assert_eq!(out_missing["error"]["code"], "DISPATCH_NOT_FOUND");

    let (code_bad, out_bad) = run_agent_cli(
        &env.data_dir,
        &["unknown-subcommand", "--workspace", &ws_str, "--json"],
        None,
        &[],
    );
    assert_eq!(code_bad, 2);
    assert_eq!(out_bad["ok"], false);
    assert_eq!(out_bad["error"]["code"], "INVALID_ARGS");

    let (code_unreach, out_unreach) = run_agent_cli(
        &env.data_dir,
        &[
            "status",
            "--endpoint",
            "http://127.0.0.1:1",
            "--no-auto-spawn",
            "--timeout-ms",
            "400",
            "--json",
        ],
        None,
        &[],
    );
    assert_eq!(code_unreach, 3);
    assert_eq!(out_unreach["ok"], false);
    assert_eq!(out_unreach["error"]["code"], "SERVICE_UNAVAILABLE");

    let git_ok = Command::new("git")
        .args(["-C"])
        .arg(&ws)
        .args(["init", "-q"])
        .status()
        .is_ok_and(|s| s.success());
    if git_ok {
        std::fs::write(ws.join("01-核心开发/02-新草案.md"), "# 新草案\n内容。\n")
            .expect("写新增文件");
        let (code_git, out_git) = run_agent_cli(
            &env.data_dir,
            &[
                "dispatch-report",
                "--workspace",
                &ws_str,
                "--id",
                &dispatch_id,
                "--status",
                "in_progress",
                "--from-git-status",
                "--summary",
                "git status 采集测试",
                "--json",
            ],
            None,
            &[],
        );
        assert_eq!(code_git, 0);
        let reported_paths = out_git["data"]["dispatch"]["changed_paths"]
            .as_array()
            .expect("changed_paths array");
        assert!(
            !reported_paths
                .iter()
                .any(|p| p["rel_path"].as_str() == Some(".env.production")),
            "--from-git-status 必须自动剔除敏感凭据文件"
        );
        assert!(
            reported_paths
                .iter()
                .any(|p| p["rel_path"].as_str() == Some("01-核心开发/02-新草案.md")),
            "--from-git-status 应捕获新增的业务文件，实得：{out_git}"
        );
    }

    service.shutdown().await;
}

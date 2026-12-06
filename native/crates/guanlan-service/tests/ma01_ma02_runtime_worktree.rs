//! MA-01 + MA-02 真实多进程端到端集成测试：
//! 1. 8 个并发 `guanlan mcp --workspace <worktree>` 抢锁自启，仅产生唯一无头 `serve` PID；
//! 2. 桌面端接管同一工作区时经 `yield-headless` 平滑礼让拿回 `service.lock`；
//! 3. 已存活的 `guanlan mcp` 会话在服务端换随机端口后下一次调用透明重连不断线。

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

struct TempWorkspaceGuard {
    root: PathBuf,
    prev_data_dir: Option<std::ffi::OsString>,
}

impl TempWorkspaceGuard {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "guanlan-ma-e2e-{}-{}-{tag}",
            std::process::id(),
            nanos
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("创建集成测试临时根目录");
        let prev_data_dir = std::env::var_os("GUANLAN_DATA_DIR");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&data_dir).expect("创建隔离数据目录");
        std::env::set_var("GUANLAN_DATA_DIR", &data_dir);
        Self {
            root,
            prev_data_dir,
        }
    }

    fn data_dir(&self) -> PathBuf {
        self.root.join("data")
    }
}

impl Drop for TempWorkspaceGuard {
    fn drop(&mut self) {
        if let Some(prev) = &self.prev_data_dir {
            std::env::set_var("GUANLAN_DATA_DIR", prev);
        } else {
            std::env::remove_var("GUANLAN_DATA_DIR");
        }
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn spawn_mcp_client(
    exe: &str,
    worktree_dir: &std::path::Path,
    data_dir: &std::path::Path,
) -> std::process::Child {
    Command::new(exe)
        .args(["mcp", "--workspace"])
        .arg(worktree_dir)
        .env("GUANLAN_DATA_DIR", data_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("启动 guanlan mcp 子进程")
}

fn mcp_call_line(
    stdin: &mut std::process::ChildStdin,
    stdout: &mut BufReader<std::process::ChildStdout>,
    id: u64,
    method: &str,
    params: Value,
) -> Value {
    let req = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });
    writeln!(stdin, "{req}").expect("写入 MCP stdin");
    stdin.flush().expect("flush MCP stdin");
    let mut line = String::new();
    let n = stdout.read_line(&mut line).expect("读取 MCP stdout");
    assert!(n > 0, "MCP 子进程提前关闭 stdout（method={method}）");
    serde_json::from_str(&line).unwrap_or_else(|e| panic!("非法 JSON-RPC 响应 ({e}): {line}"))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn e2e_concurrent_auto_spawn_yield_handover_and_transparent_reconnect() {
    let guard = TempWorkspaceGuard::new("full");
    let data_dir = guard.data_dir();
    let main_repo = guard.root.join("repo");
    let git_common = main_repo.join(".git");
    let wt_admin = git_common.join("worktrees").join("wt-orca");
    let wt_dir = guard.root.join("repo.worktrees").join("wt-orca");

    std::fs::create_dir_all(main_repo.join("docs")).unwrap();
    std::fs::create_dir_all(&wt_admin).unwrap();
    std::fs::create_dir_all(wt_dir.join("docs")).unwrap();
    std::fs::write(git_common.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(wt_admin.join("commondir"), "../..\n").unwrap();
    std::fs::write(wt_admin.join("HEAD"), "ref: refs/heads/feat/orca-wt\n").unwrap();
    std::fs::write(
        wt_dir.join(".git"),
        format!(
            "gitdir: {}\n",
            wt_admin.to_string_lossy().replace('\\', "/")
        ),
    )
    .unwrap();

    let spec_content = "# 并发协议\n\n通过 Worktree 归一至同一主仓历史。\n";
    std::fs::write(main_repo.join("docs").join("spec.md"), spec_content).unwrap();
    std::fs::write(wt_dir.join("docs").join("spec.md"), spec_content).unwrap();

    let exe = env!("CARGO_BIN_EXE_guanlan");
    let main_root_str = main_repo.to_string_lossy().into_owned();
    let root_key = guanlan_service::runtime::workspace_root_key(&main_root_str).expect("root_key");

    let mut handles = Vec::new();
    for idx in 0..8 {
        let exe_s = exe.to_owned();
        let wt = wt_dir.clone();
        let dd = data_dir.clone();
        let wt_abs_doc = wt
            .join("docs")
            .join("spec.md")
            .to_string_lossy()
            .into_owned();
        handles.push(std::thread::spawn(move || {
            let mut child = spawn_mcp_client(&exe_s, &wt, &dd);
            let mut stdin = child.stdin.take().expect("stdin");
            let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
            let init_resp = mcp_call_line(
                &mut stdin,
                &mut stdout,
                1,
                "initialize",
                json!({"protocolVersion":"2024-11-05"}),
            );
            assert_eq!(init_resp["result"]["serverInfo"]["name"], "guanlan-mcp");

            let mut read_ok = false;
            for _ in 0..20 {
                let call_resp = mcp_call_line(
                    &mut stdin,
                    &mut stdout,
                    2,
                    "tools/call",
                    json!({
                        "name": "guanlan.read_artifact",
                        "arguments": { "path": wt_abs_doc }
                    }),
                );
                let is_err = call_resp["result"]["isError"].as_bool().unwrap_or(false);
                if !is_err {
                    let payload_text = call_resp["result"]["content"][0]["text"]
                        .as_str()
                        .unwrap_or("");
                    assert!(
                        payload_text.contains("通过 Worktree 归一至同一主仓历史"),
                        "应读到主仓索引内容：{payload_text}"
                    );
                    read_ok = true;
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            assert!(read_ok, "客户端 {idx} 应能从 Worktree 绝对路径读到文档");

            if idx == 0 {
                return Some((child, stdin, stdout));
            }
            drop(stdin);
            let status = child.wait().expect("等待 MCP 退出");
            assert!(status.success(), "MCP 客户端 {idx} 退出异常：{status}");
            None
        }));
    }

    let mut keeper: Option<(
        std::process::Child,
        std::process::ChildStdin,
        BufReader<std::process::ChildStdout>,
    )> = None;
    for h in handles {
        if let Some(k) = h.join().expect("线程 join") {
            keeper = Some(k);
        }
    }
    let (keeper_child, mut keeper_in, mut keeper_out) = keeper.expect("保留一个活跃 MCP 会话");

    let reg = guanlan_service::runtime::registry::read_registry().expect("读 runtime.json");
    assert_eq!(
        reg.instances.len(),
        1,
        "8 个并发客户端只能自启唯一无头服务实例，实际：{:?}",
        reg.instances
    );
    let headless_inst = reg.instances[0].clone();
    assert_eq!(
        headless_inst.mode,
        guanlan_service::runtime::registry::RuntimeMode::HeadlessServe
    );
    assert!(headless_inst
        .workspaces
        .iter()
        .any(|w| w.root_key == root_key));

    let yielded = guanlan_service::runtime::registry::try_yield_headless_for_root(&root_key);
    assert!(yielded, "桌面端接管时应成功礼让无头实例退出");

    let desktop_svc = guanlan_service::start_service_with_projects_file(
        guanlan_service::ServeConfig {
            root: main_root_str.clone(),
            port: 0,
            cors_desktop: true,
            background_index: true,
        },
        Some(data_dir.join("projects.json")),
    )
    .await
    .expect("礼让后桌面端应立即成功接管同一工作区锁");
    assert_ne!(desktop_svc.endpoint, headless_inst.endpoint);

    let wt_abs_doc = wt_dir
        .join("docs")
        .join("spec.md")
        .to_string_lossy()
        .into_owned();
    let (keeper_child, keeper_in, reconnect_resp) = tokio::task::spawn_blocking(move || {
        let resp = mcp_call_line(
            &mut keeper_in,
            &mut keeper_out,
            99,
            "tools/call",
            json!({
                "name": "guanlan.read_artifact",
                "arguments": { "path": wt_abs_doc }
            }),
        );
        (keeper_child, keeper_in, resp)
    })
    .await
    .expect("spawn_blocking reconnect");
    assert!(
        !reconnect_resp["result"]["isError"]
            .as_bool()
            .unwrap_or(false),
        "无头礼让切到桌面端新端口后，同一 MCP 会话应透明重连成功：{reconnect_resp}"
    );
    let text_after = reconnect_resp["result"]["content"][0]["text"]
        .as_str()
        .unwrap_or("");
    assert!(text_after.contains("通过 Worktree 归一至同一主仓历史"));

    drop(keeper_in);
    let mut child_for_wait = keeper_child;
    let st =
        tokio::task::spawn_blocking(move || child_for_wait.wait().expect("等待保留 MCP 会话退出"))
            .await
            .expect("wait join");
    assert!(st.success(), "保留 MCP 会话退出码应为 0：{st}");
    desktop_svc.shutdown().await;
}

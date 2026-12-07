//! MA-10 SSE 拍板解锁防抖判定、多卡点阻塞清零守卫、幂等冷却与 Orca 唤醒桥集成测试。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
use guanlan_service::unblock_engine::{can_schedule_unblock, UnblockCoordinator};
use guanlan_service::{start_service_with_projects_file, ServeConfig};
use serde_json::{json, Value};

static SEQ: AtomicU64 = AtomicU64::new(0);

struct TempDirEnv {
    root: PathBuf,
    data_dir: PathBuf,
    prev_data_dir: Option<std::ffi::OsString>,
    prev_debounce: Option<std::ffi::OsString>,
}

impl TempDirEnv {
    fn new(tag: &str, debounce_ms: &str) -> Self {
        let seq = SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!(
            "guanlan-ma10-{tag}-{}-{seq}-{nanos}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let ws = root.join("ws");
        let data_dir = root.join("data");
        std::fs::create_dir_all(&ws).expect("创建临时工作区");
        std::fs::create_dir_all(&data_dir).expect("创建临时数据目录");
        let prev_data_dir = std::env::var_os("GUANLAN_DATA_DIR");
        let prev_debounce = std::env::var_os("GUANLAN_UNBLOCK_DEBOUNCE_MS");
        std::env::set_var("GUANLAN_DATA_DIR", &data_dir);
        std::env::set_var("GUANLAN_UNBLOCK_DEBOUNCE_MS", debounce_ms);
        Self {
            root,
            data_dir,
            prev_data_dir,
            prev_debounce,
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
        if let Some(prev) = &self.prev_debounce {
            std::env::set_var("GUANLAN_UNBLOCK_DEBOUNCE_MS", prev);
        } else {
            std::env::remove_var("GUANLAN_UNBLOCK_DEBOUNCE_MS");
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

fn spawn_sse_collector(endpoint: &str) -> mpsc::Receiver<(String, Value)> {
    let addr = endpoint
        .strip_prefix("http://")
        .expect("http loopback")
        .to_owned();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let Ok(mut stream) = TcpStream::connect(&addr) else {
            return;
        };
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let req = format!(
            "GET /api/v1/stream HTTP/1.1\r\nHost: {addr}\r\nAccept: text/event-stream\r\nConnection: close\r\n\r\n"
        );
        if stream.write_all(req.as_bytes()).is_err() {
            return;
        }
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return;
            }
            if line == "\r\n" || line == "\n" {
                break;
            }
        }
        let mut evt = String::new();
        let mut data = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let t = line.trim_end_matches(['\r', '\n']);
                    if t.is_empty() {
                        if !evt.is_empty() && !data.is_empty() {
                            if let Ok(v) = serde_json::from_str::<Value>(&data) {
                                let _ = tx.send((evt.clone(), v));
                            }
                        }
                        evt.clear();
                        data.clear();
                    } else if let Some(e) = t.strip_prefix("event:") {
                        evt = e.trim().to_owned();
                    } else if let Some(d) = t.strip_prefix("data:") {
                        if !data.is_empty() {
                            data.push('\n');
                        }
                        data.push_str(d.trim_start());
                    }
                }
            }
        }
    });
    rx
}

fn wait_job_done(endpoint: &str, job_id: &str) {
    for _ in 0..80 {
        let (st, body) = http_json(endpoint, "GET", &format!("/api/v1/jobs/{job_id}"), None);
        if st == 200 {
            let state = body["state"].as_str().unwrap_or("");
            if state == "completed" {
                return;
            }
            if state == "failed" {
                panic!("job {job_id} 失败: {body}");
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("job {job_id} 等待超时");
}

#[test]
fn unblock_guard_and_idempotent_cooldown_contract() {
    assert!(
        !can_schedule_unblock(2, "suspended_hitl"),
        "仍有 2 项未决阻塞时严禁触发解锁"
    );
    assert!(
        !can_schedule_unblock(1, "suspended_hitl"),
        "仍有 1 项未决阻塞时严禁触发解锁"
    );
    assert!(
        !can_schedule_unblock(0, "in_progress"),
        "非挂起状态不应调度解锁唤醒"
    );
    assert!(can_schedule_unblock(0, "suspended_hitl"));

    let coord = UnblockCoordinator::with_timings(50, 10_000);
    assert!(coord.try_acquire_idempotent_slot("DISP-001"));
    assert!(
        !coord.try_acquire_idempotent_slot("DISP-001"),
        "10s 冷却期内同一 dispatch_id 不可重复唤醒"
    );
    assert!(coord.try_acquire_idempotent_slot("DISP-002"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn three_blockers_debounce_emits_dispatch_unblocked_once_and_wake_honest() {
    let env = TempDirEnv::new("three-blockers", "120");
    let ws = env.ws_dir();
    std::fs::create_dir_all(ws.join("01-核心开发")).unwrap();
    std::fs::write(
        ws.join("01-核心开发/01-决策卡点.md"),
        "# 架构拍板\n\n文档日期：2026-12-07\n\n\
[P0 - 待确认] 卡点一：数据库索引选型\n决定：___\n确认人：___\n可选方案：SQLite / DuckDB\n\n\
[P0 - 待确认] 卡点二：越界访问处置\n决定：___\n确认人：___\n可选方案：直接拦截 / 告警放行\n\n\
[P1 - 待确认] 卡点三：短令格式收敛\n决定：___\n确认人：___\n可选方案：3行短令 / JSON\n",
    )
    .unwrap();

    let ws_str = ws.to_string_lossy().into_owned();
    let mut writer = Writer::open(&ws_str).expect("打开索引");
    reconcile(&mut writer, &ReconcileOptions::default()).expect("基线扫描");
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
    .expect("启动服务");

    let (p_st, pending) = http_json(
        &svc.endpoint,
        "GET",
        "/api/v1/workspace/pending-decisions?filter=P0_P1",
        None,
    );
    assert_eq!(p_st, 200);
    let items = pending["items"].as_array().expect("pending items");
    assert_eq!(items.len(), 3, "应识别 3 个 P0/P1 阻塞项: {pending}");
    let stmt_ids: Vec<String> = items
        .iter()
        .map(|i| i["statement_id"].as_str().unwrap().to_owned())
        .collect();

    let (c_st, created) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/dispatches",
        Some(&json!({
            "title": "并发测试任务单",
            "goal_summary": "验证三项阻塞逐一拍板后的防抖唯一唤醒",
            "target_platform": "orca",
            "decision_ids": stmt_ids,
        })),
    );
    assert_eq!(c_st, 201);
    let dispatch_id = created["dispatch"]["dispatch_id"]
        .as_str()
        .unwrap()
        .to_owned();

    let (t1, _) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({ "status": "in_progress" })),
    );
    assert_eq!(t1, 200);
    let (t2, _) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({
            "status": "suspended_hitl",
            "delivery_summary": "遇到 3 处未决决策卡点"
        })),
    );
    assert_eq!(t2, 200);

    let sse_rx = spawn_sse_collector(&svc.endpoint);
    let deadline_hello = std::time::Instant::now() + Duration::from_secs(2);
    while std::time::Instant::now() < deadline_hello {
        if let Ok((ev, _)) = sse_rx.recv_timeout(Duration::from_millis(200)) {
            if ev == "hello" {
                break;
            }
        }
    }

    for _step in 0..2 {
        let (_, cur_pending) = http_json(
            &svc.endpoint,
            "GET",
            "/api/v1/workspace/pending-decisions?filter=P0_P1",
            None,
        );
        let sid = cur_pending["items"][0]["statement_id"]
            .as_str()
            .expect("仍有待拍板项")
            .to_owned();
        let (r_st, r_body) = http_json(
            &svc.endpoint,
            "POST",
            &format!("/api/v1/decisions/{sid}/resolve"),
            Some(&json!({
                "decision": "采用",
                "confirmer": "架构师"
            })),
        );
        assert_eq!(r_st, 202);
        wait_job_done(&svc.endpoint, r_body["job_id"].as_str().unwrap());
    }

    std::thread::sleep(Duration::from_millis(220));
    let mut mid_resolved = 0usize;
    let mut mid_unblocked = 0usize;
    while let Ok((ev, _)) = sse_rx.try_recv() {
        if ev == "decision.resolved" {
            mid_resolved += 1;
        }
        if ev == "dispatch.unblocked" {
            mid_unblocked += 1;
        }
    }
    assert_eq!(mid_resolved, 2, "前两次拍板应广播 2 次 decision.resolved");
    assert_eq!(
        mid_unblocked, 0,
        "仍有第 3 个阻塞卡点未拍板时，绝不可提前唤醒"
    );

    let (_, last_pending) = http_json(
        &svc.endpoint,
        "GET",
        "/api/v1/workspace/pending-decisions?filter=P0_P1",
        None,
    );
    let last_sid = last_pending["items"][0]["statement_id"]
        .as_str()
        .expect("应剩最后 1 项待拍板")
        .to_owned();
    let (r3_st, r3_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/decisions/{last_sid}/resolve"),
        Some(&json!({
            "decision": "3行短令",
            "confirmer": "架构师"
        })),
    );
    assert_eq!(r3_st, 202);
    wait_job_done(&svc.endpoint, r3_body["job_id"].as_str().unwrap());

    let mut unblocked_events: Vec<Value> = Vec::new();
    let wait_until = std::time::Instant::now() + Duration::from_secs(2);
    while std::time::Instant::now() < wait_until {
        if let Ok((ev, payload)) = sse_rx.recv_timeout(Duration::from_millis(180)) {
            if ev == "dispatch.unblocked" {
                unblocked_events.push(payload);
                break;
            }
        }
    }
    std::thread::sleep(Duration::from_millis(160));
    while let Ok((ev, payload)) = sse_rx.try_recv() {
        if ev == "dispatch.unblocked" {
            unblocked_events.push(payload);
        }
    }
    assert_eq!(
        unblocked_events.len(),
        1,
        "全部阻塞项清零且防抖窗后必须且仅发 1 次 dispatch.unblocked"
    );
    assert_eq!(
        unblocked_events[0]["dispatch_id"].as_str(),
        Some(dispatch_id.as_str())
    );
    assert_eq!(
        unblocked_events[0]["target_platform"].as_str(),
        Some("orca")
    );
    assert!(unblocked_events[0]["recovery_prompt"]
        .as_str()
        .is_some_and(|s| s.contains(&dispatch_id)));

    let (w_dry_st, w_dry) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/wake"),
        Some(&json!({ "dry_run": true })),
    );
    assert_eq!(w_dry_st, 200);
    assert_eq!(w_dry["ok"], true);
    assert_eq!(w_dry["dry_run"], true);
    assert_eq!(w_dry["delivered"], false);
    assert_eq!(w_dry["dispatch"]["status"].as_str(), Some("suspended_hitl"));

    svc.shutdown().await;
}

//! MA-12 `guanlan://` 安全深链白名单解析、路径穿越拦截与桌面控制路由转发集成测试。

use std::io::{Read, Write};
use std::net::TcpStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
use guanlan_service::deep_link::{parse_guanlan_deep_link, validate_deep_link_rel_path};
use guanlan_service::runtime::registry::{ensure_runtime_secret, RuntimeMode};
use guanlan_service::{start_service_with_options, ServeConfig, ServeOptions};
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
            "guanlan-ma12-{tag}-{}-{seq}-{nanos}",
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

fn post_with_secret(endpoint: &str, path: &str, secret: &str, body: &Value) -> (u16, Value) {
    let addr = endpoint.strip_prefix("http://").expect("http endpoint");
    let mut stream = TcpStream::connect(addr).expect("连接 HTTP");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let bytes = serde_json::to_vec(body).unwrap();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nX-Guanlan-Runtime-Secret: {secret}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        bytes.len()
    );
    stream.write_all(req.as_bytes()).unwrap();
    stream.write_all(&bytes).unwrap();
    let mut raw = String::new();
    stream.read_to_string(&mut raw).unwrap();
    let (hdr, body_str) = raw.split_once("\r\n\r\n").unwrap_or((&raw, "{}"));
    let status = hdr
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    (
        status,
        serde_json::from_str::<Value>(body_str).unwrap_or_else(|_| json!({})),
    )
}

#[test]
fn deep_link_rejects_traversal_malformed_and_secret_paths() {
    assert!(validate_deep_link_rel_path("../../Windows/System32/drivers/etc/hosts").is_err());
    assert!(parse_guanlan_deep_link(
        "guanlan://open?path=../../Windows/System32/drivers/etc/hosts"
    )
    .is_err());
    assert!(parse_guanlan_deep_link("guanlan://open?path=%2e%2e%2f%2e%2e%2fsecret.txt").is_err());
    assert!(parse_guanlan_deep_link("guanlan://open?path=C:\\Windows\\win.ini").is_err());
    assert!(parse_guanlan_deep_link("guanlan://open?path=.env.production").is_err());
    assert!(parse_guanlan_deep_link("guanlan://delete?dispatch=DISP-001").is_err());
    assert!(parse_guanlan_deep_link("guanlan://open?dispatch=DISP-001&evil=1").is_err());
    assert!(parse_guanlan_deep_link("guanlan://open?root_key=short&dispatch=DISP-001").is_err());
    assert!(parse_guanlan_deep_link("guanlan://open").is_err());

    let ok1 = parse_guanlan_deep_link("guanlan://open?root_key=0123456789ABCDEF&dispatch=DISP-042")
        .expect("合法任务单深链");
    assert_eq!(ok1.action, "open");
    assert_eq!(ok1.root_key.as_deref(), Some("0123456789abcdef"));
    assert_eq!(ok1.dispatch.as_deref(), Some("DISP-042"));

    let ok2 = parse_guanlan_deep_link(
        "guanlan://open?root_key=0123456789abcdef&path=docs%2Fspec.md&line=42&decision=dec_01",
    )
    .expect("合法文档锚点深链");
    assert_eq!(ok2.path.as_deref(), Some("docs/spec.md"));
    assert_eq!(ok2.line, Some(42));
    assert_eq!(ok2.decision.as_deref(), Some("dec_01"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn runtime_deep_link_route_enforces_secret_and_forwards_validated_intent() {
    let env = TempDirEnv::new("route-forward");
    let ws = env.ws_dir();
    std::fs::write(ws.join("README.md"), "# Demo\n").unwrap();
    let ws_str = ws.to_string_lossy().into_owned();
    let mut writer = Writer::open(&ws_str).unwrap();
    reconcile(&mut writer, &ReconcileOptions::default()).unwrap();
    drop(writer);

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let svc = start_service_with_options(
        ServeConfig {
            root: ws_str,
            port: 0,
            cors_desktop: true,
            background_index: false,
        },
        ServeOptions {
            runtime_mode: RuntimeMode::Desktop,
            idle_timeout_secs: None,
            projects_file: Some(env.data_dir.join("projects.json")),
            deep_link_tx: Some(tx),
        },
    )
    .await
    .unwrap();

    let (bad_sec, _) = post_with_secret(
        &svc.endpoint,
        "/api/v1/runtime/deep-link",
        "wrong-secret",
        &json!({ "url": "guanlan://open?dispatch=DISP-042" }),
    );
    assert_eq!(bad_sec, 403);

    let secret = ensure_runtime_secret().unwrap();
    let (evil_st, _) = post_with_secret(
        &svc.endpoint,
        "/api/v1/runtime/deep-link",
        &secret,
        &json!({ "url": "guanlan://open?path=../../Windows/System32/drivers/etc/hosts" }),
    );
    assert_eq!(evil_st, 400);

    let (ok_st, ok_body) = post_with_secret(
        &svc.endpoint,
        "/api/v1/runtime/deep-link",
        &secret,
        &json!({ "url": "guanlan://open?root_key=0123456789abcdef&dispatch=DISP-042" }),
    );
    assert_eq!(ok_st, 200);
    assert_eq!(ok_body["ok"], true);

    let received = rx.recv().await.expect("应从桌面深链通道收到转发意图");
    assert_eq!(received.dispatch.as_deref(), Some("DISP-042"));

    svc.shutdown().await;
}

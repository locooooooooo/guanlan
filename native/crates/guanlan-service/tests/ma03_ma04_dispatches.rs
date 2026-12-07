//! MA-03 + MA-04 + MA-05 服务层、老库降级、双态漂移、SSE 通知与 Skill 护栏集成测试。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use guanlan_core::application::review_board::DEFAULT_ORPHAN_STALL_SECS;
use guanlan_core::domain::{resolve_root_with, root_key_of_resolved, sha256_hex, workspace_id_of};
use guanlan_core::index::{reconcile, ReconcileOptions, Writer};
use guanlan_core::storage::migration::{list_migration_backups, CURRENT_SCHEMA_VERSION};
use guanlan_core::storage::ReadonlyStore;
use guanlan_service::{start_service_with_projects_file, ServeConfig};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

static SEQ: AtomicU64 = AtomicU64::new(0);

const LEGACY_V2_DDL: &str = include_str!("../src/http/longtask_fixture.ddl.sql");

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
            "guanlan-ma03-{tag}-{}-{seq}-{nanos}",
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
        .expect("HTTP 头尾分隔");
    let head_str = String::from_utf8_lossy(&raw[..sep]);
    let status = head_str
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .expect("HTTP 状态码");
    let body_text = String::from_utf8_lossy(&raw[sep + 4..]);
    let parsed: Value = serde_json::from_str(body_text.trim()).unwrap_or(Value::Null);
    (status, parsed)
}

fn seed_v2_db(db_path: &Path, root_path: &str) -> (String, String) {
    let conn = Connection::open(db_path).expect("打开 v2 库");
    conn.execute_batch(LEGACY_V2_DDL).expect("写入 v2 DDL");
    conn.execute_batch("PRAGMA user_version = 2;")
        .expect("写 user_version=2");
    let resolved = resolve_root_with(root_path, "H:\\");
    let root_key = root_key_of_resolved(&resolved);
    let ws_id = workspace_id_of(&root_key);
    conn.execute(
        "INSERT INTO workspaces (workspace_id, root_path, root_key, created_at, last_scan_at, index_generation)
         VALUES (?1, ?2, ?3, '2026-01-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z', 4)",
        params![ws_id, resolved, root_key],
    )
    .expect("插工作区行");
    conn.execute(
        "INSERT INTO initiatives (initiative_id, workspace_id, name, root_dir, current_stage, state, created_at, updated_at)
         VALUES ('init_v2', ?1, '老专项', '01-老专项', '执行', 'executing', '2026-06-01T00:00:00.000Z', '2026-06-01T00:00:00.000Z')",
        params![ws_id],
    )
    .expect("插专项");
    conn.execute(
        "INSERT INTO checkpoints (checkpoint_id, node_id, workspace_id, initiative_id, stage, status, input_context_hash, note, created_at)
         VALUES ('ckpt_v2_1', NULL, ?1, 'init_v2', '执行', 'SUCCESS', 'sha256:old', '老库快照', '2026-06-01T00:00:00.000Z')",
        params![ws_id],
    )
    .expect("插 v2 检查点");
    conn.execute(
        "INSERT INTO events (event_id, workspace_id, kind, subject_kind, subject_id, observed_at, headline, detail)
         VALUES ('ev_v2_1', ?1, 'checkpoint_committed', 'checkpoint', 'ckpt_v2_1', '2026-06-01T00:00:00.000Z', '历史事件', 'v2')",
        params![ws_id],
    )
    .expect("插历史事件");
    (ws_id, resolved)
}

#[test]
fn ma03_legacy_v2_readonly_degrades_gracefully_without_sql_error() {
    let env = TempDirEnv::new("v2-degrade");
    let ws = env.ws_dir();
    let db_path = env.data_dir.join("index.db");
    seed_v2_db(&db_path, ws.to_str().unwrap());

    let store =
        ReadonlyStore::open_at(&env.data_dir, ws.to_str().unwrap()).expect("v2 只读打开应成功");
    let dispatches = guanlan_core::query::list_dispatches(&store, None, None, None, None, None)
        .expect("降级返回");
    assert!(dispatches.ok);
    assert!(dispatches.schema_degraded);
    assert!(dispatches.items.is_empty());

    let resume = guanlan_core::query::workspace_resume_context(&store, None, None)
        .expect("v2 老库查询 resume-context 应成功");
    assert!(resume.schema_degraded);
    assert_eq!(
        resume
            .latest_checkpoint
            .as_ref()
            .map(|c| c.checkpoint_id.as_str()),
        Some("ckpt_v2_1")
    );

    let ckpts = guanlan_core::query::checkpoints(&store, "init_v2", None, None, None)
        .expect("v2 老库查 checkpoints 不得因缺少新增来源列报错");
    assert_eq!(ckpts.items.len(), 1);
    assert_eq!(ckpts.items[0].checkpoint_id, "ckpt_v2_1");
    assert!(ckpts.items[0].dispatch_id.is_none());

    let verify_conn = Connection::open(&db_path).unwrap();
    let ver: i64 = verify_conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(ver, 2, "只读模式绝不允许悄悄迁移老库版本号");
}

#[test]
fn ma03_v2_to_v3_upgrade_backs_up_and_preserves_checkpoints() {
    let env = TempDirEnv::new("v2-to-v3");
    let ws = env.ws_dir();
    let db_path = env.data_dir.join("index.db");
    seed_v2_db(&db_path, ws.to_str().unwrap());

    let writer = Writer::open_at(&env.data_dir, ws.to_str().unwrap()).expect("v2→v3 迁移");
    let ver: i64 = writer
        .conn()
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .unwrap();
    assert_eq!(ver, CURRENT_SCHEMA_VERSION);
    assert_eq!(ver, 3);

    let has_dispatches: i64 = writer
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'dispatches'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has_dispatches, 1);

    let has_dispatch_col: i64 = writer
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('checkpoints') WHERE name = 'dispatch_id'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(has_dispatch_col, 1);

    let ckpt_cnt: i64 = writer
        .conn()
        .query_row("SELECT COUNT(*) FROM checkpoints", [], |r| r.get(0))
        .unwrap();
    assert_eq!(ckpt_cnt, 1, "既有 checkpoint 记录必须完整保留");

    let backups = list_migration_backups(&env.data_dir).unwrap();
    assert!(!backups.is_empty(), "升级前必须生成一致性备份");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ma03_ma05_dispatch_lifecycle_drift_stall_sse_and_install_skill() {
    let env = TempDirEnv::new("lifecycle");
    let ws = env.ws_dir();
    std::fs::create_dir_all(ws.join("01-核心开发")).unwrap();
    std::fs::write(
        ws.join("AGENTS.md"),
        "# 项目长期记忆\n\n## 架构与工程决策\n- 现行规则：所有本地端口必须动态分配\n- ~~已废止规则：禁止使用固定 39120 端口~~\n",
    )
    .unwrap();
    std::fs::write(
        ws.join("01-核心开发/01-设计方案.md"),
        "# 设计方案\n\n文档日期：2026-12-01\n\n### Q1：存储方案\n- 状态：待确认\n- **选项 A**：SQLite\n- **选项 B**：JSON\n",
    )
    .unwrap();

    {
        let mut writer = Writer::open(ws.to_str().unwrap()).unwrap();
        reconcile(&mut writer, &ReconcileOptions::default()).unwrap();
    }

    std::fs::write(
        ws.join("01-核心开发/01-设计方案.md"),
        "# 设计方案\n\n文档日期：2026-12-02\n\n第二版更新。\n\n### Q1：存储方案\n- 状态：待确认\n- **选项 A**：SQLite\n- **选项 B**：JSON\n",
    )
    .unwrap();
    {
        let mut writer = Writer::open(ws.to_str().unwrap()).unwrap();
        reconcile(&mut writer, &ReconcileOptions::default()).unwrap();
    }

    let svc = start_service_with_projects_file(
        ServeConfig {
            root: ws.to_string_lossy().into_owned(),
            port: 0,
            cors_desktop: false,
            background_index: true,
        },
        Some(env.data_dir.join("projects.json")),
    )
    .await
    .expect("启动服务");

    let addr = svc.endpoint.strip_prefix("http://").unwrap().to_owned();
    let mut sse_stream = TcpStream::connect(&addr).expect("连接 SSE");
    sse_stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    sse_stream
        .write_all(
            format!(
                "GET /api/v1/stream HTTP/1.1\r\nHost: {addr}\r\nAccept: text/event-stream\r\n\r\n"
            )
            .as_bytes(),
        )
        .unwrap();
    let mut sse_reader = BufReader::new(sse_stream);
    let mut saw_hello = false;
    for _ in 0..20 {
        let mut line = String::new();
        if sse_reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        if line.contains("event: hello") {
            saw_hello = true;
            break;
        }
    }
    assert!(saw_hello, "SSE 建连应先收到 hello");

    let (cst, cbody) = http_json(&svc.endpoint, "GET", "/api/v1/workspace/constitution", None);
    assert_eq!(cst, 200);
    let rules = cbody["rules"].as_array().unwrap();
    assert_eq!(rules.len(), 1);
    assert!(rules[0].as_str().unwrap().contains("动态分配"));
    assert!(!cbody["markdown"].as_str().unwrap().contains("已废止规则"));

    let (pst, pbody) = http_json(
        &svc.endpoint,
        "GET",
        "/api/v1/workspace/pending-decisions?priority_filter=ALL",
        None,
    );
    assert_eq!(pst, 200, "pending-decisions 失败：{pbody}");
    assert!(pbody["total"].as_u64().unwrap() >= 1);

    let (f_status, f_body) = http_json(
        &svc.endpoint,
        "GET",
        "/api/v1/files?q=01-%E6%A0%B8%E5%BF%83%E5%BC%80%E5%8F%91",
        None,
    );
    assert_eq!(f_status, 200);
    let spec_row = f_body["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| {
            i["relative_path"]
                .as_str()
                .is_some_and(|p| p.ends_with("01-设计方案.md"))
        })
        .unwrap();
    let spec_file_id = spec_row["file_id"].as_str().unwrap().to_owned();
    let rev_v1 = format!("{spec_file_id}_r1");

    let (d_st, d_body) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/dispatches",
        Some(&json!({
            "title": "实现任务单流转",
            "goal_summary": "打通多 Worktree 对账",
            "initiative_id": "init_01-核心开发",
            "target_platform": "orca",
            "file_paths": ["01-核心开发/01-设计方案.md"],
            "directory_rules": ["01-核心开发/"]
        })),
    );
    assert_eq!(d_st, 201, "创建任务单应 201：{d_body}");
    let dispatch_id = d_body["dispatch"]["dispatch_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(dispatch_id, "DISP-001");

    let (t_st, t_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({
            "status": "in_progress",
            "worktree_path": ws.join("wt-claude").to_string_lossy(),
            "branch": "feat/claude",
            "agent_name": "claude-code"
        })),
    );
    assert_eq!(t_st, 200, "认领任务单应 200：{t_body}");
    assert_eq!(t_body["dispatch"]["status"], "in_progress");

    let (r_st, r_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/report"),
        Some(&json!({
            "status": "suspended_hitl",
            "changed_paths": [
                { "path": "docs/wt-only-spec.md", "change_kind": "added" }
            ],
            "input_context_hashes": {
                "01-核心开发/01-设计方案.md": rev_v1
            },
            "blocker_note": "Worktree 与主库方案冲突",
            "ai_recommendation": {
                "recommended_option": "方案 A",
                "candidates": ["方案 A", "方案 B"]
            }
        })),
    );
    assert_eq!(r_st, 200, "上报结果应 200：{r_body}");
    assert_eq!(r_body["dispatch"]["status"], "suspended_hitl");
    assert_eq!(
        r_body["dispatch"]["changed_paths"][0]["in_main_worktree"], false,
        "主库未索引到的 Worktree 文件必须诚实标记 in_main_worktree=false"
    );
    assert_eq!(
        r_body["dispatch"]["context_drift"][0]["drift_type"], "stale_read",
        "传入早于基线 v2 的 v1 版本必须识别为 stale_read"
    );

    let mut saw_dispatch_sse = false;
    for _ in 0..40 {
        let mut line = String::new();
        if sse_reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        if line.contains("event: dispatch.updated") {
            saw_dispatch_sse = true;
            break;
        }
    }
    assert!(saw_dispatch_sse, "SSE 应实时收到 dispatch.updated 事件");

    std::fs::write(
        ws.join("01-核心开发/01-设计方案.md"),
        "# 设计方案\n\n文档日期：2026-12-03\n\n第三版并发演进。\n\n### Q1：存储方案\n- 状态：待确认\n",
    )
    .unwrap();
    let (_j_st, j_body) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/index-jobs",
        Some(&json!({ "kind": "verify_all" })),
    );
    let jid = j_body["job_id"].as_str().unwrap().to_owned();
    for _ in 0..40 {
        let (_, jb) = http_json(&svc.endpoint, "GET", &format!("/api/v1/jobs/{jid}"), None);
        if jb["state"] == "completed" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    let rev_v2 = format!("{spec_file_id}_r2");
    let (r2_st, r2_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/report"),
        Some(&json!({
            "status": "ready_for_review",
            "changed_paths": [{ "path": "docs/wt-only-spec.md", "change_kind": "added" }],
            "input_context_hashes": { "01-核心开发/01-设计方案.md": rev_v2 },
            "delivery_summary": "完成交卷"
        })),
    );
    assert_eq!(r2_st, 200);
    assert_eq!(
        r2_body["dispatch"]["context_drift"][0]["drift_type"], "concurrent_update",
        "基线未过期但主库已演进到 v3 时应报 concurrent_update"
    );

    let (acc_st, acc_body) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({ "status": "accepted" })),
    );
    assert_eq!(acc_st, 200);
    assert_eq!(acc_body["dispatch"]["status"], "accepted");

    let (bad_tr_st, _) = http_json(
        &svc.endpoint,
        "POST",
        &format!("/api/v1/dispatches/{dispatch_id}/transition"),
        Some(&json!({ "status": "in_progress" })),
    );
    assert_eq!(bad_tr_st, 409, "终态 accepted 不允许回退 in_progress");

    let (d2_st, _) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/dispatches",
        Some(&json!({ "title": "失联检测任务单", "goal_summary": "验证>1800s失联派生" })),
    );
    assert_eq!(d2_st, 201);
    let (d2_tr_st, d2_tr) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/dispatches/DISP-002/transition",
        Some(&json!({ "status": "in_progress" })),
    );
    assert_eq!(d2_tr_st, 200);
    let base_hb = d2_tr["dispatch"]["last_heartbeat_at_ms"].as_i64().unwrap();

    let ro = ReadonlyStore::open_for_root(ws.to_str().unwrap()).unwrap();
    let fresh = guanlan_core::query::list_dispatches(
        &ro,
        None,
        None,
        None,
        Some(base_hb + 60_000),
        Some(DEFAULT_ORPHAN_STALL_SECS),
    )
    .unwrap();
    assert_eq!(fresh.counts.stalled, 0);

    let stalled = guanlan_core::query::list_dispatches(
        &ro,
        None,
        None,
        None,
        Some(base_hb + (DEFAULT_ORPHAN_STALL_SECS + 15) * 1000),
        Some(DEFAULT_ORPHAN_STALL_SECS),
    )
    .unwrap();
    assert_eq!(stalled.counts.accepted, 1);
    assert_eq!(stalled.counts.stalled, 1);
    let d2 = stalled
        .items
        .iter()
        .find(|i| i.dispatch_id == "DISP-002")
        .unwrap();
    assert!(d2.is_stalled);
    assert_eq!(
        d2.stalled_duration_secs,
        Some(DEFAULT_ORPHAN_STALL_SECS + 15)
    );

    let (sk_dry_st, sk_dry) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/install-skill",
        Some(&json!({ "target": "claude", "dry_run": true })),
    );
    assert_eq!(sk_dry_st, 200);
    assert_eq!(sk_dry["written"], false);
    assert!(!ws.join(".claude/skills/guanlan/SKILL.md").exists());

    let (sk_no_conf_st, _) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/install-skill",
        Some(&json!({ "target": "claude" })),
    );
    assert_eq!(sk_no_conf_st, 400, "缺少 confirm=true 必须拒绝写入");

    let (sk_ok_st, sk_ok) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/install-skill",
        Some(&json!({ "target": "claude", "confirm": true })),
    );
    assert_eq!(sk_ok_st, 200);
    assert_eq!(sk_ok["written"], true);
    let installed_bytes = std::fs::read(ws.join(".claude/skills/guanlan/SKILL.md")).unwrap();
    let installed_sha = sha256_hex(&installed_bytes);
    assert_eq!(installed_sha, sk_ok["template_sha256"].as_str().unwrap());

    let (sk_cas_st, _) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/install-skill",
        Some(&json!({
            "target": "claude",
            "confirm": true,
            "expected_sha256": "0000"
        })),
    );
    assert_eq!(sk_cas_st, 409, "CAS 哈希不匹配必须 409 拒绝覆盖");

    let (sk_idem_st, sk_idem) = http_json(
        &svc.endpoint,
        "POST",
        "/api/v1/mcp/install-skill",
        Some(&json!({ "target": "claude", "confirm": true })),
    );
    assert_eq!(sk_idem_st, 200);
    assert_eq!(sk_idem["already_up_to_date"], true);
    assert_eq!(sk_idem["written"], false);

    svc.shutdown().await;
}

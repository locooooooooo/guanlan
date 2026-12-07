//! 内置二进制级生命周期 Hook 引擎（MA-11）：
//! 支持 `session-start`、`notification-idle` 与 `stop` 三类生命周期事件，
//! 严格实行 `<= 1200ms` 硬超时熔断与 Fail-Open 安全策略（服务不可达/超时/异常一律输出 `{}` 并返回退出码 `0`）。

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use super::{connect_backend, GlobalOptions, ResolvedBackend};
use crate::mcp::{validate_identifier_segment, McpBackend, McpHttpRequest};

const HOOK_HARD_TIMEOUT_MS: u64 = 1_200;
const HOOK_BRIEF_MAX_CHARS: usize = 1_800;
const MAX_STDIN_BYTES: usize = 64 * 1024;

/// 返回 Hook 引擎 Fail-Open 安全兜底退出码（契约要求恒为 0，绝不阻断宿主终端）。
pub fn fail_open_exit_code() -> i32 {
    0
}

pub(super) fn run_hook(opts: &GlobalOptions, stdin_bytes: Option<&[u8]>) -> (i32, Value) {
    let opts_cloned = GlobalOptions {
        workspace: opts.workspace.clone(),
        endpoint: opts.endpoint.clone(),
        exact_root: opts.exact_root,
        allow_auto_spawn: opts.allow_auto_spawn,
        timeout_ms: opts.timeout_ms.clamp(100, HOOK_HARD_TIMEOUT_MS),
        subcommand: opts.subcommand.clone(),
        sub_args: opts.sub_args.clone(),
    };
    let stdin_owned = stdin_bytes.map(|b| b[..b.len().min(MAX_STDIN_BYTES)].to_vec());
    let hard_wait = Duration::from_millis(opts_cloned.timeout_ms.min(HOOK_HARD_TIMEOUT_MS));

    let (tx, rx) = mpsc::channel::<Value>();
    let spawn_res = std::thread::Builder::new()
        .name("guanlan-agent-hook".to_owned())
        .spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                execute_hook_inner(&opts_cloned, stdin_owned.as_deref())
            }))
            .unwrap_or_else(|_| json!({}));
            let _ = tx.send(outcome);
        });

    if spawn_res.is_err() {
        return (fail_open_exit_code(), json!({}));
    }

    match rx.recv_timeout(hard_wait) {
        Ok(payload) => (fail_open_exit_code(), payload),
        Err(_) => (fail_open_exit_code(), json!({})),
    }
}

fn execute_hook_inner(opts: &GlobalOptions, stdin_bytes: Option<&[u8]>) -> Value {
    let Some(raw_event) = opts.sub_args.first().map(String::as_str) else {
        return json!({});
    };
    let event = match raw_event.trim().to_ascii_lowercase().as_str() {
        "session-start" | "sessionstart" => "session-start",
        "notification-idle" | "notification" => "notification-idle",
        "stop" => "stop",
        _ => return json!({}),
    };

    let stdin_json = parse_stdin_json(stdin_bytes);
    let stdin_cwd = extract_str(&stdin_json, &["cwd", "workspace", "worktree_path"]);
    let stdin_branch = extract_str(&stdin_json, &["branch", "git_branch"]);
    let stdin_dispatch_id = extract_str(&stdin_json, &["dispatch_id"]);

    let effective = GlobalOptions {
        workspace: opts
            .workspace
            .clone()
            .or_else(|| stdin_cwd.clone())
            .or_else(|| Some("auto".to_owned())),
        endpoint: opts.endpoint.clone(),
        exact_root: opts.exact_root,
        allow_auto_spawn: opts.allow_auto_spawn,
        timeout_ms: opts.timeout_ms,
        subcommand: opts.subcommand.clone(),
        sub_args: opts.sub_args.clone(),
    };

    let Ok(backend) = connect_backend(&effective) else {
        return json!({});
    };

    match event {
        "session-start" => handle_session_start(
            &backend,
            stdin_branch.as_deref(),
            stdin_cwd.as_deref(),
            stdin_dispatch_id.as_deref(),
        )
        .unwrap_or_else(|| json!({})),
        "notification-idle" => handle_notification_idle(
            &backend,
            stdin_branch.as_deref(),
            stdin_cwd.as_deref(),
            stdin_dispatch_id.as_deref(),
        )
        .unwrap_or_else(|| json!({ "continue": true })),
        "stop" => handle_stop(
            &backend,
            stdin_branch.as_deref(),
            stdin_cwd.as_deref(),
            stdin_dispatch_id.as_deref(),
        )
        .unwrap_or_else(|| json!({ "continue": true })),
        _ => json!({}),
    }
}

fn handle_session_start(
    backend: &ResolvedBackend,
    stdin_branch: Option<&str>,
    stdin_cwd: Option<&str>,
    stdin_dispatch_id: Option<&str>,
) -> Option<Value> {
    let dispatches_resp = backend
        .call(McpHttpRequest {
            method: "GET",
            path: "/api/v1/dispatches?limit=20".to_owned(),
            body: None,
        })
        .ok()?;
    let pending_resp = backend
        .call(McpHttpRequest {
            method: "GET",
            path: "/api/v1/workspace/pending-decisions?filter=P0_P1".to_owned(),
            body: None,
        })
        .ok()?;
    let constitution_resp = backend
        .call(McpHttpRequest {
            method: "GET",
            path: "/api/v1/workspace/constitution".to_owned(),
            body: None,
        })
        .ok()?;

    let items = dispatches_resp
        .body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let matched = pick_matching_dispatch(
        &items,
        backend,
        stdin_branch,
        stdin_cwd,
        stdin_dispatch_id,
        &["in_progress", "suspended_hitl", "issued"],
    );

    let p0 = pending_resp
        .body
        .get("p0_count")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    let p1 = pending_resp
        .body
        .get("p1_count")
        .and_then(Value::as_u64)
        .unwrap_or(0);

    let rules: Vec<String> = constitution_resp
        .body
        .get("rules")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .take(3)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();

    let mut lines = vec!["<guanlan_session_brief>".to_owned()];
    if let Some(d) = matched {
        let did = d.get("dispatch_id").and_then(Value::as_str).unwrap_or("");
        let title = d.get("title").and_then(Value::as_str).unwrap_or("");
        let status = d.get("status").and_then(Value::as_str).unwrap_or("");
        lines.push(format!("活跃任务单: {did} [{status}] {title}"));
    } else {
        lines.push("活跃任务单: 暂无匹配当前分支的活跃 DISP 任务单".to_owned());
    }
    lines.push(format!("待拍板阻塞: P0={p0} / P1={p1}"));
    if !rules.is_empty() {
        lines.push("现行主库铁律（最近 3 条）:".to_owned());
        for r in rules {
            lines.push(format!("- {r}"));
        }
    }
    lines.push("</guanlan_session_brief>".to_owned());

    let mut brief = lines.join("\n");
    if brief.chars().count() > HOOK_BRIEF_MAX_CHARS {
        let keep: String = brief.chars().take(HOOK_BRIEF_MAX_CHARS - 28).collect();
        brief = format!("{keep}\n</guanlan_session_brief>");
    }

    Some(json!({
        "continue": true,
        "hookSpecificOutput": {
            "hookEventName": "SessionStart",
            "additionalContext": brief,
        }
    }))
}

fn handle_notification_idle(
    backend: &ResolvedBackend,
    stdin_branch: Option<&str>,
    stdin_cwd: Option<&str>,
    stdin_dispatch_id: Option<&str>,
) -> Option<Value> {
    let dispatches_resp = backend
        .call(McpHttpRequest {
            method: "GET",
            path: "/api/v1/dispatches?status=in_progress&limit=20".to_owned(),
            body: None,
        })
        .ok()?;
    let items = dispatches_resp
        .body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Some(d) = pick_matching_dispatch(
        &items,
        backend,
        stdin_branch,
        stdin_cwd,
        stdin_dispatch_id,
        &["in_progress"],
    ) {
        if let Some(raw_id) = d.get("dispatch_id").and_then(Value::as_str) {
            if let Ok(clean_id) = validate_identifier_segment("dispatch_id", raw_id) {
                let _ = backend.call(McpHttpRequest {
                    method: "POST",
                    path: format!("/api/v1/dispatches/{clean_id}/transition"),
                    body: Some(json!({ "status": "in_progress" })),
                });
            }
        }
    }
    Some(json!({ "continue": true }))
}

fn handle_stop(
    backend: &ResolvedBackend,
    stdin_branch: Option<&str>,
    stdin_cwd: Option<&str>,
    stdin_dispatch_id: Option<&str>,
) -> Option<Value> {
    let dispatches_resp = backend
        .call(McpHttpRequest {
            method: "GET",
            path: "/api/v1/dispatches?status=in_progress&limit=20".to_owned(),
            body: None,
        })
        .ok()?;
    let items = dispatches_resp
        .body
        .get("items")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let Some(matched) = pick_matching_dispatch(
        &items,
        backend,
        stdin_branch,
        stdin_cwd,
        stdin_dispatch_id,
        &["in_progress"],
    ) else {
        return Some(json!({ "continue": true }));
    };

    let did = matched
        .get("dispatch_id")
        .and_then(Value::as_str)
        .unwrap_or("");
    let work_dir = stdin_cwd
        .map(PathBuf::from)
        .filter(|p| p.is_dir())
        .or_else(|| {
            matched
                .get("worktree_path")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .filter(|p| p.is_dir())
        })
        .unwrap_or_else(|| backend.work_dir_for_git());

    if worktree_has_uncommitted_changes(&work_dir) {
        return Some(json!({
            "continue": true,
            "systemMessage": format!(
                "观澜提醒：当前工作区绑定进行中任务单 {did} 且仍有未汇报改动，建议退出前调用 `report_dispatch_result(dispatch_id=\"{did}\", status=\"ready_for_review\")` 上报验看摘要。"
            ),
        }));
    }

    Some(json!({ "continue": true }))
}

fn pick_matching_dispatch(
    items: &[Value],
    backend: &ResolvedBackend,
    stdin_branch: Option<&str>,
    stdin_cwd: Option<&str>,
    stdin_dispatch_id: Option<&str>,
    allowed_statuses: &[&str],
) -> Option<Value> {
    let filtered: Vec<&Value> = items
        .iter()
        .filter(|item| {
            let st = item.get("status").and_then(Value::as_str).unwrap_or("");
            allowed_statuses.contains(&st)
        })
        .collect();
    if filtered.is_empty() {
        return None;
    }

    if let Some(target_id) = stdin_dispatch_id {
        if let Some(found) = filtered
            .iter()
            .find(|i| i.get("dispatch_id").and_then(Value::as_str) == Some(target_id))
        {
            return Some((*found).clone());
        }
    }

    let env_branch = backend
        .workspace_target()
        .and_then(|t| t.worktree_meta.as_ref())
        .and_then(|m| m.branch.as_deref())
        .or(stdin_branch);
    if let Some(br) = env_branch {
        if let Some(found) = filtered
            .iter()
            .find(|i| i.get("branch").and_then(Value::as_str) == Some(br))
        {
            return Some((*found).clone());
        }
    }

    let cwd_norm = stdin_cwd
        .map(|p| p.replace('\\', "/").to_ascii_lowercase())
        .unwrap_or_else(|| {
            backend
                .work_dir_for_git()
                .to_string_lossy()
                .replace('\\', "/")
                .to_ascii_lowercase()
        });
    if let Some(found) = filtered.iter().find(|i| {
        i.get("worktree_path")
            .and_then(Value::as_str)
            .map(|p| p.replace('\\', "/").to_ascii_lowercase() == cwd_norm)
            .unwrap_or(false)
    }) {
        return Some((*found).clone());
    }

    if filtered.len() == 1 {
        return Some(filtered[0].clone());
    }
    None
}

fn worktree_has_uncommitted_changes(work_dir: &Path) -> bool {
    let mut cmd = Command::new("git");
    cmd.args(["status", "--porcelain"])
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + Duration::from_millis(400);
    loop {
        match child.try_wait() {
            Ok(Some(st)) => {
                if !st.success() {
                    return false;
                }
                let mut buf = Vec::new();
                if let Some(out) = child.stdout.take() {
                    use std::io::Read;
                    let _ = out.take(16 * 1024).read_to_end(&mut buf);
                }
                return !String::from_utf8_lossy(&buf).trim().is_empty();
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return false,
        }
    }
}

fn parse_stdin_json(bytes: Option<&[u8]>) -> Value {
    let Some(raw) = bytes else {
        return Value::Null;
    };
    let text = String::from_utf8_lossy(raw);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Value::Null;
    }
    serde_json::from_str::<Value>(trimmed).unwrap_or(Value::Null)
}

fn extract_str(val: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(s) = val
            .get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return Some(s.to_owned());
        }
    }
    None
}

//! 跨平台协同任务单、工作区级恢复上下文、未决卡点清单与主库现行铁律只读查询。

use std::collections::{HashMap, HashSet};

use rusqlite::{params, OptionalExtension};

use crate::application::review_board::DEFAULT_ORPHAN_STALL_SECS;
use crate::dto::{
    DispatchCounts, DispatchDecisionStatus, DispatchDetailResponse, DispatchGateStatus,
    DispatchSummary, DispatchesListResponse, PendingDecisionItem, PendingDecisionsResponse,
    ResumeDecision, WorkspaceConstitutionResponse, WorkspaceResumeCheckpoint,
    WorkspaceResumeContextResponse, WorkspaceResumeFile,
};
use crate::error::GuanlanError;
use crate::query::longtasks::statement_priority;
use crate::storage::{internal_sql, ReadonlyStore};

/// 当前 UNIX 毫秒时间戳
pub fn now_epoch_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 校验任务单状态流转是否合法（允许同态元数据/心跳更新；已验收与已取消为终态）
pub fn validate_dispatch_transition(current: &str, next: &str) -> Result<(), GuanlanError> {
    let valid_status = matches!(
        next,
        "issued" | "in_progress" | "suspended_hitl" | "ready_for_review" | "accepted" | "cancelled"
    );
    if !valid_status {
        return Err(GuanlanError::BadRequest(format!(
            "未知任务单状态「{next}」（允许 issued | in_progress | suspended_hitl | ready_for_review | accepted | cancelled）"
        )));
    }
    if current == next {
        return Ok(());
    }
    let allowed = match current {
        "issued" => matches!(
            next,
            "in_progress" | "suspended_hitl" | "ready_for_review" | "cancelled"
        ),
        "in_progress" => matches!(next, "suspended_hitl" | "ready_for_review" | "cancelled"),
        "suspended_hitl" => matches!(next, "in_progress" | "ready_for_review" | "cancelled"),
        "ready_for_review" => matches!(next, "accepted" | "in_progress" | "cancelled"),
        "accepted" | "cancelled" => false,
        _ => false,
    };
    if !allowed {
        return Err(GuanlanError::Conflict(format!(
            "任务单不允许从「{current}」流转到「{next}」"
        )));
    }
    Ok(())
}

/// 剥离 `~~...~~` 删除线废止条目并提取现行有效长期记忆铁律与干净 Markdown 正文
pub fn extract_constitution_rules(raw_markdown: &str) -> (Vec<String>, String) {
    let mut rules: Vec<String> = Vec::new();
    let mut clean_lines: Vec<String> = Vec::new();

    for line in raw_markdown.lines() {
        let trimmed = line.trim();
        let after_bullet = strip_list_marker(trimmed);
        if is_fully_struck_through(trimmed) || is_fully_struck_through(after_bullet) {
            continue;
        }
        let cleaned_line = strip_inline_strikethrough(line);
        let cleaned_trimmed = cleaned_line.trim();
        if cleaned_trimmed.is_empty() && !trimmed.is_empty() {
            continue;
        }
        clean_lines.push(cleaned_line.clone());

        let cleaned_bullet = strip_list_marker(cleaned_trimmed).trim();
        let is_bullet = cleaned_trimmed.starts_with("- ")
            || cleaned_trimmed.starts_with("* ")
            || starts_with_ordered_list(cleaned_trimmed);
        if is_bullet && !cleaned_bullet.is_empty() {
            let without_comment = strip_html_comments(cleaned_bullet).trim().to_owned();
            if !without_comment.is_empty() {
                rules.push(without_comment);
            }
        }
    }

    let markdown = clean_lines.join("\n").trim().to_owned();
    (rules, markdown)
}

fn strip_list_marker(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix("- ").or_else(|| s.strip_prefix("* ")) {
        return rest.trim_start();
    }
    if let Some((prefix, rest)) = s.split_once(". ") {
        if !prefix.is_empty() && prefix.chars().all(|c| c.is_ascii_digit()) {
            return rest.trim_start();
        }
    }
    s
}

fn starts_with_ordered_list(s: &str) -> bool {
    if let Some((prefix, _)) = s.split_once(". ") {
        return !prefix.is_empty() && prefix.chars().all(|c| c.is_ascii_digit());
    }
    false
}

fn is_fully_struck_through(s: &str) -> bool {
    let t = s.trim();
    if let Some(inner) = t.strip_prefix("~~") {
        if inner.contains("~~") {
            let rest_after_close = inner
                .split_once("~~")
                .map(|(_, tail)| tail.trim())
                .unwrap_or("");
            if rest_after_close.is_empty() || rest_after_close.starts_with("<!--") {
                return true;
            }
        }
    }
    false
}

fn strip_inline_strikethrough(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find("~~") {
        out.push_str(&rest[..start]);
        let after_start = &rest[start + 2..];
        if let Some(end) = after_start.find("~~") {
            rest = &after_start[end + 2..];
        } else {
            out.push_str(&rest[start..]);
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn strip_html_comments(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find("<!--") {
        out.push_str(&rest[..start]);
        if let Some(end) = rest[start + 4..].find("-->") {
            rest = &rest[start + 4 + end + 3..];
        } else {
            rest = "";
            break;
        }
    }
    out.push_str(rest);
    out
}

fn parse_dispatch_row(
    row: &rusqlite::Row<'_>,
    now_ms: i64,
    stall_threshold_secs: i64,
) -> rusqlite::Result<DispatchSummary> {
    let status: String = row.get("status")?;
    let updated_at_ms: i64 = row.get("updated_at_ms")?;
    let last_heartbeat_at_ms: Option<i64> = row.get("last_heartbeat_at_ms")?;
    let reference_ms = last_heartbeat_at_ms.unwrap_or(updated_at_ms);
    let threshold_ms = stall_threshold_secs.max(1) * 1000;
    let (is_stalled, stalled_duration_secs) = if status == "in_progress" {
        let elapsed_ms = now_ms.saturating_sub(reference_ms);
        if elapsed_ms > threshold_ms {
            (true, Some(elapsed_ms / 1000))
        } else {
            (false, None)
        }
    } else {
        (false, None)
    };

    let decision_ids_raw: String = row.get("decision_ids_json")?;
    let baseline_raw: String = row.get("baseline_revisions_json")?;
    let dir_rules_raw: String = row.get("directory_rules_json")?;
    let changed_raw: String = row.get("changed_paths_json")?;
    let drift_raw: String = row.get("context_drift_json")?;
    let ai_rec_raw: Option<String> = row.get("ai_recommendation_json")?;

    Ok(DispatchSummary {
        dispatch_id: row.get("dispatch_id")?,
        seq_num: row.get("seq_num")?,
        initiative_id: row.get("initiative_id")?,
        title: row.get("title")?,
        goal_summary: row.get("goal_summary")?,
        status,
        target_platform: row.get("target_platform")?,
        agent_name: row.get("agent_name")?,
        worktree_path: row.get("worktree_path")?,
        branch: row.get("branch")?,
        session_id: row.get("session_id")?,
        decision_ids: serde_json::from_str(&decision_ids_raw).unwrap_or_default(),
        baseline_revisions: serde_json::from_str(&baseline_raw).unwrap_or_default(),
        directory_rules: serde_json::from_str(&dir_rules_raw).unwrap_or_default(),
        changed_paths: serde_json::from_str(&changed_raw).unwrap_or_default(),
        context_drift: serde_json::from_str(&drift_raw).unwrap_or_default(),
        delivery_summary: row.get("delivery_summary")?,
        ai_recommendation: ai_rec_raw
            .as_deref()
            .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok()),
        last_heartbeat_at_ms,
        is_stalled,
        stalled_duration_secs,
        created_at_ms: row.get("created_at_ms")?,
        updated_at_ms,
    })
}

/// 从 `rusqlite::Row` 解码任务单行（供 `Writer` 写回回执与只读查询共用）
pub fn dispatch_summary_from_row(
    row: &rusqlite::Row<'_>,
    now_ms: i64,
) -> rusqlite::Result<DispatchSummary> {
    parse_dispatch_row(row, now_ms, DEFAULT_ORPHAN_STALL_SECS)
}

fn is_noise_path(rel_path: &str) -> bool {
    let norm = rel_path.replace('\\', "/").to_ascii_lowercase();
    for seg in norm.split('/') {
        if matches!(
            seg,
            ".git"
                | "node_modules"
                | "target"
                | "dist"
                | "build"
                | ".venv"
                | "coverage"
                | ".guanlan"
        ) {
            return true;
        }
    }
    norm.ends_with(".lock") || norm.ends_with("package-lock.json") || norm.ends_with("cargo.lock")
}

fn clean_statement_title(raw: &str) -> String {
    let stripped = raw
        .trim()
        .trim_start_matches('#')
        .replace("**", "")
        .replace('`', "");
    let compact: Vec<&str> = stripped.split_whitespace().collect();
    compact.join(" ")
}

fn workspace_constitution_tx(
    store: &ReadonlyStore,
    workspace_id: &str,
    index_generation: u64,
) -> Result<WorkspaceConstitutionResponse, GuanlanError> {
    let conn = store.conn();
    let mut stmt = conn
        .prepare(
            "SELECT file_id, current_path, last_revision_id FROM files
             WHERE workspace_id = ? AND status = 'active' AND last_revision_id IS NOT NULL
             ORDER BY current_path ASC",
        )
        .map_err(internal_sql)?;
    let rows = stmt
        .query_map([workspace_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(internal_sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal_sql)?;

    let mut root_agents: Option<(String, String)> = None;
    let mut any_agents: Option<(String, String)> = None;
    let mut any_claude: Option<(String, String)> = None;
    for (_fid, current_path, rev_id) in rows {
        let norm = current_path.replace('\\', "/");
        let base = norm.rsplit('/').next().unwrap_or("");
        let is_root = !norm.contains('/');
        if base.eq_ignore_ascii_case("AGENTS.md") {
            if is_root && root_agents.is_none() {
                root_agents = Some((norm, rev_id));
            } else if any_agents.is_none() {
                any_agents = Some((norm, rev_id));
            }
        } else if base.eq_ignore_ascii_case("CLAUDE.md") && any_claude.is_none() {
            any_claude = Some((norm, rev_id));
        }
    }
    let picked = root_agents.or(any_agents).or(any_claude);
    let Some((source_path, rev_id)) = picked else {
        return Ok(WorkspaceConstitutionResponse {
            ok: true,
            index_generation,
            source_path: None,
            revision_id: None,
            rules: Vec::new(),
            markdown: String::new(),
        });
    };

    let text = match store.snapshot_path_for_revision(&rev_id) {
        Ok((blob_path, _rev)) => std::fs::read(blob_path)
            .ok()
            .map(|bytes| {
                let capped = &bytes[..bytes.len().min(512 * 1024)];
                String::from_utf8_lossy(capped).into_owned()
            })
            .unwrap_or_default(),
        Err(_) => String::new(),
    };
    let (rules, markdown) = extract_constitution_rules(&text);
    Ok(WorkspaceConstitutionResponse {
        ok: true,
        index_generation,
        source_path: Some(source_path),
        revision_id: Some(rev_id),
        rules,
        markdown,
    })
}

/// 读取主库已索引长期记忆载体（`AGENTS.md` / `CLAUDE.md`），剔除 `~~...~~` 废止规则
pub fn workspace_constitution(
    store: &ReadonlyStore,
) -> Result<WorkspaceConstitutionResponse, GuanlanError> {
    let ws = store.workspace()?;
    store.read_txn(|_conn| workspace_constitution_tx(store, &ws.workspace_id, ws.index_generation))
}

fn counts_from_items(items: &[DispatchSummary]) -> DispatchCounts {
    let mut counts = DispatchCounts::default();
    for item in items {
        match item.status.as_str() {
            "issued" => counts.issued += 1,
            "in_progress" => counts.in_progress += 1,
            "suspended_hitl" => counts.suspended_hitl += 1,
            "ready_for_review" => counts.ready_for_review += 1,
            "accepted" => counts.accepted += 1,
            "cancelled" => counts.cancelled += 1,
            _ => {}
        }
        if item.is_stalled {
            counts.stalled += 1;
        }
    }
    counts
}

/// 列出工作区任务单（`GET /api/v1/dispatches`），在 v0/v1/v2 只读老库上诚实降级为空列表
pub fn list_dispatches(
    store: &ReadonlyStore,
    status: Option<&str>,
    initiative_id: Option<&str>,
    limit: Option<u32>,
    now_ms_override: Option<i64>,
    stall_threshold_secs: Option<i64>,
) -> Result<DispatchesListResponse, GuanlanError> {
    let ws = store.workspace()?;
    if store.schema_version()? < 3 || !store.has_table("dispatches")? {
        return Ok(DispatchesListResponse {
            ok: true,
            index_generation: ws.index_generation,
            schema_degraded: true,
            counts: DispatchCounts::default(),
            items: Vec::new(),
        });
    }
    let now_ms = now_ms_override.unwrap_or_else(now_epoch_ms);
    let threshold = stall_threshold_secs.unwrap_or(DEFAULT_ORPHAN_STALL_SECS);
    let max_items = limit.unwrap_or(50).clamp(1, 200) as usize;

    store.read_txn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT * FROM dispatches WHERE workspace_id = ?
                 ORDER BY updated_at_ms DESC, seq_num DESC",
            )
            .map_err(internal_sql)?;
        let all = stmt
            .query_map([ws.workspace_id.as_str()], |row| {
                parse_dispatch_row(row, now_ms, threshold)
            })
            .map_err(internal_sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(internal_sql)?;

        let counts = counts_from_items(&all);
        let items = all
            .into_iter()
            .filter(|d| status.is_none_or(|s| d.status == s))
            .filter(|d| initiative_id.is_none_or(|id| d.initiative_id.as_deref() == Some(id)))
            .take(max_items)
            .collect();

        Ok(DispatchesListResponse {
            ok: true,
            index_generation: ws.index_generation,
            schema_degraded: false,
            counts,
            items,
        })
    })
}

fn gate_status_tx(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    initiative_id: Option<&str>,
) -> Result<DispatchGateStatus, GuanlanError> {
    let mut stmt = conn
        .prepare(
            "SELECT s.detail_json, a.initiative_id
             FROM statements s
             JOIN files f ON f.file_id = s.file_id AND f.workspace_id = s.workspace_id
             LEFT JOIN artifact_states a ON a.file_id = f.file_id AND a.workspace_id = f.workspace_id
             WHERE s.workspace_id = ? AND f.status = 'active'
               AND s.revision_id = f.last_revision_id
               AND s.status IN ('来源不一致', '待确认')",
        )
        .map_err(internal_sql)?;
    let rows = stmt
        .query_map([workspace_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })
        .map_err(internal_sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal_sql)?;
    let mut pending_p0 = 0usize;
    let mut pending_p1 = 0usize;
    for (detail_json, row_init) in rows {
        if let Some(target_init) = initiative_id {
            if row_init.as_deref() != Some(target_init) {
                continue;
            }
        }
        match statement_priority(&detail_json).as_str() {
            "P0" => pending_p0 += 1,
            "P1" => pending_p1 += 1,
            _ => {}
        }
    }
    Ok(DispatchGateStatus {
        has_p0_blockers: pending_p0 > 0,
        pending_p0_count: pending_p0,
        pending_p1_count: pending_p1,
    })
}

/// 查询单条任务单详情与关联决策、主库现行铁律（`GET /api/v1/dispatches/{dispatch_id}`）
pub fn get_dispatch_detail(
    store: &ReadonlyStore,
    dispatch_id: &str,
    now_ms_override: Option<i64>,
    stall_threshold_secs: Option<i64>,
) -> Result<DispatchDetailResponse, GuanlanError> {
    let ws = store.workspace()?;
    if store.schema_version()? < 3 || !store.has_table("dispatches")? {
        return Err(GuanlanError::NotFound(format!(
            "当前库为旧版 schema（v{}），未包含任务单 {dispatch_id}",
            store.schema_version()?
        )));
    }
    let now_ms = now_ms_override.unwrap_or_else(now_epoch_ms);
    let threshold = stall_threshold_secs.unwrap_or(DEFAULT_ORPHAN_STALL_SECS);

    store.read_txn(|conn| {
        let dispatch = conn
            .query_row(
                "SELECT * FROM dispatches WHERE workspace_id = ? AND dispatch_id = ?",
                params![ws.workspace_id, dispatch_id],
                |row| parse_dispatch_row(row, now_ms, threshold),
            )
            .optional()
            .map_err(internal_sql)?
            .ok_or_else(|| GuanlanError::NotFound(format!("未找到任务单 {dispatch_id}")))?;

        let mut decisions = Vec::new();
        for did in &dispatch.decision_ids {
            let found = conn
                .query_row(
                    "SELECT s.statement_id, s.decision_id, s.code, s.question, s.status,
                            f.current_path, s.quote
                     FROM statements s
                     LEFT JOIN files f ON f.file_id = s.file_id AND f.workspace_id = s.workspace_id
                     WHERE s.workspace_id = ?
                       AND (s.statement_id = ? OR s.decision_id = ? OR s.code = ?)
                     ORDER BY s.observed_at DESC, s.line_start ASC
                     LIMIT 1",
                    params![ws.workspace_id, did, did, did],
                    |row| {
                        Ok(DispatchDecisionStatus {
                            statement_id: row.get(0)?,
                            decision_id: row.get(1)?,
                            code: row.get(2)?,
                            question: clean_statement_title(&row.get::<_, String>(3)?),
                            status: row.get(4)?,
                            doc_rel_path: row.get(5)?,
                            quote: row.get(6)?,
                        })
                    },
                )
                .optional()
                .map_err(internal_sql)?;
            if let Some(d) = found {
                decisions.push(d);
            } else {
                decisions.push(DispatchDecisionStatus {
                    statement_id: Some(did.clone()),
                    decision_id: None,
                    code: did.clone(),
                    question: String::new(),
                    status: "未知".to_owned(),
                    doc_rel_path: None,
                    quote: None,
                });
            }
        }

        let constitution = workspace_constitution_tx(store, &ws.workspace_id, ws.index_generation)?;
        let gate_status =
            gate_status_tx(conn, &ws.workspace_id, dispatch.initiative_id.as_deref())?;

        Ok(DispatchDetailResponse {
            ok: true,
            index_generation: ws.index_generation,
            schema_degraded: false,
            dispatch,
            decisions,
            constitution,
            gate_status,
        })
    })
}

/// 工作区级恢复上下文查询（`GET /api/v1/workspace/resume-context` & MCP `get_resume_context`）
pub fn workspace_resume_context(
    store: &ReadonlyStore,
    initiative_id: Option<&str>,
    max_changed_files: Option<u32>,
) -> Result<WorkspaceResumeContextResponse, GuanlanError> {
    let ws = store.workspace()?;
    let schema_ver = store.schema_version()?;
    let has_dispatches = schema_ver >= 3 && store.has_table("dispatches")?;
    let has_checkpoints = schema_ver >= 2 && store.has_table("checkpoints")?;
    let has_artifact_states = schema_ver >= 2 && store.has_table("artifact_states")?;
    let limit = max_changed_files.unwrap_or(25).clamp(1, 100) as usize;

    store.read_txn(|conn| {
        let latest_checkpoint = if has_checkpoints {
            if let Some(init_id) = initiative_id {
                conn.query_row(
                    "SELECT checkpoint_id, initiative_id, stage, output_revision_id, created_at
                     FROM checkpoints
                     WHERE workspace_id = ? AND initiative_id = ? AND status = 'SUCCESS'
                     ORDER BY created_at DESC, rowid DESC LIMIT 1",
                    params![ws.workspace_id, init_id],
                    |row| {
                        Ok(WorkspaceResumeCheckpoint {
                            checkpoint_id: row.get(0)?,
                            initiative_id: row.get(1)?,
                            stage: row.get(2)?,
                            output_revision_id: row.get(3)?,
                            created_at: row.get(4)?,
                        })
                    },
                )
                .optional()
                .map_err(internal_sql)?
            } else {
                conn.query_row(
                    "SELECT checkpoint_id, initiative_id, stage, output_revision_id, created_at
                     FROM checkpoints
                     WHERE workspace_id = ? AND status = 'SUCCESS'
                     ORDER BY created_at DESC, rowid DESC LIMIT 1",
                    params![ws.workspace_id],
                    |row| {
                        Ok(WorkspaceResumeCheckpoint {
                            checkpoint_id: row.get(0)?,
                            initiative_id: row.get(1)?,
                            stage: row.get(2)?,
                            output_revision_id: row.get(3)?,
                            created_at: row.get(4)?,
                        })
                    },
                )
                .optional()
                .map_err(internal_sql)?
            }
        } else {
            None
        };

        let since_at = latest_checkpoint.as_ref().map(|c| c.created_at.as_str());
        let mut recent_changed_files: Vec<WorkspaceResumeFile> = Vec::new();
        {
            let mut stmt = if initiative_id.is_some() && has_artifact_states {
                conn.prepare(
                    "SELECT f.file_id, f.current_path, f.title, r.revision_id, r.seq, r.observed_at
                     FROM revisions r
                     JOIN files f ON f.file_id = r.file_id AND f.workspace_id = r.workspace_id
                     JOIN artifact_states a ON a.file_id = f.file_id AND a.workspace_id = f.workspace_id
                     WHERE f.workspace_id = ? AND f.status = 'active'
                       AND r.revision_id = f.last_revision_id
                       AND a.initiative_id = ?
                       AND (? IS NULL OR r.observed_at > ?)
                     ORDER BY r.observed_at DESC, r.seq DESC",
                )
                .map_err(internal_sql)?
            } else {
                conn.prepare(
                    "SELECT f.file_id, f.current_path, f.title, r.revision_id, r.seq, r.observed_at
                     FROM revisions r
                     JOIN files f ON f.file_id = r.file_id AND f.workspace_id = r.workspace_id
                     WHERE f.workspace_id = ? AND f.status = 'active'
                       AND r.revision_id = f.last_revision_id
                       AND (? IS NULL OR r.observed_at > ?)
                     ORDER BY r.observed_at DESC, r.seq DESC",
                )
                .map_err(internal_sql)?
            };

            let mapped = if let (Some(init_id), true) = (initiative_id, has_artifact_states) {
                stmt.query_map(params![ws.workspace_id, init_id, since_at, since_at], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                })
                .map_err(internal_sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(internal_sql)?
            } else {
                stmt.query_map(params![ws.workspace_id, since_at, since_at], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, i64>(4)?,
                        row.get::<_, String>(5)?,
                    ))
                })
                .map_err(internal_sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(internal_sql)?
            };

            for (file_id, rel_path, title, revision_id, seq, observed_at) in mapped {
                if is_noise_path(&rel_path) {
                    continue;
                }
                recent_changed_files.push(WorkspaceResumeFile {
                    file_id,
                    rel_path: rel_path.replace('\\', "/"),
                    title,
                    revision_id,
                    version: format!("v{seq}"),
                    observed_at,
                });
                if recent_changed_files.len() >= limit {
                    break;
                }
            }
        }

        let mut recent_decisions: Vec<ResumeDecision> = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT s.decision_id, s.code, s.question, s.status, s.quote,
                            s.detail_json, f.file_id, f.current_path, s.line_start, s.line_end
                     FROM statements s
                     JOIN files f ON f.file_id = s.file_id AND f.workspace_id = s.workspace_id
                     WHERE s.workspace_id = ? AND f.status = 'active'
                       AND s.revision_id = f.last_revision_id
                       AND s.status = '已确认'
                       AND s.decision_id IS NOT NULL
                     ORDER BY s.observed_at DESC, s.line_start ASC",
                )
                .map_err(internal_sql)?;
            let mut seen: HashSet<String> = HashSet::new();
            let rows = stmt
                .query_map([ws.workspace_id.as_str()], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                        row.get::<_, String>(4)?,
                        row.get::<_, String>(5)?,
                        row.get::<_, String>(6)?,
                        row.get::<_, String>(7)?,
                        row.get::<_, i64>(8)?,
                        row.get::<_, i64>(9)?,
                    ))
                })
                .map_err(internal_sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(internal_sql)?;
            for (
                decision_id,
                code,
                question,
                status,
                quote,
                detail_json,
                file_id,
                path,
                line_start,
                line_end,
            ) in rows
            {
                if !seen.insert(decision_id.clone()) {
                    continue;
                }
                let priority = statement_priority(&detail_json);
                recent_decisions.push(ResumeDecision {
                    decision_id,
                    code,
                    question: clean_statement_title(&question),
                    status,
                    priority,
                    quote,
                    file_id,
                    path,
                    line_start,
                    line_end,
                });
                if recent_decisions.len() >= 5 {
                    break;
                }
            }
        }

        let constitution =
            workspace_constitution_tx(store, &ws.workspace_id, ws.index_generation)?;

        let active_dispatches = if has_dispatches {
            let now_ms = now_epoch_ms();
            let mut stmt = conn
                .prepare(
                    "SELECT * FROM dispatches
                     WHERE workspace_id = ?
                       AND status IN ('issued', 'in_progress', 'suspended_hitl', 'ready_for_review')
                       AND (? IS NULL OR initiative_id = ?)
                     ORDER BY updated_at_ms DESC, seq_num DESC
                     LIMIT 20",
                )
                .map_err(internal_sql)?;
            let rows = stmt
                .query_map(
                    params![ws.workspace_id, initiative_id, initiative_id],
                    |row| parse_dispatch_row(row, now_ms, DEFAULT_ORPHAN_STALL_SECS),
                )
                .map_err(internal_sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(internal_sql)?;
            rows
        } else {
            Vec::new()
        };

        let markdown = render_resume_markdown(
            initiative_id,
            latest_checkpoint.as_ref(),
            &recent_changed_files,
            &recent_decisions,
            &constitution,
            &active_dispatches,
        );

        Ok(WorkspaceResumeContextResponse {
            ok: true,
            index_generation: ws.index_generation,
            schema_degraded: !has_dispatches,
            initiative_id: initiative_id.map(str::to_owned),
            latest_checkpoint,
            recent_changed_files,
            recent_decisions,
            constitution,
            active_dispatches,
            markdown,
        })
    })
}

fn render_resume_markdown(
    initiative_id: Option<&str>,
    latest_checkpoint: Option<&WorkspaceResumeCheckpoint>,
    files: &[WorkspaceResumeFile],
    decisions: &[ResumeDecision],
    constitution: &WorkspaceConstitutionResponse,
    dispatches: &[DispatchSummary],
) -> String {
    let mut out = String::new();
    match initiative_id {
        Some(id) => out.push_str(&format!("# 观澜恢复上下文（专项 {id}）\n\n")),
        None => out.push_str("# 观澜恢复上下文（全局工作区）\n\n"),
    }
    match latest_checkpoint {
        Some(cp) => out.push_str(&format!(
            "- 最近 SUCCESS 检查点：`{}`（阶段：{}，时刻：{}）\n\n",
            cp.checkpoint_id, cp.stage, cp.created_at
        )),
        None => out.push_str("- 最近 SUCCESS 检查点：暂无可用检查点\n\n"),
    }
    if !constitution.rules.is_empty() {
        out.push_str("## 现行长期记忆铁律\n");
        for rule in &constitution.rules {
            out.push_str(&format!("- {rule}\n"));
        }
        out.push('\n');
    }
    if !decisions.is_empty() {
        out.push_str("## 近期已拍板决定\n");
        for d in decisions {
            out.push_str(&format!("- [{}] {}（{}）\n", d.code, d.question, d.path));
        }
        out.push('\n');
    }
    if !dispatches.is_empty() {
        out.push_str("## 活跃任务单\n");
        for d in dispatches {
            out.push_str(&format!(
                "- `{}` [{}] {}（branch: {}）\n",
                d.dispatch_id,
                d.status,
                d.title,
                d.branch.as_deref().unwrap_or("主干")
            ));
        }
        out.push('\n');
    }
    if !files.is_empty() {
        out.push_str("## 近期核心变更文件\n");
        for f in files {
            out.push_str(&format!(
                "- `{}`（{}，{}）\n",
                f.rel_path, f.version, f.observed_at
            ));
        }
        out.push('\n');
    }
    out
}

/// 按 P0→P1→P2 排序查询待决事项清单（`GET /api/v1/workspace/pending-decisions` & MCP）
pub fn list_pending_decisions(
    store: &ReadonlyStore,
    initiative_id: Option<&str>,
    priority_filter: Option<&str>,
) -> Result<PendingDecisionsResponse, GuanlanError> {
    let filter = priority_filter.unwrap_or("ALL").trim().to_ascii_uppercase();
    if !matches!(filter.as_str(), "ALL" | "P0_ONLY" | "P0_P1") {
        return Err(GuanlanError::BadRequest(format!(
            "未知 priority_filter「{filter}」（支持 P0_ONLY | P0_P1 | ALL）"
        )));
    }
    let ws = store.workspace()?;
    let has_artifact_states = store.schema_version()? >= 2 && store.has_table("artifact_states")?;

    store.read_txn(|conn| {
        let mut init_map: HashMap<String, String> = HashMap::new();
        if has_artifact_states {
            let mut s = conn
                .prepare(
                    "SELECT file_id, initiative_id FROM artifact_states WHERE workspace_id = ?",
                )
                .map_err(internal_sql)?;
            let rows = s
                .query_map([ws.workspace_id.as_str()], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
                })
                .map_err(internal_sql)?
                .collect::<rusqlite::Result<Vec<_>>>()
                .map_err(internal_sql)?;
            for (fid, iid) in rows {
                if let Some(iid) = iid {
                    init_map.insert(fid, iid);
                }
            }
        }

        let mut stmt = conn
            .prepare(
                "SELECT s.statement_id, s.file_id, s.code, s.question, s.status,
                        s.line_start, s.detail_json, f.current_path
                 FROM statements s
                 JOIN files f ON f.file_id = s.file_id AND f.workspace_id = s.workspace_id
                 WHERE s.workspace_id = ? AND f.status = 'active'
                   AND s.revision_id = f.last_revision_id
                   AND s.status IN ('来源不一致', '待确认')",
            )
            .map_err(internal_sql)?;
        let rows = stmt
            .query_map([ws.workspace_id.as_str()], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, String>(6)?,
                    row.get::<_, String>(7)?,
                ))
            })
            .map_err(internal_sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(internal_sql)?;

        let mut all_items: Vec<PendingDecisionItem> = Vec::new();
        for (statement_id, file_id, code, question, status, line_start, detail_json, rel_path) in
            rows
        {
            if let Some(target_init) = initiative_id {
                if init_map.get(&file_id).map(String::as_str) != Some(target_init) {
                    continue;
                }
            }
            let priority = statement_priority(&detail_json);
            let detail: serde_json::Value =
                serde_json::from_str(&detail_json).unwrap_or(serde_json::Value::Null);
            let candidate_options = detail
                .get("options")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            let blocks_execution = matches!(priority.as_str(), "P0" | "P1");
            all_items.push(PendingDecisionItem {
                statement_id,
                priority,
                code,
                title: clean_statement_title(&question),
                status,
                doc_rel_path: rel_path.replace('\\', "/"),
                line_anchor: line_start,
                candidate_options,
                blocks_execution,
            });
        }

        let prio_rank = |p: &str| match p {
            "P0" => 0u8,
            "P1" => 1u8,
            _ => 2u8,
        };
        all_items.sort_by(|a, b| {
            prio_rank(&a.priority)
                .cmp(&prio_rank(&b.priority))
                .then_with(|| a.doc_rel_path.cmp(&b.doc_rel_path))
                .then_with(|| a.line_anchor.cmp(&b.line_anchor))
        });

        let p0_count = all_items.iter().filter(|i| i.priority == "P0").count();
        let p1_count = all_items.iter().filter(|i| i.priority == "P1").count();
        let filtered: Vec<PendingDecisionItem> = all_items
            .into_iter()
            .filter(|item| match filter.as_str() {
                "P0_ONLY" => item.priority == "P0",
                "P0_P1" => matches!(item.priority.as_str(), "P0" | "P1"),
                _ => true,
            })
            .collect();

        Ok(PendingDecisionsResponse {
            ok: true,
            index_generation: ws.index_generation,
            total: filtered.len(),
            p0_count,
            p1_count,
            items: filtered,
        })
    })
}

/// 统计指定任务单关联域（归属专项 + 显式绑定陈述/决策；若均为空则取全工作区）的未决 P0/P1 阻塞数量
pub fn count_pending_blockers_for_dispatch_conn(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    initiative_id: Option<&str>,
    decision_ids: &[String],
) -> Result<i64, GuanlanError> {
    let has_artifact_states = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'artifact_states' LIMIT 1",
            [],
            |_| Ok(true),
        )
        .optional()
        .map_err(internal_sql)?
        .unwrap_or(false);

    let mut init_map: HashMap<String, String> = HashMap::new();
    if has_artifact_states {
        let mut init_stmt = conn
            .prepare("SELECT file_id, initiative_id FROM artifact_states WHERE workspace_id = ?")
            .map_err(internal_sql)?;
        let rows = init_stmt
            .query_map([workspace_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(internal_sql)?
            .collect::<rusqlite::Result<Vec<_>>>()
            .map_err(internal_sql)?;
        for (fid, iid) in rows {
            if let Some(iid) = iid {
                init_map.insert(fid, iid);
            }
        }
    }

    let mut bound_ids: HashSet<String> = decision_ids
        .iter()
        .map(String::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect();
    if !bound_ids.is_empty() {
        let mut expanded: Vec<String> = Vec::new();
        for bid in &bound_ids {
            if let Ok(Some(did)) = conn
                .query_row(
                    "SELECT decision_id FROM statements
                     WHERE workspace_id = ? AND statement_id = ? AND decision_id IS NOT NULL
                     LIMIT 1",
                    params![workspace_id, bid],
                    |row| row.get::<_, String>(0),
                )
                .optional()
            {
                expanded.push(did);
            }
        }
        bound_ids.extend(expanded);
    }
    let scope_all = initiative_id.is_none() && bound_ids.is_empty();

    let mut stmt = conn
        .prepare(
            "SELECT s.statement_id, s.decision_id, s.code, s.file_id, s.detail_json
             FROM statements s
             JOIN files f ON f.file_id = s.file_id AND f.workspace_id = s.workspace_id
             WHERE s.workspace_id = ? AND f.status = 'active'
               AND s.revision_id = f.last_revision_id
               AND s.status IN ('来源不一致', '待确认')",
        )
        .map_err(internal_sql)?;
    let rows = stmt
        .query_map([workspace_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, String>(4)?,
            ))
        })
        .map_err(internal_sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal_sql)?;

    let mut count = 0i64;
    for (stmt_id, dec_id, code, file_id, detail_json) in rows {
        let priority = statement_priority(&detail_json);
        if !matches!(priority.as_str(), "P0" | "P1") {
            continue;
        }
        if scope_all {
            count += 1;
            continue;
        }
        let matches_initiative = initiative_id
            .is_some_and(|target| init_map.get(&file_id).map(String::as_str) == Some(target));
        let matches_bound = bound_ids.contains(stmt_id.as_str())
            || dec_id.as_deref().is_some_and(|did| bound_ids.contains(did))
            || (!code.is_empty() && bound_ids.contains(code.as_str()));
        if matches_initiative || matches_bound {
            count += 1;
        }
    }
    Ok(count)
}

/// 通过只读存储统计指定任务单关联的未决 P0/P1 阻塞数量（防抖到期二次复核用）
pub fn count_pending_blockers_for_dispatch(
    store: &ReadonlyStore,
    initiative_id: Option<&str>,
    decision_ids: &[String],
) -> Result<i64, GuanlanError> {
    let ws = store.workspace()?;
    store.read_txn(|conn| {
        count_pending_blockers_for_dispatch_conn(
            conn,
            &ws.workspace_id,
            initiative_id,
            decision_ids,
        )
    })
}

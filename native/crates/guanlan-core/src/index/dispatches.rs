//! 跨平台协同任务单写入执行体（由服务层唯一写线程在 `Writer::transaction` 内驱动）。

use std::collections::HashSet;

use rusqlite::{params, OptionalExtension};

use crate::application::proposals::strip_sha256_prefix;
use crate::dto::{
    CreateDispatchRequest, DispatchBaselineRef, DispatchChangedPath, DispatchContextDrift,
    DispatchSummary, ReportDispatchResultRequest, TransitionDispatchRequest,
};
use crate::error::GuanlanError;
use crate::index::clock;
use crate::index::state_machine::{NodeState, Stage};
use crate::index::writer::{CheckpointInput, Writer};
use crate::query::dispatches::{
    dispatch_summary_from_row, now_epoch_ms, validate_dispatch_transition,
};
use crate::storage::internal_sql;
use crate::storage::sandbox::{validate_mcp_rel_path, validate_workspace_rel_path};

fn trim_opt(val: Option<&str>) -> Option<String> {
    val.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

fn fetch_dispatch_tx(
    writer: &Writer,
    workspace_id: &str,
    dispatch_id: &str,
    now_ms: i64,
) -> Result<Option<DispatchSummary>, GuanlanError> {
    writer
        .conn()
        .query_row(
            "SELECT * FROM dispatches WHERE workspace_id = ? AND dispatch_id = ?",
            params![workspace_id, dispatch_id],
            |row| dispatch_summary_from_row(row, now_ms),
        )
        .optional()
        .map_err(internal_sql)
}

fn resolve_file_for_rel_path(
    writer: &Writer,
    workspace_id: &str,
    rel_path: &str,
) -> Result<Option<crate::storage::FileRow>, GuanlanError> {
    if let Some(exact) = writer.find_file_by_path(workspace_id, rel_path)? {
        if exact.status == "active" {
            return Ok(Some(exact));
        }
    }
    let norm = rel_path.replace('\\', "/");
    let files = writer.list_files(workspace_id, false)?;
    Ok(files.into_iter().find(|f| {
        f.current_path
            .replace('\\', "/")
            .eq_ignore_ascii_case(&norm)
    }))
}

fn collect_baseline_refs(
    writer: &Writer,
    workspace_id: &str,
    file_ids: &[String],
    file_paths: &[String],
) -> Result<Vec<DispatchBaselineRef>, GuanlanError> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<DispatchBaselineRef> = Vec::new();

    for fid in file_ids {
        let trimmed = fid.trim();
        if trimmed.is_empty() || !seen.insert(trimmed.to_owned()) {
            continue;
        }
        let Some(file) = writer.get_file(trimmed)? else {
            continue;
        };
        if file.workspace_id != workspace_id || file.status != "active" {
            continue;
        }
        if let Some(rev) = writer.latest_revision(&file.file_id)? {
            out.push(DispatchBaselineRef {
                file_id: file.file_id,
                rel_path: file.current_path.replace('\\', "/"),
                revision_id: rev.revision_id,
                sha256: rev.content_hash,
                seq: rev.seq,
            });
        }
    }

    for raw_path in file_paths {
        let rel = validate_workspace_rel_path(raw_path)?;
        let Some(file) = resolve_file_for_rel_path(writer, workspace_id, &rel)? else {
            continue;
        };
        if !seen.insert(file.file_id.clone()) {
            continue;
        }
        if let Some(rev) = writer.latest_revision(&file.file_id)? {
            out.push(DispatchBaselineRef {
                file_id: file.file_id,
                rel_path: file.current_path.replace('\\', "/"),
                revision_id: rev.revision_id,
                sha256: rev.content_hash,
                seq: rev.seq,
            });
        }
    }

    Ok(out)
}

fn bump_generate_slot_running(
    writer: &Writer,
    workspace_id: &str,
    initiative_id: Option<&str>,
) -> Result<(), GuanlanError> {
    let Some(init_id) = initiative_id else {
        return Ok(());
    };
    let Some(node) =
        writer.find_task_node_by_stage(workspace_id, init_id, Stage::Executing.as_str())?
    else {
        return Ok(());
    };
    if node.state == NodeState::Completed.as_str() || node.state == NodeState::Running.as_str() {
        return Ok(());
    }
    writer.upsert_task_node(&crate::storage::TaskNodeRow {
        state: NodeState::Running.as_str().to_owned(),
        updated_at: clock::now_iso(),
        ..node
    })
}

/// 签发新任务单（冻结传入文件集合当前最新版本哈希）
pub fn create_dispatch(
    writer: &mut Writer,
    req: &CreateDispatchRequest,
) -> Result<DispatchSummary, GuanlanError> {
    let title = req.title.trim();
    if title.is_empty() {
        return Err(GuanlanError::BadRequest("任务单 title 不能为空".to_owned()));
    }
    let title_owned = title.to_owned();
    let goal_summary = req.goal_summary.trim().to_owned();
    let initiative_id = trim_opt(req.initiative_id.as_deref());
    let target_platform =
        trim_opt(req.target_platform.as_deref()).unwrap_or_else(|| "generic".to_owned());
    let agent_name = trim_opt(req.agent_name.as_deref());
    let worktree_path = trim_opt(req.worktree_path.as_deref());
    let branch = trim_opt(req.branch.as_deref());
    let session_id = trim_opt(req.session_id.as_deref());
    let decision_ids: Vec<String> = req
        .decision_ids
        .iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let directory_rules: Vec<String> = req
        .directory_rules
        .iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();
    let file_ids = req.file_ids.clone();
    let file_paths = req.file_paths.clone();

    writer.transaction(|tx_writer| {
        let ws = tx_writer.workspace()?;
        let now_ms = now_epoch_ms();
        let next_seq: i64 = tx_writer
            .conn()
            .query_row(
                "SELECT COALESCE(MAX(seq_num), 0) + 1 FROM dispatches WHERE workspace_id = ?",
                params![ws.workspace_id],
                |row| row.get(0),
            )
            .map_err(internal_sql)?;
        let dispatch_id = format!("DISP-{next_seq:03}");
        let baselines = collect_baseline_refs(tx_writer, &ws.workspace_id, &file_ids, &file_paths)?;

        let decision_ids_json =
            serde_json::to_string(&decision_ids).unwrap_or_else(|_| "[]".to_owned());
        let baseline_json = serde_json::to_string(&baselines).unwrap_or_else(|_| "[]".to_owned());
        let rules_json =
            serde_json::to_string(&directory_rules).unwrap_or_else(|_| "[]".to_owned());

        tx_writer
            .conn()
            .execute(
                "INSERT INTO dispatches (
                    dispatch_id, workspace_id, seq_num, initiative_id, title, goal_summary,
                    status, target_platform, agent_name, worktree_path, branch, session_id,
                    decision_ids_json, baseline_revisions_json, directory_rules_json,
                    changed_paths_json, context_drift_json, delivery_summary,
                    ai_recommendation_json, last_heartbeat_at_ms, created_at_ms, updated_at_ms
                 ) VALUES (?, ?, ?, ?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?, ?, '[]', '[]', NULL, NULL, NULL, ?, ?)",
                params![
                    dispatch_id,
                    ws.workspace_id,
                    next_seq,
                    initiative_id,
                    title_owned,
                    goal_summary,
                    target_platform,
                    agent_name,
                    worktree_path,
                    branch,
                    session_id,
                    decision_ids_json,
                    baseline_json,
                    rules_json,
                    now_ms,
                    now_ms,
                ],
            )
            .map_err(internal_sql)?;

        fetch_dispatch_tx(tx_writer, &ws.workspace_id, &dispatch_id, now_ms)?
            .ok_or_else(|| GuanlanError::Internal("新建任务单后回查失败".to_owned()))
    })
}

/// 推进任务单状态与 Worktree/Agent 归属元数据（`POST /api/v1/dispatches/{id}/transition`）
pub fn transition_dispatch(
    writer: &mut Writer,
    dispatch_id: &str,
    req: &TransitionDispatchRequest,
) -> Result<DispatchSummary, GuanlanError> {
    let next_status = req.status.trim().to_owned();
    let agent_platform = trim_opt(req.agent_platform.as_deref());
    let agent_name = trim_opt(req.agent_name.as_deref());
    let worktree_path = trim_opt(req.worktree_path.as_deref());
    let branch = trim_opt(req.branch.as_deref());
    let session_id = trim_opt(req.session_id.as_deref());
    let delivery_summary = trim_opt(req.delivery_summary.as_deref());

    writer.transaction(|tx_writer| {
        let ws = tx_writer.workspace()?;
        let now_ms = now_epoch_ms();
        let current = fetch_dispatch_tx(tx_writer, &ws.workspace_id, dispatch_id, now_ms)?
            .ok_or_else(|| GuanlanError::NotFound(format!("未找到任务单 {dispatch_id}")))?;
        validate_dispatch_transition(&current.status, &next_status)?;

        let final_platform = agent_platform.unwrap_or(current.target_platform);
        let final_agent_name = agent_name.or(current.agent_name);
        let final_worktree = worktree_path.or(current.worktree_path);
        let final_branch = branch.or(current.branch);
        let final_session = session_id.or(current.session_id);
        let final_delivery = delivery_summary.or(current.delivery_summary);
        let next_heartbeat = if matches!(next_status.as_str(), "in_progress" | "suspended_hitl") {
            Some(now_ms)
        } else {
            current.last_heartbeat_at_ms
        };

        tx_writer
            .conn()
            .execute(
                "UPDATE dispatches SET
                    status = ?,
                    target_platform = ?,
                    agent_name = ?,
                    worktree_path = ?,
                    branch = ?,
                    session_id = ?,
                    delivery_summary = ?,
                    last_heartbeat_at_ms = ?,
                    updated_at_ms = ?
                 WHERE workspace_id = ? AND dispatch_id = ?",
                params![
                    next_status,
                    final_platform,
                    final_agent_name,
                    final_worktree,
                    final_branch,
                    final_session,
                    final_delivery,
                    next_heartbeat,
                    now_ms,
                    ws.workspace_id,
                    dispatch_id,
                ],
            )
            .map_err(internal_sql)?;

        if next_status == "in_progress" {
            bump_generate_slot_running(
                tx_writer,
                &ws.workspace_id,
                current.initiative_id.as_deref(),
            )?;
        }

        fetch_dispatch_tx(tx_writer, &ws.workspace_id, dispatch_id, now_ms)?
            .ok_or_else(|| GuanlanError::Internal("更新任务单后回查失败".to_owned()))
    })
}

fn is_external_worktree(main_root: &str, reported_worktree: Option<&str>) -> bool {
    let Some(wt) = reported_worktree.map(str::trim).filter(|s| !s.is_empty()) else {
        return false;
    };
    let norm_main = main_root
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let norm_wt = wt
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    norm_wt != norm_main
}

fn compute_context_drift(
    writer: &Writer,
    workspace_id: &str,
    baselines: &[DispatchBaselineRef],
    input_context_hashes: &std::collections::BTreeMap<String, String>,
) -> Result<Vec<DispatchContextDrift>, GuanlanError> {
    let mut drifts: Vec<DispatchContextDrift> = Vec::new();
    for (raw_path, raw_hash) in input_context_hashes {
        let rel_path = validate_mcp_rel_path(raw_path)?;
        let reported_trimmed = raw_hash.trim();
        let clean_hex = strip_sha256_prefix(reported_trimmed).to_ascii_lowercase();

        let baseline = baselines.iter().find(|b| {
            b.rel_path
                .replace('\\', "/")
                .eq_ignore_ascii_case(&rel_path)
        });
        let active_file = resolve_file_for_rel_path(writer, workspace_id, &rel_path)?;
        let cur_rev = match &active_file {
            Some(file) => writer.latest_revision(&file.file_id)?,
            None => None,
        };
        let mut all_revs = match &active_file {
            Some(file) => writer.revisions_of_file(&file.file_id)?,
            None => Vec::new(),
        };
        if let (Some(base), None) = (baseline, &active_file) {
            all_revs = writer.revisions_of_file(&base.file_id)?;
        }

        let matched_rev = all_revs.iter().rev().find(|r| {
            r.revision_id == reported_trimmed
                || (!clean_hex.is_empty()
                    && (r.content_hash.eq_ignore_ascii_case(&clean_hex)
                        || (clean_hex.len() >= 16
                            && r.content_hash.to_ascii_lowercase().starts_with(&clean_hex))))
        });

        let matches_current = cur_rev.as_ref().is_some_and(|cur| {
            cur.revision_id == reported_trimmed
                || (!clean_hex.is_empty()
                    && (cur.content_hash.eq_ignore_ascii_case(&clean_hex)
                        || (clean_hex.len() >= 16
                            && cur
                                .content_hash
                                .to_ascii_lowercase()
                                .starts_with(&clean_hex))))
        });
        if matches_current {
            continue;
        }

        if let Some(base) = baseline {
            let matches_baseline = base.revision_id == reported_trimmed
                || (!clean_hex.is_empty()
                    && (base.sha256.eq_ignore_ascii_case(&clean_hex)
                        || (clean_hex.len() >= 16
                            && base.sha256.to_ascii_lowercase().starts_with(&clean_hex))));
            if matches_baseline {
                if let Some(cur) = &cur_rev {
                    if cur.revision_id != base.revision_id && cur.seq > base.seq {
                        drifts.push(DispatchContextDrift {
                            rel_path,
                            drift_type: "concurrent_update".to_owned(),
                            reported_hash: reported_trimmed.to_owned(),
                            expected_rev: Some(base.revision_id.clone()),
                            actual_rev: Some(cur.revision_id.clone()),
                        });
                    }
                }
            } else {
                let actual_rev = matched_rev.map(|r| r.revision_id.clone()).or_else(|| {
                    (!reported_trimmed.is_empty()).then_some(reported_trimmed.to_owned())
                });
                drifts.push(DispatchContextDrift {
                    rel_path,
                    drift_type: "stale_read".to_owned(),
                    reported_hash: reported_trimmed.to_owned(),
                    expected_rev: Some(base.revision_id.clone()),
                    actual_rev,
                });
            }
        } else if let Some(cur) = &cur_rev {
            drifts.push(DispatchContextDrift {
                rel_path,
                drift_type: "stale_read".to_owned(),
                reported_hash: reported_trimmed.to_owned(),
                expected_rev: Some(cur.revision_id.clone()),
                actual_rev: matched_rev.map(|r| r.revision_id.clone()).or_else(|| {
                    (!reported_trimmed.is_empty()).then_some(reported_trimmed.to_owned())
                }),
            });
        }
    }
    Ok(drifts)
}

/// Agent 上报任务单进展、挂起卡点或交卷（含主库只读对账与上下文双重漂移检测）
pub fn report_dispatch_result(
    writer: &mut Writer,
    dispatch_id: &str,
    req: &ReportDispatchResultRequest,
) -> Result<DispatchSummary, GuanlanError> {
    let next_status = req.status.trim().to_owned();
    if !matches!(
        next_status.as_str(),
        "in_progress" | "suspended_hitl" | "ready_for_review"
    ) {
        return Err(GuanlanError::BadRequest(format!(
            "report_dispatch_result 仅允许 in_progress | suspended_hitl | ready_for_review（实得 {next_status}）"
        )));
    }

    writer.transaction(|tx_writer| {
        let ws = tx_writer.workspace()?;
        let now_ms = now_epoch_ms();
        let current = fetch_dispatch_tx(tx_writer, &ws.workspace_id, dispatch_id, now_ms)?
            .ok_or_else(|| GuanlanError::NotFound(format!("未找到任务单 {dispatch_id}")))?;
        validate_dispatch_transition(&current.status, &next_status)?;

        let final_platform =
            trim_opt(req.agent_platform.as_deref()).unwrap_or(current.target_platform.clone());
        let final_agent_name = trim_opt(req.agent_name.as_deref()).or(current.agent_name.clone());
        let final_worktree =
            trim_opt(req.worktree_path.as_deref()).or(current.worktree_path.clone());
        let final_branch = trim_opt(req.branch.as_deref()).or(current.branch.clone());
        let final_session = trim_opt(req.session_id.as_deref()).or(current.session_id.clone());
        let separate_worktree = is_external_worktree(&ws.root_path, final_worktree.as_deref());

        let mut reconciled_paths: Vec<DispatchChangedPath> =
            Vec::with_capacity(req.changed_paths.len());
        for item in &req.changed_paths {
            let rel_path = validate_mcp_rel_path(&item.path)?;
            let kind = item.change_kind.trim().to_ascii_lowercase();
            let change_kind = match kind.as_str() {
                "added" | "modified" | "deleted" => kind,
                "" => "modified".to_owned(),
                other => {
                    return Err(GuanlanError::BadRequest(format!(
                        "未知 change_kind「{other}」（允许 added | modified | deleted）"
                    )))
                }
            };
            let active_file = resolve_file_for_rel_path(tx_writer, &ws.workspace_id, &rel_path)?;
            let latest_rev = match &active_file {
                Some(file) => tx_writer.latest_revision(&file.file_id)?,
                None => None,
            };
            let indexed_revision_id = latest_rev.as_ref().map(|r| r.revision_id.clone());
            let baseline_match = current.baseline_revisions.iter().find(|b| {
                b.rel_path
                    .replace('\\', "/")
                    .eq_ignore_ascii_case(&rel_path)
            });

            let reported_sha_clean = item
                .reported_sha256
                .as_deref()
                .map(strip_sha256_prefix)
                .map(str::to_owned)
                .filter(|s| !s.is_empty());

            let in_main_worktree = if change_kind == "deleted" {
                active_file.is_none()
            } else if let Some(rev) = &latest_rev {
                if let Some(sha) = &reported_sha_clean {
                    rev.content_hash.eq_ignore_ascii_case(sha)
                } else if separate_worktree {
                    !baseline_match.is_some_and(|b| b.revision_id == rev.revision_id)
                } else {
                    true
                }
            } else {
                false
            };

            reconciled_paths.push(DispatchChangedPath {
                rel_path,
                change_kind,
                in_main_worktree,
                indexed_revision_id,
                reported_sha256: reported_sha_clean,
            });
        }

        let context_drift = compute_context_drift(
            tx_writer,
            &ws.workspace_id,
            &current.baseline_revisions,
            &req.input_context_hashes,
        )?;

        let final_delivery = trim_opt(req.delivery_summary.as_deref())
            .or_else(|| trim_opt(req.blocker_note.as_deref()))
            .or(current.delivery_summary.clone());
        let ai_rec_json = match &req.ai_recommendation {
            Some(v) => Some(v.to_string()),
            None => current.ai_recommendation.as_ref().map(|v| v.to_string()),
        };

        let changed_json =
            serde_json::to_string(&reconciled_paths).unwrap_or_else(|_| "[]".to_owned());
        let drift_json = serde_json::to_string(&context_drift).unwrap_or_else(|_| "[]".to_owned());

        tx_writer
            .conn()
            .execute(
                "UPDATE dispatches SET
                    status = ?,
                    target_platform = ?,
                    agent_name = ?,
                    worktree_path = ?,
                    branch = ?,
                    session_id = ?,
                    changed_paths_json = ?,
                    context_drift_json = ?,
                    delivery_summary = ?,
                    ai_recommendation_json = ?,
                    last_heartbeat_at_ms = ?,
                    updated_at_ms = ?
                 WHERE workspace_id = ? AND dispatch_id = ?",
                params![
                    next_status,
                    final_platform,
                    final_agent_name,
                    final_worktree,
                    final_branch,
                    final_session,
                    changed_json,
                    drift_json,
                    final_delivery,
                    ai_rec_json,
                    now_ms,
                    now_ms,
                    ws.workspace_id,
                    dispatch_id,
                ],
            )
            .map_err(internal_sql)?;

        if next_status == "in_progress" {
            bump_generate_slot_running(
                tx_writer,
                &ws.workspace_id,
                current.initiative_id.as_deref(),
            )?;
        }

        if next_status == "suspended_hitl" {
            if let Some(init_id) = current.initiative_id.as_deref() {
                if tx_writer
                    .get_initiative(&ws.workspace_id, init_id)?
                    .is_some()
                {
                    let ctx_hash = req
                        .input_context_hashes
                        .values()
                        .next()
                        .cloned()
                        .unwrap_or_else(|| dispatch_id.to_owned());
                    let ckpt_input = CheckpointInput {
                        node_id: None,
                        workspace_id: ws.workspace_id.clone(),
                        initiative_id: init_id.to_owned(),
                        stage: Stage::Executing.as_str().to_owned(),
                        status: "SUSPENDED_HITL".to_owned(),
                        input_context_hash: ctx_hash,
                        output_revision_id: None,
                        token_usage: None,
                        elapsed_ms: None,
                        note: trim_opt(req.blocker_note.as_deref()).or(final_delivery.clone()),
                        agent_platform: Some(final_platform),
                        agent_name: final_agent_name,
                        dispatch_id: Some(dispatch_id.to_owned()),
                        worktree_path: final_worktree,
                        branch: final_branch,
                        session_id: final_session,
                        ai_recommendation_json: ai_rec_json,
                        created_at: clock::now_iso(),
                    };
                    crate::index::state_engine::commit_checkpoint(tx_writer, &ckpt_input)?;
                }
            }
        }

        fetch_dispatch_tx(tx_writer, &ws.workspace_id, dispatch_id, now_ms)?
            .ok_or_else(|| GuanlanError::Internal("上报任务单结果后回查失败".to_owned()))
    })
}

/// 当外部提交 `SUSPENDED_HITL` checkpoint 且携带 `dispatch_id` 时同步挂起对应任务单
pub fn sync_dispatch_from_suspended_checkpoint(
    writer: &Writer,
    input: &CheckpointInput,
) -> Result<(), GuanlanError> {
    if input.status != "SUSPENDED_HITL" {
        return Ok(());
    }
    let Some(dispatch_id) = input
        .dispatch_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Ok(());
    };
    let now_ms = now_epoch_ms();
    let Some(current) = fetch_dispatch_tx(writer, &input.workspace_id, dispatch_id, now_ms)? else {
        return Ok(());
    };
    if current.status == "suspended_hitl"
        || validate_dispatch_transition(&current.status, "suspended_hitl").is_err()
    {
        return Ok(());
    }
    writer
        .conn()
        .execute(
            "UPDATE dispatches SET
                status = 'suspended_hitl',
                target_platform = COALESCE(?, target_platform),
                agent_name = COALESCE(?, agent_name),
                worktree_path = COALESCE(?, worktree_path),
                branch = COALESCE(?, branch),
                session_id = COALESCE(?, session_id),
                ai_recommendation_json = COALESCE(?, ai_recommendation_json),
                last_heartbeat_at_ms = ?,
                updated_at_ms = ?
             WHERE workspace_id = ? AND dispatch_id = ?",
            params![
                input.agent_platform,
                input.agent_name,
                input.worktree_path,
                input.branch,
                input.session_id,
                input.ai_recommendation_json,
                now_ms,
                now_ms,
                input.workspace_id,
                dispatch_id,
            ],
        )
        .map_err(internal_sql)?;
    Ok(())
}

/// 列出当前工作区全部处于 `suspended_hitl` 状态的任务单及其当前关联未决 P0/P1 阻塞计数
pub fn list_suspended_dispatches_with_blockers(
    writer: &Writer,
) -> Result<Vec<(DispatchSummary, i64)>, GuanlanError> {
    let has_dispatches = writer
        .conn()
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dispatches' LIMIT 1",
            [],
            |_| Ok(true),
        )
        .optional()
        .map_err(internal_sql)?
        .unwrap_or(false);
    if !has_dispatches {
        return Ok(Vec::new());
    }
    let workspace_id = writer.workspace()?.workspace_id;
    let now_ms = now_epoch_ms();
    let mut stmt = writer
        .conn()
        .prepare(
            "SELECT * FROM dispatches
             WHERE workspace_id = ? AND status = 'suspended_hitl'
             ORDER BY updated_at_ms DESC",
        )
        .map_err(internal_sql)?;
    let rows = stmt
        .query_map([workspace_id.as_str()], |row| {
            dispatch_summary_from_row(row, now_ms)
        })
        .map_err(internal_sql)?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(internal_sql)?;

    let mut out = Vec::with_capacity(rows.len());
    for d in rows {
        let blockers = crate::query::count_pending_blockers_for_dispatch_conn(
            writer.conn(),
            &workspace_id,
            d.initiative_id.as_deref(),
            &d.decision_ids,
        )?;
        out.push((d, blockers));
    }
    Ok(out)
}

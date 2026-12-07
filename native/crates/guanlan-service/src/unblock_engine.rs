//! 拍板解锁防抖判定引擎（MA-10）：在最后一条关联阻塞项清零并等待静默防抖窗后，
//! 经幂等令牌锁严格去重，通过 SSE `/api/v1/stream` 广播唯一一次 `dispatch.unblocked`。

use std::collections::HashMap;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::index_jobs::SseNotice;

pub const DEFAULT_UNBLOCK_DEBOUNCE_MS: u64 = 3_000;
pub const DEFAULT_WAKE_COOLDOWN_MS: u64 = 10_000;

/// 判断关联任务单是否满足解锁唤醒前条件（关联未决 P0/P1 必须严格归零且任务单处于挂起等待拍板态）。
pub fn can_schedule_unblock(remaining_pending_p0_p1: i64, dispatch_status: &str) -> bool {
    remaining_pending_p0_p1 == 0 && dispatch_status == "suspended_hitl"
}

/// 生成给已解锁终端的恢复短令（引导智能体重新拉取最新任务简报与主库入宪规则）。
pub fn build_recovery_prompt(dispatch_id: &str) -> String {
    let clean = dispatch_id.trim();
    format!(
        "观澜人工拍板阻塞项已清零解锁。请调用 `guanlan.get_dispatch_brief(dispatch_id=\"{clean}\")`（或 `guanlan agent resume --dispatch {clean} --json`）获取最新裁决结论与入宪铁律后继续执行。"
    )
}

/// 待判定解锁的挂起任务单快照。
#[derive(Debug, Clone)]
pub struct UnblockCandidate {
    pub dispatch_id: String,
    pub status: String,
    pub initiative_id: Option<String>,
    pub target_platform: Option<String>,
    pub session_id: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub decision_ids: Vec<String>,
    pub remaining_pending_p0_p1: i64,
}

/// 已完成写回的决策上下文摘要，供防抖解锁判定使用。
#[derive(Debug, Clone, Copy)]
pub struct ResolvedDecisionContext<'a> {
    pub statement_id: &'a str,
    pub decision_id: &'a str,
    pub initiative_id: Option<&'a str>,
    pub remaining_pending_p0_p1: Option<i64>,
    pub unlocked_downstream: bool,
}

/// 跨决策防抖与幂等去重协调器（每个工作区运行时持有一个实例）。
#[derive(Clone, Debug)]
pub struct UnblockCoordinator {
    debounce_ms: u64,
    cooldown_ms: u64,
    pending_tokens: Arc<Mutex<HashMap<String, u64>>>,
    last_emitted_at: Arc<Mutex<HashMap<String, Instant>>>,
}

impl Default for UnblockCoordinator {
    fn default() -> Self {
        Self::from_env()
    }
}

impl UnblockCoordinator {
    /// 从环境变量读取防抖（`GUANLAN_UNBLOCK_DEBOUNCE_MS`）与去重冷却窗（`GUANLAN_WAKE_COOLDOWN_MS`）。
    pub fn from_env() -> Self {
        let debounce_ms = std::env::var("GUANLAN_UNBLOCK_DEBOUNCE_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(DEFAULT_UNBLOCK_DEBOUNCE_MS);
        let cooldown_ms = std::env::var("GUANLAN_WAKE_COOLDOWN_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .unwrap_or(DEFAULT_WAKE_COOLDOWN_MS);
        Self::with_timings(debounce_ms, cooldown_ms)
    }

    /// 按显式防抖与幂等冷却毫秒数构造协调器（供集成测试验证微秒/百毫秒级防抖时序）。
    pub fn with_timings(debounce_ms: u64, cooldown_ms: u64) -> Self {
        Self {
            debounce_ms,
            cooldown_ms,
            pending_tokens: Arc::new(Mutex::new(HashMap::new())),
            last_emitted_at: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 获取同一 `dispatch_id` 在冷却窗口内的唯一唤醒令牌；若冷却期未过则返回 `false` 拒绝重复唤醒。
    pub fn try_acquire_idempotent_slot(&self, dispatch_id: &str) -> bool {
        let Ok(mut guard) = self.last_emitted_at.lock() else {
            return false;
        };
        let now = Instant::now();
        let cooldown = Duration::from_millis(self.cooldown_ms);
        if let Some(prev) = guard.get(dispatch_id) {
            if now.saturating_duration_since(*prev) < cooldown {
                return false;
            }
        }
        guard.insert(dispatch_id.to_owned(), now);
        true
    }

    /// 取消或刷新指定任务单尚未触发的防抖计时器（新挂起、取消、人工切态时调用）。
    pub fn cancel_pending(&self, dispatch_id: &str) {
        if let Ok(mut guard) = self.pending_tokens.lock() {
            let next = guard.get(dispatch_id).copied().unwrap_or(0).wrapping_add(1);
            guard.insert(dispatch_id.to_owned(), next);
        }
    }

    /// 处理一次成功的决策拍板回写：立即广播 `decision.resolved`，并对全部阻塞已清零的挂起任务单启动防抖计时器。
    pub fn on_decision_resolved<F>(
        &self,
        notices: Option<&Sender<SseNotice>>,
        ctx: ResolvedDecisionContext<'_>,
        candidates: Vec<UnblockCandidate>,
        recheck_ready: Arc<F>,
    ) where
        F: Fn(&UnblockCandidate) -> bool + Send + Sync + 'static,
    {
        let at = guanlan_core::index::clock::now_iso();
        if let Some(sender) = notices {
            let _ = sender.send(SseNotice {
                index_generation: None,
                new_events: 0,
                new_revisions: 0,
                at: at.clone(),
                kinds: vec!["decision_writeback".to_owned(), "state".to_owned()],
                event_name: Some("decision.resolved".to_owned()),
                dispatch: Some(json!({
                    "statement_id": ctx.statement_id,
                    "decision_id": ctx.decision_id,
                    "initiative_id": ctx.initiative_id,
                    "remaining_pending_p0_p1": ctx.remaining_pending_p0_p1,
                    "unlocked_downstream": ctx.unlocked_downstream,
                    "at": at,
                })),
            });
        }

        let Some(sender) = notices.cloned() else {
            return;
        };

        for candidate in candidates {
            if !can_schedule_unblock(candidate.remaining_pending_p0_p1, &candidate.status) {
                self.cancel_pending(&candidate.dispatch_id);
                continue;
            }
            let token = {
                let Ok(mut guard) = self.pending_tokens.lock() else {
                    continue;
                };
                let next = guard
                    .get(&candidate.dispatch_id)
                    .copied()
                    .unwrap_or(0)
                    .wrapping_add(1);
                guard.insert(candidate.dispatch_id.clone(), next);
                next
            };

            let pending_tokens = Arc::clone(&self.pending_tokens);
            let coordinator = self.clone();
            let sender_clone = sender.clone();
            let recheck = Arc::clone(&recheck_ready);
            let decision_id_owned = ctx.decision_id.to_owned();
            let statement_id_owned = ctx.statement_id.to_owned();
            let debounce = Duration::from_millis(coordinator.debounce_ms);

            let _ = std::thread::Builder::new()
                .name(format!("guanlan-unblock-{}", candidate.dispatch_id))
                .spawn(move || {
                    if !debounce.is_zero() {
                        std::thread::sleep(debounce);
                    }
                    let token_still_current = pending_tokens
                        .lock()
                        .map(|g| g.get(&candidate.dispatch_id).copied() == Some(token))
                        .unwrap_or(false);
                    if !token_still_current {
                        return;
                    }
                    if !recheck(&candidate) {
                        return;
                    }
                    if !coordinator.try_acquire_idempotent_slot(&candidate.dispatch_id) {
                        return;
                    }
                    let now = guanlan_core::index::clock::now_iso();
                    let prompt = build_recovery_prompt(&candidate.dispatch_id);
                    let payload: Value = json!({
                        "dispatch_id": candidate.dispatch_id,
                        "status": candidate.status,
                        "initiative_id": candidate.initiative_id,
                        "target_platform": candidate.target_platform,
                        "session_id": candidate.session_id,
                        "worktree_path": candidate.worktree_path,
                        "branch": candidate.branch,
                        "statement_id": statement_id_owned,
                        "decision_id": decision_id_owned,
                        "recovery_prompt": prompt,
                        "at": now,
                    });
                    let _ = sender_clone.send(SseNotice {
                        index_generation: None,
                        new_events: 0,
                        new_revisions: 0,
                        at: now.clone(),
                        kinds: vec!["dispatch".to_owned(), "task".to_owned()],
                        event_name: Some("dispatch.unblocked".to_owned()),
                        dispatch: Some(payload),
                    });
                    let _ = sender_clone.send(SseNotice {
                        index_generation: None,
                        new_events: 0,
                        new_revisions: 0,
                        at: now,
                        kinds: vec!["dispatch".to_owned(), "task".to_owned()],
                        event_name: None,
                        dispatch: None,
                    });
                });
        }
    }
}

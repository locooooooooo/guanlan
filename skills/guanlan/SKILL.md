---
name: guanlan-collaboration
description: Use when working inside a GuanLan-managed workspace, executing a DISP-xxx dispatch brief, verifying project specs/decisions/constitution rules, or encountering P0/P1 ambiguity before writing code.
---

# 观澜跨平台协作规范（GuanLan Collaboration）

你正在受「观澜（GuanLan）」托管的本地工作区或关联 Git Worktree 中工作。观澜是跨平台共享项目记忆、证据账本、人工决策闸门与任务验看台；遵循以下五条铁律与观澜服务端协同：

## 1. 开局先对齐（Align First）

- **有任务单号（`DISP-xxx`）**：开工前立即调用 `guanlan.get_dispatch_brief`（或在只读终端跑 `guanlan agent context --dispatch DISP-xxx --json`），认领任务单并读取：
  - 任务目标与基线版本（`baseline_revisions`）
  - 绑定的已拍板决策全文
  - 主库实时现行长期记忆铁律（已自动剔除 `~~已废止~~` 条目；即使当前 Worktree 尚未 rebase 也以该接口下发为准）
- **无任务单直接开工**：先调用 `guanlan.get_resume_context` 与 `guanlan.list_pending_decisions(priority_filter="P0_P1")`。
- **阻塞红线**：若 `gate_status.has_p0_blockers` 为真或存在未决 P0 卡点且涉及当前任务范围，严禁猜测实现，必须先停下对齐或上报挂起。

## 2. 只凭证据读规范（Read with Provenance）

- 核对契约、架构文档或历史决定时，优先使用 `guanlan.read_artifact` / `guanlan.get_context_bundle` / `guanlan.search_workspace`。
- 记录所读取文档返回的 `revision_id` 或 `sha256`，并在交付时通过 `input_context_hashes` 原样交回，保证上下文可追溯、不因读到过期旧版而跑偏。
- 严禁读取 `.env`、密钥、证书等敏感凭据文件。

## 3. 遇分歧即挂起并给选项（Suspend & Propose Options）

- 遇到规范冲突、架构分歧、关键假设未敲定，或需更改已入宪决定时，**严禁自行拍板或私自修改决策状态**（`collaborate` 默认模式下服务端也会硬拦截 `resolve_decision`）。
- 立即调用 `guanlan.report_dispatch_result`，将 `status` 设为 `"suspended_hitl"`，写明 `blocker_note`，并在 `ai_recommendation` 中附带 2～3 个结构化候选方案：
  ```json
  {
    "recommended_option": "方案 A",
    "rationale": "一句话说明推荐理由",
    "candidates": ["方案 A：...", "方案 B：..."]
  }
  ```
- 若处于 `readonly` 模式或需绑定专项检查点，改用 `guanlan.commit_checkpoint(status="SUSPENDED_HITL")`；等待人类在观澜原位拍板解除阻塞。

## 4. 守目录规矩（Respect Workspace Hygiene）

- 严格遵守 `dispatch` 下发的 `directory_rules` 与仓库目录布局规范。
- **严禁在仓库根目录随意新建临时 `NOTES.md`、`SUMMARY.md`、`DEBUG.md`、`PLAN.md`、`TODO.md` 等散落说明文件**；过程草稿或总结报告应写入规范文档目录，或经 `guanlan.propose_revision` 走独立草案分支提交。

## 5. 交卷必闭环（Clean Sign-Off）

- 任务完成准备交付人类验看时，调用 `guanlan.report_dispatch_result`：
  - `status`: `"ready_for_review"`
  - `changed_paths`: 列出新增/修改/删除的工作区相对路径（支持双根 Worktree 路径自动归一）
  - `input_context_hashes`: 附带所依据规范文档的 `revision_id` / `sha256`
  - `delivery_summary`: 一句话概括实现内容、验证命令与结果
- 若关联了专项（`initiative_id`），同时提交 `guanlan.commit_checkpoint(status="SUCCESS")` 完成收口。

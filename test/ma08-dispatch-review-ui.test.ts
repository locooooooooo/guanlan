import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import DispatchReviewDrawer from '../src/components/modals/DispatchReviewDrawer.tsx';
import ReviewBoardDrawer from '../src/components/ReviewBoardDrawer.tsx';
import HomeFocusStage from '../src/components/HomeFocusStage.tsx';
import type { DispatchDetailResponse, DispatchSummaryDto } from '../src/services/apiTypes.ts';
import type { FileRecord } from '../src/types/guanlan.ts';
import { buildFocusBubbleQueue } from '../src/utils/focusBubbles.ts';

function makeFile(relPath: string, fileId: string, revId = `${fileId}_r1`): FileRecord {
  const base = relPath.split('/').pop() ?? relPath;
  return {
    file_id: fileId,
    title: base,
    relative_path: relPath,
    folder: relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '.',
    format: base.endsWith('.md') ? 'md' : base.endsWith('.ts') ? 'ts' : 'other',
    role: 'doc',
    currentRevisionId: revId,
    updatedAt: '2026-12-07T00:00:00Z',
    revisions: [{ revisionId: revId, seq: 1, observedAt: '2026-12-07T00:00:00Z' }],
  } as unknown as FileRecord;
}

function makeDispatch(overrides: Partial<DispatchSummaryDto> = {}): DispatchSummaryDto {
  return {
    dispatch_id: 'DISP-042',
    seq_num: 42,
    initiative_id: 'init_01',
    title: '完成跨目录语义验看台',
    goal_summary: '完成四段式验看与散落文件整理',
    status: 'ready_for_review',
    target_platform: 'orca',
    agent_name: 'orca-agent',
    worktree_path: 'F:/wt/disp-042',
    branch: 'guanlan/disp-042-review',
    session_id: 'orca-sess-42',
    decision_ids: ['dec_01'],
    baseline_revisions: [
      {
        file_id: 'f_doc',
        rel_path: 'docs/plan.md',
        revision_id: 'f_doc_r1',
        sha256: 'hash1',
        seq: 1,
      },
    ],
    directory_rules: ['设计文档放在 docs/specs 目录'],
    changed_paths: [
      {
        rel_path: 'AGENTS.md',
        change_kind: 'modified',
        in_main_worktree: true,
        indexed_revision_id: 'f_agents_r2',
      },
      {
        rel_path: 'src/unmerged.ts',
        change_kind: 'modified',
        in_main_worktree: false,
        indexed_revision_id: 'f_unmerged_old_main',
      },
      {
        rel_path: 'PLAN_V2.md',
        change_kind: 'added',
        in_main_worktree: true,
        indexed_revision_id: 'f_plan_v2_r1',
      },
      {
        rel_path: 'package-lock.json',
        change_kind: 'modified',
        in_main_worktree: true,
        indexed_revision_id: null,
      },
    ],
    context_drift: [
      {
        rel_path: 'AGENTS.md',
        drift_type: 'stale_read',
        reported_hash: 'old_hash',
        expected_rev: 'f_agents_r2',
        actual_rev: 'f_agents_r2',
      },
    ],
    delivery_summary: '已完成核心改动并待验收',
    ai_recommendation: null,
    last_heartbeat_at_ms: 1765000000000,
    is_stalled: false,
    stalled_duration_secs: null,
    created_at_ms: 1765000000000,
    updated_at_ms: 1765000100000,
    ...overrides,
  };
}

test('DispatchReviewDrawer SSR: 呈现 stale_read 预警、未入主树诚实徽标（零伪造 Diff）、底噪折叠与散落文件整理条', () => {
  const dispatch = makeDispatch();
  const detail: DispatchDetailResponse = {
    ok: true,
    index_generation: 12,
    schema_degraded: false,
    dispatch,
    decisions: [
      {
        statement_id: 'stmt_1',
        decision_id: 'dec_01',
        code: 'P0',
        question: '是否启用双态诚实渲染',
        status: '已确认',
        doc_rel_path: 'docs/plan.md',
        quote: '启用双态诚实渲染',
      },
    ],
    constitution: {
      ok: true,
      index_generation: 12,
      source_path: 'AGENTS.md',
      revision_id: 'f_agents_r2',
      rules: [],
      markdown: '',
    },
    gate_status: {
      has_p0_blockers: false,
      pending_p0_count: 0,
      pending_p1_count: 0,
    },
  };

  const files = [
    makeFile('AGENTS.md', 'f_agents', 'f_agents_r2'),
    makeFile('src/unmerged.ts', 'f_unmerged', 'f_unmerged_old_main'),
    makeFile('PLAN_V2.md', 'f_plan_v2', 'f_plan_v2_r1'),
    makeFile('docs/specs/existing.md', 'f_existing', 'f_existing_r1'),
  ];

  const html = renderToStaticMarkup(
    React.createElement(DispatchReviewDrawer, {
      dispatchId: 'DISP-042',
      isOpen: true,
      onClose: () => {},
      files,
      initialDetail: detail,
      initialProposals: [],
      onOpenFileRevision: () => {},
    })
  );

  assert.ok(html.includes('data-dispatch-drift-banner="stale"'), '渲染 stale_read 高危横幅');
  assert.ok(html.includes('stale_read'));
  assert.ok(html.includes('data-dispatch-stray-bar'), '渲染 MA-09 散落新建文件建议条');
  assert.ok(html.includes('PLAN_V2.md'));
  assert.ok(html.includes('data-dispatch-noise-group'), '底噪文件必须默认折叠');
  assert.ok(html.includes('package-lock.json'));
  assert.ok(
    html.includes('data-honest-badge="unmerged_worktree"'),
    '未合入主工作树文件必须带诚实标识'
  );
  assert.ok(
    html.includes('未合入主工作树（Agent 上报变更）'),
    '不得伪造主库版本号冒充已合入改动'
  );

  const unmergedRowIdx = html.indexOf('data-dispatch-change-row="src/unmerged.ts"');
  const nextGroupIdx = html.indexOf('data-dispatch-noise-group', unmergedRowIdx);
  const unmergedSlice = html.slice(unmergedRowIdx, nextGroupIdx);
  assert.equal(
    unmergedSlice.includes('打开主库版本'),
    false,
    'in_main_worktree=false 行绝对禁止出现打开主库 Diff 按钮'
  );
});

test('DispatchReviewDrawer SSR: suspended_hitl 渲染 AI 预审建议胶囊与原位拍板表单', () => {
  const dispatch = makeDispatch({
    status: 'suspended_hitl',
    ai_recommendation: {
      summary: '推荐方案 A 以兼容老版本格式',
      preferred: '方案 A',
      candidates: ['方案 A', '方案 B'],
    },
  });
  const detail: DispatchDetailResponse = {
    ok: true,
    index_generation: 12,
    schema_degraded: false,
    dispatch,
    decisions: [],
    constitution: {
      ok: true,
      index_generation: 12,
      source_path: null,
      revision_id: null,
      rules: [],
      markdown: '',
    },
    gate_status: { has_p0_blockers: true, pending_p0_count: 1, pending_p1_count: 0 },
  };
  const html = renderToStaticMarkup(
    React.createElement(DispatchReviewDrawer, {
      dispatchId: 'DISP-042',
      isOpen: true,
      onClose: () => {},
      initialDetail: detail,
      initialProposals: [],
    })
  );
  assert.ok(html.includes('data-dispatch-hitl-card'));
  assert.ok(html.includes('预审建议（仅供参考'));
  assert.ok(html.includes('data-ai-rec-chip="0"'));
  assert.ok(html.includes('确认拍板'));
});

test('ReviewBoardDrawer & HomeFocusStage SSR: 任务单映射入 6 泳道与首页 handback 气泡', () => {
  const dispatches = [
    makeDispatch({ dispatch_id: 'DISP-10', status: 'ready_for_review' }),
    makeDispatch({
      dispatch_id: 'DISP-11',
      status: 'in_progress',
      is_stalled: true,
      stalled_duration_secs: 2400,
    }),
  ];
  const boardHtml = renderToStaticMarkup(
    React.createElement(ReviewBoardDrawer, {
      isOpen: true,
      onClose: () => {},
      board: null,
      loading: false,
      error: null,
      busyKey: null,
      notice: null,
      onRefresh: () => {},
      onJumpToStatement: () => {},
      onAcknowledgeStatement: () => {},
      onInspectDraft: () => {},
      onRepairOrphan: () => {},
      dispatches,
      onInspectDispatch: () => {},
    })
  );
  assert.ok(boardHtml.includes('data-board-dispatch-card="DISP-10"'));
  assert.ok(boardHtml.includes('data-board-dispatch-card="DISP-11"'));
  assert.ok(boardHtml.includes('待批阅回执 (1)'));
  assert.ok(boardHtml.includes('异常 · 待排查 (1)'));

  const bubbles = buildFocusBubbleQueue({
    files: [makeFile('AGENTS.md', 'f_agents')],
    dispatches: [makeDispatch({ dispatch_id: 'DISP-99', status: 'ready_for_review' })],
    handbackFiles: [],
    pendingDecisions: [],
    decisions: [],
    bursts: [],
    principleCount: 0,
    ruleWall: { activeCount: 0, newThisWeek: 0, carriers: [], rules: [] } as never,
    memoryEntries: [],
    memoryHint: null,
    timelineEntries: [],
    windowLabel: '今日',
  });
  assert.equal(bubbles[0].kind, 'handback');
  assert.equal(bubbles[0].brief.requiresDecision, true);

  const stageHtml = renderToStaticMarkup(
    React.createElement(HomeFocusStage, {
      bubbles,
      activeIndex: 0,
      clearedAll: false,
      decisions: [],
      totalPendingCount: 0,
      showMemorySeedHint: false,
      onSelectIndex: () => {},
      onAdvance: () => {},
      onPrev: () => {},
      onResetQueue: () => {},
      onOpenDoc: () => {},
      onOpenDecision: () => {},
      onInspectDispatch: () => {},
    })
  );
  assert.ok(stageHtml.includes('data-handback-inspect-dispatch="DISP-99"'));
  assert.ok(stageHtml.includes('打开 DISP-99 验看台'));
});

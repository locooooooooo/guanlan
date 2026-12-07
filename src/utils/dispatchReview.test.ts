import assert from 'node:assert/strict';
import test from 'node:test';
import type { DispatchSummaryDto, RevisionProposalRecord } from '../services/apiTypes.ts';
import {
  classifyDispatchDrift,
  detectStrayArtifactsForDispatch,
  extractAiRecommendation,
  groupAcceptedDispatchesByLocalDay,
  groupDispatchChanges,
  mapDispatchToReviewLane,
} from './dispatchReview.ts';

function makeDispatch(overrides: Partial<DispatchSummaryDto> = {}): DispatchSummaryDto {
  return {
    dispatch_id: 'DISP-001',
    seq_num: 1,
    initiative_id: 'init_01',
    title: '实现工作台协同验看',
    goal_summary: '完成 MA-08 验看台与 MA-09 整理',
    status: 'ready_for_review',
    target_platform: 'orca',
    agent_name: 'worker-1',
    worktree_path: 'F:/wt/disp-001',
    branch: 'guanlan/disp-001-review',
    session_id: 'sess_1',
    decision_ids: ['dec_1'],
    baseline_revisions: [
      {
        file_id: 'f_spec',
        rel_path: 'docs/spec.md',
        revision_id: 'f_spec_r1',
        sha256: 'abc',
        seq: 1,
      },
    ],
    directory_rules: ['设计文档放在 docs/specs 目录'],
    changed_paths: [],
    context_drift: [],
    delivery_summary: '完成改动汇总',
    ai_recommendation: null,
    last_heartbeat_at_ms: 1765000000000,
    is_stalled: false,
    stalled_duration_secs: null,
    created_at_ms: 1765000000000,
    updated_at_ms: 1765000100000,
    ...overrides,
  };
}

test('mapDispatchToReviewLane: 精确映射六泳道且失联优先标 unknown', () => {
  assert.equal(mapDispatchToReviewLane(makeDispatch({ status: 'suspended_hitl' })), 'pending_decision');
  assert.equal(mapDispatchToReviewLane(makeDispatch({ status: 'ready_for_review' })), 'awaiting_receipt');
  assert.equal(mapDispatchToReviewLane(makeDispatch({ status: 'issued' })), 'dispatchable');
  assert.equal(mapDispatchToReviewLane(makeDispatch({ status: 'in_progress' })), 'agent_running');
  assert.equal(mapDispatchToReviewLane(makeDispatch({ status: 'accepted' })), 'completed');
  assert.equal(mapDispatchToReviewLane(makeDispatch({ status: 'cancelled' })), null);
  assert.equal(
    mapDispatchToReviewLane(makeDispatch({ status: 'in_progress', is_stalled: true })),
    'unknown'
  );
});

test('classifyDispatchDrift: 严格区分 verified / concurrent / stale', () => {
  assert.equal(classifyDispatchDrift([]).level, 'verified');
  assert.equal(
    classifyDispatchDrift([
      {
        rel_path: 'docs/spec.md',
        drift_type: 'concurrent_update',
        reported_hash: 'h1',
        expected_rev: 'r1',
        actual_rev: 'r2',
      },
    ]).level,
    'concurrent'
  );
  const mixed = classifyDispatchDrift([
    {
      rel_path: 'docs/a.md',
      drift_type: 'concurrent_update',
      reported_hash: 'h1',
      expected_rev: 'r1',
      actual_rev: 'r2',
    },
    {
      rel_path: 'AGENTS.md',
      drift_type: 'stale_read',
      reported_hash: 'old',
      expected_rev: 'r2',
      actual_rev: 'r2',
    },
  ]);
  assert.equal(mixed.level, 'stale');
  assert.equal(mixed.staleItems.length, 1);
  assert.equal(mixed.concurrentItems.length, 1);
});

test('groupDispatchChanges: 五大角色序、底噪折叠与 in_main_worktree=false 严禁伪造 Diff', () => {
  const dispatch = makeDispatch({
    changed_paths: [
      { rel_path: 'src/auth.ts', change_kind: 'modified', in_main_worktree: false, indexed_revision_id: 'f_auth_old_main' },
      { rel_path: 'AGENTS.md', change_kind: 'modified', in_main_worktree: true, indexed_revision_id: 'f_agents_r2' },
      { rel_path: 'docs/spec.md', change_kind: 'modified', in_main_worktree: true, indexed_revision_id: 'f_spec_r2' },
      { rel_path: 'package-lock.json', change_kind: 'modified', in_main_worktree: true, indexed_revision_id: null },
    ],
  });
  const proposals: RevisionProposalRecord[] = [
    {
      draft_id: 'draft_1',
      file_id: 'f_spec',
      path: 'docs/spec.md',
      base_revision_id: 'f_spec_r1',
      proposed_content_hash: 'h2',
      draft_version_label: 'v2-draft',
      source: 'agent',
      status: 'proposed',
      conflict: false,
      note: 'agent proposal',
      created_at: '2026-12-07T00:00:00Z',
    },
  ];

  const grouped = groupDispatchChanges({ dispatch, proposals });
  assert.deepEqual(
    grouped.groups.map((g) => g.role),
    ['memory', 'contract', 'engineering']
  );
  assert.equal(grouped.noiseItems.length, 1);
  assert.equal(grouped.noiseItems[0].relPath, 'package-lock.json');

  const unmerged = grouped.groups.find((g) => g.role === 'engineering')?.items[0];
  assert.ok(unmerged);
  assert.equal(unmerged.renderState, 'unmerged_worktree');
  assert.equal(unmerged.canOpenMainDiff, false);
  assert.equal(unmerged.targetRevisionId, null);
  assert.equal(unmerged.honestBadge, '未合入主工作树（Agent 上报变更）');

  const draftItem = grouped.groups.find((g) => g.role === 'contract')?.items[0];
  assert.ok(draftItem);
  assert.equal(draftItem.renderState, 'draft');
  assert.equal(draftItem.draftId, 'draft_1');
});

test('detectStrayArtifactsForDispatch: 镜像 Rust 规则并剔除白名单与未合入项', () => {
  const items = detectStrayArtifactsForDispatch(
    [
      { rel_path: 'PLAN_V2.md', change_kind: 'added', in_main_worktree: true, indexed_revision_id: 'r1' },
      { rel_path: 'DEBUG_REPORT.md', change_kind: 'added', in_main_worktree: true, indexed_revision_id: 'r2' },
      { rel_path: 'README.md', change_kind: 'added', in_main_worktree: true, indexed_revision_id: 'r3' },
      { rel_path: 'draft_only.md', change_kind: 'added', in_main_worktree: false, indexed_revision_id: null },
    ],
    ['docs/specs/arch.md'],
    ['设计文档放在 docs/specs 目录']
  );
  assert.equal(items.length, 2);
  assert.equal(items[0].relPath, 'PLAN_V2.md');
  assert.equal(items[0].recommendedAction, 'move');
  assert.equal(items[0].recommendedDir, 'docs/specs');
  assert.equal(items[1].relPath, 'DEBUG_REPORT.md');
  assert.equal(items[1].recommendedAction, 'trash');
});

test('extractAiRecommendation & groupAcceptedDispatchesByLocalDay: 安全解析建议与按日归组', () => {
  const rec = extractAiRecommendation({
    summary: '建议采纳方案 B',
    preferred: '方案 B（SQLite）',
    candidates: ['方案 A', '方案 B（SQLite）'],
  });
  assert.equal(rec.preferred, '方案 B（SQLite）');
  assert.equal(rec.candidates[0], '方案 B（SQLite）');

  const byDay = groupAcceptedDispatchesByLocalDay([
    makeDispatch({ dispatch_id: 'DISP-10', status: 'accepted' }),
    makeDispatch({ dispatch_id: 'DISP-11', status: 'ready_for_review' }),
  ]);
  const keys = Object.keys(byDay);
  assert.equal(keys.length, 1);
  assert.equal(byDay[keys[0]][0].dispatch_id, 'DISP-10');
});

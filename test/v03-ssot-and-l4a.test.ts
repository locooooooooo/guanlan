import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DecisionRadar } from '../src/components/DecisionRadar';
import HomeView from '../src/components/HomeView';
import { buildDecisionRadarView } from '../src/utils/decisionLists';
import type { DecisionAssertion } from '../src/types/guanlan';

const ROOT = path.resolve(import.meta.dirname, '..');

function makePendingDecision(idx: number): DecisionAssertion {
  return {
    decision_id: `dec_${idx}`,
    code: `Q${String(idx).padStart(3, '0')}`,
    namespace: '测试项目 / 核心口径',
    question: `关键口径-${idx}`,
    status: '待确认',
    isCandidateOnly: false,
    options: ['方案A', '方案B'],
    recommendation: '方案A',
    impactBlocked: [`模块-${idx}`],
    impactAllowed: [],
    evidences: [],
    topic: `关键口径-${idx}`,
  };
}

test('DecisionRadar pill count matches the dropdown list it renders; server total only marks a lower bound', () => {
  const twoItems = [makePendingDecision(1), makePendingDecision(2)];
  const truncHtml = renderToStaticMarkup(
    React.createElement(DecisionRadar, {
      decisions: twoItems,
      unresolvedTotal: 288,
      onOpenDecision: () => {},
    }),
  );
  assert.match(truncHtml, /待拍板/);
  assert.match(truncHtml, />2\+</, '服务端总数高于已加载样本时徽标如实显示下界「2+」');
  assert.ok(!truncHtml.includes('>288<'), '不把服务端全库总数直接当徽标数字（避免与下拉列表口径分裂）');

  const fallbackHtml = renderToStaticMarkup(
    React.createElement(DecisionRadar, {
      decisions: twoItems,
      onOpenDecision: () => {},
    }),
  );
  assert.match(fallbackHtml, />2</);

  const zeroHtml = renderToStaticMarkup(
    React.createElement(DecisionRadar, {
      decisions: [],
      unresolvedTotal: 0,
      onOpenDecision: () => {},
    }),
  );
  assert.ok(zeroHtml.includes('>决策<') && zeroHtml.includes('>0<'), '未决为 0 时仍展示「决策」可见按钮标签');
});

test('收起的决策雷达只读徽标所需的状态，跳过证据与阻塞明细', () => {
  let detailReads = 0;
  const decisions = [1, 2, 3].map((idx) => ({
    ...makePendingDecision(idx),
    isCandidateOnly: idx === 3,
    get evidences() { detailReads += 1; return []; },
    get impactBlocked() { detailReads += 1; return []; },
  }));
  const html = renderToStaticMarkup(React.createElement(DecisionRadar, {
    decisions,
    unresolvedTotal: 8,
    onOpenDecision: () => {},
  }));
  assert.match(html, /aria-label="未决决策 2\+"/);
  assert.equal(detailReads, 0, '关闭的雷达不应分组证据或按阻塞数排序');
});

test('雷达三种视图排除候选，保留冲突优先、证据文档及无锚点组', () => {
  const decisions = [1, 2, 3, 4, 5].map(makePendingDecision);
  const [pending, conflict, decided, unknown, candidate] = decisions;
  pending.impactBlocked.push('第二个模块');
  conflict.status = '来源不一致';
  decided.status = '已确认';
  unknown.status = '未知';
  candidate.isCandidateOnly = true;
  for (const decision of [conflict, pending]) {
    decision.evidences = [{
      source_id: decision.decision_id, file_id: 'f1', revision_id: 'r1', relative_path: '议题.md',
      lineStart: 1, lineEnd: 1, observed_at: '2026-11-28T09:00:00+08:00',
      claimedStatus: decision.status, exactQuote: decision.question, note: '',
    }];
  }
  assert.deepEqual(buildDecisionRadarView(decisions, 'priority'), {
    mode: 'priority', conflicts: [conflict], pending: [pending], decided: [decided], unknown: [unknown],
  });
  assert.deepEqual(buildDecisionRadarView(decisions, 'doc'), {
    mode: 'doc', groups: [['议题.md', [pending, conflict]], ['', [decided, unknown]]],
  });
  assert.deepEqual(buildDecisionRadarView(decisions, 'review'), {
    mode: 'review', items: [conflict, pending],
  });
});

test('HomeView counts pending decisions from the same considered list as its card; server total stays off the home surface', () => {
  const twoItems = [makePendingDecision(1), makePendingDecision(2)];
  const html = renderToStaticMarkup(
    React.createElement(HomeView, {
      files: [],
      events: [],
      decisions: twoItems,
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      onOpenDecision: () => {},
    }),
  );
  assert.match(html, /当前有 2 项待你拍板/, '晨报计数与待拍板卡同源（已考虑列表口径）');
  assert.ok(html.includes('data-brief-pending-item'), '待拍板卡展示高优条目');
  assert.ok(!html.includes('288'), '首页不再展示服务端全库未决总数，杜绝「0 vs 列表」口径分裂');
});

test('useWorkspaceStore polls L4A by queue_depth > 0, reacts to SSE l4a notice, and wires SSOT unresolved_total', () => {
  const storeSrc = fs.readFileSync(path.join(ROOT, 'src/stores/useWorkspaceStore.tsx'), 'utf8');
  assert.ok(
    storeSrc.includes('decisionsUnresolvedTotal'),
    'useWorkspaceStore must track decisionsUnresolvedTotal',
  );
  assert.ok(
    storeSrc.includes('decisions_unresolved_total'),
    'useWorkspaceStore must hydrate decisions_unresolved_total from bootstrap',
  );
  const l4aStoreSrc = fs.readFileSync(path.join(ROOT, 'src/utils/l4aProgressStore.ts'), 'utf8');
  assert.ok(
    storeSrc.includes('isL4aProgressActive(progress)') &&
      l4aStoreSrc.includes('progress.queue_depth > 0'),
    'L4A active polling guard must check queue_depth > 0 so failed/skipped rows never cause infinite 0% polling',
  );
  assert.ok(
    storeSrc.includes("kinds.includes('l4a')"),
    'useWorkspaceStore must react to SSE l4a progress notices',
  );
  assert.ok(
    storeSrc.includes('toastManager.add'),
    'useWorkspaceStore must emit a completion toast when L4A finishes draining',
  );
});

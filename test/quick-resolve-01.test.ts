import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import QuickResolveForm from '../src/components/QuickResolveForm';
import { pickStatementForDecision } from '../src/utils/decisionBlocks';

const readSrc = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

const decisions = [
  {
    decision_id: 'dec_1',
    code: 'P1',
    question: '桌面端全局唤起热键统一采用什么？',
    status: '待确认',
    isCandidateOnly: false,
    options: ['** Alt+Space **', 'Ctrl+Space'],
    recommendation: 'Alt+Space，避开系统冲突',
    impactBlocked: ['s-1'],
    impactAllowed: [],
    evidences: [],
    topic: '',
  },
] as never;

test('pickStatementForDecision：decision_id 直配优先，行锚次之，找不到如实 null', () => {
  const items = [
    { statement_id: 'stmt_a', decision_id: 'dec_2', status: 'pending', line_start: 12 },
    { statement_id: 'stmt_b', decision_id: null, status: 'pending', line_start: 30 },
    { statement_id: 'stmt_c', decision_id: 'dec_1', status: 'confirmed', line_start: 7 },
  ];
  assert.equal(pickStatementForDecision(items, 'dec_1'), null, '已确认陈述不是待拍板目标');
  assert.equal(
    pickStatementForDecision(items, 'dec_2'),
    'stmt_a',
    'decision_id 直配'
  );
  assert.equal(
    pickStatementForDecision(items, 'dec_9', 30),
    'stmt_b',
    '行锚命中待确认陈述'
  );
  assert.equal(pickStatementForDecision(items, 'dec_9', 999), null, '行锚未命中如实 null');
});

test('QuickResolveForm SSR：方案胶囊可点、确认人必填、提交按钮带锚点', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuickResolveForm, {
      decision: decisions[0],
      decisions,
      onQuickResolved: () => {},
    })
  );
  assert.ok(html.includes('data-quick-resolve-form="dec_1"'), '表单锚点带决策 id');
  assert.ok(html.includes('Alt+Space'), '占位符清洗后的方案胶囊');
  assert.ok(!html.includes('**'), 'Markdown 星号不裸露');
  assert.ok(html.includes('推荐：'), '推荐语展示');
  assert.ok(html.includes('确认人（必填）'), '确认人必填占位');
  assert.ok(html.includes('data-quick-resolve-submit=""'), '提交按钮锚点');
});

test('接线（源码级）：雷达行与首页卡都有原位拍板入口，提交走 runQuickResolve 全链', () => {
  const radarSrc = readSrc('components/DecisionRadar.tsx');
  assert.ok(radarSrc.includes('data-quick-resolve-toggle='), '雷达行拍板开关');
  assert.ok(radarSrc.includes('<QuickResolveForm'), '行内挂轻表单');

  const cardsSrc = readSrc('components/HomeBriefCards.tsx');
  assert.ok(cardsSrc.includes('data-brief-quick-resolve='), '首页卡原位拍板开关');
  assert.ok(cardsSrc.includes('<QuickResolveForm'), '首页卡行内挂轻表单');

  const formSrc = readSrc('components/QuickResolveForm.tsx');
  assert.ok(formSrc.includes('runQuickResolve('), '提交走统一全链编排');
  const quickSrc = readSrc('utils/quickResolve.ts');
  for (const call of ["fetchStatements(", "postDecisionResolve(", "pollJobUntilSettled(", "extractJobBranch"]) {
    assert.ok(quickSrc.includes(call), `全链包含 ${call}`);
  }
  assert.ok(quickSrc.includes("cas_ok === false"), 'CAS 冲突如实返回 conflict');
});

test('接线（源码级）：首页把 onQuickResolved 一路传到台历原位表单，缺一环即失效', () => {
  const homeSrc = readSrc('components/HomeView.tsx');
  assert.ok(
    homeSrc.includes('onQuickResolved={handleQuickResolved}'),
    'HomeView 必须把 onQuickResolved 传给 DeskCalendarView（漏传则原位拍板入口整块消失）'
  );
  const deskSrc = readSrc('components/DeskCalendarView.tsx');
  assert.ok(
    deskSrc.includes('<QuickResolveForm') && deskSrc.includes('onQuickResolved={onQuickResolved}'),
    'DeskCalendarView 必须把 onQuickResolved 传给 QuickResolveForm'
  );
  const viewsSrc = readSrc('components/app/AppMainViews.tsx');
  assert.ok(viewsSrc.includes('onQuickResolved={(p) =>'), 'AppMainViews 接线（适配 statementId 后转给 store）');
  const appSrc = readSrc('App.tsx');
  const modalsSrc = readFileSync(new URL('../src/components/app/AppModalsStack.tsx', import.meta.url), 'utf8');
  assert.ok(modalsSrc.includes('onCopyHandoff={ctx.handleCopyHandoff}'), '增量任务单复制从顶栏移入交棒抽屉');
});

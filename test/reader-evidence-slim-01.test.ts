import assert from 'node:assert/strict';
import { test } from 'node:test';
import React from 'react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import DiffSummaryCard from '../src/components/DiffSummaryCard';
import type { DiffResult } from '../src/services/apiTypes';

const readSrc = (rel: string) =>
  readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');

function diffResultOf(counts: [number, number, number]): DiffResult {
  const [added, resolved, changed] = counts;
  return {
    ok: true,
    summary: {
      headline: '',
      items: [
        { label: '新增交付项', count: added, sign: '+' },
        { label: '关闭未决事项', count: resolved, sign: '-' },
        { label: '修改接口契约', count: changed, sign: '~' },
      ],
    },
  } as unknown as DiffResult;
}

test('DiffSummaryCard：三项指标全为 0 时整行隐藏，不再渲染无信息量的数字占位', () => {
  const zeroHtml = renderToStaticMarkup(
    React.createElement(DiffSummaryCard, {
      result: diffResultOf([0, 0, 0]),
      loading: false,
      error: null,
    })
  );
  assert.ok(zeroHtml.includes('data-diff-summary-card=""'), '卡片本体保留（headline/error 仍有位）');
  assert.ok(!zeroHtml.includes('data-diff-metric'), '全零时不渲染任何指标项');
  assert.ok(!zeroHtml.includes('+0'), '不出现 +0 占位');

  const nonZeroHtml = renderToStaticMarkup(
    React.createElement(DiffSummaryCard, {
      result: diffResultOf([2, 0, 0]),
      loading: false,
      error: null,
    })
  );
  assert.ok(nonZeroHtml.includes('+2 新增交付项'), '有真实变更时指标照常展示');
});

test('阅读器：对比与历史快照合并为单一「版本演进」入口；关系明细默认收起、连线点击就近浮出证据', () => {
  const chromeSrc = readSrc('components/reader/readerChromeSections.tsx');
  assert.ok(chromeSrc.includes('版本演进 ('), '合并后的单一入口存在');
  assert.ok(!chromeSrc.includes('历史快照 ('), '旧「历史快照」入口退役');
  assert.ok(
    chromeSrc.includes("hasReadBaseline && canCompareSinceRead && unreadStatus.isUnread\n                      ? 'diff_since_read'"),
    '有未读基线时版本演进默认落到「与上次阅读比较」'
  );

  const relationsSrc = readSrc('components/reader/readerRelationsSection.tsx');
  assert.ok(relationsSrc.includes('data-relation-details-toggle=""'), '关系明细折叠开关存在');
  assert.ok(
    relationsSrc.includes('useState(false)'),
    '关系明细默认收起（先摘要后原文）'
  );
  assert.ok(
    relationsSrc.includes('data-relation-selected-evidence=""'),
    '点击连线就近浮出该条证据'
  );
  assert.ok(
    relationsSrc.includes('seenEdgeKeys') === false,
    '关系图去重落在 buildLocalRelationGraph（本文件不重复实现）'
  );

  const engineSrc = readSrc('utils/guanlanEngine.ts');
  assert.ok(engineSrc.includes("const dedupeKey = `${edge.source_id}|${edge.target_id}|${edge.type}|${edge.isInferred}|${edge.label}|${locatorKey}`;"),
    '关系边按物理链接 (source,target,type,label,locator) 去重');
});

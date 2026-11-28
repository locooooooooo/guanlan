import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  buildSpatialNavCards,
  resolveActiveSpatialCard,
} from '../src/components/graph/useCanvasSpatialNav';
import { TopHeader } from '../src/components/TopHeader';
import { EMPTY_WORKSPACE_CONFIG } from '../src/stores/useWorkspaceStore';
import DailyReviewStream from '../src/components/DailyReviewStream';
import type { FileRecord, TimelineEvent } from '../src/types/guanlan';
import { buildDailyReviewStream } from '../src/utils/dailyReview';

function makeEvent(id: string, fileId: string, extra: Partial<TimelineEvent> = {}): TimelineEvent {
  return {
    event_id: id,
    kind: 'modified',
    file_id: fileId,
    revision_id: `${fileId}_r1`,
    observed_at: '2026-11-21T08:00:00Z',
    source_time: '2026-11-21T08:00:00Z',
    topic_lane: 'docs',
    headline: `更新 ${id}`,
    detail: '变更细节',
    ...extra,
  };
}

function makeFile(fileId: string, relPath: string): FileRecord {
  return {
    file_id: fileId,
    relative_path: relPath,
    title: relPath.split('/').pop() || relPath,
    folder: relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '.',
    format: 'md',
    role: '方案',
    roleProvenance: '来自路径',
    topics: [],
    coverage: 'full_text',
    current_revision_id: `${fileId}_r1`,
    revisions: [
      {
        revision_id: `${fileId}_r1`,
        file_id: fileId,
        versionNumber: 1,
        observed_at: '2026-11-21T08:00:00Z',
        content_sha256: `sha_${fileId}`,
        sizeBytes: 128,
        snapshotAvailable: true,
        summaryNote: '首版',
      },
    ],
  };
}

test('useCanvasSpatialNav：构建事件卡 + 富预览卡真实世界中心坐标，富卡选中优先解析', () => {
  const cards = buildSpatialNavCards({
    subAgentCards: [
      { id: 'ev_card_1', fileId: 'f1', revisionId: 'r1' } as never,
      { id: 'ev_card_2', fileId: 'f2', revisionId: 'r2' } as never,
      { id: 'ev_card_3', fileId: 'f3', revisionId: 'r3' } as never,
    ],
    isFanOutCollapsed: true,
    canvasLayoutMode: 'xray',
    nodePositions: {
      ev_card_1: { x: 600, y: 120 },
      ev_card_2: { x: 600, y: 260 },
      ev_card_3: { x: 600, y: 400 },
    },
    defaultPositions: {},
    leftSourceNodes: [{ id: 'src_1', fileId: 'f_src', x: 100, y: 200 }],
    packageLayouts: [
      {
        pkgId: 'pkg_alpha',
        x: 300,
        y: 782,
        docs: [{ fileId: 'f_rich_1' }, { fileId: 'f_rich_2' }],
      },
    ],
  });

  const c3 = cards.find((c) => c.id === 'ev_card_3');
  assert.equal(c3?.hiddenInFold, true);

  const r1 = cards.find((c) => c.fileId === 'f_rich_1');
  const r2 = cards.find((c) => c.fileId === 'f_rich_2');
  assert.ok(r1 && r2);
  assert.ok(r1.x > 300 && r1.y > 782);
  assert.ok(r2.x > r1.x);

  const activeRich = resolveActiveSpatialCard(cards, 'ev_card_1', 'f_rich_2', 'f_rich_2');
  assert.equal(activeRich?.fileId, 'f_rich_2');
  assert.equal(activeRich?.kind, 'rich');
});

test('TopHeader ? 快捷键速查浮层 SSR：关闭态零 DOM，展开态含完整键位与来源栈说明', () => {
  const baseProps = {
    activeTab: 'panorama' as const,
    onSelectTab: () => {},
    searchQuery: '',
    onSearchChange: () => {},
    searchHits: [],
    onSelectSearchHit: () => {},
    unreadFilesCount: 0,
    contextBasketCount: 0,
    eventCount: 2,
    decisions: [],
    onOpenDecision: () => {},
    config: EMPTY_WORKSPACE_CONFIG,
    dataSource: 'real' as const,
    scanSummary: '',
    dataError: '',
    files: [],
    sidebarFilters: {
      quickScope: 'all' as const,
      folder: 'all',
      semanticRole: 'all' as const,
      role: 'all' as const,
      topic: 'all',
    },
    onUpdateSidebarFilters: () => {},
    onResetSidebarFilters: () => {},
    libraryMode: 'read' as const,
    onLibraryModeChange: () => {},
    onOpenSettings: () => {},
    onOpenMcpConsole: () => {},
    onOpenContextDrawer: () => {},
  };

  const closedHtml = renderToStaticMarkup(
    React.createElement(TopHeader, { ...baseProps, helpOpen: false })
  );
  assert.equal(closedHtml.includes('data-testid="shortcut-cheatsheet-popover"'), false);

  const openHtml = renderToStaticMarkup(
    React.createElement(TopHeader, { ...baseProps, helpOpen: true })
  );
  assert.ok(openHtml.includes('data-testid="shortcut-cheatsheet-popover"'));
  assert.ok(openHtml.includes('data-esc-layer="open"'));
  for (const snippet of [
    'J / K',
    'H / L',
    'Alt + ↑↓←→',
    'Space',
    'Enter',
    'Ctrl + Z',
    'Ctrl + Shift + Z',
    '按来源栈返回',
    '减少动态效果',
  ]) {
    assert.ok(openHtml.includes(snippet), `速查浮层缺少文本：${snippet}`);
  }
});

test('DailyReviewStream SSR：按日摘要条 + 展开三轨卡 + 查看证据入口，卡面无内部哈希', () => {
  const f1 = makeFile('f1', '01-方案文档/产品需求与任务包/Win32兼容/方案.md');
  const events = [
    makeEvent('ev_alpha', 'f1', { headline: '完成 Win32 路径兼容调整' }),
    makeEvent('ev_dec', 'f1', {
      kind: 'decision_raised',
      decision_id: 'dec_1',
      headline: '热键待确认',
    }),
  ];
  const decisions = [
    {
      decision_id: 'dec_1',
      code: 'P1',
      question: '热键统一采用什么？',
      status: '待确认',
      isCandidateOnly: false,
      options: [],
      recommendation: '',
      impactBlocked: [],
      impactAllowed: [],
      evidences: [],
      topic: '',
    } as never,
  ];
  const stream = buildDailyReviewStream({ events, decisions, files: [f1] });
  const html = renderToStaticMarkup(
    React.createElement(DailyReviewStream, {
      days: stream,
      unit: 'day',
      defaultExpandedKeys: stream.map((d) => d.key),
      onOpenFile: () => {},
      onOpenDecision: () => {},
    })
  );
  assert.ok(html.includes('data-review-day'), '按日摘要条锚点');
  assert.ok(html.includes('完成 Win32 路径兼容调整'), '迭代包 headline 展示');
  assert.ok(html.includes('热键统一采用什么？'), '拍板议题展示');
  assert.ok(html.includes('查看证据'), '证据入口');
  assert.ok(!html.includes('f_'), '卡面不出现内部文件哈希');
});

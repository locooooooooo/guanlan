import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { applyAppTheme, canvasThemeForAppTheme } from '../src/stores/appThemeStore';
import { getCanvasTheme } from '../src/utils/canvasThemeStore';
import { computeDynamicTrunkEndY } from '../src/components/graph/geometry';
import CanvasPillToolbar from '../src/components/canvas/CanvasPillToolbar';
import { AtlasView } from '../src/components/AtlasView';
import {
  buildMarkdownBlocks,
  type MarkdownLinkIndex,
} from '../src/components/reader/readerMarkdownModel';
import { ReaderView } from '../src/components/ReaderView';
import type { FileRecord } from '../src/types/guanlan';

function readSrc(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');
}

function makeFile(overrides: Partial<FileRecord> & { file_id: string; relative_path: string }): FileRecord {
  const revId = `rev_${overrides.file_id}`;
  return {
    file_id: overrides.file_id,
    relative_path: overrides.relative_path,
    title: overrides.title ?? overrides.relative_path.split('/').pop() ?? overrides.file_id,
    format: overrides.format ?? 'md',
    folder: overrides.folder ?? '.',
    role: overrides.role ?? '概览',
    roleProvenance: overrides.roleProvenance ?? 'default',
    topics: overrides.topics ?? [],
    coverage: overrides.coverage ?? 'full_text',
    current_revision_id: revId,
    revisions: overrides.revisions ?? [
      {
        revision_id: revId,
        file_id: overrides.file_id,
        versionNumber: 1,
        content_sha256: `sha_${overrides.file_id}`,
        observed_at: '2026-12-01T10:00:00+08:00',
        source_time: '2026-12-01',
        sizeBytes: 512,
        snapshotAvailable: true,
        summaryNote: '',
        markdownContent: '',
      },
    ],
  } as unknown as FileRecord;
}

test('风格统一管理：全站主题与画布主题双向联动，避免外浅内暗割裂', () => {
  assert.equal(canvasThemeForAppTheme('light'), 'xray-light');
  assert.equal(canvasThemeForAppTheme('dark'), 'xray-dark');

  applyAppTheme('dark', false);
  assert.equal(getCanvasTheme(), 'xray-dark', '切到深色全站主题时画布同步到夜航');

  applyAppTheme('light', false);
  assert.equal(getCanvasTheme(), 'xray-light', '切回浅色全站主题时画布同步到纸面');

  const storeSrc = readSrc('stores/useWorkspaceStore.tsx');
  assert.ok(
    storeSrc.includes("applyAppTheme(next === 'xray-dark' ? 'dark' : 'light')"),
    '星图画布切换夜航/纸面时同步驱动全站主题'
  );
  const machineSrc = readSrc('components/DocumentTimeMachineView.tsx');
  assert.ok(
    machineSrc.includes("applyAppTheme(next === 'xray-dark' ? 'dark' : 'light')"),
    '时光机画布切换夜航/纸面时同样同步驱动全站主题'
  );
});

test('全局星图：默认恢复司辰立绘且画布默认启用抓手工具', () => {
  const nodesSrc = readSrc('components/graph/GraphSceneNodes.tsx');
  assert.ok(
    nodesSrc.includes('chronosSliderOpen && (') && nodesSrc.includes('<ChronosMascotNode'),
    'GraphSceneNodes 按 chronosSliderOpen 渲染司辰立绘'
  );

  const ctrlSrc = readSrc('components/graph/useGraphCanvasController.tsx');
  assert.ok(
    ctrlSrc.includes("useState<'pointer' | 'pan'>('pan')"),
    '全局星图默认画布工具应为抓手（pan）'
  );

  const dockHtml = renderToStaticMarkup(
    React.createElement(CanvasPillToolbar, {
      tool: 'pan',
      onToolChange: () => {},
      versionView: 'latest',
      onVersionViewChange: () => {},
      chronosSliderOpen: true,
      onToggleChronosSlider: () => {},
      onAddContext: () => {},
      onShowShortcuts: () => {},
      viewSettingsOpen: false,
      onToggleViewSettings: () => {},
      zoomPercent: 100,
      onZoomIn: () => {},
      onZoomOut: () => {},
      onResetView: () => {},
      legendOpen: false,
      onToggleLegend: () => {},
    })
  );
  assert.ok(
    dockHtml.includes('data-cv-pill-btn="tool"') &&
      dockHtml.includes('aria-pressed="true"') &&
      dockHtml.includes('抓手'),
    '底部 Dock 在默认抓手态下显示「抓手」并标记激活态'
  );
});

test('司辰时间轴：主干长度按活跃日与空档日数量动态伸缩，不再固定 640', () => {
  const oneDay = computeDynamicTrunkEndY({
    trunkStartY: 106,
    activeTickCount: 1,
    emptyTickCount: 0,
    safeEndY: 640,
  });
  const threeActiveFiveEmpty = computeDynamicTrunkEndY({
    trunkStartY: 106,
    activeTickCount: 3,
    emptyTickCount: 5,
    safeEndY: 640,
  });
  const eightActive = computeDynamicTrunkEndY({
    trunkStartY: 106,
    activeTickCount: 8,
    emptyTickCount: 2,
    safeEndY: 640,
  });
  const denseTwentyDays = computeDynamicTrunkEndY({
    trunkStartY: 106,
    activeTickCount: 20,
    emptyTickCount: 4,
    safeEndY: 640,
  });

  assert.ok(oneDay < threeActiveFiveEmpty, '少量活跃日比多日刻度更紧凑');
  assert.ok(threeActiveFiveEmpty < 520, '3 个活跃日 + 5 个空档不再强拉到 640');
  assert.equal(eightActive, 640, '中等密度在安全净距内对齐 safeEndY');
  assert.ok(denseTwentyDays > 640, '大量活跃日向下动态延展，不挤扁刻度');

  const ctrlSrc = readSrc('components/graph/useGraphCanvasController.tsx');
  assert.ok(
    ctrlSrc.includes('computeDynamicTrunkEndY({'),
    '星图控制器须通过 computeDynamicTrunkEndY 派生主干底界'
  );
});

test('资料抽屉：目录名与份数居首行、未读与入库日期居次行且均禁止折行', () => {
  const files = Array.from({ length: 12 }, (_, idx) =>
    makeFile({
      file_id: `f_${idx}`,
      relative_path: idx < 10 ? `src/utils/mod_${idx}.ts` : `docs/guide_${idx}.md`,
      folder: idx < 10 ? 'src/utils' : 'docs',
      format: idx < 10 ? 'ts' : 'md',
    })
  );
  const html = renderToStaticMarkup(
    React.createElement(AtlasView, {
      variant: 'embedded',
      files,
      readingStates: {},
      onOpenFile: () => {},
      activeFileId: 'f_0',
    })
  );
  assert.ok(
    html.includes('data-folder-card-count="10"') && html.includes('10 份'),
    '资料抽屉卡片独立展示目录份数'
  );
  assert.ok(
    html.includes('data-folder-card-date=""') && html.includes('入库于 2026-12-01'),
    '资料抽屉保留入库日期前缀并带独立锚点'
  );
  assert.ok(
    html.includes('grid-cols-[repeat(auto-fill,minmax(244px,1fr))]'),
    '资料抽屉采用自适应等宽栅格，为文字留足横向空间'
  );
  const dateMatch = /data-folder-card-date=""[^>]*class="([^"]+)"/.exec(html);
  assert.ok(
    dateMatch?.[1]?.includes('whitespace-nowrap') && dateMatch[1].includes('shrink-0'),
    '入库日期禁止折行断字'
  );
});

test('Markdown 安全 HTML 规则：解析 <p align="center"> 与 <img ... />，保留代码反引号字面', () => {
  const iconFile = makeFile({
    file_id: 'f_icon',
    relative_path: 'native/crates/guanlan-desktop/icons/128x128@2x.png',
    folder: 'native/crates/guanlan-desktop/icons',
    format: 'png',
  });
  const readmeContent = [
    '<p align="center">',
    '  <img src="native/crates/guanlan-desktop/icons/128x128@2x.png" width="96" height="96" alt="Guanlan" />',
    '</p>',
    '',
    '<!-- 内部注释不渲染 -->',
    '',
    '# Guanlan (观澜)',
    '',
    '支持保留反引号内的 `<p align="center">` 与泛型 `Array<string>`，以及 <strong>加粗</strong> 与 <em>斜体</em>。',
  ].join('\n');
  const readmeFile = makeFile({
    file_id: 'f_readme',
    relative_path: 'README.en.md',
    title: 'README.en',
    format: 'md',
    revisions: [
      {
        revision_id: 'rev_readme',
        file_id: 'f_readme',
        versionNumber: 2,
        content_sha256: 'sha_readme',
        observed_at: '2026-12-01T10:00:00+08:00',
        source_time: '2026-12-01',
        sizeBytes: readmeContent.length,
        snapshotAvailable: true,
        summaryNote: '',
        markdownContent: readmeContent,
      },
    ],
  });

  const linkIndex: MarkdownLinkIndex = {
    files: [readmeFile, iconFile],
    sourceFilePath: readmeFile.relative_path,
    exactPath: new Map([
      [readmeFile.relative_path, readmeFile],
      [iconFile.relative_path, iconFile],
    ]),
    firstExactIdx: new Map([
      [readmeFile.relative_path, 0],
      [iconFile.relative_path, 1],
    ]),
    resolveCache: new Map(),
  };
  const blocks = buildMarkdownBlocks(readmeContent, linkIndex);

  assert.equal(blocks[0]?.kind, 'p');
  if (blocks[0]?.kind === 'p') {
    assert.equal(blocks[0].align, 'center');
    assert.equal(blocks[0].parts.length, 1);
    assert.equal(blocks[0].parts[0].kind, 'image');
    if (blocks[0].parts[0].kind === 'image') {
      assert.equal(blocks[0].parts[0].src, 'native/crates/guanlan-desktop/icons/128x128@2x.png');
      assert.equal(blocks[0].parts[0].alt, 'Guanlan');
      assert.equal(blocks[0].parts[0].width, 96);
      assert.equal(blocks[0].parts[0].height, 96);
    }
  }
  assert.equal(blocks.some((b) => 'excerpt' in b && b.excerpt.includes('内部注释')), false, 'HTML 注释不渲染');

  const noop = () => {};
  const html = renderToStaticMarkup(
    React.createElement(ReaderView, {
      files: [readmeFile, iconFile],
      activeFile: readmeFile,
      pinnedRevisionId: 'rev_readme',
      onChangeRevision: noop,
      subMode: 'read' as const,
      onChangeSubMode: noop,
      onMarkReadHere: noop,
      onMarkFullyRead: noop,
      onScrollProgress: noop,
      onToggleBookmark: noop,
      onNavigateLinkedFile: noop,
      returnBreadcrumb: null,
      onFollowReturnBreadcrumb: noop,
      decisions: [],
      relations: [],
      onSelectDecision: noop,
      onAddEvidencePointer: noop,
      indexGeneration: 0,
    } as never)
  );

  assert.ok(html.includes('data-markdown-figure=""'), '居中 HTML 图片走 figure 卡片渲染');
  assert.ok(html.includes('width="96"') && html.includes('height="96"'), '保留图片显式宽高尺寸');
  assert.ok(!html.includes('&lt;p align=&quot;center&quot;&gt;\n'), '顶部不再裸露原始 <p align="center"> 段落');
  assert.ok(!html.includes('&lt;img src='), '不再裸露原始 <img ... /> 文本');
  assert.ok(html.includes('<code>&lt;p align=&quot;center&quot;&gt;</code>') || html.includes('&lt;p align=&quot;center&quot;&gt;'), '反引号代码片段中的 HTML 字面保真');
  assert.ok(html.includes('<em class="italic">斜体</em>'), '行内 <em> 转为斜体渲染');
});

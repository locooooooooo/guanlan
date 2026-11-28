import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import HomeView from '../src/components/HomeView';
import HomeBriefCards from '../src/components/HomeBriefCards';
import { AppBanners } from '../src/components/app/AppBanners';
import GlassSkeleton, {
  ChronosEmptyState,
  ChronosLineArt,
  skeletonLineWidths,
} from '../src/components/ui/GlassSkeleton';
import ReadingIsland, {
  IslandRing,
  ReadingIslandPanel,
  islandRingDashOffset,
} from '../src/components/ReadingIsland';
import { TopHeader } from '../src/components/TopHeader';
import { EMPTY_WORKSPACE_CONFIG } from '../src/stores/useWorkspaceStore';
import type { WorkspaceStoreCtx } from '../src/stores/useWorkspaceStore';
import type { FileRecord, ReadingState, WorkspaceConfig } from '../src/types/guanlan';
import { computeReadingIslandStats } from '../src/utils/readingIslandStats';


function readSrc(path: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${path}`, import.meta.url)), 'utf8');
}

const noop = (): void => {};

function renderHome(overrides: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(HomeView, {
      files: [],
      events: [],
      decisions: [],
      onOpenDoc: noop,
      onOpenPackageBoard: noop,
      onOpenPanorama: noop,
      ...overrides,
    })
  );
}

test('接线（源码级）：首页晨报与三卡接线，首页不消费服务端全库未决总数；日历→星图直跳仍走锁定语义', () => {
  const homeSrc = readSrc('components/HomeView.tsx');
  assert.ok(homeSrc.includes('<HomeBriefCards'), '首页三张递进主卡挂载');
  assert.ok(homeSrc.includes('buildMorningBriefLine'), '晨报句来自纯函数（零内联拼接）');
  assert.ok(
    !homeSrc.includes('decisionsUnresolvedTotal'),
    '首页不消费服务端全库未决总数，计数与卡片同源'
  );

  const viewsSrc = readSrc('components/app/AppMainViews.tsx');
  assert.ok(
    viewsSrc.includes('onOpenDecision={handleOpenDecisionReference}'),
    '拍板原文依据入口接线'
  );
  assert.ok(viewsSrc.includes('handleJumpFromCalendarToStarMap'), '日历→星图直跳契约保留');
  const calHandler = viewsSrc.slice(viewsSrc.indexOf('const handleJumpFromCalendarToStarMap'));
  assert.ok(
    calHandler.includes('handleSelectCanvasDate(date);'),
    '日历侧既有直跳契约（calendar→starmap）原样保留'
  );
});


test('交错入场节奏：首页区块 --glx-stagger 递进（0,1,2，晨报/三卡/阶段健康度）', () => {
  const html = renderHome();
  const staggers = [...html.matchAll(/--glx-stagger:(\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual(
    staggers,
    [0, 1, 2],
    '问候头/三卡/阶段健康度 依序递进，无并列拍'
  );
  assert.ok(html.includes('glx-hero-reveal'), '区块入场复用既有 glx-hero-reveal 预设');
});


test('动效契约：首页两文件引用的 glx-* 类全部「声明 + reduce 降级」双登记；零内联 animation', () => {
  const motionCss = readFileSync(
    fileURLToPath(new URL('../src/styles/motion.css', import.meta.url)),
    'utf8'
  );
  const reduceSection = motionCss.slice(
    motionCss.indexOf('@media (prefers-reduced-motion: reduce)')
  );
  const used = new Set<string>();
  for (const src of [readSrc('components/HomeView.tsx'), readSrc('components/HomeBriefCards.tsx')]) {
    for (const m of src.matchAll(/(?<![-\w])glx-[a-z0-9-]+/g)) used.add(m[0]);
  }
  for (const cls of used) {
    assert.ok(motionCss.includes(`.${cls}`), `motion.css 应声明 .${cls}`);
    assert.ok(reduceSection.includes(`.${cls}`), `prefers-reduced-motion 应降级 .${cls}`);
  }
  const cardsSrc = readSrc('components/HomeBriefCards.tsx');
  assert.ok(!cardsSrc.includes('animation:'), '三卡零内联 animation（复用共享层预设）');
  assert.ok(
    cardsSrc.includes('motion-safe:transition-transform'),
    '展开指示用 motion-safe 门控的组件侧变换'
  );
  assert.ok(!motionCss.includes('chronos'), 'motion.css 零 chronos 私类');
});


test('令牌纪律：三卡语义色只取 --sem-* 与中性令牌，零 will-change 零裸紫', () => {
  const cardsSrc = readSrc('components/HomeBriefCards.tsx');
  assert.ok(cardsSrc.includes('var(--sem-decision'), '决策卡锚定琥珀');
  assert.ok(cardsSrc.includes('var(--sem-iteration'), '迭代卡锚定青蓝');
  assert.ok(cardsSrc.includes('var(--sem-memory'), '记忆卡锚定松石绿');
  assert.ok(!cardsSrc.includes('var(--accent-iris)'), '三卡正文禁 iris 裸值（4.17 禁作文字）');
  assert.ok(!cardsSrc.includes('will-change'), '三卡零 will-change');
  const homeSrc = readSrc('components/HomeView.tsx');
  assert.ok(!homeSrc.includes('will-change'), 'HomeView 零 will-change');
});




test('骨架行宽纯函数：首行满宽逐行收窄（56% 下限），0/负数/NaN/∞ 单行兜底', () => {
  assert.deepEqual(skeletonLineWidths(3), ['100%', '89%', '78%'], '首行满宽、步长 11% 递减');
  assert.deepEqual(skeletonLineWidths(1), ['100%']);

  const long = skeletonLineWidths(6);
  assert.equal(long.length, 6);
  assert.equal(long[long.length - 1], '56%', '尾行收在下限 56%（长骨架不缩成发丝）');
  assert.equal(long[3], '67%', '触底前严格递减');
  for (let i = 1; i < long.length; i += 1) {
    const prev = Number.parseInt(long[i - 1], 10);
    const cur = Number.parseInt(long[i], 10);
    assert.ok(prev >= cur, `第 ${i} 行单调不增`);
    assert.ok(cur >= 56, `第 ${i} 行不低于下限 56%`);
  }

  assert.deepEqual(skeletonLineWidths(0), ['100%'], '0 行单行兜底');
  assert.deepEqual(skeletonLineWidths(-2), ['100%'], '负数单行兜底');
  assert.deepEqual(skeletonLineWidths(Number.NaN), ['100%'], 'NaN 单行兜底不炸');
  assert.deepEqual(skeletonLineWidths(Number.POSITIVE_INFINITY), ['100%'], '∞ 单行兜底不炸');
});


test('GlassSkeleton SSR：琉璃条 + glx-skeleton 流光载体 + aria-hidden 纯视觉占位；头像位变体', () => {
  const html = renderToStaticMarkup(createElement(GlassSkeleton, { lines: 3 }));
  assert.ok(html.includes('data-glass-skeleton=""'), '骨架容器锚点');
  assert.ok(html.includes('aria-hidden="true"'), '纯视觉占位（诚实播报归调用方 role=status）');
  assert.equal(
    html.split('glx-skeleton block').length - 1,
    3,
    '3 行琉璃条全部挂 glx-skeleton 流光载体'
  );
  assert.ok(html.includes('width:100%'), '首行满宽 inline 视觉量');
  assert.ok(html.includes('width:89%') && html.includes('width:78%'), '行宽由纯函数决定');
  assert.ok(
    html.includes('color-mix(in_srgb,currentColor_14%'),
    '条底随容器文字色 tint（壳层/纸面/夜航三语境轨道均可见，固定白条在浅纸面隐形）'
  );
  assert.ok(!html.includes('animate-spin'), '骨架本体零旋转零动画（流光是 CSS 伪元素层）');

  const avatar = renderToStaticMarkup(createElement(GlassSkeleton, { lines: 2, avatar: true }));
  assert.equal(avatar.split('glx-skeleton block').length - 1, 4, '头像位（圆 + 短题行）+ 2 行');
  assert.ok(avatar.includes('h-9 w-9'), '头像位圆形占位');

  const src = readSrc('components/ui/GlassSkeleton.tsx');
  const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.ok(!codeOnly.includes('will-change'), '零 will-change');
  assert.ok(!codeOnly.includes('background-position'), '流光禁 background-position（布局式流光违契约）');
  assert.ok(!codeOnly.includes('var(--ink-faint)'), '空态文字禁 --ink-faint（<24px 红线）');
});

test('司辰线稿空态 SSR：单点双圈涟漪线稿（澜青桥色）+ 诚实句双层文字，纯静态零动画', () => {
  const html = renderToStaticMarkup(
    createElement(ChronosEmptyState, { title: '暂无沉淀', hint: '首个版本入库后点亮' })
  );
  assert.ok(html.includes('data-chronos-empty=""'), '空态容器锚点');
  assert.ok(html.includes('data-chronos-lineart=""'), '线稿锚点');
  assert.ok(html.includes('var(--canvas-bridge)'), '线稿走澜青桥色（空态语法）');
  assert.ok(html.includes('opacity="0.31"') && html.includes('opacity="0.59"'), '双圈衰减 α .59/.31');
  assert.ok(html.includes('暂无沉淀') && html.includes('首个版本入库后点亮'), '诚实句透传');
  assert.ok(html.includes('var(--ink-strong)') && html.includes('var(--ink-soft)'), '文字双层 AA 档');
  const lineArt = renderToStaticMarkup(createElement(ChronosLineArt, {}));
  assert.ok(!lineArt.includes('animate'), '线稿纯静态（呼吸语法只属未读/新变化提示）');
});


test('动效契约：四文件引用的 glx-* 类「声明 + reduce 降级」双登记；骨架流光只动 transform、零写死 ms', () => {
  const motionCss = readFileSync(
    fileURLToPath(new URL('../src/styles/motion.css', import.meta.url)),
    'utf8'
  );
  const reduceSection = motionCss.slice(
    motionCss.indexOf('@media (prefers-reduced-motion: reduce)')
  );
  const used = new Set<string>();
  for (const src of [
    readSrc('components/TopHeader.tsx'),
    readSrc('components/ReadingIsland.tsx'),
    readSrc('components/ui/GlassSkeleton.tsx'),
    readSrc('components/app/AppBanners.tsx'),
  ]) {
    for (const m of src.matchAll(/(?<![-\w])glx-[a-z0-9-]+/g)) used.add(m[0]);
  }
  assert.ok(used.has('glx-skeleton'), '本轮新增骨架流光载体类');
  assert.ok(used.has('glx-ring-draw') && used.has('glx-t-panel'), '阅读岛复用既有共享类');
  for (const cls of used) {
    assert.ok(motionCss.includes(`.${cls}`), `motion.css 应声明 .${cls}`);
    assert.ok(reduceSection.includes(`.${cls}`), `prefers-reduced-motion 应降级 .${cls}`);
  }

  const u11Section = motionCss
    .slice(motionCss.indexOf('§3.29'), motionCss.indexOf('§4 prefers-reduced-motion'))
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const kfStart = u11Section.indexOf('@keyframes glx-skeleton-sweep');
  assert.ok(kfStart >= 0, 'glx-skeleton-sweep 关键帧存在');
  const kfBody = u11Section.slice(kfStart, u11Section.indexOf('}\n\n.glx-skeleton {', kfStart));
  assert.ok(kfBody.includes('translateX'), '流光是 translateX 扫光（合成器友好）');
  assert.ok(!/\b(width|height|top|left)\s*:/.test(kfBody), '流光禁 width/height/top/left 布局动画');
  assert.ok(!u11Section.includes('background-position'), '流光禁 background-position');
  assert.ok(!/\d+ms/.test(u11Section), '§3.29 段零写死 ms（时长只消费令牌倍乘）');
  assert.ok(u11Section.includes('calc(var(--dur-pan) * 6)'), '扫光时长走 --dur-pan 令牌倍乘');
  assert.ok(!u11Section.includes('will-change'), '零新增常驻 will-change');

  const reduceSkeletonIdx = reduceSection.indexOf('.glx-skeleton::after');
  assert.ok(reduceSkeletonIdx >= 0, 'reduce 块登记骨架流光层');
  const reduceSkeletonBlock = reduceSection.slice(
    reduceSkeletonIdx,
    reduceSection.indexOf('}', reduceSkeletonIdx)
  );
  assert.ok(reduceSkeletonBlock.includes('display: none'), 'reduce 下流光层整层隐藏');
});


test('环生长纯函数：周长 100 口径 offset=100-percent 双端钳位（与 glx-ring-draw 目标同源）', () => {
  assert.equal(islandRingDashOffset(33), 67, '33% → offset 67（周长 100 ≠ 日历侧 82，不同源）');
  assert.equal(islandRingDashOffset(100), 0, '满环 offset 0');
  assert.equal(islandRingDashOffset(0), 100);
  assert.equal(islandRingDashOffset(120), 0, '>100 钳满弧');
  assert.equal(islandRingDashOffset(-5), 100, '负值钳零弧');
  assert.equal(islandRingDashOffset(Number.NaN), 100, 'NaN 钳零弧（不炸不画负）');
});

test('三环描边生长 SSR：glx-ring-draw + --glx-ring-offset 与 attribute 同源；0% 环零弧；悬停微亮接线', () => {
  const ring = renderToStaticMarkup(
    createElement(IslandRing, {
      label: '已读',
      percent: 33,
      count: 1,
      total: 3,
      color: '#56643A',
      icon: null,
    })
  );
  assert.ok(ring.includes('glx-ring-draw'), '接入既有描边生长动效类');
  assert.ok(ring.includes('--glx-ring-offset:67'), '生长目标显式对齐周长 100（不显式写会画成满弧）');
  assert.ok(ring.includes('stroke-dashoffset="67"'), 'attribute 与 CSS 变量同一纯函数出处');
  assert.ok(ring.includes('stroke-dasharray="100"'));
  assert.ok(
    ring.includes('group-hover/island-pill:opacity-100') && ring.includes('motion-safe:transition-opacity'),
    '悬停微亮 = motion-safe 门控的组件侧变换'
  );

  const zero = renderToStaticMarkup(
    createElement(IslandRing, {
      label: '已落盘',
      percent: 0,
      count: 0,
      total: 3,
      color: '#6D5BD0',
      icon: null,
    })
  );
  assert.ok(!zero.includes('stroke-dasharray'), '0% 只画轨道（既有契约）');
  assert.ok(!zero.includes('glx-ring-draw'), '0% 无进度弧即无生长动画载体');

  const full = renderToStaticMarkup(
    createElement(IslandRing, {
      label: '已读',
      percent: 100,
      count: 3,
      total: 3,
      color: '#56643A',
      icon: null,
    })
  );
  assert.ok(full.includes('stroke-dashoffset="0"'), '100% 满弧（既有契约）');
  assert.ok(full.includes('--glx-ring-offset:0'));
});

let islandSeq = 0;
function islandFile(opts: { persisted?: boolean } = {}): FileRecord {
  islandSeq += 1;
  const revId = `rev_u11_${String(islandSeq).padStart(2, '0')}`;
  return {
    file_id: `f_u11_${String(islandSeq).padStart(2, '0')}`,
    folder: 'docs',
    title: `文档 ${islandSeq}`,
    relative_path: `docs/u11-${islandSeq}.md`,
    format: 'md',
    coverage: 'full_text',
    role: '说明',
    current_revision_id: revId,
    revisions: [
      {
        revision_id: revId,
        versionNumber: 1,
        observed_at: '2026-11-01T10:00:00+08:00',
        snapshotAvailable: opts.persisted ?? true,
        summaryNote: '',
      },
    ],
  } as unknown as FileRecord;
}

function islandStates(): { files: FileRecord[]; states: Record<string, ReadingState> } {
  const readDoc = islandFile();
  const neverDoc = islandFile();
  const evictedDoc = islandFile({ persisted: false });
  return {
    files: [readDoc, neverDoc, evictedDoc],
    states: {
      [readDoc.file_id]: {
        file_id: readDoc.file_id,
        scrollPercent: 100,
        isFullyRead: true,
        bookmarked: false,
        updated_at: '2026-11-10T09:00:00+08:00',
        last_read_revision_id: readDoc.current_revision_id,
      },
    },
  };
}

test('岛收起态 SSR：inline 态三环描边生长，header 态走极简静默图标，收起态零面板', () => {
  const { files, states } = islandStates();
  const inlineHtml = renderToStaticMarkup(
    createElement(ReadingIsland, {
      placement: 'inline',
      files,
      readingStates: states,
      quota: { usedTotalMiB: 12, maxTotalMiB: 50 } as WorkspaceConfig['quota'],
      onOpenDoc: () => {},
    })
  );
  assert.equal((inlineHtml.match(/glx-ring-draw/g) ?? []).length, 3, 'inline 态三环全部描边生长');
  assert.ok(inlineHtml.includes('group/island-pill'), '胶囊挂 group/island-pill（微亮触发器）');
  assert.ok(inlineHtml.includes('aria-expanded="false"'), '收起态语义不变');
  assert.equal(inlineHtml.split('data-island-panel').length - 1, 0, '收起态不渲染面板');
  assert.equal(inlineHtml.split('data-island-ring').length - 1, 3, '三环锚点在位');

  const headerHtml = renderToStaticMarkup(
    createElement(ReadingIsland, {
      placement: 'header',
      files,
      readingStates: states,
      quota: { usedTotalMiB: 12, maxTotalMiB: 50 } as WorkspaceConfig['quota'],
      onOpenDoc: () => {},
    })
  );
  assert.ok(headerHtml.includes('data-island-pill=""'), '顶栏触发器在位');
  assert.equal(headerHtml.split('data-island-ring').length - 1, 0, '顶栏精简为静默单图标，不再堆砌三环');
});

test('展开面板 SSR：glx-t-panel 两段式弹簧滑出（anim-spring-pop 退役）；琉璃材质与既有锚点不回退', () => {
  const { files, states } = islandStates();
  const stats = computeReadingIslandStats(files, states);
  const html = renderToStaticMarkup(
    createElement(ReadingIslandPanel, {
      stats,
      quota: { usedTotalMiB: 12, maxTotalMiB: 50 } as WorkspaceConfig['quota'],
      onOpenDoc: () => {},
      onClose: () => {},
    })
  );
  assert.ok(html.includes('data-island-panel'), '面板容器锚点');
  assert.ok(html.includes('glx-t-panel'), '弹簧滑出走 glx-t-panel 双轨');
  assert.ok(html.includes('glass-pop'), '琉璃浮层材质保留（inset 高光 + blur + 双层深影）');
  assert.ok(!html.includes('anim-spring-pop'), '340ms 画布例外档退役，不再跨域借用');
  assert.ok(html.includes('transform:translateX(16px)'), '首帧偏移态（自右缘滑入）');
  assert.ok(html.includes('opacity:0'), '首帧透明态');
  assert.equal(html.split('data-island-doc-row').length - 1, 3, '清单行数不回退');
  assert.ok(html.includes('data-island-section="已读"') && html.includes('data-island-section="未读"'));
});


function headerBaseProps() {
  return {
    activeTab: 'home' as const,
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
}

test('顶栏减负分组 SSR：核心行动组（检索·未决决策·批阅）/ 静默工具组（同步·证据篮·?·设置）+ 右区唯一发丝隔线', () => {
  const html = renderToStaticMarkup(
    createElement(TopHeader, {
      ...headerBaseProps(),
      dataSource: 'real' as const,
      onOpenReviewBoard: () => {},
      reviewBoardAttentionCount: 2,
    })
  );

  assert.equal(
    (html.match(/data-header-cluster="primary"/g) ?? []).length,
    1,
    '核心行动组锚点恰一枚'
  );
  assert.equal(
    (html.match(/data-header-cluster="utility"/g) ?? []).length,
    1,
    '静默工具组锚点恰一枚'
  );
  assert.equal((html.match(/data-header-divider/g) ?? []).length, 1, '右区唯一簇间发丝隔线');

  const idxPrimary = html.indexOf('data-header-cluster="primary"');
  const idxDivider = html.indexOf('data-header-divider');
  const idxUtility = html.indexOf('data-header-cluster="utility"');
  assert.ok(idxPrimary < idxDivider && idxDivider < idxUtility, '分组源序：行动组 | 隔线 | 工具组');

  const primaryChunk = html.slice(idxPrimary, idxDivider);
  assert.ok(primaryChunk.includes('aria-label="搜索文件、内容或编号"'), '检索框在核心行动组');
  assert.ok(primaryChunk.includes('⌘K'), '检索 ⌘K 快捷键提示在核心行动组');
  assert.ok(primaryChunk.includes('未决决策'), '未决决策雷达在核心行动组');
  assert.ok(primaryChunk.includes('data-topheader-review-board') && primaryChunk.includes('批阅'), '批阅在核心行动组');

  const utilityChunk = html.slice(idxDivider);
  assert.ok(utilityChunk.includes('已同步'), '同步状态微点在静默工具组');
  assert.ok(utilityChunk.includes('证据篮'), '证据篮在静默工具组');
  assert.ok(utilityChunk.includes('aria-label="帮助"'), '? 帮助在静默工具组');
  assert.ok(utilityChunk.includes('项目设置'), '设置在静默工具组');
  assert.ok(!utilityChunk.includes('data-topheader-review-board'), '批阅绝不落静默组');
  assert.ok(!primaryChunk.includes('证据篮'), '证据篮绝不落核心组');
});

test('顶栏分组源码契约：library 筛选随检索同簇；遥测胶囊整块搬迁不拆；徽标脉冲接线原样', () => {
  const headerSrc = readSrc('components/TopHeader.tsx');
  const idxPrimary = headerSrc.indexOf('data-header-cluster="primary"');
  const idxDivider = headerSrc.indexOf('data-header-divider');
  const idxUtility = headerSrc.indexOf('data-header-cluster="utility"');
  assert.ok(idxPrimary > 0 && idxDivider > idxPrimary && idxUtility > idxDivider, '分区结构源码序');

  const filterIdx = headerSrc.indexOf('<FilterDropdown');
  assert.ok(filterIdx > idxPrimary && filterIdx < idxDivider, 'library 筛选下拉随检索同入核心行动组');
  const telemetryIdx = headerSrc.indexOf('{renderTelemetryCluster()}');
  assert.ok(telemetryIdx > idxUtility, '遥测胶囊整块搬迁进静默工具组（不拆内部结构）');
  const radarIdx = headerSrc.indexOf('<DecisionRadar');
  assert.ok(radarIdx > idxPrimary && radarIdx < idxDivider, '决策雷达入核心行动组');

  assert.ok(headerSrc.includes("basketPulseSeq > 0 ? 'glx-badge-pop'"));
  assert.ok(headerSrc.includes('data-context-basket-badge'));
});


function bannerCtx(overrides: Record<string, unknown> = {}): WorkspaceStoreCtx {
  return {
    rescanState: 'idle',
    rescanError: null,
    handleRescan: async () => {},
    l4aProgress: null,
    hitlClearedAt: null,
    deliveredInitiative: null,
    deliveredInitiatives: [],
    initiativeLifecycle: null,
    runInitiativeLifecycle: async () => {},
    activeInitiative: null,
    changeNotice: null,
    refreshEvents: async () => {},
    dataSource: 'loading',
    files: [],
    dataError: null,
    activeTab: 'home',
    config: EMPTY_WORKSPACE_CONFIG,
    readingStates: {},
    ...overrides,
  } as unknown as WorkspaceStoreCtx;
}

test('冷启动首扫 SSR：裸旋转图标升级琉璃骨架 + 司辰线稿；role=status 与诚实文案逐字保留', () => {
  const html = renderToStaticMarkup(createElement(AppBanners, { ctx: bannerCtx() }));
  assert.ok(html.includes('role="status"'), '诚实加载语义容器保留');
  assert.ok(html.includes('正在读取工作区快照…'), '主文案逐字保留');
  assert.ok(
    html.includes('期间首页卡片与星图 / 列表 / 日历为空属正常；数据就绪后自动填充。'),
    '说明文案逐字保留'
  );
  assert.ok(html.includes('data-glass-skeleton'), '琉璃骨架占位');
  assert.equal(html.split('glx-skeleton block').length - 1, 3, '三行骨架条');
  assert.ok(html.includes('data-chronos-lineart'), '司辰线稿静态语法');
  assert.ok(!html.includes('animate-spin'), '裸旋转图标退役');

  const errHtml = renderToStaticMarkup(
    createElement(AppBanners, { ctx: bannerCtx({ dataError: '读取失败' }) })
  );
  assert.ok(!errHtml.includes('data-glass-skeleton'), '错误态零骨架');
  assert.ok(!errHtml.includes('正在读取工作区快照…'), '错误态零加载文案');

  const libHtml = renderToStaticMarkup(
    createElement(AppBanners, { ctx: bannerCtx({ activeTab: 'library' }) })
  );
  assert.ok(!libHtml.includes('data-glass-skeleton'));
});

test('阅读岛挂载：收编入 TopHeader 静默工具组零遮挡（AppBanners 退役右缘 fixed 压盖）+ 续读复用 openDocResumeReading', () => {
  const bannersSrc = readSrc('components/app/AppBanners.tsx');
  assert.ok(!bannersSrc.includes('<ReadingIsland'), 'AppBanners 不再挂右缘 fixed 压盖岛');
  const headerSrc = readSrc('components/TopHeader.tsx');
  assert.ok(headerSrc.includes('<ReadingIsland'), '阅读与存档微胶囊挂载在 TopHeader 静默工具组');
  assert.ok(
    headerSrc.includes('readingIslandFiles.length > 0'),
    'files 为空（首扫 loading 期）不渲染微胶囊（数据就绪后出现）'
  );
  const appSrc = readSrc('App.tsx');
  assert.ok(
    appSrc.includes('readingIslandFiles={ctx.files}') &&
      appSrc.includes('readingStates={ctx.readingStates}') &&
      appSrc.includes('ctx.openDocResumeReading(fileId)'),
    'App 聚合口径直连 store 真实 files/readingStates 与 openDocResumeReading（零造数）'
  );

  const emptyHeaderHtml = renderToStaticMarkup(
    createElement(TopHeader, {
      ...headerBaseProps(),
      dataSource: 'real' as const,
      readingIslandFiles: [],
      readingStates: {},
      onOpenDocFromIsland: () => {},
    })
  );
  assert.ok(!emptyHeaderHtml.includes('data-island-pill'), '空文件期微胶囊缺席');
  const readyHeaderHtml = renderToStaticMarkup(
    createElement(TopHeader, {
      ...headerBaseProps(),
      dataSource: 'real' as const,
      readingIslandFiles: [islandFile()],
      readingStates: {},
      onOpenDocFromIsland: () => {},
    })
  );
  assert.ok(readyHeaderHtml.includes('data-island-pill'), '数据就绪后顶栏微胶囊出现（零右缘遮挡）');
  assert.ok(readyHeaderHtml.includes('阅读与存档'), '顶栏静默触发器带完整可读说明');
  assert.ok(readyHeaderHtml.includes('aria-expanded="false"'), '默认收起态');
});

test('三处裸旋转替换收编：阅读器冷加载与文件历史两处琉璃骨架，诚实语义零删减', () => {
  const readerSrc = readSrc('components/reader/readerMarkdownSection.tsx');
  const loadingIdx = readerSrc.indexOf("bodyPhase === 'loading'");
  assert.ok(loadingIdx > 0);
  const loadingBlock = readerSrc.slice(loadingIdx, readerSrc.indexOf(") : (", loadingIdx));
  assert.ok(loadingBlock.includes('<GlassSkeleton'), '冷加载块挂琉璃骨架');
  assert.ok(!loadingBlock.includes('Loader2'), '裸旋转图标退役');
  assert.ok(loadingBlock.includes('role="status"'), '诚实加载语义容器保留');
  for (const copy of [
    '正在按版本读取正文（首次对账期间可能较慢）…',
    '文档框架已就绪，正文到达后自动显示',
    'revision={currentRev.revision_id}',
  ]) {
    assert.ok(loadingBlock.includes(copy), `诚实文案/可诊断信息保留：${copy}`);
  }
  assert.ok(readerSrc.includes('Loader2'), '按钮内操作反馈 spinner 不在本轮收编范围');

  const timelineSrc = readSrc('components/FileTimelineDrawer.tsx');
  assert.ok(!timelineSrc.includes('Loader2'), 'FileTimelineDrawer 裸旋转全退役');
  assert.equal(timelineSrc.split('<GlassSkeleton').length - 1, 2, '版本链拉取与版本正文预览两处');
  assert.ok(timelineSrc.includes('正在读取版本链与相关事件…'), '拉取文案逐字保留');
  assert.ok(timelineSrc.includes('正在按版本读取正文…'), '预览文案逐字保留');
  assert.equal(
    timelineSrc.split('role="status"').length - 1,
    2,
    '两处 loading 块均带诚实加载语义'
  );
  assert.ok(timelineSrc.includes('!loading && error'), '版本链错误态分支保留');
  assert.ok(timelineSrc.includes('previewError'), '版本预览错误态分支保留');
});

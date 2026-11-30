import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import DecisionResolveCard from '../src/components/DecisionResolveCard';
import HomeView from '../src/components/HomeView';
import { ReaderView } from '../src/components/ReaderView';
import type { DecisionAssertion, FileRecord } from '../src/types/guanlan';

const readSrc = (rel: string) => readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');

function makeFile(overrides: Partial<FileRecord> = {}): FileRecord {
  return {
    file_id: 'f_dedensify',
    relative_path: 'src/main.ts',
    title: 'main',
    format: 'ts',
    folder: 'src',
    role: '工程源码',
    roleProvenance: '来自格式',
    topics: [],
    current_revision_id: 'rev_dedensify',
    coverage: 'full_text',
    revisions: [
      {
        revision_id: 'rev_dedensify',
        file_id: 'f_dedensify',
        versionNumber: 1,
        content_sha256: 'sha_dedensify',
        observed_at: '2026-11-24T09:14:00+08:00',
        source_time: '2026-11-24',
        sizeBytes: 512,
        snapshotAvailable: true,
        summaryNote: '',
        markdownContent: '',
      },
    ],
    ...overrides,
  } as FileRecord;
}

function makePendingDecision(): DecisionAssertion {
  return {
    decision_id: 'dec_dedensify',
    code: 'Q001',
    namespace: '测试项目 / 核心口径',
    question: '是否收口顶栏入口',
    status: '待确认',
    isCandidateOnly: false,
    options: ['收口', '保留'],
    recommendation: '收口',
    impactBlocked: ['阅读器'],
    impactAllowed: [],
    evidences: [],
    topic: '顶栏入口',
  };
}

function readerProps(file: FileRecord) {
  const noop = () => {};
  return {
    files: [file],
    activeFile: file,
    pinnedRevisionId: file.current_revision_id,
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
  };
}

test('阅读顶栏恒定单行：980px 容器只让位次级信息，不再折成两行', () => {
  const css = readSrc('index.css');
  assert.ok(
    css.includes('.glx-reader-header {\n  min-height: 2.75rem;\n  flex-wrap: nowrap;'),
    '顶栏根容器显式 nowrap，标题与操作不换行'
  );
  assert.ok(
    css.includes('@container reader-shell (max-width: 980px)') &&
      css.includes(' .glx-reader-header [data-reader-header-secondary] {\n    display: none;'),
    '≤980px 收起文档日期等次级信息而不是折行'
  );
  const wrap980 = /@container reader-shell \(max-width: 980px\) \{[\s\S]*?flex-wrap: wrap/.test(css);
  assert.equal(wrap980, false, '980px 断点不得再把顶栏拆成两行');
});

test('阅读顶栏：文档日期标记为可让位次级信息，日期同时进入版本轴悬浮说明', () => {
  const file = makeFile();
  const html = renderToStaticMarkup(
    createElement(ReaderView, readerProps(file) as never)
  );
  assert.ok(html.includes('data-reader-doc-time="source_time"'), '文档日期仍在首屏可见');
  assert.match(
    html,
    /data-reader-doc-time="source_time"[^>]*data-reader-header-secondary/,
    '日期胶囊带让位标记，窄宽只隐藏它不拆行'
  );
  assert.match(
    html,
    /展开文档迷你版本轴[^"]*文档日期（source_time）：2026-11-24/,
    '日期移入版本轴悬浮说明，隐藏后仍可查'
  );
});

test('右侧检查器只留阅读证据：文件物理操作归并到标题栏 ⋯ 菜单', () => {
  const src = readSrc('components/RightInspector.tsx');
  assert.equal(src.includes('FileSystemActionBar'), false, '右栏不再并排 7 个文件操作按钮');
  assert.equal(src.includes('复制给智能体'), false, '右栏不再与顶栏「交棒」重复');
  assert.equal(src.includes('查看关联'), false, '右栏不再与「关系」页签重复');
  assert.ok(src.includes('<details className="group">'), '个人备注收进折叠区，能力不丢');
  assert.ok(src.includes('data-inspector-candidates=""'), '候选事项默认折叠，不再占满右栏');
  assert.ok(src.includes('文件时间线 · 版本链与相关事件'), '版本历史入口保留');
  assert.ok(src.includes('加入证据篮'), '本轮证据篮动作保留');
});

test('目录树去掉悬停大气泡：保留行内原生完整路径提示', () => {
  const src = readSrc('components/LeftSidebar.tsx');
  assert.equal(src.includes('data-sidebar-preview-card'), false, '4 行悬停详情卡已撤下');
  assert.equal(src.includes('PreviewCardTrigger'), false, '目录树不再挂预览卡触发器');
  assert.ok(src.includes('title={`${file.relative_path}'), '行内原生提示仍在');
});

test('右栏与目录树互斥：窄于 1536px 展开溯源时自动收起左树，关闭后恢复', () => {
  const src = readSrc('components/app/AppLibraryStage.tsx');
  assert.ok(src.includes('window.innerWidth < 1536'), '按可用宽度判定是否三栏并排');
  assert.ok(src.includes('inspectorSidebarRestoreRef'), '记住是谁收起的左树');
  assert.ok(
    src.includes('dirShell.setSidebarCollapsed(true)') &&
      src.includes('dirShell.setSidebarCollapsed(false)'),
    '展开收起、关闭恢复都落到同一个左树开关'
  );
});

test('原位拍板：确认人/角色/生效范围默认折叠为一行身份摘要，点击「修改」才展开', () => {
  const block = {
    line: 12,
    range: [12, 18] as [number, number],
    priority: 'P1',
    priorities: ['P1'],
    blocking: true,
    status: '待确认',
    title: '是否收口顶栏入口',
    fields: { decision: 13, confirmer: 14 },
  };
  const statement = {
    statement_id: 'stmt_1',
    revision_id: 'rev_1',
    code: 'P1',
    question: '是否收口顶栏入口',
    status: '待确认',
    line_start: 12,
    line_end: 18,
    decision_id: 'dec_1',
    options: ['收口'],
    recommendation: '收口',
    impact_blocked: [],
    impact_allowed: [],
    confirmer_hint: '架构组',
  };
  const collapsed = renderToStaticMarkup(
    createElement(DecisionResolveCard, {
      block,
      statement,
      presetOptions: ['收口'],
      paperLightMode: true,
      submitting: false,
      onSubmit: () => {},
    } as never)
  );
  assert.ok(collapsed.includes('data-decision-identity-summary="12"'), '默认只露身份摘要行');
  assert.ok(collapsed.includes('确认身份：架构组'), '摘要显示当前确认人');
  assert.equal(collapsed.includes('data-decision-confirmer="12"'), false, '次要输入默认不占行');
  assert.ok(collapsed.includes('确认拍板') && collapsed.includes('已知悉'), '主操作仍在卡面');
});

test('交棒抽屉：底部只留一个主按钮，粒度收为下拉且保留四档语义', () => {
  const drawer = readSrc('components/modals/AgentContextDrawer.tsx');
  assert.equal(drawer.includes('生成结构化 Prompt'), false, '重复的第二个全宽按钮已删除');
  assert.ok(drawer.includes('一键复制上下文清单'), '唯一主按钮保留计数文案');
  assert.ok(drawer.includes('data-context-granularity={`${idx}:${chip.key}`}'), '四档粒度仍在 DOM');
  assert.ok(drawer.includes('onCopyHandoff'), '增量任务单复制降级为文字链，不叠第二个主按钮');
});

test('存储页：首屏只留指标与健康条，阈值/扩展名/瘦身收进高级折叠', () => {
  const src = readSrc('components/StorageUsageSection.tsx');
  assert.ok(src.includes('data-storage-advanced=""'), '高级配置有稳定锚点');
  assert.ok(src.includes('快照 SHA-256 完整性守护可用'), '健康状态条首屏可见');
  assert.ok(
    src.indexOf('data-storage-advanced=""') < src.indexOf('sortedFormats.slice(0, 12)'),
    '扩展名清单位于折叠区内部'
  );
});

test('本机路径先折叠再复制：设置页头部显示 ~ 前缀，点击才拿完整路径', () => {
  const src = readSrc('components/modals/WorkspaceSettingsModal.tsx');
  assert.ok(src.includes('data-settings-root-path=""'), '头部路径是可点击的复制入口');
  assert.ok(src.includes('compactHomePath(config.rootPath)'), '界面展示折叠主目录');
  assert.ok(
    src.includes('copyTextWithDesktopFallback(config.rootPath)'),
    '复制出去的是完整路径，不是折叠后的展示串'
  );
});

test('批阅看板并入待办入口：顶栏不再单列「批阅」按钮', () => {
  const header = readSrc('components/TopHeader.tsx');
  const radar = readSrc('components/DecisionRadar.tsx');
  assert.equal(header.includes('data-topheader-review-board'), false, '顶栏不并列两个待办入口');
  assert.ok(
    header.includes('onOpenReviewBoard={onOpenReviewBoard}') &&
      header.includes('reviewBoardAttentionCount={reviewBoardAttentionCount}'),
    '批阅入口与待关注数下沉到待办面板'
  );
  assert.ok(radar.includes('data-review-board-entry=""'), '待办面板内提供批阅看板入口');
  assert.ok(radar.includes('暂无待关注'), '零待关注时如实写出，不复制「10 vs 暂无」矛盾');
});

test('首页：阶段分布只在仓库真的带阶段目录时出现，并在决策槽标注未决事项', () => {
  const staged = renderToStaticMarkup(
    createElement(HomeView, {
      files: [makeFile({ relative_path: '01-产品需求/需求.md', title: '需求', format: 'md' })],
      events: [],
      decisions: [],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      hasInitiatives: true,
      dataSource: 'real',
    } as never)
  );
  assert.ok(staged.includes('data-home-stage-flow'), '有专项且带阶段目录的仓库仍显示分布');

  const noInitiative = renderToStaticMarkup(
    createElement(HomeView, {
      files: [makeFile({ relative_path: '01-产品需求/需求.md', title: '需求', format: 'md' })],
      events: [],
      decisions: [],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      dataSource: 'real',
    } as never)
  );
  assert.equal(noInitiative.includes('data-home-stage-flow'), false, '没有服务端专项时不显示五阶段分布');

  const flat = renderToStaticMarkup(
    createElement(HomeView, {
      files: [makeFile()],
      events: [],
      decisions: [],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      dataSource: 'real',
    } as never)
  );
  assert.equal(flat.includes('data-home-stage-flow'), false, '普通工程源码仓库不显示五阶段分布');

  const withPending = renderToStaticMarkup(
    createElement(HomeView, {
      files: [makeFile({ relative_path: '01-产品需求/需求.md', title: '需求', format: 'md' })],
      events: [],
      decisions: [makePendingDecision()],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      hasInitiatives: true,
      dataSource: 'real',
    } as never)
  );
  assert.ok(withPending.includes('data-home-stage-pending="1"'), '决策槽同时标出待拍板口径');
});

test('首页记忆空态给出可执行出路：有待拍板时直达拍板并沉淀', () => {
  const html = renderToStaticMarkup(
    createElement(HomeView, {
      files: [],
      events: [],
      decisions: [makePendingDecision()],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      dataSource: 'real',
    } as never)
  );
  assert.ok(html.includes('data-memory-seed-cta=""'), '0 条现行原则时卡片内有出口');
  assert.ok(html.includes('去拍板，沉淀第一条长期记忆'), '按钮文案说明动作与结果');
});

test('单文件下钻不再渲染司辰立绘（两处画布都清干净）', () => {
  for (const rel of ['components/DocumentTimeMachineView.tsx', 'components/EventTimelineCanvas.tsx']) {
    const src = readSrc(rel);
    assert.equal(src.includes('ChronosMascotNode'), false, `${rel} 不再引用立绘组件`);
    assert.equal(src.includes('<ChronosMascotNode'), false, `${rel} 不再渲染立绘`);
  }
  const machine = readSrc('components/DocumentTimeMachineView.tsx');
  assert.ok(
    machine.includes('chain.length <= 1 ? MACHINE_SINGLE_VIEW_H : MACHINE_VIEW_H'),
    '单版本基线裁掉下方空白画布，不再铺满 640'
  );
});

test('Markdown 围栏代码块按语言高亮，而不是整块纯灰文本', () => {
  const file = makeFile({
    format: 'md',
    relative_path: 'docs/example.md',
    title: '示例',
  });
  file.revisions[0].markdownContent = '```ts\nconst answer: number = 42;\n```\n';
  const html = renderToStaticMarkup(
    createElement(ReaderView, readerProps(file) as never)
  );
  assert.ok(html.includes('data-code-block-lang="ts"'), '围栏语言进入代码块');
  assert.ok(html.includes('data-code-token="keyword"'), '关键字切成语义 token');
  assert.ok(html.includes('data-code-token="number"'), '数字切成语义 token');
});

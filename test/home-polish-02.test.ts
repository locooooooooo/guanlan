import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import HomeView from '../src/components/HomeView';
import HomeBriefCards from '../src/components/HomeBriefCards';
import HomeFocusStage from '../src/components/HomeFocusStage';
import QuickResolveForm from '../src/components/QuickResolveForm';
import {
  buildBriefProjectTimeline,
  buildBurstDispatchPointers,
  buildDecisionDispatchPointers,
  decisionStallDays,
  formatElapsedSince,
} from '../src/utils/homeBrief';
import {
  buildFocusBubbleQueue,
  collectBubblePreviewRevisionIds,
  extractCodeChangeSlide,
  extractMarkdownChangePreview,
  focusBubblePreview,
  focusBubblePreviewFileId,
  NEXT_BUBBLE_PEEK_DELAY_MS,
  stripCommitPrefix,
} from '../src/utils/focusBubbles';
import { buildWorkBursts } from '../src/utils/sessionBursts';
import type { DecisionAssertion, FileRecord } from '../src/types/guanlan';
import type { WorkBurst } from '../src/utils/sessionBursts';
import type { MemoryRuleWall } from '../src/utils/memoryRules';

const readSrc = (rel: string) =>
  readFileSync(new URL(`../src/${rel}`, import.meta.url), 'utf8');

function makeFile(id: string, relativePath: string): FileRecord {
  return {
    file_id: id,
    relative_path: relativePath,
    title: relativePath.split('/').pop() ?? id,
    format: 'md',
    folder: '.',
    role: '方案',
    roleProvenance: '来自路径',
    topics: [],
    current_revision_id: `${id}_r1`,
    coverage: 'full_text',
    revisions: [
      {
        revision_id: `${id}_r1`,
        file_id: id,
        versionNumber: 1,
        content_sha256: `sha_${id}`,
        observed_at: '2026-11-28T10:00:00+08:00',
        source_time: '2026-11-28',
        sizeBytes: 256,
        snapshotAvailable: true,
        summaryNote: '',
        changedSectionsFromPrev: [],
      },
    ],
  } as unknown as FileRecord;
}

function makeDecision(id: string): DecisionAssertion {
  return {
    decision_id: id,
    code: 'P1',
    namespace: 'demo',
    question: '首页是否去掉重复口号并支持快捷拍板？',
    status: '待确认',
    isCandidateOnly: false,
    options: ['去掉重复口号', '保持原样'],
    recommendation: '去掉重复口号',
    impactBlocked: [],
    impactAllowed: [],
    evidences: [
      {
        source_id: `ev_${id}`,
        file_id: 'f1',
        revision_id: 'f1_r1',
        relative_path: 'docs/首页打磨.md',
        lineStart: 1,
        lineEnd: 2,
        observed_at: '2026-11-28T10:00:00+08:00',
        claimedStatus: '待确认',
        exactQuote: '',
        note: '',
      },
    ],
    topic: '首页',
  };
}

const EMPTY_WALL: MemoryRuleWall = {
  rules: [],
  activeCount: 0,
  newThisWeek: 0,
  carriers: [],
  unreadable: [],
};

test('HomeView Hero 去重口号、问候先于晨报，默认进入单焦气泡模式且只聚焦最重要的一件事', () => {
  const html = renderToStaticMarkup(
    React.createElement(HomeView, {
      files: [makeFile('f1', 'docs/首页打磨.md')],
      events: [],
      decisions: [makeDecision('dec_1')],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      onOpenDecision: () => {},
      onQuickResolved: () => {},
    })
  );

  assert.equal(html.includes('司辰记时，观澜见脉'), false, '首页不再重复顶栏 Slogan');
  assert.equal(html.includes('⚖'), false, '行动钮使用矢量图标，不裸用 emoji');
  assert.ok(html.includes('data-home-mode="bubble"'), '首页默认打开单焦气泡模式');
  assert.equal(html.includes('data-home-asset-scope'), false, '单焦模式下页头右侧不渲染文档/源码计数，避免拉走视线');
  assert.ok(html.includes('data-home-bubble-stage=""'), '挂载单焦气泡舞台');
  const bubbleMatches = html.match(/data-home-focus-bubble="/g) ?? [];
  assert.equal(bubbleMatches.length, 1, '首屏视口内同一时刻只渲染 1 个焦点气泡');
  assert.ok(html.includes('data-home-focus-bubble="decision"'), '有待拍板时首焦为待拍板气泡');
  assert.ok(html.includes('data-brief-quick-resolve="dec_1"'), '焦点气泡内直接提供原位拍板主行动钮');
  assert.ok(html.includes('var(--sem-decision-ink)') && html.includes('var(--paper-on-ink)'), '主钮遵循明暗双态对比度令牌');
  assert.ok(html.includes('data-home-toggle-overview=""'), '底栏保留按需展开全部概览的入口');
  const h1Idx = html.indexOf('<h1');
  const briefIdx = html.indexOf('data-home-brief=');
  const bubbleIdx = html.indexOf('data-home-focus-bubble=');
  assert.ok(h1Idx > 0 && h1Idx < briefIdx && briefIdx < bubbleIdx, '视觉流：问候主标题 → 一句话晨报 → 单焦气泡');

  const homeSrc = readSrc('components/HomeView.tsx');
  assert.ok(homeSrc.includes('fetchRevisionContentsBatch('), '首页主动预取记忆载体正文以填充铁律墙');
});

test('HomeBriefCards：有现行铁律时不收成「尚无长期铁律」静默条，且规则直展可点', () => {
  const wallWithRules: MemoryRuleWall = {
    activeCount: 2,
    newThisWeek: 1,
    carriers: [{ fileId: 'f_agents', path: 'AGENTS.md', kind: 'memory' }],
    unreadable: [],
    rules: [
      {
        key: 'f_agents#10',
        text: '**不写用户的业务文件**，所有回写走 `CAS` 乐观并发',
        fileId: 'f_agents',
        path: 'AGENTS.md',
        line: 10,
        section: '红线',
        kind: 'memory',
        date: '2026-11-28',
        deprecated: false,
      },
      {
        key: 'f_agents#12',
        text: '提交前跑完门禁并核对运行记录',
        fileId: 'f_agents',
        path: 'AGENTS.md',
        line: 12,
        section: '动手',
        kind: 'memory',
        date: null,
        deprecated: false,
      },
    ],
  };

  const html = renderToStaticMarkup(
    React.createElement(HomeBriefCards, {
      pending: [],
      resolved: [],
      bursts: [],
      timelineEntries: [],
      iterationWindowLabel: '昨日至今',
      principleCount: 0,
      memoryEntries: [],
      ruleWall: wallWithRules,
      decisions: [],
      onOpenDecision: () => {},
      onOpenDoc: () => {},
    })
  );

  assert.equal(html.includes('data-brief-cards-quiet'), false, '存在现行铁律时不得收成无铁律静默条');
  assert.ok(html.includes('data-memory-rule-wall=""'), '渲染现行铁律墙');
  assert.ok(html.includes('data-memory-rule="f_agents#10"'), '现行铁律直接展露无需先点折叠');
  assert.equal(html.includes('**'), false, '铁律展示清洗加粗标记符');
  assert.equal(html.includes('`'), false, '铁律展示清洗行内反引号');
  assert.ok(html.includes('不写用户的业务文件，所有回写走 CAS 乐观并发'));
  assert.ok(html.includes('AGENTS.md'), '标出来源记忆载体');
  assert.ok(html.includes('✓ 决策已全部收口'), '0 待拍板时待拍板卡收拢为轻盈一行状态条');
  assert.ok(html.includes('border-l-[color:var(--sem-iteration)]'), '0 待拍板时迭代主卡自动升格为左主舞台唯一焦点');
});

test('PendingDecisionCard 与 IterationCard：零阻塞不噪显、总待决分列、方案胶囊可点、回合带时间戳与每日脉络入口', () => {
  const burst: WorkBurst = {
    id: 'burst_1',
    day: '2026-11-28',
    startedAt: '2026-11-28T14:10:00+08:00',
    endedAt: '2026-11-28T14:25:00+08:00',
    eventIds: ['e1'],
    fileIds: Array.from({ length: 10 }, (_, i) => `f_${i}`),
    files: Array.from({ length: 8 }, (_, i) => ({ fileId: `f_${i}`, title: `doc-${i}.md` })),
    changedSectionTitles: ['首页视觉层次'],
    decisionId: null,
    headline: '首页视觉层次',
    headlineSource: 'sections',
    commitSubject: null,
    dominantStage: '执行',
  };

  const html = renderToStaticMarkup(
    React.createElement(HomeBriefCards, {
      pending: [
        {
          decisionId: 'dec_1',
          question: '首页是否去掉重复口号？',
          status: '待确认',
          options: ['去掉重复口号', '保持原样'],
          recommendation: '去掉重复口号',
          impactCount: 0,
          conflictNote: '',
          sourcePath: 'docs/首页打磨.md',
          stallDays: 5,
          firstObservedDay: '2026-11-23',
        },
      ],
      totalPendingCount: 12,
      resolved: [],
      bursts: [burst],
      iterationWindowLabel: '昨日至今',
      principleCount: 0,
      memoryEntries: [],
      ruleWall: EMPTY_WALL,
      decisions: [makeDecision('dec_1')],
      onOpenDecision: () => {},
      onDispatchDecision: () => {},
      onDispatchBurst: () => {},
      onQuickResolved: () => {},
      onOpenDoc: () => {},
      onOpenDailyReview: () => {},
    })
  );

  assert.equal(html.includes('阻塞 0 项推进'), false, '零阻塞时不渲染「阻塞 0 项推进」噪音');
  assert.ok(html.includes('来自 docs/首页打磨.md'), '保留来源文件路径');
  assert.ok(html.includes('高优 1 / 待决 12'), '截断展示时标出高优与总待决口径');
  assert.ok(html.includes('悬置 5 天'), '待拍板卡显示悬置天数紧迫标');
  assert.ok(html.includes('data-brief-dispatch-decision="dec_1"'), '待拍板卡提供「派给智能体」直达按钮');
  assert.ok(html.includes('data-brief-option-chip="去掉重复口号"'), '有原位拍板能力时方案胶囊可点击预选');
  assert.ok(html.includes('11-28'), '迭代回合展示本地时间戳');
  assert.ok(html.includes('data-home-key-hints=""'), '桌面端底部提供不抢眼的晨批键位提示');

  const emptyIterHtml = renderToStaticMarkup(
    React.createElement(HomeBriefCards, {
      pending: [
        {
          decisionId: 'dec_1',
          question: '首页是否去掉重复口号？',
          status: '待确认',
          options: [],
          recommendation: '',
          impactCount: 0,
          conflictNote: '',
          sourcePath: '',
          stallDays: null,
          firstObservedDay: null,
        },
      ],
      resolved: [],
      bursts: [],
      iterationWindowLabel: '昨日至今',
      principleCount: 0,
      memoryEntries: [],
      ruleWall: EMPTY_WALL,
      decisions: [],
      onOpenDecision: () => {},
      onOpenDoc: () => {},
      onOpenDailyReview: () => {},
    })
  );
  assert.ok(emptyIterHtml.includes('data-brief-open-daily-review=""'), '迭代卡空态提供可直达每日脉络的入口');

  const cardsSrc = readSrc('components/HomeBriefCards.tsx');
  assert.ok(
    cardsSrc.includes('setQuickResolveId(props.pendingOption.decisionId)'),
    '键盘数字快捷键预选方案时自动展开对应决策的原位拍板表单'
  );
});

test('QuickResolveForm 默认遵循主题语义令牌，不在暗色界面硬编码浅纸色边框与深灰字', () => {
  const html = renderToStaticMarkup(
    React.createElement(QuickResolveForm, {
      decision: makeDecision('dec_1'),
      decisions: [makeDecision('dec_1')],
      onQuickResolved: () => {},
    })
  );
  assert.equal(html.includes('#E3D9C8'), false, '默认不写死浅纸色边框');
  assert.equal(html.includes('#6E6A61'), false, '默认不写死浅纸色文字');
  assert.ok(html.includes('border-border/80') && html.includes('var(--ink-soft)'), '默认消费随明暗切换的语义令牌');
});

test('时间紧迫度、项目 Timeline 合流与派给智能体指针纯函数契约', () => {
  const nowMs = Date.parse('2026-12-01T16:00:00+08:00');
  const d = makeDecision('dec_age');
  d.evidences.push({
    source_id: 'ev_earlier',
    file_id: 'f1',
    revision_id: 'f1_r1',
    relative_path: 'docs/首页打磨.md',
    lineStart: 8,
    lineEnd: 12,
    observed_at: '2026-11-23T09:00:00+08:00',
    claimedStatus: '待确认',
    exactQuote: '早先提出',
    note: '',
  });
  const age = decisionStallDays(d, nowMs);
  assert.equal(age.stallDays, 8, '取最早有效证据采集日计算已悬置天数');
  assert.equal(age.firstObservedDay, '2026-11-23');
  assert.deepEqual(decisionStallDays({ evidences: [] }, nowMs), {
    stallDays: null,
    firstObservedDay: null,
  }, '无采集证据时诚实返回 null，不编造天数');

  assert.equal(formatElapsedSince('2026-12-01T15:58:00+08:00', nowMs), '刚刚');
  assert.equal(formatElapsedSince('2026-12-01T15:20:00+08:00', nowMs), '不到 1 小时');
  assert.equal(formatElapsedSince('2026-12-01T12:00:00+08:00', nowMs), '4 小时');
  assert.equal(formatElapsedSince('2026-11-29T10:00:00+08:00', nowMs), '2 天');
  assert.equal(formatElapsedSince('2026-12-02T10:00:00+08:00', nowMs), null, '未来时间不输出负耗时');

  const files = [makeFile('f1', 'docs/首页打磨.md')];
  const decPointers = buildDecisionDispatchPointers(d, files, 3);
  assert.equal(decPointers.length, 1, '同文件证据去重为一条派发指针');
  assert.deepEqual(decPointers[0].locator, { kind: 'lines', start: 1, end: 2 });
  assert.equal(decPointers[0].granularity, 'decisions_only');
  assert.equal(decPointers[0].index_generation, 3);
  assert.deepEqual(buildDecisionDispatchPointers({ ...d, evidences: [] }, files, 3), []);

  const burst: WorkBurst = {
    id: 'b_tl',
    day: '2026-11-30',
    startedAt: '2026-11-30T10:00:00+08:00',
    endedAt: '2026-11-30T10:15:00+08:00',
    eventIds: ['e1'],
    fileIds: ['f1', 'missing_file'],
    files: [{ fileId: 'f1', title: '首页打磨.md' }],
    changedSectionTitles: ['Hero 重排'],
    decisionId: null,
    headline: 'Hero 重排',
    headlineSource: 'sections',
    commitSubject: null,
    dominantStage: '执行',
  };
  const burstPointers = buildBurstDispatchPointers(burst, files, 3);
  assert.equal(burstPointers.length, 1, '缺失文件不编造指针');
  assert.equal(burstPointers[0].granularity, 'summary');

  const decided: DecisionAssertion = {
    ...makeDecision('dec_done'),
    status: '已确认',
    confirmationBasis: {
      recordText: '采用问候居首布局',
      confirmer: '维护者',
      confirmedAt: '2026-12-01T09:00:00+08:00',
      file_id: 'f1',
      revision_id: 'f1_r1',
      lineRange: [1, 2],
    },
  };
  const timeline = buildBriefProjectTimeline({
    decisions: [decided],
    bursts: [burst],
    limit: 6,
  });
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].kind, 'decision', '最新发生的已拍板排在前面');
  assert.equal(timeline[1].kind, 'iteration');

  const timelineHtml = renderToStaticMarkup(
    React.createElement(HomeBriefCards, {
      pending: [],
      resolved: [],
      bursts: [],
      timelineEntries: timeline,
      iterationWindowLabel: '昨日至今',
      principleCount: 1,
      memoryEntries: [],
      ruleWall: EMPTY_WALL,
      decisions: [decided],
      onOpenDecision: () => {},
      onOpenDoc: () => {},
      onOpenDailyReview: () => {},
    })
  );
  assert.ok(timelineHtml.includes('data-brief-card="timeline"'), '首页渲染决策与迭代 Timeline 卡');
  assert.ok(timelineHtml.includes('采用问候居首布局') && timelineHtml.includes('Hero 重排'));
  assert.ok(timelineHtml.includes('data-brief-open-timeline=""'), 'Timeline 卡带完整脉络入口');
});

test('单焦气泡队列严格按紧迫度排定次序，且 HomeFocusStage 永远只展示当前 1 个焦点气泡', () => {
  assert.ok(NEXT_BUBBLE_PEEK_DELAY_MS >= 2000 && NEXT_BUBBLE_PEEK_DELAY_MS <= 6000, '下一条气泡浮现延迟处于自然阅读节奏区间');

  const emptyQueue = buildFocusBubbleQueue({
    handbackFiles: [],
    pendingDecisions: [],
    decisions: [],
    bursts: [],
    principleCount: 0,
    ruleWall: EMPTY_WALL,
    memoryEntries: [],
    memoryHint: null,
    timelineEntries: [],
    windowLabel: '昨日至今',
  });
  assert.deepEqual(emptyQueue, [], '无事实信号时不编造任何空气泡');

  const handbackFile = makeFile('f_hb', 'docs/交棒产物.md');
  const d1 = makeDecision('dec_1');
  const burst: WorkBurst = {
    id: 'b_focus',
    day: '2026-12-01',
    startedAt: '2026-12-01T10:00:00+08:00',
    endedAt: '2026-12-01T10:15:00+08:00',
    eventIds: ['e1'],
    fileIds: ['f1'],
    files: [{ fileId: 'f1', title: '首页打磨.md' }],
    changedSectionTitles: ['单焦气泡流'],
    decisionId: null,
    headline: '单焦气泡流',
    headlineSource: 'sections',
    commitSubject: null,
    dominantStage: '执行',
  };
  const wall: MemoryRuleWall = {
    ...EMPTY_WALL,
    activeCount: 1,
    carriers: [{ fileId: 'f_mem', path: 'AGENTS.md', kind: 'memory' }],
    rules: [
      {
        key: 'f_mem#1',
        text: '一次只聚焦一件事',
        fileId: 'f_mem',
        path: 'AGENTS.md',
        line: 1,
        section: '原则',
        kind: 'memory',
        date: '2026-12-01',
        deprecated: false,
      },
    ],
  };

  const queue = buildFocusBubbleQueue({
    handbackFiles: [handbackFile],
    pendingDecisions: [
      {
        decisionId: 'dec_1',
        question: d1.question,
        status: '待确认',
        options: d1.options,
        recommendation: d1.recommendation,
        impactCount: 1,
        conflictNote: '',
        sourcePath: 'docs/首页打磨.md',
        stallDays: 3,
        firstObservedDay: '2026-11-28',
      },
    ],
    decisions: [d1],
    bursts: [burst],
    principleCount: 1,
    ruleWall: wall,
    memoryEntries: [],
    memoryHint: null,
    timelineEntries: [
      {
        id: 'tl_1',
        kind: 'iteration',
        date: '2026-11-30',
        title: '历史演进',
        stamp: '11-30 09:00',
        sortKey: '2026-11-30T09:00:00+08:00',
        meta: '涉及 1 份文件',
        fileId: 'f1',
      },
    ],
    windowLabel: '昨日至今',
  });

  assert.deepEqual(
    queue.map((b) => b.kind),
    ['handback', 'decision', 'iteration', 'memory', 'timeline'],
    '紧迫度顺序：回棒核对 → 待你拍板 → 最近回合 → 长期记忆 → 历史 Timeline'
  );
  assert.equal(focusBubblePreviewFileId(queue[0]), 'f_hb');
  assert.equal(focusBubblePreviewFileId(queue[1]), 'f1');
  assert.equal(focusBubblePreviewFileId(queue[2]), 'f1');
  assert.equal(focusBubblePreviewFileId(queue[3]), 'f_mem');
  assert.equal(focusBubblePreview(queue[1]).kindLabel, '待你拍板');

  const stageHtml = renderToStaticMarkup(
    React.createElement(HomeFocusStage, {
      bubbles: queue,
      activeIndex: 0,
      clearedAll: false,
      decisions: [d1],
      totalPendingCount: 1,
      showMemorySeedHint: false,
      onSelectIndex: () => {},
      onAdvance: () => {},
      onPrev: () => {},
      onResetQueue: () => {},
      onOpenDoc: () => {},
      onOpenDecision: () => {},
      onToggleOverview: () => {},
    })
  );
  assert.equal((stageHtml.match(/data-home-focus-bubble="/g) ?? []).length, 1, '一次只渲染一个焦点气泡');
  assert.ok(stageHtml.includes('data-home-focus-bubble="handback"'), '索引 0 聚焦回棒气泡');
  assert.equal(stageHtml.includes('data-brief-pending-item="dec_1"'), false, '当前聚焦回棒时，待拍板卡片内容不会同屏抢夺注意力');
  assert.ok(stageHtml.includes('焦点 1 / 5'), '显示当前气泡在队列中的进度');
  assert.ok(stageHtml.includes('data-home-bubble-dock=""'), '挂载极简底栏进度点');

  const clearedHtml = renderToStaticMarkup(
    React.createElement(HomeFocusStage, {
      bubbles: queue,
      activeIndex: 4,
      clearedAll: true,
      decisions: [d1],
      totalPendingCount: 1,
      showMemorySeedHint: false,
      onSelectIndex: () => {},
      onAdvance: () => {},
      onPrev: () => {},
      onResetQueue: () => {},
      onOpenDoc: () => {},
      onOpenDecision: () => {},
      onOpenDailyReview: () => {},
      onToggleOverview: () => {},
    })
  );
  assert.ok(clearedHtml.includes('data-home-bubbles-cleared=""'), '全部过目后进入清零收口态');
  assert.ok(clearedHtml.includes('本轮 5 个焦点已全部过目'));
});

test('气泡按「分点要点 + 真实改动内容预览 + 具体待确认项」汇报，不裸露脚本名并剥离提交前缀', () => {
  assert.equal(stripCommitPrefix('docs: 中英文 README 可从空数据目录启动'), '中英文 README 可从空数据目录启动');
  assert.equal(stripCommitPrefix('scripts(ui): 全景默认打开每日脉络'), '全景默认打开每日脉络');

  const prevDoc = [
    '# 前端应用',
    '',
    '### 资产库',
    '资产库默认两栏展示。',
    '',
    '### 首页',
    '旧版首页用多张卡片平铺展示所有信息。',
  ].join('\n');
  const nextDoc = [
    '# 前端应用',
    '',
    '### 资产库',
    '资产库默认两栏展示。',
    '',
    '### 首页',
    '新版首页默认进入单焦气泡舞台，每次只聚焦最重要的一件事并提供改动预览。',
  ].join('\n');
  const diffPreview = extractMarkdownChangePreview({ currentText: nextDoc, prevText: prevDoc });
  assert.equal(diffPreview.docTitle, '前端应用', '抽取文档真实 H1 标题而非文件名');
  assert.equal(diffPreview.sectionTitle, '首页', '精确定位实际发生改动的章节');
  assert.equal(diffPreview.isDiff, true, '有上一版快照时标记为本轮改动预览');
  assert.ok(diffPreview.excerpt?.includes('单焦气泡舞台'), '预览精准抽出本轮真正改写的段落');
  assert.equal(diffPreview.excerpt?.includes('资产库默认两栏'), false, '不把未改动章节拿来充数');

  const tsFile = {
    ...makeFile('f_ts', 'src/components/HomeView.tsx'),
    title: 'HomeView.tsx',
    format: 'tsx',
  } as unknown as FileRecord;
  const docFile = {
    ...makeFile('f_doc', 'docs/subsystems/frontend-app.md'),
    title: 'frontend-app',
    format: 'md',
    current_revision_id: 'f_doc_r2',
  } as unknown as FileRecord;
  const events: import('../src/types/guanlan').TimelineEvent[] = [
    {
      event_id: 'e1',
      kind: 'modified',
      file_id: 'f_doc',
      revision_id: 'f_doc_r2',
      prev_revision_id: 'f_doc_r1',
      observed_at: '2026-12-01T16:40:00+08:00',
      addedLines: 12,
      removedLines: 4,
    } as unknown as import('../src/types/guanlan').TimelineEvent,
  ];

  const burst: WorkBurst = {
    id: 'b_human',
    day: '2026-12-01',
    startedAt: '2026-12-01T16:40:00+08:00',
    endedAt: '2026-12-01T16:45:00+08:00',
    eventIds: ['e1'],
    fileIds: ['f_ts', 'f_doc'],
    files: [
      { fileId: 'f_ts', title: 'HomeView.tsx' },
      { fileId: 'f_doc', title: 'frontend-app' },
    ],
    changedSectionTitles: [],
    decisionId: null,
    headline: '2 份文件演进',
    headlineSource: 'generic',
    commitSubject: null,
    dominantStage: '执行',
  };

  const prefetchIds = collectBubblePreviewRevisionIds({
    files: [tsFile, docFile],
    events,
    handbackFiles: [],
    bursts: [burst],
    decisions: [],
    pendingDecisions: [],
  });
  assert.deepEqual(
    prefetchIds,
    ['f_doc_r2', 'f_doc_r1', 'f_ts_r1'],
    '主动收集核心文档与配套界面模块快照用于多页速览'
  );

  const prevUiCode = [
    '/** 首页单焦气泡舞台：旧版说明。 */',
    'export const HomeView = () => <div>旧文案</div>;',
  ].join('\n');
  const nextUiCode = [
    '/** 首页单焦气泡舞台：永远只把最重要的一件事浮现在视口正中。 */',
    'export const HomeView = () => <div><span>本轮改动预览</span><span>确认无误，下一个</span></div>;',
  ].join('\n');
  const uiSlide = extractCodeChangeSlide({
    file: tsFile,
    currentText: nextUiCode,
    prevText: prevUiCode,
    addedLines: 18,
    removedLines: 4,
  });
  assert.equal(uiSlide.category, '界面');
  assert.equal(uiSlide.title, '首页单焦气泡舞台', '界面速览页从 JSDoc 提炼人话标题（不重复类别前缀）');
  assert.ok(
    uiSlide.highlights.some((h) => h.includes('本轮改动预览') && h.includes('确认无误，下一个')),
    '自动抽取本轮新增的界面中文文案供非代码阅读'
  );
  assert.ok(uiSlide.highlights.some((h) => h.includes('+18 / -4 行')));

  const queue = buildFocusBubbleQueue({
    files: [tsFile, docFile],
    events,
    resolveRevisionText: (revId) =>
      revId === 'f_doc_r2'
        ? nextDoc
        : revId === 'f_doc_r1'
          ? prevDoc
          : revId === 'f_ts_r1'
            ? nextUiCode
            : null,
    handbackFiles: [],
    pendingDecisions: [],
    decisions: [],
    bursts: [burst],
    principleCount: 0,
    ruleWall: EMPTY_WALL,
    memoryEntries: [],
    memoryHint: null,
    timelineEntries: [],
    windowLabel: '昨日至今',
  });
  assert.equal(queue.length, 1);
  assert.equal(queue[0].brief.headline, '《前端应用》·「首页」已更新', '标题用真实文档名与改动章节，绝不暴露 frontend-app');
  assert.equal(queue[0].brief.primaryDocFileId, 'f_doc', '主核对入口优先指向架构/业务文档而非代码脚本');
  assert.equal(focusBubblePreview(queue[0]).kindLabel, '进展汇报');
  assert.equal(queue[0].brief.slides.length, 2, '同时组装文档与界面两页改动速览');
  assert.equal(queue[0].brief.slides[0].category, '文档');
  assert.equal(queue[0].brief.slides[1].category, '界面');
  assert.ok(queue[0].brief.points.some((p) => p.includes('+12 / -4 行')), '要点给出真实变动规模');
  assert.ok(queue[0].brief.preview?.excerpt.includes('单焦气泡舞台'), '气泡内置真实改写段落预览');
  assert.ok(queue[0].brief.confirmPrompt.includes('《前端应用》「首页」'), '待确认项直指具体改动章节而非套话');

  const html = renderToStaticMarkup(
    React.createElement(HomeFocusStage, {
      bubbles: queue,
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
      onDispatchBurst: () => {},
    })
  );
  assert.ok(html.includes('data-bubble-points=""'), '气泡内渲染编号事实要点');
  assert.ok(html.includes('data-bubble-change-deck=""') && html.includes('data-deck-counter=""'), '多页改动时挂载可翻页阅读速览模块');
  assert.ok(html.includes('data-deck-autoplay="playing"') && html.includes('data-deck-progress=""'), '具体改动速览默认开启自动翻页与进度细条');
  assert.ok(html.includes('data-home-bubble-autoplay="on"'), '底栏居中胶囊内置自动轮播开关');
  assert.ok(html.includes('1 / 2'), '显示速览页码进度');
  assert.ok(html.includes('data-bubble-preview=""') && html.includes('本轮改动预览'), '气泡内直接渲染真实改动内容预览');
  assert.ok(html.includes('data-bubble-confirm=""') && html.includes('待你确认：'), '给出明确具体的待确认项');
  assert.equal(html.includes('j / k 切换气泡'), false, '底栏不再铺散快捷键说明文字，保持极简居中胶囊');
  assert.equal(html.includes('sm:grid-cols-2'), false, '气泡内采用单栏纵轴阅读流，不切分成两块窄盒');
  assert.equal(html.includes('HomeView.tsx'), false, '默认视口不裸露底层脚本文件名');
  assert.equal(html.includes('来自提交摘要'), false, '不暴露系统内部拼接术语');
  assert.equal(html.includes('data-bubble-raw-files-list'), false, '底层文件清单默认折叠收起');
  assert.ok(html.includes('data-bubble-raw-files-toggle=""'), '保留按需展开底层文件的低调入口');
  assert.ok(html.includes('data-bubble-open-primary-doc=""'), '预览区提供直达核心文档全文入口');

  const priorCommitBursts = buildWorkBursts({
    events: [
      {
        event_id: 'ev_later',
        kind: 'modified',
        file_id: 'f_ts',
        observed_at: '2026-12-01T16:40:00+08:00',
      } as unknown as import('../src/types/guanlan').TimelineEvent,
    ],
    files: [tsFile],
    commits: [
      {
        sha: 'old_sha',
        date: '2026-12-01T16:32:00+08:00',
        subject: 'docs: 中英文 README 可从空数据目录启动',
      },
    ],
  });
  assert.notEqual(
    priorCommitBursts[0].headlineSource,
    'commit',
    '早于本轮改动开始 8 分钟前的旧提交不得张冠李戴到新的未提交改动上'
  );

  const memWall: MemoryRuleWall = {
    activeCount: 2,
    newThisWeek: 1,
    carriers: [{ fileId: 'f_agents', path: 'AGENTS.md', kind: 'memory' }],
    unreadable: [],
    rules: [
      {
        key: 'r1',
        text: '先建分支，不直接在 main 上提交。',
        fileId: 'f_agents',
        path: 'AGENTS.md',
        line: 20,
        section: '动手',
        kind: 'memory',
        date: '2026-12-01',
        deprecated: false,
      },
      {
        key: 'r2',
        text: '不写用户的业务文件。',
        fileId: 'f_agents',
        path: 'AGENTS.md',
        line: 40,
        section: '红线',
        kind: 'memory',
        date: '2026-12-01',
        deprecated: false,
      },
    ],
  };
  const multiEvidenceDecision: DecisionAssertion = {
    ...makeDecision('dec_multi'),
    evidences: [
      { ...makeDecision('dec_multi').evidences[0], exactQuote: '方案 A 主张单焦气泡' },
      {
        ...makeDecision('dec_multi').evidences[0],
        source_id: 'ev_2',
        relative_path: 'docs/评审记录.md',
        lineStart: 12,
        lineEnd: 15,
        exactQuote: '方案 B 主张传统多栏概览',
      },
    ],
  };
  const dynamicQueue = buildFocusBubbleQueue({
    files: [makeFile('f1', 'docs/首页打磨.md')],
    handbackFiles: [],
    pendingDecisions: [
      {
        decisionId: 'dec_multi',
        question: multiEvidenceDecision.question,
        status: '来源不一致',
        options: multiEvidenceDecision.options,
        recommendation: multiEvidenceDecision.recommendation,
        impactCount: 1,
        conflictNote: '两份文档口径不同',
        sourcePath: 'docs/首页打磨.md',
        stallDays: 2,
        firstObservedDay: '2026-11-29',
      },
    ],
    decisions: [multiEvidenceDecision],
    bursts: [],
    principleCount: 2,
    ruleWall: memWall,
    memoryEntries: [],
    memoryHint: null,
    timelineEntries: [
      {
        id: 't1',
        kind: 'decision',
        date: '2026-12-01',
        stamp: '12-01 16:00',
        sortKey: '2026-12-01T16:00:00+08:00',
        title: '确定单焦气泡流',
        meta: '已确认',
        decisionId: 'dec_multi',
      },
      {
        id: 't2',
        kind: 'iteration',
        date: '2026-12-01',
        stamp: '12-01 17:00',
        sortKey: '2026-12-01T17:00:00+08:00',
        title: '完成顶栏降噪',
        meta: '涉及 3 份文件',
        fileId: 'f1',
      },
    ],
    windowLabel: '昨日至今',
  });
  assert.equal(dynamicQueue[0].brief.slides.length, 2, '多源决策依据生成多页轮播');

  const memHtml = renderToStaticMarkup(
    React.createElement(HomeFocusStage, {
      bubbles: dynamicQueue,
      activeIndex: 1,
      clearedAll: false,
      decisions: [multiEvidenceDecision],
      totalPendingCount: 1,
      showMemorySeedHint: false,
      onSelectIndex: () => {},
      onAdvance: () => {},
      onPrev: () => {},
      onResetQueue: () => {},
      onOpenDoc: () => {},
      onOpenDecision: () => {},
    })
  );
  assert.ok(memHtml.includes('data-memory-rule-carousel=""') && memHtml.includes('1 / 2'), '核心铁律改为单条大字自动轮播');

  const tlHtml = renderToStaticMarkup(
    React.createElement(HomeFocusStage, {
      bubbles: dynamicQueue,
      activeIndex: 2,
      clearedAll: false,
      decisions: [multiEvidenceDecision],
      totalPendingCount: 1,
      showMemorySeedHint: false,
      onSelectIndex: () => {},
      onAdvance: () => {},
      onPrev: () => {},
      onResetQueue: () => {},
      onOpenDoc: () => {},
      onOpenDecision: () => {},
    })
  );
  assert.ok(tlHtml.includes('data-timeline-replay=""') && tlHtml.includes('脉络回放'), '阶段脉络改为动态时光回放轮播');
});

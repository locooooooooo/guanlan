import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import HomeView from '../src/components/HomeView';
import { TopHeader } from '../src/components/TopHeader';
import { EMPTY_WORKSPACE_CONFIG } from '../src/stores/useWorkspaceStore';
import type {
  DecisionAssertion,
  FileRecord,
  TimelineEvent,
} from '../src/types/guanlan';
import {
  buildActiveDaysIndex,
  buildDeskDayPageModel,
  buildWallMonthModel,
  cellMatchesWallFilter,
  extractDailySign,
  localTodayKey,
} from '../src/utils/deskCalendar';
import type { MemoryRuleWall } from '../src/utils/memoryRules';
import type { WorkBurst } from '../src/utils/sessionBursts';

function readSrc(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');
}

function shiftDayKey(key: string, deltaDays: number): string {
  const [year, month, day] = key.split('-').map(Number);
  const shifted = new Date(year, month - 1, day + deltaDays);
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${shifted.getFullYear()}-${pad(shifted.getMonth() + 1)}-${pad(shifted.getDate())}`;
}

function makeFile(id: string, relativePath: string, title = '文档'): FileRecord {
  return {
    file_id: id,
    relative_path: relativePath,
    title,
    format: 'md',
    created_at: '2026-12-01T09:00:00+08:00',
    updated_at: '2026-12-07T10:00:00+08:00',
    current_revision_id: `${id}_r1`,
    revisions: [
      {
        revision_id: `${id}_r1`,
        file_id: id,
        versionNumber: 1,
        observed_at: '2026-12-07T10:00:00+08:00',
        contentHash: `h_${id}`,
        summary: '摘要',
        outline: [],
        metrics: { tokens: 120, lines: 12 },
      },
    ],
  } as unknown as FileRecord;
}

function makeBurst(id: string, day: string, headline: string, startIso: string): WorkBurst {
  return {
    id,
    day,
    startedAt: startIso,
    endedAt: startIso,
    eventIds: [`ev_${id}`],
    fileIds: ['f_spec'],
    files: [
      {
        fileId: 'f_spec',
        title: 'spec.md',
      },
    ],
    changedSectionTitles: [],
    decisionId: null,
    headline,
    headlineSource: 'commit',
    commitSubject: null,
    dominantStage: '决策',
  };
}

function makeDecision(
  id: string,
  status: DecisionAssertion['status'],
  observedAt: string,
  question = '桌面端全局唤起快捷键冲突处理策略'
): DecisionAssertion {
  return {
    decision_id: id,
    code: 'D1',
    namespace: '默认',
    topic: '快捷键',
    question,
    status,
    isCandidateOnly: false,
    options: ['改用 Ctrl+Shift+Space', '保留并自定义'],
    recommendation: '改用 Ctrl+Shift+Space',
    impactBlocked: ['f_spec'],
    impactAllowed: [],
    confirmationBasis:
      status === '已确认'
        ? {
            recordText: '改用 Ctrl+Shift+Space',
            confirmer: 'maintainer',
            confirmedAt: observedAt,
            file_id: 'f_spec',
            revision_id: 'f_spec_r1',
            lineRange: [8, 8],
          }
        : undefined,
    evidences: [
      {
        source_id: `ev_${id}`,
        file_id: 'f_spec',
        revision_id: 'f_spec_r1',
        relative_path: 'docs/contract.md',
        lineStart: 8,
        lineEnd: 8,
        observed_at: observedAt,
        claimedStatus: status,
        exactQuote: 'Alt+Space 冲突',
        note: '',
      },
    ],
  };
}

function makeRuleWall(): MemoryRuleWall {
  return {
    activeCount: 2,
    newThisWeek: 1,
    carriers: [{ fileId: 'f_agents', path: 'AGENTS.md', kind: 'memory' }],
    unreadable: [],
    rules: [
      {
        key: 'f_agents#10',
        text: '严禁在扫描对账阶段将跳过目录判定为删除',
        fileId: 'f_agents',
        path: 'AGENTS.md',
        line: 10,
        section: '红线',
        kind: 'memory',
        date: '2026-12-07',
        deprecated: false,
      },
      {
        key: 'f_agents#12',
        text: '旧规：12月4日立下的契约守护原则',
        fileId: 'f_agents',
        path: 'AGENTS.md',
        line: 12,
        section: '红线',
        kind: 'memory',
        date: '2026-12-04',
        deprecated: false,
      },
    ],
  };
}

test('CAL-01/CAL-02：时间诚实过滤——历史工作回合与旧记忆严格不冒充今日，跨日未决结转到今日并标注出处', () => {
  const files = [
    makeFile('f_spec', 'docs/contract.md', '桌面端全局热键契约'),
    makeFile('f_agents', 'AGENTS.md', '编码智能体说明'),
  ];
  const bursts = [
    makeBurst('b_today', '2026-12-07', '存储契约：调整 Win32 路径解析边界', '2026-12-07T14:20:00+08:00'),
    makeBurst('b_old', '2026-12-04', '三日前的历史代码回合绝不可冒充今日', '2026-12-04T16:10:00+08:00'),
  ];
  const decisions = [
    makeDecision('dec_carried', '待确认', '2026-12-04T11:00:00+08:00'),
    makeDecision('dec_today_ok', '已确认', '2026-12-07T15:00:00+08:00', '快捷键默认方案已敲定'),
  ];
  const ruleWall = makeRuleWall();

  const todayModel = buildDeskDayPageModel({
    selectedDate: '2026-12-07',
    todayKey: '2026-12-07',
    files,
    bursts,
    decisions,
    ruleWall,
    dispatches: [],
  });

  assert.equal(todayModel.isToday, true);
  assert.equal(todayModel.isPeacefulEmpty, false);
  assert.deepEqual(
    todayModel.bursts.map((b) => b.id),
    ['b_today'],
    '今日日历页仅包含 2026-12-07 的工作回合，12-04 回合绝不泄漏进来'
  );
  assert.deepEqual(
    todayModel.newMemories.map((m) => m.key),
    ['f_agents#10'],
    '今日新立记忆只收 2026-12-07 条目'
  );
  assert.equal(todayModel.pendingDecisions.length, 1);
  assert.equal(todayModel.pendingDecisions[0].isCarriedOver, true);
  assert.equal(todayModel.pendingDecisions[0].originMonthDay, '12-04', '跨日未决标注原日出处');
  assert.equal(todayModel.resolvedDecisions.length, 1);
  assert.equal(todayModel.resolvedDecisions[0].confirmedDay, '2026-12-07');

  const pastModel = buildDeskDayPageModel({
    selectedDate: '2026-12-04',
    todayKey: '2026-12-07',
    files,
    bursts,
    decisions,
    ruleWall,
    dispatches: [],
  });
  assert.equal(pastModel.isToday, false);
  assert.deepEqual(pastModel.bursts.map((b) => b.id), ['b_old']);
  assert.deepEqual(pastModel.newMemories.map((m) => m.key), ['f_agents#12']);
  assert.equal(pastModel.nextActiveDay?.date, '2026-12-07', '活跃日索引直接跳转到下一个有记录的日子');

  const idlePastModel = buildDeskDayPageModel({
    selectedDate: '2026-12-05',
    todayKey: '2026-12-07',
    files,
    bursts,
    decisions,
    ruleWall,
    dispatches: [],
  });
  assert.equal(idlePastModel.pendingDecisions.length, 0, '跨日未决结转到今日，不堆到无关历史页上');
});

test('CAL-02：「今日清平」诚实空态——今日零活动零待决时不捏造占位盒，提供上一活跃日回看便签与核心卷宗', () => {
  const todayKey = localTodayKey();
  const prevActiveDay = shiftDayKey(todayKey, -3);
  const files = [
    makeFile('f_agents', 'AGENTS.md', '项目铁律'),
    makeFile('f_spec', 'docs/spec.md', '核心架构说明书'),
  ];
  const bursts = [
    makeBurst('b_old', prevActiveDay, '收口检索路由性能', `${prevActiveDay}T18:00:00+08:00`),
  ];
  const peacefulModel = buildDeskDayPageModel({
    selectedDate: todayKey,
    todayKey,
    files,
    bursts,
    decisions: [],
    ruleWall: { activeCount: 0, newThisWeek: 0, carriers: [], unreadable: [], rules: [] },
    dispatches: [],
  });

  assert.equal(peacefulModel.isPeacefulEmpty, true);
  assert.equal(peacefulModel.prevActiveDay?.date, prevActiveDay);
  assert.equal(peacefulModel.coreDocuments.length, 2);

  const html = renderToStaticMarkup(
    React.createElement(HomeView, {
      files,
      events: [
        {
          event_id: 'e_old',
          file_id: 'f_spec',
          revision_id: 'f_spec_r1',
          kind: 'modified',
          observed_at: `${prevActiveDay}T18:00:00+08:00`,
          source_time: `${prevActiveDay}T18:00:00+08:00`,
          topic_lane: '默认专题',
          headline: '旧记录变更',
          detail: '收口检索路由性能',
        } as unknown as TimelineEvent,
      ],
      decisions: [],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      initialSelectedDate: todayKey,
    })
  );

  assert.ok(html.includes('data-calendar-peaceful-empty=""'), '无待决与今日活动时渲染今日清平空态');
  assert.ok(html.includes('data-calendar-peaceful-prev=""'), '渲染最近活跃日回看便签');
  assert.ok(html.includes('data-calendar-core-docs=""'), '挂载核心卷宗快捷阅读胶囊');
  assert.equal(html.includes('今日暂无待决，无需拍板'), false, '不再渲染三个写着暂无的监控盒子');
});

test('CAL-03：墙上整月挂历——7 列星期对齐、≤12 字日签提纯、3 档筛查与历史回放切换', () => {
  const ruleWall = makeRuleWall();
  const bursts = [
    makeBurst('b1', '2026-12-04', 'feat(core): 实现工作区文件扫描优化与缓存索引', '2026-12-04T10:00:00+08:00'),
    makeBurst('b2', '2026-12-07', '存储契约：调整路径边界', '2026-12-07T14:20:00+08:00'),
  ];
  const decisions = [makeDecision('dec_ok', '已确认', '2026-12-07T15:00:00+08:00')];

  assert.ok(
    extractDailySign('feat(core): 实现工作区文件扫描优化与缓存索引').length <= 12,
    '月历格内日签强制收束在 12 字以内，绝不折行撑爆月历格子'
  );

  const monthModel = buildWallMonthModel({
    year: 2026,
    month: 12,
    selectedDate: '2026-12-07',
    todayKey: '2026-12-07',
    bursts,
    decisions,
    ruleWall,
  });

  assert.equal(monthModel.ribbonDays.length, 31);
  assert.equal(monthModel.cells.length % 7, 0);
  const dec7Cell = monthModel.cells.find((c) => c.date === '2026-12-07');
  const dec4Cell = monthModel.cells.find((c) => c.date === '2026-12-04');
  assert.ok(dec7Cell && dec7Cell.resolvedDecisionCount === 1 && dec7Cell.memoryCount === 1);
  assert.ok(dec4Cell && dec4Cell.resolvedDecisionCount === 0 && dec4Cell.burstCount === 1);
  assert.equal(cellMatchesWallFilter(dec7Cell, 'decisions'), true);
  assert.equal(cellMatchesWallFilter(dec4Cell, 'decisions'), false);
  assert.equal(cellMatchesWallFilter(dec7Cell, 'memory'), true);

  const wallHtml = renderToStaticMarkup(
    React.createElement(HomeView, {
      files: [makeFile('f_spec', 'docs/contract.md')],
      events: [],
      decisions,
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      initialCalendarMode: 'month',
      initialSelectedDate: '2026-12-07',
    })
  );
  assert.ok(wallHtml.includes('data-home-mode="wall"'));
  assert.ok(wallHtml.includes('data-wall-calendar=""'));
  assert.ok(wallHtml.includes('data-wall-filter="decisions"'));
  assert.ok(wallHtml.includes('data-wall-filter="memory"'));

  const active = buildActiveDaysIndex({ bursts, decisions, ruleWall });
  assert.deepEqual(active.map((d) => d.date), ['2026-12-04', '2026-12-07']);

  const historyHtml = renderToStaticMarkup(
    React.createElement(HomeView, {
      files: [makeFile('f_spec', 'docs/contract.md')],
      events: [],
      decisions,
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      initialCalendarMode: 'day',
      initialSelectedDate: '2026-12-04',
    })
  );
  assert.ok(
    historyHtml.includes('data-calendar-history-bookmark=""') && historyHtml.includes('回到今日 (T)'),
    '从挂历切入历史日期时右上方挂上历史回放回到今日标签'
  );
});

test('CAL-04：TopHeader 收敛为正交 3 标签「日历 · 星图 · 资产库」，星图直落画布且日历入口收敛回主页', () => {
  const headerHtml = renderToStaticMarkup(
    React.createElement(TopHeader, {
      activeTab: 'home',
      onSelectTab: () => {},
      searchQuery: '',
      onSearchChange: () => {},
      searchHits: [],
      onSelectSearchHit: () => {},
      unreadFilesCount: 0,
      contextBasketCount: 0,
      eventCount: 5,
      decisions: [],
      onOpenDecision: () => {},
      config: {
        ...EMPTY_WORKSPACE_CONFIG,
        rootPath: 'f:\\GuanLan',
        rootKey: 'f:\\GuanLan',
        enumSnapshot: { ...EMPTY_WORKSPACE_CONFIG.enumSnapshot, totalCount: 12 },
      },
      dataSource: 'real',
      scanSummary: '',
      dataError: null,
      files: [],
      sidebarFilters: { quickScope: 'all', folder: 'all', semanticRole: 'all', role: 'all', topic: 'all' },
      onUpdateSidebarFilters: () => {},
      onResetSidebarFilters: () => {},
      libraryMode: 'read',
      onLibraryModeChange: () => {},
      onOpenSettings: () => {},
      onOpenMcpConsole: () => {},
      onOpenContextDrawer: () => {},
    })
  );
  assert.ok(headerHtml.includes('>日历<'), 'TopHeader 主视图第 1 标签为日历');
  assert.ok(headerHtml.includes('>星图<'), 'TopHeader 主视图第 2 标签为星图');
  assert.ok(headerHtml.includes('>资产库<'), 'TopHeader 主视图第 3 标签为资产库');
  assert.equal(headerHtml.includes('>首页<'), false);
  assert.equal(headerHtml.includes('>全景溯源<'), false);

  const storeSrc = readSrc('stores/useWorkspaceStore.tsx');
  assert.ok(
    storeSrc.includes("useState<PanoramaMode>('canvas')"),
    '星图子视图默认直落 canvas 知识星图画布'
  );

  const viewsSrc = readSrc('components/app/AppMainViews.tsx');
  assert.ok(
    viewsSrc.includes("onOpenDailyCalendar={(date) =>") && viewsSrc.includes("onOpenContextDrawer={openContextDrawer}"),
    'AppMainViews 将日历焦点与交棒抽屉接线至 HomeView'
  );
});

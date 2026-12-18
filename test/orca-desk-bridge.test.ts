import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import HomeView from '../src/components/HomeView';
import type { DispatchSummaryDto, OrcaStatusResponse } from '../src/services/apiTypes';
import type { FileRecord, TimelineEvent } from '../src/types/guanlan';
import { buildDeskDayPageModel, localTodayKey } from '../src/utils/deskCalendar';

function readSrc(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');
}

function makeFile(id: string, relativePath: string, title = '文档'): FileRecord {
  return {
    file_id: id,
    relative_path: relativePath,
    title,
    format: 'md',
    created_at: '2026-12-01T09:00:00+08:00',
    updated_at: '2026-12-17T10:00:00+08:00',
    current_revision_id: `${id}_r1`,
    revisions: [
      {
        revision_id: `${id}_r1`,
        file_id: id,
        versionNumber: 1,
        observed_at: '2026-12-17T10:00:00+08:00',
        contentHash: `h_${id}`,
        summary: '摘要',
        outline: [],
        metrics: { tokens: 120, lines: 12 },
      },
    ],
  } as unknown as FileRecord;
}

function makeRunningDispatch(overrides: Partial<DispatchSummaryDto> = {}): DispatchSummaryDto {
  return {
    dispatch_id: 'DISP-101',
    seq_num: 101,
    initiative_id: null,
    title: '按批注补上大目录熔断并交叉审查边界',
    goal_summary: '补充大目录熔断',
    status: 'in_progress',
    target_platform: 'orca',
    agent_name: 'antigravity',
    worktree_path: 'F:/wt/disp-101',
    branch: 'guanlan/disp-101-meltdown',
    session_id: 'orca_session_id:sess-101',
    decision_ids: [],
    baseline_revisions: [],
    directory_rules: [],
    changed_paths: [],
    context_drift: [],
    delivery_summary: null,
    ai_recommendation: null,
    last_heartbeat_at_ms: 1765960000000,
    is_stalled: false,
    stalled_duration_secs: null,
    created_at_ms: 1765960000000,
    updated_at_ms: 1765960000000,
    ...overrides,
  };
}

const onlineOrca: OrcaStatusResponse = {
  ok: true,
  cached: false,
  installed: true,
  running: true,
  runtime_ready: true,
  executable: 'C:/Users/demo/AppData/Local/Programs/orca/resources/bin/orca.exe',
  app_version: '1.4.312',
  default_agent: 'antigravity',
  agents: [
    { id: 'codex', name: 'Codex', default: false },
    { id: 'antigravity', name: 'Antigravity', default: true },
  ],
  hint: 'Orca 运行中',
};

const offlineOrca: OrcaStatusResponse = {
  ok: true,
  cached: false,
  installed: true,
  running: false,
  runtime_ready: false,
  executable: 'C:/Users/demo/AppData/Local/Programs/orca/resources/bin/orca.exe',
  app_version: null,
  default_agent: null,
  agents: [],
  hint: '已安装 Orca，但桌面客户端尚未运行',
};

test('buildDeskDayPageModel：分离进行中 Orca 沙盒回合且零活动时维持今日清平', () => {
  const today = localTodayKey();
  const files = [makeFile('f_agents', 'AGENTS.md', '铁律')];
  const emptyModel = buildDeskDayPageModel({
    selectedDate: today,
    todayKey: today,
    files,
    bursts: [],
    decisions: [],
    ruleWall: { activeCount: 0, newThisWeek: 0, carriers: [], unreadable: [], rules: [] },
    dispatches: [makeRunningDispatch({ status: 'issued' })],
  });
  assert.equal(emptyModel.runningDispatches.length, 0);
  assert.equal(emptyModel.isPeacefulEmpty, true);

  const runningModel = buildDeskDayPageModel({
    selectedDate: today,
    todayKey: today,
    files,
    bursts: [],
    decisions: [],
    ruleWall: { activeCount: 2, newThisWeek: 0, carriers: [], unreadable: [], rules: [] },
    dispatches: [makeRunningDispatch()],
  });
  assert.equal(runningModel.runningDispatches.length, 1);
  assert.equal(runningModel.isPeacefulEmpty, false);
  assert.ok(runningModel.summaryLine.includes('Orca 正在 1 个独立沙盒中推进任务'));
});

test('DeskCalendarView SSR：Orca 在线显示一句话派单、Agent 胶囊与跳去车间，离线自动退化为复制交棒单', () => {
  const today = localTodayKey();
  const files = [makeFile('f_agents', 'AGENTS.md', '铁律')];
  const events: TimelineEvent[] = [];

  const onlineHtml = renderToStaticMarkup(
    React.createElement(HomeView, {
      files,
      events,
      decisions: [],
      dispatches: [makeRunningDispatch()],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      orcaStatus: onlineOrca,
      selectedOrcaAgent: 'antigravity',
      onSelectOrcaAgent: () => {},
      evidenceCount: 2,
      onQuickDispatchToOrca: async () => ({ ok: true, dispatchId: 'DISP-101' }),
      onCopyHandoff: async () => true,
      onOpenInOrca: async () => true,
      initialSelectedDate: today,
    })
  );

  assert.ok(onlineHtml.includes('data-calendar-orca-status="running"'), '展示 Orca 运行中状态微标');
  assert.ok(onlineHtml.includes('data-calendar-quick-dispatch=""'), '渲染顶部单行一句话派单区');
  assert.ok(onlineHtml.includes('data-calendar-quick-dispatch-input=""'), '渲染单行派单输入框');
  assert.ok(onlineHtml.includes('data-calendar-orca-agent=""'), '渲染极简 Agent 切换胶囊');
  assert.ok(onlineHtml.includes('Antigravity'));
  assert.ok(onlineHtml.includes('Codex'));
  assert.ok(onlineHtml.includes('data-calendar-dispatch-mode="orca"'));
  assert.ok(onlineHtml.includes('派给 Orca'));
  assert.ok(onlineHtml.includes('data-calendar-evidence-badge=""'));
  assert.ok(onlineHtml.includes('2 处'));
  assert.ok(onlineHtml.includes('data-calendar-running-dispatch="DISP-101"'));
  assert.ok(onlineHtml.includes('Orca 沙盒施工中'));
  assert.ok(onlineHtml.includes('data-calendar-jump-orca="DISP-101"'));
  assert.ok(onlineHtml.includes('跳去车间'));

  const offlineHtml = renderToStaticMarkup(
    React.createElement(HomeView, {
      files,
      events,
      decisions: [],
      dispatches: [],
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      orcaStatus: offlineOrca,
      onQuickDispatchToOrca: async () => ({ ok: true, fallbackCopied: true }),
      onCopyHandoff: async () => true,
      initialSelectedDate: today,
    })
  );

  assert.equal(offlineHtml.includes('data-calendar-orca-status="running"'), false, '离线不虚报 Orca 运行中');
  assert.equal(offlineHtml.includes('data-calendar-orca-agent=""'), false, '离线隐藏 Agent 胶囊');
  assert.ok(offlineHtml.includes('data-calendar-dispatch-mode="fallback"'), '离线派单按钮退化为复制交棒单');
  assert.ok(offlineHtml.includes('复制交棒单'));
});

test('源码接线：AppMainViews -> HomeView -> DeskCalendarView 闭环连通且 AgentContextDrawer 收敛冗余派发 UI', () => {
  const appMain = readSrc('components/app/AppMainViews.tsx');
  const home = readSrc('components/HomeView.tsx');
  const desk = readSrc('components/DeskCalendarView.tsx');
  const drawer = readSrc('components/modals/AgentContextDrawer.tsx');

  for (const token of [
    'onQuickResolved={',
    'orcaStatus={ctx.orcaStatus}',
    'onQuickDispatchToOrca={ctx.handleQuickDispatchToOrca}',
    'onOpenInOrca={ctx.handleOpenInOrca}',
  ]) {
    assert.ok(appMain.includes(token), `AppMainViews 缺 ${token}`);
  }
  for (const token of ["e.key === 'd' || e.key === 'D'", 'quickDispatchFocusSeq', 'onOpenInOrca={onOpenInOrca}']) {
    assert.ok(home.includes(token), `HomeView 缺 ${token}`);
  }
  for (const token of ['quickDispatchFocusSeq', 'onQuickDispatchToOrca', 'onOpenInOrca']) {
    assert.ok(desk.includes(token), `DeskCalendarView 缺 ${token}`);
  }
  assert.equal(
    drawer.includes('data-dispatch-adapter-btn="custom"'),
    false,
    'AgentContextDrawer 已移除冗余 custom 派发按钮'
  );
  assert.equal(
    drawer.includes('CUSTOM_DISPATCH_TEMPLATE_STORAGE_KEY'),
    false,
    'AgentContextDrawer 不再读取自定义命令行模板'
  );
});

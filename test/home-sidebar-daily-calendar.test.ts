import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  computeProjectIterationSummary,
  formatIterationDuration,
} from '../src/utils/projectIteration';
import {
  buildDailyCalendarIndex,
  buildMonthCalendarGrid,
  buildYearMonthsGrid,
  pickInitialCalendarMonth,
  shiftYearMonth,
} from '../src/utils/dailyCalendar';
import { buildDailyReviewStream } from '../src/utils/dailyReview';
import HomeView from '../src/components/HomeView';
import DailyReviewCalendar from '../src/components/DailyReviewCalendar';
import { AppLibraryStage } from '../src/components/app/AppLibraryStage';
import { useWorkspaceStore } from '../src/stores/useWorkspaceStore';
import type { EventDaysResult } from '../src/services/apiTypes';
import type { FileRecord, TimelineEvent } from '../src/types/guanlan';

function readSrc(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');
}

function makeFile(id: string, relPath: string, format: string, observedAt = '2026-12-01T10:00:00+08:00'): FileRecord {
  return {
    file_id: id,
    relative_path: relPath,
    title: relPath.split('/').pop() ?? id,
    format,
    folder: relPath.includes('/') ? relPath.split('/').slice(0, -1).join('/') : '.',
    role: '概览',
    roleProvenance: 'default',
    topics: [],
    coverage: 'full_text',
    current_revision_id: `rev_${id}`,
    revisions: [
      {
        revision_id: `rev_${id}`,
        file_id: id,
        versionNumber: 1,
        content_sha256: `sha_${id}`,
        observed_at: observedAt,
        source_time: observedAt.slice(0, 10),
        sizeBytes: 512,
        snapshotAvailable: true,
        summaryNote: '',
        markdownContent: '',
      },
    ],
  } as unknown as FileRecord;
}

function makeEvent(id: string, fileId: string, day: string, kind = 'modified'): TimelineEvent {
  return {
    event_id: id,
    file_id: fileId,
    revision_id: `rev_${fileId}`,
    kind,
    source_time: `${day}T10:00:00+08:00`,
    observed_at: `${day}T10:00:00+08:00`,
    summary: `更新 ${fileId}`,
  } as unknown as TimelineEvent;
}

test('projectIteration：准确计算迭代时长、活跃天数、近 7 日脉搏与中文跨度', () => {
  assert.equal(formatIterationDuration(0), '暂无记录');
  assert.equal(formatIterationDuration(8), '8 天');
  assert.equal(formatIterationDuration(45), '1 个月 15 天');
  assert.equal(formatIterationDuration(400), '1 年 1 个月');

  const files = [
    makeFile('f1', 'docs/plan.md', 'md'),
    makeFile('f2', 'src/app.tsx', 'tsx'),
    makeFile('f3', 'package-lock.json', 'json'),
  ];
  const events = [
    makeEvent('e1', 'f1', '2026-11-24'),
    makeEvent('e2', 'f2', '2026-12-01'),
  ];
  const summary = computeProjectIterationSummary({
    projectName: 'GuanLan',
    rootPath: 'f:\\GuanLan',
    files,
    events,
    eventDays: {
      granularity: 'day',
      groups: [
        { date: '2026-12-01', count: 15, kinds: { modified: 15 }, formats: { tsx: 15 }, samples: [] },
        { date: '2026-11-25', count: 2, kinds: { modified: 2 }, formats: { md: 2 }, samples: [] },
        { date: '2026-11-24', count: 1, kinds: { appeared: 1 }, formats: { md: 1 }, samples: [] },
      ],
      total_events: 18,
      undated_count: 0,
      has_more: false,
    } as never,
    totalEventCount: 18,
    nowMs: Date.parse('2026-12-01T18:00:00+08:00'),
  });

  assert.equal(summary.projectName, 'GuanLan');
  assert.equal(summary.startedDay, '2026-11-24');
  assert.equal(summary.latestDay, '2026-12-01');
  assert.equal(summary.spanDays, 8);
  assert.equal(summary.durationLabel, '8 天');
  assert.equal(summary.activeDaysCount, 3);
  assert.equal(summary.totalEvents, 18);
  assert.equal(summary.docCount, 1);
  assert.equal(summary.codeCount, 1);
  assert.equal(summary.recentSevenDays.length, 7);
  assert.equal(summary.recentSevenDays[6]?.day, '2026-12-01');
  assert.equal(summary.recentSevenDays[6]?.count, 15);
});

test('普通资料目录按最早和最近记录显示跨度，近七天以今天为准', () => {
  const events = [makeEvent('a', 'plan', '2026-10-06'), makeEvent('b', 'plan', '2026-10-09')];
  const summary = computeProjectIterationSummary({
    rootPath: 'D:/活动/秋季展览',
    files: [makeFile('plan', '策展/展台.md', 'md')],
    events,
    eventDays: {
      granularity: 'month', order: 'occurred',
      groups: [{ date: '2026-10-01', count: 2, kinds: {}, formats: {}, samples: [] }],
    } as never,
    nowMs: Date.parse('2026-12-02T12:00:00'),
  });
  assert.equal(summary.projectName, '秋季展览');
  assert.equal(summary.startedDay, '2026-10-06', '月份汇总的月初不是实际记录日');
  assert.equal(summary.spanDays, 4, '跨度止于最近记录日');
  assert.equal(summary.activeDaysCount, 2);
  assert.equal(summary.recentSevenDays.at(-1)?.day, '2026-12-02');
  assert.ok(summary.recentSevenDays.every(({ count }) => count === 0));
});

test('HomeView SSR：渲染案头日历页眉项目名、月微缩刻度条与整月挂历缩放入口', () => {
  const files = [makeFile('f1', 'docs/plan.md', 'md')];
  const events = [
    makeEvent('e1', 'f1', '2026-11-24'),
    makeEvent('e2', 'f1', '2026-12-01'),
  ];
  const html = renderToStaticMarkup(
    React.createElement(HomeView, {
      files,
      events,
      decisions: [],
      projectName: 'GuanLan',
      rootPath: 'f:\\GuanLan',
      onOpenDoc: () => {},
      onOpenPanorama: () => {},
      onOpenDailyCalendar: () => {},
      dataSource: 'real',
    } as never)
  );
  assert.equal(html.includes('data-home-project-sidebar'), false, '默认首页不再渲染左侧物理目录/项目边栏');
  assert.ok(html.includes('GuanLan'), '台历右上角展示当前项目名');
  assert.ok(html.includes('data-calendar-month-ribbon=""'), '悬挂载有月微缩刻度眉');
  assert.ok(html.includes('data-calendar-zoom-month=""'), '提供退后看整月挂历直达入口');
});

test('首次打开普通资料目录时，历史旧事件不算入今日，如实呈现今日清平并附带最近活跃日便签', () => {
  const files = [makeFile('plan', '策展/展台.md', 'md')];
  const events = [makeEvent('saved', 'plan', '2005-10-06')];
  const html = renderToStaticMarkup(React.createElement(HomeView, {
    files, events, decisions: [], onOpenDoc: () => {}, onOpenPanorama: () => {},
  }));
  assert.ok(html.includes('data-calendar-peaceful-empty=""'), '今日无实质事件时如实呈递今日清平');
  assert.ok(html.includes('案头无阻塞卡点，智能体今日尚无新提交'), '严格按自然日诚实呈现，不将历史旧提交冒充为今日');
  assert.ok(html.includes('data-calendar-peaceful-prev=""'), '提供上一活跃日回看便签');
});

test('阅读每日记录时，版本链未载入也不会短暂展示最新版正文', () => {
  const file = makeFile('plan', '策展/展台.md', 'md');
  file.revisions[0].markdownContent = '最新版展台宽度为 150 厘米。';
  const sourceId = 'old-plan';
  function RecordReader() {
    const ctx = useWorkspaceStore();
    return React.createElement(AppLibraryStage, { ctx: {
      ...ctx, activeTab: 'library', libraryMode: 'read', files: [file], activeFile: file,
      activeFileId: file.file_id, pinnedRevisionId: sourceId,
      readerAnchor: { fileId: file.file_id, revisionId: sourceId },
    } });
  }
  const before = renderToStaticMarkup(React.createElement(RecordReader));
  assert.ok(!before.includes('最新版展台宽度为 150 厘米。'), '指定版本未载入时不能展示当前版');
  assert.ok(before.includes('暂未取得这条记录所指的版本'));
  file.revisions.unshift({
    ...file.revisions[0], revision_id: sourceId, markdownContent: '原方案展台宽度为 120 厘米。',
  });
  const after = renderToStaticMarkup(React.createElement(RecordReader));
  assert.ok(after.includes('原方案展台宽度为 120 厘米。'));
});

test('dailyCalendar：按天月历网格、按月年度汇总与跨年平移计算正确', () => {
  assert.deepEqual(shiftYearMonth(2026, 1, -1), { year: 2025, month: 12 });
  assert.deepEqual(shiftYearMonth(2026, 12, 1), { year: 2027, month: 1 });

  const files = [
    makeFile('f1', 'docs/plan.md', 'md'),
    makeFile('f2', 'AGENTS.md', 'md'),
  ];
  const events = [
    makeEvent('e1', 'f1', '2026-11-24'),
    makeEvent('e2', 'f2', '2026-12-01'),
    makeEvent('e3', 'f1', '2026-12-01'),
  ];
  const reviewDays = buildDailyReviewStream({ events, decisions: [], files, unit: 'day', dayLimit: 365 });
  const index = buildDailyCalendarIndex(reviewDays);
  const init = pickInitialCalendarMonth(index, '2026-12-01');
  assert.deepEqual(init, { year: 2026, month: 12, selectedDate: '2026-12-01' });

  const decGrid = buildMonthCalendarGrid(2026, 12, index, '2026-12-01');
  assert.equal(decGrid.label, '2026年12月');
  assert.equal(decGrid.activeDays, 1);
  assert.equal(decGrid.cells.length % 7, 0);
  const dec1 = decGrid.cells.find((c) => c.date === '2026-12-01');
  assert.ok(dec1 && dec1.isToday && dec1.eventCount >= 2 && dec1.memoryCount === 1);

  const yearCards = buildYearMonthsGrid(2026, index);
  assert.equal(yearCards.length, 12);
  assert.equal(yearCards[10]?.monthKey, '2026-11');
  assert.equal(yearCards[10]?.activeDays, 1);
  assert.equal(yearCards[11]?.monthKey, '2026-12');
  assert.equal(yearCards[11]?.activeDays, 1);
});

test('日历仅将按日汇总记为活跃日，事件明细未载入时只显示已索引条数', () => {
  const totals: EventDaysResult = {
    ok: true, index_generation: 1, order: 'occurred', granularity: 'day',
    from: null, to: null, total: 3, hidden_days: 0, undated_count: 0,
    groups: [{ date: '2026-11-02', count: 3, formats: {}, by_kind: {}, decisions: [], samples: [] }],
  };
  for (const granularity of ['week', 'month'] as const) {
    assert.deepEqual(buildDailyCalendarIndex([], { ...totals, granularity }).sortedDates, []);
  }
  const entry = buildDailyCalendarIndex([], totals).byDate.get('2026-11-02');
  assert.equal(entry?.eventCount, 3);
  assert.equal(entry.iterationCount, 0, '未载入的事件不能全部归为迭代');
  const html = renderToStaticMarkup(React.createElement(DailyReviewCalendar, {
    days: [], eventDays: totals, onOpenFile: () => {}, onOpenDecision: () => {},
  }));
  assert.match(html, /已索引 3 条记录/);
  assert.doesNotMatch(html, /迭代 3/);
});

test('DailyReviewCalendar SSR：支持月历按天网格与年度按月卡片两种呈现，并在 AppMainViews 接入切换', () => {
  const files = [makeFile('f1', 'docs/plan.md', 'md')];
  const events = [
    makeEvent('e1', 'f1', '2026-11-24'),
    makeEvent('e2', 'f1', '2026-12-01'),
  ];
  const reviewDays = buildDailyReviewStream({ events, decisions: [], files, unit: 'day', dayLimit: 365 });

  const monthHtml = renderToStaticMarkup(
    React.createElement(DailyReviewCalendar, {
      days: reviewDays,
      onOpenFile: () => {},
      onOpenDecision: () => {},
      initialScale: 'month',
    })
  );
  assert.ok(monthHtml.includes('data-daily-calendar-scale="month"'), '月历模式输出按天网格');
  assert.ok(monthHtml.includes('data-calendar-day-cell="2026-12-01"'), '渲染具体日期格');
  assert.ok(monthHtml.includes('data-calendar-day-detail="2026-12-01"'), '右侧渲染选中日三轨明细');

  const yearHtml = renderToStaticMarkup(
    React.createElement(DailyReviewCalendar, {
      days: reviewDays,
      onOpenFile: () => {},
      onOpenDecision: () => {},
      initialScale: 'year',
    })
  );
  assert.ok(yearHtml.includes('data-daily-calendar-year-grid="2026"'), '年度模式输出 12 个月汇总网格');
  assert.ok(
    yearHtml.includes('data-calendar-month-card="2026-11"') &&
      yearHtml.includes('data-calendar-month-card="2026-12"'),
    '展示各月记录卡'
  );

  const appMainSrc = readSrc('components/app/AppMainViews.tsx');
  assert.ok(
    appMainSrc.includes('data-review-display-switch=""') && appMainSrc.includes('<DailyReviewCalendar'),
    '每日脉络顶栏内置「脉络流 | 日历」模式切换并挂载 DailyReviewCalendar'
  );
});

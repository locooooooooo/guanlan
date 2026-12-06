import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  availableContributionYears,
  buildCalendarYearContributionGrid,
  buildRollingContributionGrid,
  classifyEventKindBucket,
  computeContributionThresholds,
  contributionLevelOf,
  eventKindDisplayMeta,
  formatContributionTooltip,
  summarizeKinds,
  type DayActivityStats,
} from '../src/utils/contributionGraph';
import { computeProjectIterationSummary } from '../src/utils/projectIteration';
import { buildDailyReviewStream } from '../src/utils/dailyReview';
import { buildDailyCalendarIndex, buildYearMonthsGrid } from '../src/utils/dailyCalendar';
import HomeProjectSidebar from '../src/components/HomeProjectSidebar';
import DailyReviewCalendar from '../src/components/DailyReviewCalendar';
import { FileTimelineDrawer } from '../src/components/FileTimelineDrawer';
import type { EventDaysResult } from '../src/services/apiTypes';
import type { FileRecord, TimelineEvent } from '../src/types/guanlan';

function readSrc(rel: string): string {
  return readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8');
}

function makeFile(
  id: string,
  relPath: string,
  format = 'md',
  observedAt = '2026-12-01T10:00:00+08:00'
): FileRecord {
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

function makeEvent(
  id: string,
  fileId: string,
  day: string,
  kind = 'modified',
  revisionId: string | null = `rev_${fileId}`,
  headline?: string
): TimelineEvent {
  return {
    event_id: id,
    file_id: fileId,
    revision_id: revisionId ?? '',
    kind,
    source_time: `${day}T10:30:00+08:00`,
    observed_at: `${day}T10:30:00+08:00`,
    headline: headline ?? `更新 ${fileId}`,
    detail: '',
    topic_lane: '',
  } as unknown as TimelineEvent;
}

test('contributionGraph：阈值分档、滚动 12 周与自然年网格、未来日期屏蔽与连更计算', () => {
  assert.deepEqual(computeContributionThresholds([1, 3]), [2, 6, 15], '非零日不足 4 天回退固定档位');
  assert.deepEqual(computeContributionThresholds([1, 1, 1, 1]), [2, 6, 15], '全等样本回退固定档位');
  const quantileThresholds = computeContributionThresholds([1, 2, 4, 8, 16, 32, 64, 128]);
  assert.equal(quantileThresholds[0] < quantileThresholds[1] && quantileThresholds[1] < quantileThresholds[2], true);
  assert.equal(contributionLevelOf(0, quantileThresholds), 0);
  assert.equal(contributionLevelOf(1, quantileThresholds), 1);
  assert.equal(contributionLevelOf(128, quantileThresholds), 4);

  const dayMap = new Map<string, DayActivityStats>([
    ['2026-11-30', { count: 2, byKind: { appeared: 1, modified: 1 } }],
    ['2026-12-01', { count: 6, byKind: { modified: 4, file_renamed: 2 } }],
    ['2026-12-02', { count: 12, byKind: { modified: 10, decision_raised: 2 } }],
    ['2026-12-05', { count: 99, byKind: { modified: 99 } }],
  ]);

  const rolling = buildRollingContributionGrid({
    dayMap,
    weeks: 12,
    todayStr: '2026-12-03',
    hiddenDaysCount: 5,
  });

  assert.equal(rolling.columns.length, 12, '12 周滚动热力图固定 12 列');
  for (const col of rolling.columns) {
    assert.equal(col.cells.length, 7, '每列固定周一到周日 7 格');
  }
  assert.equal(rolling.totalEvents, 20, '未来日期 2026-12-05 绝不计入汇总');
  assert.equal(rolling.activeDays, 3);
  assert.equal(rolling.currentStreak, 3, '今日 12-03 为 0 但昨日 12-02 起连续 3 天仍保留连更');
  assert.equal(rolling.longestStreak, 3);
  assert.equal(rolling.truncatedEarlier, true);
  assert.equal(rolling.hiddenDaysCount, 5);
  assert.equal(rolling.breakdown.added, 1);
  assert.equal(rolling.breakdown.modified, 15);
  assert.equal(rolling.breakdown.organized, 2);
  assert.equal(rolling.breakdown.decision, 2);

  const lastCol = rolling.columns[11];
  const futureCell = lastCol.cells.find((c) => c.date === '2026-12-05');
  assert.ok(futureCell && futureCell.isFuture && !futureCell.inRange && futureCell.count === 0);

  const dec1Cell = lastCol.cells.find((c) => c.date === '2026-12-01')!;
  const tip = formatContributionTooltip(dec1Cell);
  assert.match(tip, /2026-12-01（周二）/);
  assert.match(tip, /6 条记录/);
  assert.match(tip, /修改 4/);

  const leapYearGrid = buildCalendarYearContributionGrid({
    dayMap: new Map([['2024-02-29', { count: 4 }]]),
    year: 2024,
    todayStr: '2026-12-03',
  });
  assert.equal(leapYearGrid.columns.length >= 52 && leapYearGrid.columns.length <= 54, true);
  assert.equal(leapYearGrid.activeDays, 1);
  assert.equal(leapYearGrid.currentStreak, 0, '历史年份不计当前连更');
  assert.deepEqual(availableContributionYears(['2024-02-29', '2026-11-01'], '2026-12-03'), [2026, 2024]);

  assert.equal(classifyEventKindBucket('appeared'), 'added');
  assert.equal(classifyEventKindBucket('file_moved'), 'organized');
  assert.equal(classifyEventKindBucket('file_trashed'), 'removed');
  assert.equal(classifyEventKindBucket('decision_changed'), 'decision');
  assert.equal(eventKindDisplayMeta('file_renamed').shortTag, '重命名');
  assert.equal(summarizeKinds({ appeared: 2, file_trashed: 1 }).total, 3);
});

test('projectIteration：合并 eventDays 与 events 的按日统计与类型分布并透传 hiddenDaysCount', () => {
  const files = [makeFile('f1', 'docs/plan.md')];
  const events = [
    makeEvent('e1', 'f1', '2026-12-02', 'appeared'),
    makeEvent('e2', 'f1', '2026-12-02', 'modified'),
  ];
  const summary = computeProjectIterationSummary({
    projectName: 'GuanLan',
    files,
    events,
    eventDays: {
      ok: true,
      index_generation: 1,
      order: 'occurred',
      granularity: 'day',
      from: null,
      to: null,
      total: 10,
      hidden_days: 7,
      undated_count: 0,
      groups: [
        {
          date: '2026-12-01',
          count: 8,
          by_kind: { modified: 6, appeared: 2 },
          formats: { md: 8 },
          decisions: [],
          samples: [],
        },
      ],
    },
    nowMs: Date.parse('2026-12-03T12:00:00+08:00'),
  });

  assert.equal(summary.todayDay, '2026-12-03');
  assert.equal(summary.hiddenDaysCount, 7);
  assert.deepEqual(summary.activityByDay['2026-12-01'], {
    count: 8,
    byKind: { modified: 6, appeared: 2 },
  });
  assert.deepEqual(summary.activityByDay['2026-12-02'], {
    count: 2,
    byKind: { appeared: 1, modified: 1 },
  });
});

test('HomeProjectSidebar SSR：渲染近 12 周紧凑贡献热力图与近期静默时直达最近活跃日入口', () => {
  const activeSummary = computeProjectIterationSummary({
    projectName: 'GuanLan',
    rootPath: 'f:\\GuanLan',
    files: [makeFile('f1', 'docs/plan.md')],
    events: [makeEvent('e1', 'f1', '2026-12-01', 'modified')],
    nowMs: Date.parse('2026-12-03T12:00:00+08:00'),
  });
  const activeHtml = renderToStaticMarkup(
    React.createElement(HomeProjectSidebar, {
      summary: activeSummary,
      onOpenCalendar: () => {},
      onOpenPanorama: () => {},
    })
  );
  assert.ok(activeHtml.includes('近 12 周活跃'));
  assert.ok(activeHtml.includes('data-contribution-heatmap="compact"'));
  assert.ok(activeHtml.includes('data-contrib-cell="2026-12-01"'));
  assert.ok(activeHtml.includes('data-contrib-legend=""'));
  assert.ok(!activeHtml.includes('data-home-sidebar-jump-latest='));

  const quietSummary = computeProjectIterationSummary({
    projectName: 'ArchiveProj',
    files: [makeFile('f1', 'docs/plan.md')],
    events: [makeEvent('e1', 'f1', '2025-05-01', 'modified')],
    nowMs: Date.parse('2026-12-03T12:00:00+08:00'),
  });
  const quietHtml = renderToStaticMarkup(
    React.createElement(HomeProjectSidebar, {
      summary: quietSummary,
      onOpenCalendar: () => {},
    })
  );
  assert.ok(quietHtml.includes('近期静默'));
  assert.ok(quietHtml.includes('data-home-sidebar-jump-latest="2025-05-01"'));

  const homeSrc = readSrc('components/HomeView.tsx');
  const appMainSrc = readSrc('components/app/AppMainViews.tsx');
  assert.ok(homeSrc.includes('onOpenDailyCalendar?: (date?: string) => void'));
  assert.ok(appMainSrc.includes('focusDate={calendarFocusRequest}'));
});

test('DailyReviewCalendar SSR：全年 GitHub 贡献热力图、修改动态、代表样本与 7 列周对齐年度视图', () => {
  const files = [makeFile('f1', 'docs/plan.md'), makeFile('f2', 'src/app.ts', 'ts')];
  const events = [
    makeEvent('e1', 'f1', '2026-12-01', 'appeared', 'rev_f1', '新建方案文档'),
    makeEvent('e2', 'f2', '2026-12-01', 'modified', '', '缺少版本快照的记录'),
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
  assert.ok(monthHtml.includes('data-contribution-heatmap="full"'));
  assert.ok(monthHtml.includes('data-contrib-year-switch=""'));
  assert.ok(monthHtml.includes('data-contrib-breakdown=""'));
  assert.ok(monthHtml.includes('data-calendar-day-changes=""'));
  assert.ok(monthHtml.includes('新增'));
  assert.ok(monthHtml.includes('新建方案文档'));
  assert.ok(monthHtml.includes('未记录版本'), '缺少 revision_id 时诚实标注未记录版本');

  const index = buildDailyCalendarIndex(reviewDays);
  const cards = buildYearMonthsGrid(2026, index);
  assert.equal(typeof cards[0]?.leadingEmpty, 'number');

  const yearHtml = renderToStaticMarkup(
    React.createElement(DailyReviewCalendar, {
      days: reviewDays,
      onOpenFile: () => {},
      onOpenDecision: () => {},
      initialScale: 'year',
    })
  );
  assert.ok(yearHtml.includes('grid-cols-7'), '年度月卡点阵采用 7 列周对齐');
  assert.ok(yearHtml.includes('data-calendar-activity-feed="2026"'), '年度视图渲染贡献动态流');

  const summaryOnlyEventDays: EventDaysResult = {
    ok: true,
    index_generation: 2,
    order: 'occurred',
    granularity: 'day',
    from: null,
    to: null,
    total: 5,
    hidden_days: 12,
    undated_count: 0,
    groups: [
      {
        date: '2026-10-15',
        count: 5,
        formats: { md: 5 },
        by_kind: { modified: 4, appeared: 1 },
        decisions: [],
        samples: [
          {
            event_id: 's1',
            kind: 'modified',
            headline: '修订测试样本',
            revision_id: 'rev_s1',
            file_id: 'f_s1',
            file_path: 'docs/spec.md',
            file_title: 'spec.md',
            file_role: '概览',
            format: 'md',
            occurred_at: '2026-10-15T09:00:00+08:00',
            occurred_precision: 'minute',
            observed_at: '2026-10-15T09:00:00+08:00',
            time_basis: 'mtime',
            action: 'modified',
            decision_id: null,
            code: null,
            status: null,
            ref_count: 0,
            version_count: 1,
            statement_count: 0,
          },
        ],
      },
    ],
  };

  const sampleOnlyHtml = renderToStaticMarkup(
    React.createElement(DailyReviewCalendar, {
      days: [],
      eventDays: summaryOnlyEventDays,
      onOpenFile: () => {},
      onOpenDecision: () => {},
    })
  );
  assert.match(sampleOnlyHtml, /已索引 5 条记录/);
  assert.ok(sampleOnlyHtml.includes('data-contrib-truncated-notice=""'));
  assert.ok(sampleOnlyHtml.includes('另有 12 个更早活跃日'));
  assert.ok(sampleOnlyHtml.includes('data-calendar-day-samples=""'));
  assert.ok(sampleOnlyHtml.includes('代表样本（1/5 条）'));
  assert.ok(sampleOnlyHtml.includes('查看版本'));
});

test('FileTimelineDrawer：接入按日分组标头与操作类型徽标且守住既有契约', () => {
  const drawerSrc = readSrc('components/FileTimelineDrawer.tsx');
  assert.ok(drawerSrc.includes('data-timeline-day-group='), '单文件时间线提供按日分组标头');
  assert.ok(drawerSrc.includes('eventKindDisplayMeta'), '单文件时间线展示操作类型短徽标');
  const sizeRefs = drawerSrc.match(/formatByteSize\(rev\.size_bytes\)/g) ?? [];
  assert.equal(sizeRefs.length, 2, '保持既有 size 元数据展示位置数量不变');

  const html = renderToStaticMarkup(
    React.createElement(FileTimelineDrawer, {
      isOpen: true,
      fileId: 'f1',
      onClose: () => {},
      onOpenRevision: () => {},
    })
  );
  assert.ok(html.includes('data-timeline-panel=""'));
});

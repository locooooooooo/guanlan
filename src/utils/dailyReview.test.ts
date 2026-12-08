import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DecisionAssertion, FileRecord, Revision, TimelineEvent } from '../types/guanlan';
import {
  buildDailyReviewStream,
  dailyTrackCountsLine,
  filterEventsBySemanticRole,
} from './dailyReview';
import { clearDerivedSummaryCacheForTest, derivedSummaryCacheStatsForTest } from './taskPackages';

function fileOf(
  patch: Partial<FileRecord> & { file_id: string; relative_path: string }
): FileRecord {
  return {
    title: patch.relative_path.split('/').pop() ?? patch.file_id,
    format: 'md',
    folder: '',
    role: '说明',
    roleProvenance: '来自路径',
    topics: [],
    current_revision_id: `${patch.file_id}_r1`,
    revisions: [],
    coverage: 'unindexed',
    ...patch,
  } as unknown as FileRecord;
}

function eventOf(
  patch: Partial<TimelineEvent> & { event_id: string; file_id: string }
): TimelineEvent {
  return {
    kind: 'modified',
    revision_id: `${patch.file_id}_r2`,
    observed_at: '2026-11-28T09:00:00+08:00',
    headline: '',
    detail: '',
    topic_lane: '',
    ...patch,
  } as TimelineEvent;
}

function decisionOf(patch: Partial<DecisionAssertion>): DecisionAssertion {
  return {
    decision_id: 'd-1',
    code: 'P1',
    namespace: '',
    question: '桌面端全局唤起热键统一采用什么？',
    status: '待确认',
    isCandidateOnly: false,
    options: [],
    recommendation: '',
    impactBlocked: [],
    impactAllowed: [],
    confirmationBasis: undefined,
    evidences: [],
    conflictExplanation: undefined,
    topic: '',
    ...patch,
  };
}

const FILES = [
  fileOf({ file_id: 'f-plan', relative_path: '01-方案文档/产品需求与任务包/Win32兼容/方案.md', title: 'Win32 兼容方案' }),
  fileOf({ file_id: 'f-code', relative_path: 'src/lib.rs', format: 'rs', title: 'lib.rs' }),
  fileOf({ file_id: 'f-agents', relative_path: 'AGENTS.md', title: 'AGENTS' }),
  fileOf({ file_id: 'f-lock', relative_path: 'bun.lock', format: 'lock', title: 'bun.lock' }),
];

const DECISIONS = [
  decisionOf({ decision_id: 'd-hotkey', code: 'P1', status: '待确认', question: '热键统一采用什么？' }),
  decisionOf({
    decision_id: 'd-old',
    code: 'P0',
    status: '已确认',
    question: '存储契约 v2？',
    confirmationBasis: {
      recordText: '存储契约 v2 生效',
      confirmer: '维护者',
      confirmedAt: '2026-11-28T10:00:00+08:00',
      file_id: 'f-plan',
      revision_id: 'f-plan_r1',
      lineRange: [1, 2],
    },
  }),
];

describe('buildDailyReviewStream 每日三轨复盘流', () => {
  const events = [
    eventOf({ event_id: 'e1', file_id: 'f-plan', kind: 'modified', observed_at: '2026-11-28T09:00:00+08:00', source_time: '2026-11-28T09:00:00+08:00', headline: '完成 Win32 路径兼容调整' }),
    eventOf({ event_id: 'e2', file_id: 'f-code', kind: 'modified', observed_at: '2026-11-28T09:30:00+08:00', source_time: '2026-11-28T09:30:00+08:00' }),
    eventOf({ event_id: 'e3', file_id: 'f-lock', kind: 'modified', observed_at: '2026-11-28T09:40:00+08:00', source_time: '2026-11-28T09:40:00+08:00' }),
    eventOf({ event_id: 'e4', file_id: 'f-agents', kind: 'modified', observed_at: '2026-11-28T10:00:00+08:00', source_time: '2026-11-28T10:00:00+08:00', headline: 'AGENTS 增加热键约定' }),
    eventOf({ event_id: 'e5', file_id: 'f-plan', kind: 'decision_raised', observed_at: '2026-11-28T11:00:00+08:00', source_time: '2026-11-28T11:00:00+08:00', decision_id: 'd-hotkey', headline: '热键待确认' }),
    eventOf({ event_id: 'e6', file_id: 'f-plan', kind: 'modified', observed_at: '2026-11-20T08:00:00+08:00', source_time: '2026-11-20T08:00:00+08:00' }),
  ];

  it('按天聚合三轨：噪音文件不进流，记忆载体进知轨，拍板事件进断轨', () => {
    const days = buildDailyReviewStream({ events, decisions: DECISIONS, files: FILES });
    assert.equal(days[0].key, '2026-11-28');
    assert.equal(days[0].iterationEventCount, 2, 'bun.lock 是噪音不进流；行轨=方案+源码');
    assert.equal(days[0].memoryEventCount, 1, 'AGENTS.md 变更计入知轨');
    assert.equal(days[0].decisionEventCount, 2, '决策事件 + 当日确认账本各一条');

    assert.equal(days[0].iterations.length, 2);
    const top = days[0].iterations[0];
    assert.equal(top.packageId, '01-方案文档/产品需求与任务包/Win32兼容');
    assert.equal(top.name, 'Win32兼容');
    assert.equal(top.fileCount, 1);
    assert.deepEqual(top.files, [{ fileId: 'f-plan', title: 'Win32 兼容方案', revisionId: 'f-plan_r2' }]);
    assert.ok(days[0].theme.includes('Win32兼容'));

    assert.equal(days[0].decisions.length, 2);
    assert.equal(days[0].decisions[0].question, '热键统一采用什么？');
    assert.ok(days[0].decisions.some((d) => d.decisionId === 'd-old' && d.status === '已确认'));

    assert.equal(days[0].memory.length, 1);
    assert.equal(days[0].memory[0].title, 'AGENTS');

    assert.equal(days[1].key, '2026-11-20', '按时间倒序排列');
  });

  it('周单元按周一聚合，label 带「当周」后缀', () => {
    const days = buildDailyReviewStream({
      events: [eventOf({ event_id: 'w1', file_id: 'f-plan', kind: 'modified', observed_at: '2026-11-25T09:00:00+08:00', source_time: '2026-11-25T09:00:00+08:00' })],
      decisions: [],
      files: FILES,
      unit: 'week',
    });
    assert.equal(days.length, 1);
    assert.equal(days[0].key, '2026-11-23', '2026-11-25 是周三，归到周一');
    assert.ok(days[0].label.includes('当周'));
  });

  it('复盘普通资料和记忆文件时，证据指向所选时段内对应的版本', () => {
    const files = [
      fileOf({ file_id: 'plan', relative_path: '布展/动线.md', current_revision_id: 'plan-v5' }),
      fileOf({ file_id: 'notes', relative_path: 'AGENTS.md', current_revision_id: 'notes-v5' }),
    ];
    const events = files.flatMap(({ file_id }) => [
      ['v2', '2026-11-25T10:00:00', '2026-11-25T15:00:00'],
      ['v5', '2026-12-01T10:00:00', '2026-12-01T10:00:00'],
      ['v3', '2026-11-25T13:00:00', '2026-11-25T14:00:00'],
      ['v4', '2026-11-27T10:00:00', '2026-11-27T10:00:00'],
    ].map(([version, source_time, observed_at]) => eventOf({
      event_id: file_id + version, file_id, revision_id: file_id + '-' + version, source_time, observed_at,
    })));
    for (const [unit, order, key, version] of [
      ['day', 'occurred', '2026-11-25', 'v3'],
      ['day', 'observed', '2026-11-25', 'v2'],
      ['week', 'occurred', '2026-11-23', 'v4'],
    ] as const) {
      for (const rows of [events, [...events].reverse()]) {
        const day = buildDailyReviewStream({ events: rows, files, decisions: [], unit, order })
          .find((d) => d.key === key)!;
        assert.equal(day.iterations[0].files[0].revisionId, 'plan-' + version, '资料应打开记录所指的版本');
        assert.equal(day.memory[0].revisionId, 'notes-' + version, '记忆应打开记录所指的版本');
      }
    }
  });

  it('时段的最后一条记录没有版本时保留文件名并标明无法定位', () => {
    const events = ['f-plan', 'f-agents'].flatMap((file_id) => [
      eventOf({ event_id: file_id + '-1', file_id, observed_at: '2026-11-25T09:00:00' }),
      eventOf({ event_id: file_id + '-2', file_id, observed_at: '2026-11-25T10:00:00', revision_id: '' }),
    ]);
    const [day] = buildDailyReviewStream({ events, files: FILES, decisions: [] });
    assert.equal(day.iterations[0].files[0].revisionId, null);
    assert.equal(day.memory[0].revisionId, null);
  });

  it('observed 口径按采集时间归日', () => {
    const days = buildDailyReviewStream({
      events: [
        eventOf({ event_id: 'o1', file_id: 'f-plan', kind: 'modified', observed_at: '2026-11-28T01:00:00+08:00', source_time: '2026-11-15T09:00:00+08:00' }),
      ],
      decisions: [],
      files: FILES,
      order: 'observed',
    });
    assert.equal(days[0].key, '2026-11-28');
  });

  it('dayLimit 只保留最近 N 个单元', () => {
    const many = Array.from({ length: 8 }, (_, i) =>
      eventOf({
        event_id: `m${i}`,
        file_id: 'f-plan',
        kind: 'modified',
        observed_at: `2026-11-${10 + i}T09:00:00+08:00`,
        source_time: `2026-11-${10 + i}T09:00:00+08:00`,
      })
    );
    const days = buildDailyReviewStream({ events: many, decisions: [], files: FILES, dayLimit: 3 });
    assert.equal(days.length, 3);
    assert.equal(days[0].key, '2026-11-17');
  });

  it('文件记录缺失或属于噪音文件的事件不计数不出卡，不出现「有计数无卡」', () => {
    const days = buildDailyReviewStream({
      events: [
        eventOf({ event_id: 'ghost1', file_id: 'ghost', observed_at: '2026-11-28T09:00:00+08:00', source_time: '2026-11-28T09:00:00+08:00' }),
        eventOf({ event_id: 'noise1', file_id: 'f-lock', observed_at: '2026-11-28T09:10:00+08:00', source_time: '2026-11-28T09:10:00+08:00' }),
      ],
      decisions: [],
      files: FILES,
    });
    assert.deepEqual(days, []);
  });

  it('空事件流返回空数组，不造「无活动日」', () => {
    assert.deepEqual(buildDailyReviewStream({ events: [], decisions: [], files: FILES }), []);
  });

  it('三计数短语与摘要条口径一致', () => {
    assert.equal(dailyTrackCountsLine({ iterationEventCount: 2, decisionEventCount: 1, memoryEventCount: 1 }), '迭代 2 · 拍板 1 · 记忆 1');
  });
});

describe('filterEventsBySemanticRole 语义筛选器', () => {
  const events = [
    eventOf({ event_id: 'r1', file_id: 'f-agents', observed_at: '2026-11-28T09:00:00+08:00' }),
    eventOf({ event_id: 'r2', file_id: 'f-code', observed_at: '2026-11-28T09:10:00+08:00' }),
    eventOf({ event_id: 'r3', file_id: 'f-plan', observed_at: '2026-11-28T09:20:00+08:00' }),
  ];
  const fileById = new Map(FILES.map((f) => [f.file_id, f]));

  it('all 返回全部，memory/engineering 各归其类', () => {
    assert.equal(filterEventsBySemanticRole(events, fileById, 'all').length, 3);
    assert.deepEqual(
      filterEventsBySemanticRole(events, fileById, 'memory').map((e) => e.event_id),
      ['r1']
    );
    assert.deepEqual(
      filterEventsBySemanticRole(events, fileById, 'engineering').map((e) => e.event_id),
      ['r2']
    );
  });

  it('找不到文件的事件在具体角色筛选下剔除', () => {
    assert.deepEqual(filterEventsBySemanticRole([eventOf({ event_id: 'x', file_id: 'ghost' })], fileById, 'business'), []);
  });
});

describe('buildDailyReviewStream 的任务包归组只跟着事件走', () => {
  const revision = (file_id: string) =>
    ({ revision_id: `${file_id}_r1`, versionNumber: 1, summaryNote: '正文尚未索引' }) as unknown as Revision;
  const files = [
    fileOf({ file_id: 'spec', relative_path: '01-方案文档/产品需求与任务包/Win32兼容/方案.md', revisions: [revision('spec')] }),
    fileOf({ file_id: 'tool', relative_path: '04-代码/_tools/draw_x.md', revisions: [revision('tool')] }),
    fileOf({ file_id: 'lib', relative_path: '04-代码/src/lib.rs', format: 'rs', revisions: [revision('lib')] }),
    fileOf({ file_id: 'script', relative_path: 'scripts/draw_chart.py', format: 'py', revisions: [revision('script')] }),
    fileOf({ file_id: 'readme', relative_path: 'README.md', revisions: [revision('readme')] }),
    fileOf({ file_id: 'rootdraw', relative_path: 'draw_notes.md', revisions: [revision('rootdraw')] }),
  ];
  const events = [
    ['tool-1', 'tool', '2026-11-28T09:00:00+08:00'],
    ['tool-2', 'tool', '2026-11-28T09:05:00+08:00'],
    ['lib-1', 'lib', '2026-11-28T09:10:00+08:00'],
    ['script-1', 'script', '2026-11-28T09:15:00+08:00'],
    ['readme-1', 'readme', '2026-11-28T09:20:00+08:00'],
    ['rootdraw-1', 'rootdraw', '2026-11-28T09:25:00+08:00'],
    ['ghost-1', 'ghost', '2026-11-28T09:30:00+08:00'],
  ].map(([event_id, file_id, observed_at]) => eventOf({ event_id, file_id, observed_at, source_time: observed_at }));

  it('工具噪音文件与同包的非噪音成员同包时照旧入卡，独占一包时不入卡', () => {
    const [day] = buildDailyReviewStream({ events, decisions: [], files });
    assert.equal(day.iterationEventCount, 6, '计数只看资产噪音，工具噪音文件的事件照常计数');
    assert.deepEqual(
      day.iterations.map((card) => [card.packageId, card.name, card.fileCount, card.eventCount]),
      [
        ['04-代码', '04-代码', 2, 3],
        ['__root__', '工作区根', 2, 2],
      ],
      'scripts 包只有噪音成员，不出卡'
    );
    assert.deepEqual(
      day.iterations[0].files.map((f) => f.fileId),
      ['tool', 'lib']
    );
    assert.equal(day.theme, '04-代码');
  });

  it('没有事件的文件不派生正文摘要', () => {
    clearDerivedSummaryCacheForTest();
    buildDailyReviewStream({ events: events.slice(0, 1), decisions: [], files });
    assert.equal(derivedSummaryCacheStatsForTest(), 0, '只有出现事件的文件才需要落到任务包上');
  });
});

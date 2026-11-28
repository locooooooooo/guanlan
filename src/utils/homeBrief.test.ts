import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DecisionAssertion, FileRecord, TimelineEvent } from '../types/guanlan';
import {
  buildBriefIterationPackages,
  buildBriefMemoryEntries,
  buildBriefPendingDecisions,
  buildBriefResolvedTimeline,
  buildMorningBriefLine,
  countEffectivePrinciples,
} from './homeBrief';
import { groupFilesIntoPackages } from './taskPackages';

function decisionOf(patch: Partial<DecisionAssertion>): DecisionAssertion {
  return {
    decision_id: 'd-1',
    code: 'Q01',
    namespace: '',
    question: '桌面端全局唤起热键统一采用什么？',
    status: '待确认',
    isCandidateOnly: false,
    options: ['** Alt+Space **', 'Ctrl+Space'],
    recommendation: 'Alt+Space，避开系统冲突',
    impactBlocked: ['s-1', 's-2'],
    impactAllowed: [],
    confirmationBasis: undefined,
    evidences: [
      {
        source_id: 'e1',
        file_id: 'f1',
        revision_id: 'f1_r1',
        relative_path: 'docs/待确认事项-07.md',
        lineStart: 12,
        lineEnd: 12,
        observed_at: '2026-11-27T08:00:00+08:00',
        claimedStatus: '待确认',
        exactQuote: '____',
        note: '',
      },
    ],
    conflictExplanation: undefined,
    topic: '',
    ...patch,
  };
}

function fileOf(patch: Partial<FileRecord> & { file_id: string; relative_path: string }): FileRecord {
  return {
    title: patch.file_id,
    format: 'md',
    folder: '',
    role: '说明',
    roleProvenance: '来自路径',
    topics: [],
    current_revision_id: `${patch.file_id}_r1`,
    revisions: [],
    coverage: 'unindexed',
    ...patch,
  } as FileRecord;
}

function eventOf(patch: Partial<TimelineEvent> & { event_id: string; file_id: string }): TimelineEvent {
  return {
    kind: 'modified',
    revision_id: `${patch.file_id}_r2`,
    observed_at: '2026-11-28T09:00:00+08:00',
    occurred_at: '2026-11-28T09:00:00+08:00',
    detail: '',
    addedLines: 0,
    removedLines: 0,
    changedSections: [],
    ...patch,
  } as TimelineEvent;
}

describe('buildBriefPendingDecisions 待拍板焦点项', () => {
  it('冲突优先、其余按阻塞面降序，占位符与星号全部折叠', () => {
    const pending = buildBriefPendingDecisions([
      decisionOf({ decision_id: 'd-a', status: '待确认', impactBlocked: ['s1'] }),
      decisionOf({ decision_id: 'd-b', status: '来源不一致', impactBlocked: ['s1'], question: '** 决定：____；确认人：____' }),
      decisionOf({ decision_id: 'd-c', status: '待确认', impactBlocked: ['s1', 's2', 's3'] }),
      decisionOf({ decision_id: 'd-x', status: '已确认', impactBlocked: [] }),
      decisionOf({ decision_id: 'd-y', status: '待确认', isCandidateOnly: true, impactBlocked: ['s9'] }),
    ]);
    assert.deepEqual(
      pending.map((d) => d.decisionId),
      ['d-b', 'd-c']
    );
    assert.equal(pending[0].question, '决定：……；确认人：……');
    assert.deepEqual(pending[1].options, ['Alt+Space', 'Ctrl+Space']);
  });

  it('limit 之外的高优不展示（首屏最多 2 条）', () => {
    const items = buildBriefPendingDecisions(
      [
        decisionOf({ decision_id: 'd-1', impactBlocked: ['a', 'b'] }),
        decisionOf({ decision_id: 'd-2', impactBlocked: ['a'] }),
        decisionOf({ decision_id: 'd-3', impactBlocked: [] }),
      ],
      2
    );
    assert.equal(items.length, 2);
  });
});

describe('buildBriefResolvedTimeline 已拍板历史', () => {
  it('按拍板时间倒序，headline 取确认记录文本', () => {
    const entries = buildBriefResolvedTimeline([
      decisionOf({
        decision_id: 'd-old',
        status: '已确认',
        question: '热键统一采用什么？',
        confirmationBasis: {
          recordText: '桌面端全局唤起热键统一采用 Alt+Space，避开系统冲突',
          confirmer: '维护者',
          confirmedAt: '2026-11-27T09:00:00+08:00',
          file_id: 'f1',
          revision_id: 'f1_r1',
          lineRange: [1, 2],
        },
      }),
      decisionOf({
        decision_id: 'd-new',
        status: '已确认',
        question: '发布是否随包带许可？',
        confirmationBasis: {
          recordText: '随包带 LICENSE 与第三方许可索引',
          confirmer: '维护者',
          confirmedAt: '2026-11-28T10:00:00+08:00',
          file_id: 'f1',
          revision_id: 'f1_r2',
          lineRange: [3, 4],
        },
      }),
    ]);
    assert.deepEqual(
      entries.map((e) => e.decisionId),
      ['d-new', 'd-old']
    );
    assert.equal(entries[0].date, '2026-11-28');
    assert.equal(entries[0].headline, '随包带 LICENSE 与第三方许可索引');
  });

  it('无确认凭据也无证据时刻的已定案条目不入列，不造时间', () => {
    const entries = buildBriefResolvedTimeline([
      decisionOf({ decision_id: 'd-no-basis', status: '已搁置', evidences: [] }),
    ]);
    assert.deepEqual(entries, []);
  });
});

describe('buildBriefMemoryEntries 记忆词条', () => {
  const files = [
    fileOf({ file_id: 'f-agents', relative_path: 'AGENTS.md', title: 'AGENTS' }),
    fileOf({ file_id: 'f-doc', relative_path: 'docs/方案.md', title: '方案' }),
  ];

  it('已确认拍板沉淀为记忆词条，标注拍板日期', () => {
    const entries = buildBriefMemoryEntries({
      decisions: [
        decisionOf({
          status: '已确认',
          confirmationBasis: {
            recordText: '全局热键统一 Alt+Space',
            confirmer: '维护者',
            confirmedAt: '2026-11-27T09:00:00+08:00',
            file_id: 'f1',
            revision_id: 'f1_r1',
            lineRange: [1, 2],
          },
        }),
        decisionOf({ status: '待确认' }),
      ],
      files,
      events: [],
      sinceDay: '2026-11-26',
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'decision');
    assert.equal(entries[0].date, '2026-11-27');
    assert.equal(entries[0].headline, '全局热键统一 Alt+Space');
  });

  it('记忆载体文件（AGENTS.md）在窗口内的变更是记忆演进条目，普通文件不是', () => {
    const entries = buildBriefMemoryEntries({
      decisions: [],
      files,
      events: [
        eventOf({ event_id: 'ev1', file_id: 'f-agents', observed_at: '2026-11-28T09:00:00+08:00' }),
        eventOf({ event_id: 'ev2', file_id: 'f-doc', observed_at: '2026-11-28T09:30:00+08:00' }),
      ],
      sinceDay: '2026-11-28',
    });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'memoryFile');
    assert.equal(entries[0].headline, 'AGENTS 更新');
  });

  it('窗口之外的拍板不进词条', () => {
    const entries = buildBriefMemoryEntries({
      decisions: [
        decisionOf({
          status: '已确认',
          confirmationBasis: {
            recordText: '很早的拍板',
            confirmer: '',
            confirmedAt: '2026-01-01T00:00:00+08:00',
            file_id: 'f1',
            revision_id: 'f1_r1',
            lineRange: [1, 2],
          },
        }),
      ],
      files,
      events: [],
      sinceDay: '2026-11-26',
    });
    assert.deepEqual(entries, []);
  });

  it('countEffectivePrinciples 只数已确认，候选不计', () => {
    assert.equal(
      countEffectivePrinciples([
        decisionOf({ status: '已确认' }),
        decisionOf({ decision_id: 'd2', status: '待确认' }),
        decisionOf({ decision_id: 'd3', status: '已取代' }),
        decisionOf({ decision_id: 'd4', status: '已确认', isCandidateOnly: true }),
      ]),
      1
    );
  });
});

describe('buildBriefIterationPackages 意图级工作包', () => {
  const files = [
    fileOf({ file_id: 'f1', relative_path: '01-方案文档/产品需求与任务包/Win32路径兼容/方案.md', title: 'Win32 路径兼容方案' }),
    fileOf({ file_id: 'f2', relative_path: '01-方案文档/产品需求与任务包/Win32路径兼容/契约.md', title: '存储契约' }),
    fileOf({ file_id: 'f3', relative_path: 'docs/旧方案.md', title: '旧方案' }),
  ];
  const packages = groupFilesIntoPackages(files);

  it('按包聚合窗口内活跃工作包，headline 取清洗后的最新结论，文件列表截到 8 份', () => {
    const fileById = new Map(files.map((f) => [f.file_id, f]));
    const briefs = buildBriefIterationPackages({
      packages: packages.map((p, i) => ({
        ...p,
        lastActivity: i === 0 ? '2026-11-28T10:00:00+08:00' : '2026-11-20T10:00:00+08:00',
        latestConclusion: '**存储契约**已同步 v2',
      })),
      fileById,
      sinceDay: '2026-11-27',
    });
    assert.equal(briefs.length, 1);
    assert.equal(briefs[0].headline, '存储契约已同步 v2');
    assert.equal(briefs[0].fileCount, 2);
    assert.ok(briefs[0].files.some((x) => x.title === 'Win32 路径兼容方案' && x.fileId === 'f1'));
  });

  it('窗口外无活跃包时返回空数组', () => {
    const briefs = buildBriefIterationPackages({
      packages: packages.map((p) => ({ ...p, lastActivity: '2026-01-01T00:00:00+08:00' })),
      fileById: new Map(),
      sinceDay: '2026-11-27',
    });
    assert.deepEqual(briefs, []);
  });
});

describe('buildMorningBriefLine 一句话晨报', () => {
  it('有活动时输出完整三段句', () => {
    assert.equal(
      buildMorningBriefLine({ dateLabel: '11月28日', iterationCount: 2, memoryCount: 1, pendingCount: 2 }),
      '11月28日 · 智能体昨日至今完成 2 项迭代，新增 1 条记忆，当前有 2 项待你拍板。'
    );
  });

  it('零活动与零待决如实降级，不造数字', () => {
    assert.equal(
      buildMorningBriefLine({ dateLabel: '11月28日', iterationCount: 0, memoryCount: 0, pendingCount: 0 }),
      '11月28日 · 智能体昨日至今暂无迭代，当前暂无待拍板。'
    );
  });

  it('待拍板统计未就绪时如实说就绪中，不拿 0 冒充已对账', () => {
    assert.equal(
      buildMorningBriefLine({ dateLabel: '11月28日', iterationCount: 1, memoryCount: 0, pendingCount: null }),
      '11月28日 · 智能体昨日至今完成 1 项迭代，待拍板统计就绪中。'
    );
  });

  it('负数与 NaN 计数钳为 0（诚实下界）', () => {
    assert.equal(
      buildMorningBriefLine({ dateLabel: '11月28日', iterationCount: -3, memoryCount: Number.NaN, pendingCount: 1 }),
      '11月28日 · 智能体昨日至今暂无迭代，当前有 1 项待你拍板。'
    );
  });
});

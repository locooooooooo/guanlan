import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DecisionAssertion, FileRecord, RelationEdge, TimelineEvent } from '../types/guanlan';
import {
  BURST_GAP_MS,
  buildWorkBursts,
  fileStemOf,
  isGenericSectionTitle,
  isRootConfigOnly,
  qualifySectionTitle,
  type RecentCommit,
} from './sessionBursts';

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
    current_revision_id: `${patch.file_id}_r2`,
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
  fileOf({ file_id: 'f-plan', relative_path: 'docs/Win32路径兼容/方案.md' }),
  fileOf({ file_id: 'f-code', relative_path: 'native/crates/core/src/path_win32.rs', format: 'rs' }),
  fileOf({ file_id: 'f-lock', relative_path: 'bun.lock', format: 'lock' }),
];

describe('buildWorkBursts 工作回合', () => {
  it('时间脉冲聚合：间隔 ≤180s 的连续改动归入一个回合，间隔超限切开', () => {
    const t = (min: number) => `2026-11-28T09:${String(min).padStart(2, '0')}:00+08:00`;
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'e1', file_id: 'f-plan', observed_at: t(0) }),
        eventOf({ event_id: 'e2', file_id: 'f-code', observed_at: t(1) }),
        eventOf({ event_id: 'e3', file_id: 'f-plan', observed_at: t(4) }),
        eventOf({ event_id: 'e4', file_id: 'f-code', observed_at: t(20) }),
      ],
      files: FILES,
    });
    assert.equal(bursts.length, 2, '0-4 分钟连成一波，20 分钟切开');
    assert.equal(bursts[0].eventIds.length, 1);
    assert.equal(bursts[1].eventIds.length, 3);
    assert.equal(bursts[0].day, '2026-11-28');
  });

  it('噪音文件与未知文件记录的事件不进回合', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'n1', file_id: 'f-lock', observed_at: '2026-11-28T09:00:00+08:00' }),
        eventOf({ event_id: 'n2', file_id: 'ghost', observed_at: '2026-11-28T09:01:00+08:00' }),
      ],
      files: FILES,
    });
    assert.deepEqual(bursts, []);
  });

  it('引用血缘：30 分钟窗口内被引用连线牵连的两波合并为一个回合', () => {
    const edges: RelationEdge[] = [
      {
        edge_id: 'edge_1',
        source_id: 'f-plan',
        target_id: 'f-code',
        type: 'explicit_reference',
        isInferred: false,
        label: '显式引用',
        reason: '方案引用实现',
      },
    ];
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'a1', file_id: 'f-plan', observed_at: '2026-11-28T09:00:00+08:00' }),
        eventOf({ event_id: 'b1', file_id: 'f-code', observed_at: '2026-11-28T09:20:00+08:00' }),
      ],
      files: FILES,
      edges,
    });
    assert.equal(bursts.length, 1, '血缘合并为一个工作回合');
    assert.deepEqual(bursts[0].fileIds.sort(), ['f-code', 'f-plan']);
  });

  it('引用相连的文件分属本地午夜两侧时，各自保留当天的回合', () => {
    const before = new Date(2026, 10, 28, 23, 59).toISOString();
    const after = new Date(2026, 10, 29, 0, 1).toISOString();
    const bursts = buildWorkBursts({
      files: FILES,
      events: [
        eventOf({ event_id: 'before', file_id: 'f-plan', observed_at: before }),
        eventOf({ event_id: 'after', file_id: 'f-code', observed_at: after }),
      ],
      edges: [{
        edge_id: 'link', source_id: 'f-code', target_id: 'f-plan',
        type: 'explicit_reference', isInferred: false, label: '引用', reason: '见方案',
      }],
    });
    assert.deepEqual(bursts.map(b => [b.day, b.eventIds]), [
      ['2026-11-29', ['after']],
      ['2026-11-28', ['before']],
    ]);
  });

  it('合并稍后的关联回合后，能重新接回窗内更早的回合', () => {
    const ids = ['a', 'b', 'c'];
    const bursts = buildWorkBursts({
      files: ids.map(id => fileOf({ file_id: id, relative_path: id + '.md' })),
      events: ids.map((id, index) => eventOf({
        event_id: id, file_id: id, observed_at: new Date(2026, 10, 28, 12, index * 25).toISOString(),
      })),
      edges: ['a', 'b'].map(id => ({
        edge_id: id, source_id: 'c', target_id: id,
        type: 'explicit_reference', isInferred: false, label: '引用', reason: '引用早前资料',
      })),
    });
    assert.deepEqual(bursts.map(b => b.eventIds), [ids]);
  });

  it('标题一级：同批 Markdown 变更章节标题直接当人话标题', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({
          event_id: 's1',
          file_id: 'f-plan',
          observed_at: '2026-11-28T09:00:00+08:00',
          changedSections: ['存储契约 v2', '源码内容变化'],
        }),
        eventOf({ event_id: 's2', file_id: 'f-code', observed_at: '2026-11-28T09:01:00+08:00' }),
      ],
      files: FILES,
    });
    assert.equal(bursts[0].headlineSource, 'sections');
    assert.equal(bursts[0].headline, '存储契约 v2');
  });

  it('标题一级备选：拍板事件回合取事项名；决策账本缺失时诚实降级', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({
          event_id: 'd1',
          file_id: 'f-plan',
          kind: 'decision_raised',
          decision_id: 'd-hotkey',
          observed_at: '2026-11-28T09:00:00+08:00',
        }),
      ],
      files: FILES,
      decisions: [decisionOf({ decision_id: 'd-hotkey', question: '热键统一采用什么？' })],
    });
    assert.equal(bursts[0].headlineSource, 'decision');
    assert.equal(bursts[0].headline, '热键统一采用什么？');

    const fallback = buildWorkBursts({
      events: [
        eventOf({
          event_id: 'd2',
          file_id: 'f-plan',
          kind: 'decision_raised',
          decision_id: 'd-missing',
          observed_at: '2026-11-28T09:00:00+08:00',
        }),
      ],
      files: FILES,
    });
    assert.equal(fallback[0].headlineSource, 'generic');
    assert.equal(fallback[0].headline, '拍板与决策推进', '纯拍板回合无账本时诚实降级');
  });

  it('标题二级：无章节无拍板时取时间窗内的 Git 提交首行', () => {
    const commits: RecentCommit[] = [
      { sha: 'abc123', date: '2026-11-28T09:03:00+08:00', subject: 'win32: 修正非 ASCII 路径截断' },
    ];
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'c1', file_id: 'f-code', observed_at: '2026-11-28T09:00:00+08:00' }),
        eventOf({ event_id: 'c2', file_id: 'f-code', observed_at: '2026-11-28T09:02:00+08:00' }),
      ],
      files: FILES,
      commits,
    });
    assert.equal(bursts[0].headlineSource, 'commit');
    assert.equal(bursts[0].headline, 'win32: 修正非 ASCII 路径截断');
    assert.equal(bursts[0].commitSubject, 'win32: 修正非 ASCII 路径截断');
  });

  it('标题三级：纯代码回合从双快照差异行提取符号名', () => {
    const prevText = ['fn old_path()', 'struct Config;'].join('\n');
    const newText = ['fn resolve_path()', 'struct Config;', 'fn strip_prefix()'].join('\n');
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'y1', file_id: 'f-code', observed_at: '2026-11-28T09:00:00+08:00' }),
      ],
      files: [
        fileOf({
          file_id: 'f-code',
          relative_path: 'native/crates/core/src/path_win32.rs',
          format: 'rs',
          revisions: [
            { revision_id: 'f-code_r1', content_sha256: 'a' },
            { revision_id: 'f-code_r2', content_sha256: 'b' },
          ],
        } as never),
      ],
      resolveRevisionText: (fileId, revId) =>
        revId === 'f-code_r1' ? prevText : revId === 'f-code_r2' ? newText : null,
    });
    assert.equal(bursts[0].headlineSource, 'symbols');
    assert.equal(bursts[0].headline, '调整 resolve_path、strip_prefix、old_path（1 份文件）');
  });

  it('快照不可解析时诚实回退「N 份文件演进」，目录名永不进标题', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'g1', file_id: 'f-code', observed_at: '2026-11-28T09:00:00+08:00' }),
      ],
      files: FILES,
    });
    assert.equal(bursts[0].headlineSource, 'generic');
    assert.equal(bursts[0].headline, '1 份文件演进');
    assert.ok(!bursts[0].headline.includes('native'));
  });

  it('anchorIso 之前的增量不参与聚合（自上次批阅以来）', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'old', file_id: 'f-plan', observed_at: '2026-11-25T09:00:00+08:00' }),
        eventOf({ event_id: 'new', file_id: 'f-plan', observed_at: '2026-11-28T09:00:00+08:00' }),
      ],
      files: FILES,
      anchorIso: '2026-11-27T00:00:00+08:00',
    });
    assert.equal(bursts.length, 1);
    assert.deepEqual(bursts[0].eventIds, ['new']);
  });

  it('跨自然日切开回合，dominantStage 取最远已到达阶段', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({
          event_id: 'd1',
          file_id: 'f-plan',
          observed_at: '2026-11-28T23:58:00+08:00',
        }),
        eventOf({
          event_id: 'd2',
          file_id: 'f-plan',
          observed_at: '2026-11-29T00:01:00+08:00',
        }),
      ],
      files: FILES,
    });
    assert.equal(bursts.length, 2);
    assert.equal(bursts[0].dominantStage, '计划', '方案.md 命中计划族关键词');
  });
});


describe('泛化章节标题去噪', () => {
  it('泛化词表与过短标题都判为泛化', () => {
    for (const word of ['变更说明', '概述', '简介', '背景', '附录', '待确认事项', '小结']) {
      assert.equal(isGenericSectionTitle(word), true, word);
    }
    assert.equal(isGenericSectionTitle('……'), true, '折叠占位符后无有效字符');
    assert.equal(isGenericSectionTitle('查询层改造'), false);
    assert.equal(isGenericSectionTitle('存储契约 v2'), false);
  });

  it('泛化标题补上文档 H1 作主语', () => {
    assert.equal(
      qualifySectionTitle('变更说明', { docHeading: '存储契约', fileStem: 'contract storage' }),
      '存储契约 · 变更说明'
    );
  });

  it('无 H1 时退化到文件名词干（连字符转空格）', () => {
    assert.equal(
      qualifySectionTitle('变更说明', { docHeading: null, fileStem: fileStemOf('native/docs/contract-storage.md') }),
      'contract storage · 变更说明'
    );
    assert.equal(fileStemOf('native/docs/contract-storage.md'), 'contract storage');
  });

  it('本身具体或已带主语时原样返回', () => {
    assert.equal(qualifySectionTitle('查询层改造', { docHeading: '架构' }), '查询层改造');
    assert.equal(qualifySectionTitle('架构 · 变更说明', { docHeading: '别的' }), '架构 · 变更说明');
  });

  it('根配置集合判定：全为根配置才算，混入业务文档不算', () => {
    assert.equal(isRootConfigOnly(['Cargo.toml', 'package.json', 'tsconfig.json']), true);
    assert.equal(isRootConfigOnly(['native/Cargo.toml']), true, '子路径同名配置也算');
    assert.equal(isRootConfigOnly(['bun.lock']), false, '锁文件不算清单配置（仍是噪音）');
    assert.equal(isRootConfigOnly(['Cargo.toml', 'docs/方案.md']), false);
    assert.equal(isRootConfigOnly([]), false);
  });
});

describe('buildWorkBursts 标题取材（去泛化后）', () => {
  const files = [
    fileOf({
      file_id: 'f_contract',
      relative_path: 'native/docs/contract-storage.md',
      title: 'contract-storage',
      revisions: [{ revision_id: 'f_contract_r2', content_sha256: 'b' }],
    } as never),
    fileOf({
      file_id: 'f_query',
      relative_path: 'docs/查询层.md',
      title: '查询层',
      revisions: [{ revision_id: 'f_query_r2', content_sha256: 'b' }],
    } as never),
  ];
  const text: Record<string, string> = {
    'f_contract_r2': '# 存储契约\n\n## 变更说明\n内容',
    'f_query_r2': '# 查询层\n\n## 查询层改造\n内容',
  };

  it('单列泛化章节时拼上 H1 主语', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({
          event_id: 'g1',
          file_id: 'f_contract',
          observed_at: '2026-11-28T09:00:00+08:00',
          changedSections: ['变更说明'],
        }),
      ],
      files,
      resolveRevisionText: (_f, rev) => text[rev] ?? null,
    });
    assert.equal(bursts[0].headline, '存储契约 · 变更说明');
  });

  it('同回合里具体章节优先，泛化章节被剥离', () => {
    const bursts = buildWorkBursts({
      events: [
        eventOf({
          event_id: 'h1',
          file_id: 'f_contract',
          observed_at: '2026-11-28T09:00:00+08:00',
          changedSections: ['变更说明'],
        }),
        eventOf({
          event_id: 'h2',
          file_id: 'f_query',
          observed_at: '2026-11-28T09:00:30+08:00',
          changedSections: ['查询层改造'],
        }),
      ],
      files,
      resolveRevisionText: (_f, rev) => text[rev] ?? null,
    });
    assert.equal(bursts[0].headline, '查询层改造', '泛化尾缀不再挤进标题');
  });

  it('纯根配置回合统一聚合为「工程依赖与配置维护」', () => {
    const cfgFiles = [
      fileOf({ file_id: 'c1', relative_path: 'Cargo.toml', format: 'toml' } as never),
      fileOf({ file_id: 'c2', relative_path: 'package.json', format: 'json' } as never),
    ];
    const bursts = buildWorkBursts({
      events: [
        eventOf({ event_id: 'k1', file_id: 'c1', observed_at: '2026-11-28T09:00:00+08:00' }),
        eventOf({ event_id: 'k2', file_id: 'c2', observed_at: '2026-11-28T09:00:20+08:00' }),
      ],
      files: cfgFiles,
    });
    assert.equal(bursts[0].headlineSource, 'config');
    assert.equal(bursts[0].headline, '工程依赖与配置维护（2 份文件）');
  });
});

void BURST_GAP_MS;

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { DecisionAssertion } from '../types/guanlan';
import {
  HANDOFF_BLOCKER_CAP,
  buildHandoffMarkdown,
  handoffBlockersFrom,
  handoffConfirmedSince,
  iterationHeadlinesOf,
} from './handoffPackage';

function decisionOf(patch: Partial<DecisionAssertion>): DecisionAssertion {
  return {
    decision_id: 'd-1',
    code: 'P1',
    namespace: '',
    question: '热键统一采用什么？',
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

const base = {
  workspaceRoot: 'F:\\ws',
  generatedAt: '2026-11-28T10:00:00+08:00',
};

describe('buildHandoffMarkdown 交棒包', () => {
  it('四段齐备：已拍板决定 / 纠偏批注 / 记忆契约路径 / 剩余阻塞', () => {
    const md = buildHandoffMarkdown({
      ...base,
      anchorLabel: '11-25 14:00',
      confirmedDecisions: [
        decisionOf({
          status: '已确认',
          code: 'D-208',
          question: '发布是否随包带许可？',
          confirmationBasis: {
            recordText: '随包带 LICENSE 与第三方许可索引',
            confirmer: '维护者',
            confirmedAt: '2026-11-27T09:00:00+08:00',
            file_id: 'f1',
            revision_id: 'f1_r1',
            lineRange: [3, 4],
          },
        }),
      ],
      corrections: [
        {
          id: 'a1',
          note: '落盘必须同步，否则重扫读到半截',
          created_at: '2026-11-28T09:00:00+08:00',
          converted: false,
          locator: { kind: 'md', startLine: 12, excerpt: '异步落盘' },
        },
      ],
      memoryRefs: [{ path: 'AGENTS.md', line: 4, text: '热键统一 Alt+Space' }],
      blockers: [
        {
          code: 'P1',
          text: '热键统一采用什么？',
          fileRef: 'docs/Q01.md#L12',
          excerpt: '决定：____',
        },
      ],
      iterationHeadlines: ['存储契约 v2'],
    });

    assert.ok(md.includes('交棒给智能体的增量任务单'), '标题');
    assert.ok(md.includes('自上次批阅（11-25 14:00）以来'), '锚点措辞');
    assert.ok(md.includes('随包带 LICENSE 与第三方许可索引'), '已拍板决定正文');
    assert.ok(md.includes('落盘必须同步，否则重扫读到半截'), '纠偏批注');
    assert.ok(md.includes('`AGENTS.md#L4`'), '记忆路径带行锚');
    assert.ok(md.includes('热键统一采用什么？'), '阻塞卡点');
    assert.ok(md.includes('docs/Q01.md#L12'), '阻塞证据路径');
    assert.ok(md.includes('存储契约 v2'), '工作回合上下文');
    assert.ok(md.includes('回写协议'), '回写协议段');
  });

  it('空集合各段如实写「无」，不编造条目', () => {
    const md = buildHandoffMarkdown({
      ...base,
      confirmedDecisions: [],
      corrections: [],
      memoryRefs: [],
      blockers: [],
    });
    assert.ok(md.includes('（本轮无新拍板）'));
    assert.ok(md.includes('（无纠偏批注）'));
    assert.ok(md.includes('（未识别到记忆载体或契约文档）'));
    assert.ok(md.includes('（无阻塞卡点）'));
    assert.ok(md.includes('本轮'), '无锚点回退「本轮」');
  });

  it('超上限明确截断：卡点最多 12 条并在标题标注实际条数', () => {
    const blockers = Array.from({ length: 20 }, (_, i) => ({
      code: 'P1',
      text: `卡点 ${i}`,
    }));
    const md = buildHandoffMarkdown({
      ...base,
      confirmedDecisions: [],
      corrections: [],
      memoryRefs: [],
      blockers,
    });
    assert.equal((md.match(/^- \*\*\[P1\]\*\* 卡点/gm) ?? []).length, HANDOFF_BLOCKER_CAP);
    assert.ok(md.includes(`（${HANDOFF_BLOCKER_CAP} 项）`), '段标题标实际条数');
  });

  it('长摘录按字符上限截断，中文不劈字', () => {
    const md = buildHandoffMarkdown({
      ...base,
      confirmedDecisions: [],
      corrections: [],
      memoryRefs: [],
      blockers: [{ code: 'P1', text: '卡点', excerpt: '汉'.repeat(400) }],
    });
    assert.ok(md.includes('…'));
    assert.ok(!md.includes('\uFFFD'));
  });
});

describe('handoffBlockersFrom / handoffConfirmedSince', () => {
  it('阻塞卡点按阻塞面降序，候选不计，带证据路径', () => {
    const blockers = handoffBlockersFrom([
      decisionOf({ decision_id: 'a', code: 'P2', impactBlocked: ['x'] }),
      decisionOf({ decision_id: 'b', code: 'P0', impactBlocked: ['x', 'y', 'z'] }),
      decisionOf({ decision_id: 'c', status: '已确认', impactBlocked: ['x', 'y', 'z', 'w'] }),
      decisionOf({ decision_id: 'd', isCandidateOnly: true, impactBlocked: ['q'] }),
    ]);
    assert.deepEqual(
      blockers.map((b) => b.code),
      ['P0', 'P2']
    );
  });

  it('已拍板按锚点过滤，锚点缺失时全取，按确认时间倒序', () => {
    const decisions = [
      decisionOf({
        decision_id: 'old',
        status: '已确认',
        confirmationBasis: {
          recordText: '旧',
          confirmer: 'A',
          confirmedAt: '2026-11-10T09:00:00+08:00',
          file_id: 'f',
          revision_id: 'r',
          lineRange: [1, 1],
        },
      }),
      decisionOf({
        decision_id: 'new',
        status: '已确认',
        confirmationBasis: {
          recordText: '新',
          confirmer: 'B',
          confirmedAt: '2026-11-27T09:00:00+08:00',
          file_id: 'f',
          revision_id: 'r',
          lineRange: [2, 2],
        },
      }),
    ];
    assert.deepEqual(
      handoffConfirmedSince(decisions, '2026-11-25T00:00:00+08:00').map((d) => d.decision_id),
      ['new']
    );
    assert.deepEqual(
      handoffConfirmedSince(decisions, null).map((d) => d.decision_id),
      ['new', 'old']
    );
  });

  it('工作回合标题去重、清洗 Markdown、限量', () => {
    const headlines = iterationHeadlinesOf(
      [
        { headline: '**存储契约 v2**' },
        { headline: '存储契约 v2' },
        { headline: '路径兼容调整' },
      ] as never,
      2
    );
    assert.deepEqual(headlines, ['存储契约 v2', '路径兼容调整']);
  });
});

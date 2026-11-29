import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FileRecord, TimelineEvent } from '../types/guanlan';
import { buildColdStartPulse, memoryEmptyHint } from './coldStart';

function fileOf(id: string, path: string, format = 'md'): FileRecord {
  return {
    file_id: id,
    relative_path: path,
    title: path,
    format,
    folder: '',
    role: '说明',
    roleProvenance: '来自路径',
    topics: [],
    current_revision_id: `${id}_r1`,
    revisions: [],
    coverage: 'unindexed',
  } as unknown as FileRecord;
}

function eventOf(patch: Partial<TimelineEvent> & { event_id: string }): TimelineEvent {
  return {
    kind: 'modified',
    file_id: 'f1',
    revision_id: 'r1',
    observed_at: '2026-11-28T09:00:00+08:00',
    headline: '',
    detail: '',
    topic_lane: '',
    ...patch,
  } as TimelineEvent;
}

describe('buildColdStartPulse 冷启动脉搏', () => {
  it('窗口内有工作回合时不自作主张给回退句', () => {
    const pulse = buildColdStartPulse({
      files: [fileOf('f1', 'a.md')],
      events: [eventOf({ event_id: 'e1' })],
      burstCount: 2,
    });
    assert.equal(pulse.kind, 'recent');
    assert.equal(pulse.line, '');
  });

  it('只有基线事件时展示首次纳入（文档/其它分列，噪音文件不计）', () => {
    const pulse = buildColdStartPulse({
      files: [
        fileOf('f1', 'README.md'),
        fileOf('f2', 'src/lib.rs', 'rs'),
        fileOf('f3', 'bun.lock', 'lock'),
      ],
      events: [eventOf({ event_id: 'baseline', kind: 'workspace_baseline' })],
      burstCount: 0,
    });
    assert.equal(pulse.kind, 'baseline');
    assert.equal(pulse.ingestedCount, 2);
    assert.ok(pulse.line.includes('首次纳入 2 份资料'));
    assert.ok(pulse.line.includes('文档 1 份'));
  });

  it('无基线但有事件时取最近活跃日', () => {
    const pulse = buildColdStartPulse({
      files: [fileOf('f1', 'a.md')],
      events: [
        eventOf({ event_id: 'a', observed_at: '2026-11-20T09:00:00+08:00' }),
        eventOf({ event_id: 'b', observed_at: '2026-11-27T09:00:00+08:00' }),
        eventOf({ event_id: 'c', observed_at: '2026-11-27T10:00:00+08:00' }),
      ],
      burstCount: 0,
    });
    assert.equal(pulse.kind, 'recent');
    assert.equal(pulse.latestDay, '2026-11-27');
    assert.equal(pulse.latestDayCount, 2);
    assert.ok(pulse.line.includes('11/27'));
  });

  it('锚点之后无事件时不被旧事件冒充为「最近活跃」', () => {
    const pulse = buildColdStartPulse({
      files: [fileOf('f1', 'a.md')],
      events: [eventOf({ event_id: 'old', observed_at: '2026-11-10T09:00:00+08:00' })],
      anchorIso: '2026-11-27T00:00:00+08:00',
      burstCount: 0,
    });
    assert.equal(pulse.kind, 'silent');
    assert.ok(pulse.line.includes('尚未捕获到变更'));
  });

  it('空工作区如实说空，不编活动', () => {
    const pulse = buildColdStartPulse({ files: [], events: [], burstCount: 0 });
    assert.equal(pulse.kind, 'silent');
    assert.ok(pulse.line.includes('工作区还是空的'));
    assert.equal(pulse.ingestedCount, null);
  });
});

describe('memoryEmptyHint 记忆卡空态引导', () => {
  it('无载体无规则时给引导，有任一时不给', () => {
    assert.ok(memoryEmptyHint({ carrierCount: 0, activeRuleCount: 0 }));
    assert.equal(memoryEmptyHint({ carrierCount: 1, activeRuleCount: 0 }), null);
    assert.equal(memoryEmptyHint({ carrierCount: 0, activeRuleCount: 3 }), null);
  });
});

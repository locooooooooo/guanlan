import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { FileRecord } from '../types/guanlan';
import {
  buildMemoryRuleWall,
  mondayOfWeek,
  memoryCarriersOf,
  parseMemoryRules,
} from './memoryRules';

function fileOf(patch: Partial<FileRecord> & { file_id: string; relative_path: string }): FileRecord {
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

describe('memoryCarriersOf 载体识别', () => {
  it('记忆与契约角色进载体，根级优先排序，源码不进', () => {
    const carriers = memoryCarriersOf([
      fileOf({ file_id: 'f_deep', relative_path: 'docs/AGENTS.md' }),
      fileOf({ file_id: 'f_root', relative_path: 'AGENTS.md' }),
      fileOf({ file_id: 'f_contract', relative_path: 'native/docs/contract-storage.md' }),
      fileOf({ file_id: 'f_code', relative_path: 'src/lib.rs', format: 'rs' }),
      fileOf({ file_id: 'f_plain', relative_path: 'docs/README.md' }),
    ]);
    assert.deepEqual(
      carriers.map((c) => c.fileId),
      ['f_root', 'f_deep', 'f_contract'],
      '根级载体优先，其余按路径升序'
    );
    assert.equal(carriers[0].kind, 'memory');
    assert.equal(carriers[2].kind, 'contract');
  });
});

describe('parseMemoryRules 规则条目解析', () => {
  it('小节标题下的列表项成为规则，带日期前缀时抽出日期', () => {
    const rules = parseMemoryRules({
      fileId: 'f1',
      path: 'AGENTS.md',
      kind: 'memory',
      content: [
        '# 项目长期记忆',
        '',
        '## 架构与工程决策',
        '',
        '- 2026-11-28 · 桌面端全局唤起热键统一采用 Alt+Space',
        '- 存储契约与实现必须同源',
        '',
        '## 其他',
        '- 第三条规则',
      ].join('\n'),
    });
    assert.equal(rules.length, 3);
    assert.equal(rules[0].section, '架构与工程决策');
    assert.equal(rules[0].date, '2026-11-28');
    assert.equal(rules[0].text, '桌面端全局唤起热键统一采用 Alt+Space');
    assert.equal(rules[1].date, null);
    assert.equal(rules[2].section, '其他');
  });

  it('带「已废止」标记的条目仍解析但标记 deprecated', () => {
    const rules = parseMemoryRules({
      fileId: 'f1',
      path: 'AGENTS.md',
      kind: 'memory',
      content: '## 决策\n- ~~已废止 2026-11-20~~ 旧的热键约定\n- 现行约定\n',
    });
    assert.equal(rules[0].deprecated, true);
    assert.equal(rules[1].deprecated, false);
  });

  it('复选框列表与加粗列表都识别，过短条目忽略', () => {
    const rules = parseMemoryRules({
      fileId: 'f1',
      path: 'AGENTS.md',
      kind: 'memory',
      content: '## 规则\n- [x] 采用 CAS 乐观锁\n- ab\n* 先建分支再提交\n',
    });
    assert.deepEqual(
      rules.map((r) => r.text),
      ['采用 CAS 乐观锁', '先建分支再提交']
    );
  });

  it('行号从 1 起且稳定（废止定位依赖它）', () => {
    const rules = parseMemoryRules({
      fileId: 'f1',
      path: 'AGENTS.md',
      kind: 'memory',
      content: '# T\n\n## S\n- 一条规则\n',
    });
    assert.equal(rules[0].line, 4);
    assert.equal(rules[0].key, 'f1#4');
  });
});

describe('buildMemoryRuleWall 铁律卡片墙', () => {
  const now = new Date('2026-11-28T10:00:00+08:00');

  it('汇总总数与本周新增，未废止才算现行', () => {
    const wall = buildMemoryRuleWall({
      now,
      carriers: [
        { fileId: 'f1', path: 'AGENTS.md', kind: 'memory' },
        { fileId: 'f2', path: 'native/docs/contract-storage.md', kind: 'contract' },
      ],
      contents: new Map([
        [
          'f1',
          '## 决策\n- 2026-11-28 · 热键统一 Alt+Space\n- 2026-11-10 · 旧约定\n- ~~已废止 2026-11-20~~ 更旧的约定\n',
        ],
        ['f2', '## 契约\n- 存储与实现同源\n- 2026-11-27 · 快照三档\n'],
      ]),
    });
    assert.equal(wall.rules.length, 5);
    assert.equal(wall.activeCount, 4, '废止条目不算现行');
    assert.equal(wall.newThisWeek, 2, '本周一（11-23）之后的两条');
    assert.deepEqual(wall.unreadable, []);
  });

  it('读不到正文的载体进 unreadable，不伪造零规则', () => {
    const wall = buildMemoryRuleWall({
      now,
      carriers: [
        { fileId: 'f1', path: 'AGENTS.md', kind: 'memory' },
        { fileId: 'f2', path: 'docs/CLAUDE.md', kind: 'memory' },
      ],
      contents: new Map([['f1', '## D\n- 采用 CAS 乐观锁\n']]),
    });
    assert.deepEqual(wall.unreadable, ['docs/CLAUDE.md']);
    assert.equal(wall.activeCount, 1);
  });

  it('mondayOfWeek：周日归上一周的周一', () => {
    assert.equal(mondayOfWeek(new Date('2026-11-23T09:00:00')), '2026-11-23');
    assert.equal(mondayOfWeek(new Date('2026-11-29T09:00:00')), '2026-11-23');
  });
});

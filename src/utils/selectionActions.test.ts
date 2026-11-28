import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SELECTION_EXCERPT_MAX,
  SELECTION_ACTIONS,
  buildSelectionIntent,
  changedBlockLines,
  clampSelectionExcerpt,
} from './selectionActions';

const base = {
  fileId: 'f1',
  revisionId: 'f1_r2',
  line: 12,
  sectionTitle: '存储契约',
  excerpt: '  这里说走同步写入，但实际是异步落盘  ',
  canWriteFile: true,
};

describe('SELECTION_ACTIONS 三动作', () => {
  it('恰好三个动作，只有「转为待拍板分歧」写文件', () => {
    assert.deepEqual(
      SELECTION_ACTIONS.map((a) => a.action),
      ['decision', 'correction', 'read_here']
    );
    assert.deepEqual(
      SELECTION_ACTIONS.filter((a) => a.writesFile).map((a) => a.action),
      ['decision']
    );
  });
});

describe('clampSelectionExcerpt 选段摘录归一', () => {
  it('折叠空白并去掉首尾空格', () => {
    assert.equal(clampSelectionExcerpt('  多行\n\n文本   内容 '), '多行 文本 内容');
  });

  it('超长按字符边界截断（中文不劈字），末尾带省略号', () => {
    const long = '汉'.repeat(SELECTION_EXCERPT_MAX + 20);
    const out = clampSelectionExcerpt(long);
    assert.equal(Array.from(out).length, SELECTION_EXCERPT_MAX);
    assert.ok(out.endsWith('…'));
    assert.ok(!out.includes('\uFFFD'));
  });

  it('空串返回空串', () => {
    assert.equal(clampSelectionExcerpt('   '), '');
  });
});

describe('buildSelectionIntent 划词动作意图', () => {
  it('转为待拍板分歧：需要行锚与可写桥，否则如实 null', () => {
    const intent = buildSelectionIntent({ ...base, action: 'decision' });
    assert.equal(intent?.action, 'decision');
    assert.equal(intent?.decisionText, '这里说走同步写入，但实际是异步落盘');
    assert.equal(intent?.line, 12);

    assert.equal(
      buildSelectionIntent({ ...base, action: 'decision', canWriteFile: false }),
      null,
      '桌面桥缺席时禁用写文件动作'
    );
    assert.equal(
      buildSelectionIntent({ ...base, action: 'decision', line: null }),
      null,
      '缺行锚时禁用'
    );
  });

  it('纠偏并记入铁律：零文件写入，文本引用选段原文', () => {
    const intent = buildSelectionIntent({ ...base, action: 'correction' });
    assert.equal(intent?.action, 'correction');
    assert.equal(intent?.correctionText, '纠偏：这里说走同步写入，但实际是异步落盘');

    const withNote = buildSelectionIntent({
      ...base,
      action: 'correction',
      note: '落盘必须同步，否则重扫会读到半截',
    });
    assert.equal(
      withNote?.correctionText,
      '落盘必须同步，否则重扫会读到半截（原文：这里说走同步写入，但实际是异步落盘）'
    );

    assert.equal(
      buildSelectionIntent({ ...base, action: 'correction', excerpt: '   ' }),
      null,
      '空选段不生成纠偏'
    );
  });

  it('标记已读到这里：需要章节标题', () => {
    const intent = buildSelectionIntent({ ...base, action: 'read_here' });
    assert.equal(intent?.action, 'read_here');
    assert.equal(intent?.sectionTitle, '存储契约');
    assert.equal(
      buildSelectionIntent({ ...base, action: 'read_here', sectionTitle: null }),
      null
    );
  });

  it('缺文件或版本身份时任何动作都不成立', () => {
    assert.equal(buildSelectionIntent({ ...base, action: 'correction', fileId: '' }), null);
    assert.equal(
      buildSelectionIntent({ ...base, action: 'correction', revisionId: '' }),
      null
    );
  });
});

describe('changedBlockLines 增量阅读边线', () => {
  const blocks = [
    { kind: 'h2', line: 1, title: '存储契约' },
    { kind: 'paragraph', line: 2 },
    { kind: 'paragraph', line: 5 },
    { kind: 'h2', line: 9, title: '未改动章节' },
    { kind: 'paragraph', line: 10 },
    { kind: 'h3', line: 20, title: '版本演进' },
    { kind: 'paragraph', line: 21 },
  ];

  it('只标改动章节的标题行与块行，遇到下一个标题即止', () => {
    const lines = changedBlockLines(blocks, ['存储契约']);
    assert.deepEqual([...lines].sort((a, b) => a - b), [1, 2, 5]);
  });

  it('多个改动章节各自成段', () => {
    const lines = changedBlockLines(blocks, ['存储契约', '版本演进']);
    assert.deepEqual([...lines].sort((a, b) => a - b), [1, 2, 5, 20, 21]);
  });

  it('无改动章节返回空集（不画线）', () => {
    assert.equal(changedBlockLines(blocks, []).size, 0);
    assert.equal(changedBlockLines(blocks, ['不存在的章节']).size, 0);
  });

  it('标题比较去空白后全等，不做模糊匹配', () => {
    const lines = changedBlockLines(blocks, [' 存储契约 ']);
    assert.equal(lines.size, 3);
    assert.equal(changedBlockLines(blocks, ['存储']).size, 0, '子串不算命中');
  });
});

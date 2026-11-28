import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { cleanDisplayText } from './displayText';

describe('cleanDisplayText 卡片展示层清洗', () => {
  it('填空占位符整段折叠为「……」，不裸露下划线串', () => {
    assert.equal(cleanDisplayText('决定：____；确认人：____'), '决定：……；确认人：……');
    assert.equal(cleanDisplayText('____'), '……');
    assert.equal(cleanDisplayText('_____ 记录'), '…… 记录');
    assert.equal(cleanDisplayText('______'), '……');
    assert.equal(cleanDisplayText('确认人：___；生效范围：_____'), '确认人：……；生效范围：……');
  });

  it('占位符折叠先于加粗剥离，带星号的卡点块标题不残留任何标记', () => {
    assert.equal(cleanDisplayText('** 决定：____；确认人：____'), '决定：……；确认人：……');
    assert.equal(cleanDisplayText('**决定：____**'), '决定：……');
  });

  it('成对双下划线仍是加粗剥离，不影响既有调用方', () => {
    assert.equal(cleanDisplayText('__加粗__'), '加粗');
  });

  it('单下划线的 snake_case 不受影响', () => {
    assert.equal(cleanDisplayText('file_name_with_single'), 'file_name_with_single');
    assert.equal(cleanDisplayText('root_key_of'), 'root_key_of');
  });

  it('既有清洗行为不回退', () => {
    assert.equal(cleanDisplayText('[链接](https://example.com)'), '链接');
    assert.equal(cleanDisplayText('**重点**内容'), '重点内容');
    assert.equal(cleanDisplayText('`code`'), 'code');
    assert.equal(cleanDisplayText('A | B'), 'A · B');
    assert.equal(cleanDisplayText(null), '');
    assert.equal(cleanDisplayText(''), '');
  });
});

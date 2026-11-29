import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  resolveMorningReviewKey,
  shouldHandleMorningKey,
  stepReviewIndex,
} from './morningReview';

describe('stepReviewIndex 焦点环步进', () => {
  it('上下步进并钳位，空列表返回 -1', () => {
    assert.equal(stepReviewIndex(0, 3, 1), 1);
    assert.equal(stepReviewIndex(2, 3, 1), 2, '末项不越界');
    assert.equal(stepReviewIndex(0, 3, -1), 0, '首项不越界');
    assert.equal(stepReviewIndex(-1, 3, 1), 0, '无焦点时向下落到首项');
    assert.equal(stepReviewIndex(-1, 3, -1), 2, '无焦点时向上落到末项');
    assert.equal(stepReviewIndex(0, 0, 1), -1);
  });
});

describe('resolveMorningReviewKey 键位解析', () => {
  const plain = { hasOptions: false, optionCount: 0 };

  it('j/k 与方向键巡检，Space 预览，Enter 打开', () => {
    assert.equal(resolveMorningReviewKey('j', plain).action, 'next');
    assert.equal(resolveMorningReviewKey('K', plain).action, 'prev');
    assert.equal(resolveMorningReviewKey('ArrowDown', plain).action, 'next');
    assert.equal(resolveMorningReviewKey('ArrowUp', plain).action, 'prev');
    assert.equal(resolveMorningReviewKey(' ', plain).action, 'preview');
    assert.equal(resolveMorningReviewKey('Enter', plain).action, 'open');
  });

  it('有方案时 1/2 选中对应方案，越界不生效', () => {
    const withOptions = { hasOptions: true, optionCount: 2 };
    assert.equal(resolveMorningReviewKey('1', withOptions).optionIndex, 0);
    assert.equal(resolveMorningReviewKey('2', withOptions).optionIndex, 1);
    assert.equal(resolveMorningReviewKey('3', withOptions).optionIndex, null, '超出方案数不生效');
    assert.equal(
      resolveMorningReviewKey('1', { hasOptions: false, optionCount: 2 }).optionIndex,
      null,
      '无方案时不吞数字键'
    );
  });

  it('不认识的键不动', () => {
    assert.equal(resolveMorningReviewKey('x', plain).action, 'none');
    assert.equal(resolveMorningReviewKey('Escape', plain).action, 'none');
  });
});

describe('shouldHandleMorningKey 让路规则', () => {
  const base = {
    key: 'j',
    targetTag: 'DIV',
    targetEditable: false,
    overlayOpen: false,
    hasModifier: false,
  };

  it('正文区块上接管', () => {
    assert.equal(shouldHandleMorningKey(base), true);
  });

  it('输入框、可编辑区、弹层、组合键一律让路', () => {
    assert.equal(shouldHandleMorningKey({ ...base, targetTag: 'INPUT' }), false);
    assert.equal(shouldHandleMorningKey({ ...base, targetTag: 'textarea' }), false);
    assert.equal(shouldHandleMorningKey({ ...base, targetEditable: true }), false);
    assert.equal(shouldHandleMorningKey({ ...base, overlayOpen: true }), false);
    assert.equal(shouldHandleMorningKey({ ...base, hasModifier: true }), false);
  });
});

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  clearReviewFocus,
  rememberReviewFocus,
  takeReviewFocus,
} from './reviewFocusMemory';

describe('reviewFocusMemory 一次性往返快照', () => {
  it('存一次取一次后即清空（不污染下一次返回）', () => {
    rememberReviewFocus('dec_1', 480);
    assert.deepEqual(takeReviewFocus(), { focusId: 'dec_1', scrollTop: 480 });
    assert.equal(takeReviewFocus(), null);
  });

  it('负值与非法滚动位置钳为 0', () => {
    rememberReviewFocus(null, Number.NaN);
    assert.deepEqual(takeReviewFocus(), { focusId: null, scrollTop: 0 });
    rememberReviewFocus('x', -20);
    assert.deepEqual(takeReviewFocus(), { focusId: 'x', scrollTop: 0 });
  });

  it('显式清空后取不到', () => {
    rememberReviewFocus('y', 10);
    clearReviewFocus();
    assert.equal(takeReviewFocus(), null);
  });
});

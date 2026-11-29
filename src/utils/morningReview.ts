/**
 * 晨批巡检项：决定项与迭代回合混排在一条焦点环上；previewFileId 是 Space
 * 预览要打开的文件（回合取首个文件，决定项取证据文件，无则 null）。
 */
export interface MorningReviewItem {
  id: string;
  kind: 'decision' | 'burst';
  refId: string;
  previewFileId: string | null;
}

/** 焦点环步进（越界钳位；空列表返回 -1）。 */
export function stepReviewIndex(current: number, length: number, delta: -1 | 1): number {
  if (length <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : length - 1;
  const next = current + delta;
  if (next < 0) return 0;
  if (next >= length) return length - 1;
  return next;
}

export type MorningReviewKey = 'next' | 'prev' | 'preview' | 'open' | 'none';

/** 键位解析：j/k 巡检、Space 预览、Enter 打开、数字 1..9 选方案。 */
export function resolveMorningReviewKey(
  key: string,
  opts: { hasOptions: boolean; optionCount: number }
): { action: MorningReviewKey; optionIndex: number | null } {
  if (key === 'j' || key === 'J' || key === 'ArrowDown') {
    return { action: 'next', optionIndex: null };
  }
  if (key === 'k' || key === 'K' || key === 'ArrowUp') {
    return { action: 'prev', optionIndex: null };
  }
  if (key === ' ' || key === 'Spacebar') {
    return { action: 'preview', optionIndex: null };
  }
  if (key === 'Enter') {
    return { action: 'open', optionIndex: null };
  }
  if (opts.hasOptions && /^[1-9]$/.test(key)) {
    const idx = Number(key) - 1;
    return idx < opts.optionCount
      ? { action: 'none', optionIndex: idx }
      : { action: 'none', optionIndex: null };
  }
  return { action: 'none', optionIndex: null };
}

/**
 * 晨批快捷键的让路规则：正在输入（input/textarea/contenteditable）、
 * 有弹层打开、或组合键（修饰键）时一律不接管，避免抢原生输入与快捷键。
 */
export function shouldHandleMorningKey(input: {
  key: string;
  targetTag: string;
  targetEditable: boolean;
  overlayOpen: boolean;
  hasModifier: boolean;
}): boolean {
  if (input.hasModifier) return false;
  if (input.overlayOpen) return false;
  if (input.targetEditable) return false;
  const tag = input.targetTag.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  return true;
}

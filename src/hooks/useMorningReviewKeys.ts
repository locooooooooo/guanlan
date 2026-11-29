import { useEffect } from 'react';
import {
  resolveMorningReviewKey,
  shouldHandleMorningKey,
} from '../utils/morningReview';

interface UseMorningReviewKeysOptions {
  enabled: boolean;
  itemCount: number;
  focusIndex: number;
  onFocusIndex: (next: number) => void;
  onPreview: (index: number) => void;
  onOpen: (index: number) => void;
  onOption: (index: number, optionIndex: number) => void;
  hasOptionsAt?: (index: number) => boolean;
  optionCountAt?: (index: number) => number;
}

/**
 * 晨批键盘流：首页聚焦时用 j/k 巡检、Space 预览证据、Enter 打开拍板、
 * 1..9 预选方案。让路规则见 shouldHandleMorningKey（输入框、弹层与组合键
 * 一律不接管）；未聚焦时按键不生效，避免污染其他视图。
 */
export function useMorningReviewKeys(options: UseMorningReviewKeysOptions): void {
  const {
    enabled,
    itemCount,
    focusIndex,
    onFocusIndex,
    onPreview,
    onOpen,
    onOption,
    hasOptionsAt,
    optionCountAt,
  } = options;

  useEffect(() => {
    if (!enabled || itemCount === 0) return;
    const handler = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const editable =
        !!target &&
        (target.isContentEditable ||
          ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName.toUpperCase()));
      const overlayOpen = Boolean(
        document.querySelector('[data-esc-layer="open"], [role="dialog"]')
      );
      const allowed = shouldHandleMorningKey({
        key: event.key,
        targetTag: target?.tagName ?? '',
        targetEditable: editable,
        overlayOpen,
        hasModifier: event.ctrlKey || event.metaKey || event.altKey,
      });
      if (!allowed) return;

      const focused = focusIndex >= 0 && focusIndex < itemCount ? focusIndex : -1;
      const parsed = resolveMorningReviewKey(event.key, {
        hasOptions: hasOptionsAt ? hasOptionsAt(focused) : false,
        optionCount: optionCountAt ? optionCountAt(focused) : 0,
      });

      if (parsed.action === 'next' || parsed.action === 'prev') {
        event.preventDefault();
        onFocusIndex(focused + (parsed.action === 'next' ? 1 : -1));
        return;
      }
      if (focused < 0) return;
      if (parsed.action === 'preview') {
        event.preventDefault();
        onPreview(focused);
        return;
      }
      if (parsed.action === 'open') {
        event.preventDefault();
        onOpen(focused);
        return;
      }
      if (parsed.optionIndex != null) {
        event.preventDefault();
        onOption(focused, parsed.optionIndex);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [
    enabled,
    itemCount,
    focusIndex,
    onFocusIndex,
    onPreview,
    onOpen,
    onOption,
    hasOptionsAt,
    optionCountAt,
  ]);
}

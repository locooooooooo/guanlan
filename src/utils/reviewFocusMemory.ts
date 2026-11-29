let snapshot: { focusId: string | null; scrollTop: number } | null = null;

/**
 * 首页晨批的焦点与滚动位置记忆（模块级、单会话内）：从 L1 下钻到 L3 阅读器
 * 再返回时，首页会整体重挂载，React 状态丢失。这里在离开前存一份、回来时
 * 取一次并清空——只服务一次往返，不跨会话、不落盘（无隐私面）。
 */
export function rememberReviewFocus(focusId: string | null, scrollTop: number): void {
  snapshot = { focusId, scrollTop: Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0 };
}

export function takeReviewFocus(): { focusId: string | null; scrollTop: number } | null {
  const taken = snapshot;
  snapshot = null;
  return taken;
}

export function clearReviewFocus(): void {
  snapshot = null;
}

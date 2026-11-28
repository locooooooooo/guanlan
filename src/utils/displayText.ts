/**
 * 纯展示态文本清洗：只作用于卡片标题/摘要预览层，不改底层存储与检索原文。
 * 去除从 Markdown 表格/加粗/行内代码中抽取出的原始标记符（`**`、`` ` ``、`|` 等），
 * 并把卡点块填空占位符（`____` 一类 ≥3 连续下划线）折叠为「……」，
 * 避免星图节点、决策雷达、时间线与首页焦点卡裸露 Markdown 源码噪声与未填空位。
 * 成对 `__x__` 的加粗剥离不受影响，单下划线 snake_case 不受影响。
 */
export function cleanDisplayText(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/_{3,}/g, '……')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/`+/g, '')
    .replace(/\*{2,}/g, '')
    .replace(/\s*\|\s*/g, ' · ')
    .replace(/^[·\s:：-]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

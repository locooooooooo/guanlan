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

/** 折叠占位符后有效字符下限：低于它视为「没有主语」，需要外部补上下文。 */
export const MIN_EFFECTIVE_LABEL_CHARS = 4;

/**
 * 退化标签判定：清洗后只剩省略号/标点，或有效字符 < MIN_EFFECTIVE_LABEL_CHARS。
 * 「……」与纯标点一律算退化——它们说明原文只有占位符。
 */
export function isDegenerateLabel(text: string | null | undefined): boolean {
  const cleaned = cleanDisplayText(text);
  if (!cleaned) return true;
  const effective = Array.from(
    cleaned.replace(/[\s·、，,。.．:：\-—_/|()（）[\]【】"'“”…]+/g, '')
  );
  return effective.length < MIN_EFFECTIVE_LABEL_CHARS;
}

/** 补主语用的上下文：小节标题与文件名，两者可只给其一。 */
export interface LabelContext {
  section?: string | null;
  fileName?: string | null;
}

/**
 * 卡片标签的最终出口：清洗 + 退化时补上下文。补语优先「小节 · 文件名」，
 * 其次单用其一；两者都没有时原样返回清洗结果（不编主语）。
 */
export function displayLabelWithFallback(
  raw: string | null | undefined,
  ctx: LabelContext = {}
): string {
  const cleaned = cleanDisplayText(raw);
  if (!isDegenerateLabel(raw)) return cleaned;
  const section = cleanDisplayText(ctx.section ?? '').trim();
  const fileName = cleanDisplayText(ctx.fileName ?? '').trim();
  if (section && fileName) return `${section} · ${fileName}`;
  if (section) return section;
  if (fileName) return fileName;
  return cleaned;
}

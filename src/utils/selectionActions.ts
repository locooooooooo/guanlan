export type SelectionAction = 'decision' | 'correction' | 'read_here';

export interface SelectionActionMeta {
  action: SelectionAction;
  label: string;
  hint: string;
  writesFile: boolean;
}

/**
 * 纸面划词的三个极简动作。判定与呈现同源：写文件的那一个（转为待拍板
 * 分歧）在桌面桥缺席时诚实禁用，绝不假装写入；另外两个零文件写入。
 */
export const SELECTION_ACTIONS: readonly SelectionActionMeta[] = [
  {
    action: 'decision',
    label: '转为待拍板分歧',
    hint: '在选段所在块之后插入一条 [P1 - 待确认] 决定块（走桌面桥 CAS 写入原文）',
    writesFile: true,
  },
  {
    action: 'correction',
    label: '纠偏并记入铁律',
    hint: '把这段判断记成纠偏批注并入证据篮；入宪（写入 AGENTS.md）在记忆卡片墙一键完成',
    writesFile: false,
  },
  {
    action: 'read_here',
    label: '标记已读到这里',
    hint: '推进本节阅读水位线（不改已读基线）',
    writesFile: false,
  },
] as const;

export interface SelectionIntentInput {
  action: SelectionAction;
  fileId: string;
  revisionId: string;
  line: number | null;
  sectionTitle: string | null;
  excerpt: string;
  note?: string;
  canWriteFile: boolean;
}

export interface SelectionIntent {
  action: SelectionAction;
  decisionText?: string;
  correctionText?: string;
  line: number | null;
  sectionTitle: string | null;
  excerpt: string;
}

export const SELECTION_EXCERPT_MAX = 240;

/** 选段摘录归一：折叠空白、按上限截断（按字符边界，中文不劈字）。 */
export function clampSelectionExcerpt(text: string, max = SELECTION_EXCERPT_MAX): string {
  const flat = (text || '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * 划词动作意图（纯函数）：把选区事实翻译成调用方要执行的一件事。
 * 前置缺失诚实返回 null——转为分歧缺行锚、缺桌面桥；纠偏与标记已读
 * 只需要选段或行锚。绝不替用户编「纠偏内容」，只引用选段原文。
 */
export function buildSelectionIntent(input: SelectionIntentInput): SelectionIntent | null {
  const excerpt = clampSelectionExcerpt(input.excerpt);
  if (!input.fileId || !input.revisionId) return null;

  if (input.action === 'decision') {
    if (!input.canWriteFile || input.line == null) return null;
    const body = input.note?.trim() || excerpt || '（人工划词提请拍板）';
    return {
      action: 'decision',
      decisionText: body,
      line: input.line,
      sectionTitle: input.sectionTitle,
      excerpt,
    };
  }

  if (input.action === 'correction') {
    if (!excerpt) return null;
    const note = input.note?.trim();
    return {
      action: 'correction',
      correctionText: note ? `${note}（原文：${excerpt}）` : `纠偏：${excerpt}`,
      line: input.line,
      sectionTitle: input.sectionTitle,
      excerpt,
    };
  }

  if (input.sectionTitle == null) return null;
  return {
    action: 'read_here',
    line: input.line,
    sectionTitle: input.sectionTitle,
    excerpt,
  };
}

/**
 * 增量阅读边线：给定「上次读后有改动的章节标题」与正文块的起始行，
 * 返回应画左侧青蓝细线的行号集合（章节标题行到下一个标题行之前）。
 * 标题匹配沿用 computeChangedSectionsSinceRead 的口径（去空白后全等）。
 */
export function changedBlockLines(
  blocks: readonly { kind: string; line: number; title?: string }[],
  changedTitles: readonly string[]
): Set<number> {
  const wanted = new Set(changedTitles.map((t) => t.trim()).filter(Boolean));
  const lines = new Set<number>();
  if (wanted.size === 0) return lines;
  let inside = false;
  for (const block of blocks) {
    const isHeading = block.kind === 'h1' || block.kind === 'h2' || block.kind === 'h3';
    if (isHeading) {
      inside = wanted.has((block.title ?? '').trim());
      if (inside) lines.add(block.line);
      continue;
    }
    if (inside) lines.add(block.line);
  }
  return lines;
}

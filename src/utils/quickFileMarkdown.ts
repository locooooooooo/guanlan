import { computeLineDiffRows } from './multimodalDiff';
import { safeStorageGet } from './safeStorage';
import type { MarkdownBlock } from '../components/reader/readerMarkdownModel';

export type QuickFilePaperTheme = 'warm' | 'white' | 'dark';

export interface QuickFilePrefs {
  paperTheme: QuickFilePaperTheme;
  fontSize: number;
}

export interface ExtractedSectionPlainText {
  plainText: string;
  charCount: number;
  startLine: number;
  endLine: number;
}

export interface QuickFileTextMatch {
  line: number;
  index: number;
  length: number;
}

export const QUICK_FILE_PREFS_STORAGE_KEY = 'guanlan.quickFile.prefs.v1';
export const DEFAULT_QUICK_FILE_FONT_SIZE = 16.5;

/** 钳位单文件阅读器正文字号到 13..22 区间。 */
export function clampQuickFileFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_QUICK_FILE_FONT_SIZE;
  return Math.min(22, Math.max(13, Math.round(value * 2) / 2));
}

/** 从本机安全读取单文件纸面偏好（主题与字号）。 */
export function readQuickFilePrefs(): QuickFilePrefs {
  const raw = safeStorageGet(QUICK_FILE_PREFS_STORAGE_KEY);
  if (!raw) return { paperTheme: 'warm', fontSize: DEFAULT_QUICK_FILE_FONT_SIZE };
  try {
    const parsed = JSON.parse(raw) as Partial<QuickFilePrefs>;
    const paperTheme: QuickFilePaperTheme =
      parsed.paperTheme === 'white' || parsed.paperTheme === 'dark' || parsed.paperTheme === 'warm'
        ? parsed.paperTheme
        : 'warm';
    const fontSize =
      typeof parsed.fontSize === 'number'
        ? clampQuickFileFontSize(parsed.fontSize)
        : DEFAULT_QUICK_FILE_FONT_SIZE;
    return { paperTheme, fontSize };
  } catch {
    return { paperTheme: 'warm', fontSize: DEFAULT_QUICK_FILE_FONT_SIZE };
  }
}

/** 安全持久化单文件纸面偏好（不因隐私收紧环境抛错）。 */
export function saveQuickFilePrefs(prefs: QuickFilePrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      QUICK_FILE_PREFS_STORAGE_KEY,
      JSON.stringify({
        paperTheme: prefs.paperTheme,
        fontSize: clampQuickFileFontSize(prefs.fontSize),
      })
    );
  } catch {
  }
}

/** 统计去除换行与首尾空白后的可见字数，对齐文案字数核对习惯。 */
export function countReadableChars(text: string): number {
  const normalized = (text || '').replace(/\r?\n/g, '').trim();
  return Array.from(normalized).length;
}

/** 按中文平均阅读速度估算分钟数。 */
export function estimateReadingMinutes(charCount: number): number {
  if (!Number.isFinite(charCount) || charCount <= 0) return 0;
  return Math.max(1, Math.ceil(charCount / 400));
}

/** 将 Markdown 片段剥离标记语法，产出可直接粘贴发布的干净纯文本。 */
export function stripMarkdownToPlainText(markdown: string): string {
  const normalized = (markdown || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const out: string[] = [];
  let inFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      out.push(rawLine);
      continue;
    }
    if (/^(?:---+|___+|\*\*\*+)$/.test(trimmed)) {
      continue;
    }
    if (/^\|[\s\-:|]+\|$/.test(trimmed)) {
      continue;
    }
    let line = rawLine;
    line = line.replace(/^\s{0,3}#{1,6}\s+/, '');
    line = line.replace(/^\s*>\s?/, '');
    line = line.replace(/^\s*[-*+]\s+\[(?: |x|X)\]\s+/, '');
    line = line.replace(/^\s*[-*+]\s+/, '');
    line = line.replace(/^\s*\d+\.\s+/, '');
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      line = trimmed
        .slice(1, -1)
        .split('|')
        .map((c) => c.trim())
        .join('  ');
    }
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
    line = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    line = line.replace(/`([^`]+)`/g, '$1');
    line = line.replace(/(\*\*|__)(.*?)\1/g, '$2');
    line = line.replace(/(\*|_)(.*?)\1/g, '$2');
    line = line.replace(/~~(.*?)~~/g, '$1');
    line = line.replace(/<\/?(?:strong|em|b|i|code|p|div|span|br|hr)\b[^>]*>/gi, '');
    out.push(line.replace(/[ \t]+$/g, ''));
  }

  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 按 1-based 标题行号提取该小节至下一同级或更高级标题之间的干净正文。 */
export function extractMarkdownSectionPlainText(
  markdown: string,
  headingLine: number
): ExtractedSectionPlainText {
  const normalized = (markdown || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const startIdx = Math.max(0, Math.min(lines.length - 1, headingLine - 1));
  const headingLineText = lines[startIdx] ?? '';
  const headingMatch = /^\s{0,3}(#{1,6})\s+/.exec(headingLineText);
  const targetLevel = headingMatch ? headingMatch[1].length : 1;

  let endIdx = lines.length;
  let inFence = false;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (/^```|^~~~/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const nextHeading = /^\s{0,3}(#{1,6})\s+/.exec(lines[i]);
    if (nextHeading && nextHeading[1].length <= targetLevel) {
      endIdx = i;
      break;
    }
  }

  const body = lines.slice(startIdx + 1, endIdx).join('\n');
  const plainText = stripMarkdownToPlainText(body);
  return {
    plainText,
    charCount: countReadableChars(plainText),
    startLine: headingLine,
    endLine: endIdx,
  };
}

/** 对比基线与当前文本，收集所有新增/改动行的 1-based 行号集合。 */
export function computeIncrementalChangedLines(
  baselineText: string,
  currentText: string
): Set<number> {
  const normBase = (baselineText || '').replace(/\r\n/g, '\n');
  const normCurr = (currentText || '').replace(/\r\n/g, '\n');
  if (normBase === normCurr) return new Set();
  const diff = computeLineDiffRows(normBase, normCurr);
  if (!diff.ok) return new Set();
  const lines = new Set<number>();
  for (const row of diff.rows) {
    if (row.type === 'added' && typeof row.newLine === 'number') {
      lines.add(row.newLine);
    }
  }
  return lines;
}

/** 将变更行号映射到所属 MarkdownBlock 的起始行，供段落左侧增量边线高亮。 */
export function mapChangedLinesToBlocks(
  blocks: readonly MarkdownBlock[],
  changedLines: ReadonlySet<number>
): Set<number> {
  const result = new Set<number>();
  if (blocks.length === 0 || changedLines.size === 0) return result;
  for (let i = 0; i < blocks.length; i += 1) {
    const start = blocks[i].line;
    const nextStart = i + 1 < blocks.length ? blocks[i + 1].line : Number.POSITIVE_INFINITY;
    for (const ln of changedLines) {
      if (ln >= start && ln < nextStart) {
        result.add(start);
        break;
      }
    }
  }
  return result;
}

/** 在纯文本内做大小写无关查找，按行输出命中位置与总数。 */
export function findTextMatches(text: string, query: string): QuickFileTextMatch[] {
  const needle = (query || '').trim().toLowerCase();
  if (!needle) return [];
  const lines = (text || '').replace(/\r\n/g, '\n').split('\n');
  const matches: QuickFileTextMatch[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const hay = lines[i].toLowerCase();
    let pos = 0;
    while (pos <= hay.length - needle.length) {
      const idx = hay.indexOf(needle, pos);
      if (idx === -1) break;
      matches.push({ line: i + 1, index: idx, length: needle.length });
      pos = idx + Math.max(1, needle.length);
      if (matches.length >= 500) return matches;
    }
  }
  return matches;
}

/** 根据本地图片相对路径后缀推断 MIME 类型。 */
export function guessImageMimeFromPath(relPath: string): string {
  const clean = (relPath || '').split('#')[0].split('?')[0].toLowerCase();
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

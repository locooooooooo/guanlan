
import type { FileRecord, OfficeEvidenceAnchor, PdfEvidenceAnchor } from '../../types/guanlan';
import { parseOfficeLinkHref, resolveMarkdownFileTarget } from '../../utils/officeAnchor';
import { parsePdfLinkHref, resolveMarkdownFileTargetPdf } from '../../utils/pdfAnchor';
import type { StageRole } from '../../utils/taskPackages';

/** 五阶段 Stepper 文案（short 为步点短标签，full 为完整阶段名）。 */
export const STAGE_STEPS: ReadonlyArray<{ role: StageRole; short: string; full: string }> = [
  { role: '蓝图', short: '蓝图', full: '蓝图与需求' },
  { role: '计划', short: '计划', full: '计划与排期' },
  { role: '决策', short: '决策', full: '决策与卡点' },
  { role: '执行', short: '执行', full: '执行与轮次' },
  { role: '交付', short: '交付', full: '交付与复验' },
];

/** 把来源行滚到视口（章节定位与大纲点击共用同一条路径）。 */
export function scrollToSourceLine(line: number, block: ScrollLogicalPosition = 'start') {
  document.querySelector(`[data-event-source-line="${line}"]`)?.scrollIntoView({ block });
}

/**
 * 证据行定位「就近回退」确定性规则（纯函数，便于单测）。
 * 锚点粒度：围栏/表格整块只在起始行挂一个锚（wrapLine 的 codeStart/tableStart），
 * 因此围栏内部行、表格分隔行、空行都无锚点，但正文存在。
 * 目标行无锚点时：
 * ① 取目标行之前最近的已存在锚点（升序扫描取 ≤ 目标的最大行号）；
 * ② 之前没有任何锚点 → 取之后最近的锚点（> 目标的最小行号）；
 * ③ 全文件无锚点 → null（调用方不滚动、不出提示，绝不假装定位成功）。
 * 目标行自身有锚点时正常路径（querySelector 命中）先行，不会走到本函数；
 * 契约上仍返回该行自身，保证幂等。防御性排序：结果与传入顺序无关。
 */
export function pickNearestSourceLineAnchor(
  anchorLines: number[],
  targetLine: number
): number | null {
  if (anchorLines.length === 0) return null;
  const sorted = [...anchorLines].sort((a, b) => a - b);
  let before: number | null = null;
  let after: number | null = null;
  for (const line of sorted) {
    if (line <= targetLine) before = line;
    else if (after === null) after = line;
  }
  return before ?? after;
}

/**
 * 定位回退提示文案（中性）。
 * 围栏内部行正文存在，缺的只是「定位点」——措辞绝不出现「无正文」
 * （把定位缺失误诊为内容缺失），也不用「附近」等未量化词，行号一律写实。
 */
export function formatSourceLineFallbackNotice(
  targetLine: number,
  landedLine: number
): string {
  return `L${targetLine} 无对应定位点，已就近定位到 L${landedLine}`;
}

/**
 * 从已渲染 DOM 收集全部行号锚点（升序去重）。仅浏览器侧 effect 使用；
 * node 单测不经过此函数（无 DOM），决策逻辑收敛在 pickNearestSourceLineAnchor。
 */
export function collectRenderedSourceLineAnchors(root: {
  querySelectorAll: (selectors: string) => NodeListOf<Element>;
}): number[] {
  const seen = new Set<number>();
  root.querySelectorAll('[data-event-source-line]').forEach((el) => {
    const raw = el.getAttribute('data-event-source-line');
    if (raw === null) return;
    const line = Number(raw);
    if (Number.isInteger(line) && line > 0) seen.add(line);
  });
  return Array.from(seen).sort((a, b) => a - b);
}


/**
 * 链接解析索引（useMemo(files) 构建）：记录 relative_path → 首个精确匹配
 * 的文件与序次，并缓存 href → 解析结果。保持按 files 顺序取首个精确或后缀命中的语义。
 */
export interface MarkdownLinkIndex {
  files: FileRecord[];
  sourceFilePath: string;
  exactPath: Map<string, FileRecord>;
  firstExactIdx: Map<string, number>;
  resolveCache: Map<
    string,
    { file: FileRecord; officeAnchor?: OfficeEvidenceAnchor; pdfAnchor?: PdfEvidenceAnchor } | null
  >;
}

/**
 * href 解析：按 files 顺序匹配精确路径或后缀路径。
 * 若链接携带 `#Sheet!Range` / `#para=N` 或 `../` 相对片段，在保留无锚点路径
 * 原有匹配语义的前提下，额外解析目标文件与 `officeAnchor`。
 */
export function resolveMarkdownHref(
  href: string,
  index: MarkdownLinkIndex
): { file: FileRecord; officeAnchor?: OfficeEvidenceAnchor; pdfAnchor?: PdfEvidenceAnchor } | null {
  const cached = index.resolveCache.get(href);
  if (cached !== undefined) return cached;

  const parsed = parseOfficeLinkHref(href);
  const pathPart = parsed.pathWithoutFragment;
  const lookup = pathPart || href;

  const exactIdx = index.firstExactIdx.get(lookup);
  let resolvedFile: FileRecord | null;
  if (exactIdx === undefined) {
    resolvedFile = index.files.find((f) => f.relative_path.endsWith(lookup)) ?? null;
  } else {
    const exactHit = index.exactPath.get(lookup);
    resolvedFile = exactHit ?? null;
    for (let k = 0; k < exactIdx; k++) {
      if (index.files[k].relative_path.endsWith(lookup)) {
        resolvedFile = index.files[k];
        break;
      }
    }
  }

  const pdfParsed = parsed.anchor ? null : parsePdfLinkHref(href);

  let out: {
    file: FileRecord;
    officeAnchor?: OfficeEvidenceAnchor;
    pdfAnchor?: PdfEvidenceAnchor;
  } | null = resolvedFile
    ? {
        file: resolvedFile,
        officeAnchor: parsed.anchor,
        pdfAnchor: pdfParsed?.anchor,
      }
    : null;

  if (!out && (href.includes('/') || href.includes('#'))) {
    const relHit = resolveMarkdownFileTarget(href, index.sourceFilePath, index.files);
    if (relHit) {
      out = { file: relHit.file, officeAnchor: relHit.anchor ?? parsed.anchor };
    } else {
      const relPdf = resolveMarkdownFileTargetPdf(href, index.sourceFilePath, index.files);
      if (relPdf) {
        out = { file: relPdf.file, pdfAnchor: relPdf.anchor ?? pdfParsed?.anchor };
      }
    }
  }

  index.resolveCache.set(href, out);
  return out;
}

/** 行内 **bold** / *italic* / `code` 与安全 HTML 行内标签预切分令牌。 */
export type InlineToken =
  | { kind: 'plain'; text: string }
  | { kind: 'bold'; text: string; at: number }
  | { kind: 'italic'; text: string; at: number }
  | { kind: 'code'; text: string; at: number };

const SAFE_STRIP_HTML_TAG_RE =
  /<\/?(?:p|div|span|center|section|header|footer|figure|figcaption|details|summary|small|sub|sup|ins|del|u|s|mark|font)(?:\s+[^<>]*)?\/?>/gi;

function parseHtmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + '`' + `]+))`, 'i');
  const match = re.exec(attrs);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? '').trim();
}

function parseHtmlDimension(attrs: string, name: 'width' | 'height'): number | undefined {
  const raw = parseHtmlAttr(attrs, name);
  if (!raw) return undefined;
  const match = /^(\d+)(?:px)?$/i.exec(raw);
  if (!match) return undefined;
  const val = Number.parseInt(match[1], 10);
  if (!Number.isFinite(val) || val <= 0 || val > 2048) return undefined;
  return val;
}

function parseHtmlAlign(attrs: string): 'left' | 'center' | 'right' | undefined {
  const raw = parseHtmlAttr(attrs, 'align')?.toLowerCase();
  if (raw === 'left' || raw === 'center' || raw === 'right') return raw;
  return undefined;
}

function stripSafeInlineHtmlTags(text: string): string {
  return text
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(SAFE_STRIP_HTML_TAG_RE, '');
}

function parseHtmlImageTag(
  attrs: string,
  key: string
): Extract<LinkPart, { kind: 'image' }> | null {
  const src = parseHtmlAttr(attrs, 'src');
  if (!src) return null;
  const alt = parseHtmlAttr(attrs, 'alt') ?? '';
  const width = parseHtmlDimension(attrs, 'width');
  const height = parseHtmlDimension(attrs, 'height');
  return {
    kind: 'image',
    key,
    alt,
    src,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

/** 行内格式化模型期：纯切分，不构建 React 元素。 */
export function tokenizeInline(textSegment: string): InlineToken[] {
  const tokenRegex =
    /(`[^`]+`|\*\*[^*]+\*\*|<(strong|b)>([\s\S]*?)<\/\2>|<(em|i)>([\s\S]*?)<\/\4>|<(code|kbd)>([\s\S]*?)<\/\6>)/gi;
  const tokens: InlineToken[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRegex.exec(textSegment)) !== null) {
    if (m.index > last) {
      const plain = stripSafeInlineHtmlTags(textSegment.slice(last, m.index));
      if (plain) tokens.push({ kind: 'plain', text: plain });
    }
    const token = m[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      tokens.push({ kind: 'code', text: token.slice(1, -1), at: m.index });
    } else if (token.startsWith('**') && token.endsWith('**')) {
      tokens.push({ kind: 'bold', text: token.slice(2, -2), at: m.index });
    } else if (m[3] !== undefined) {
      tokens.push({ kind: 'bold', text: stripSafeInlineHtmlTags(m[3]), at: m.index });
    } else if (m[5] !== undefined) {
      tokens.push({ kind: 'italic', text: stripSafeInlineHtmlTags(m[5]), at: m.index });
    } else if (m[7] !== undefined) {
      tokens.push({ kind: 'code', text: m[7], at: m.index });
    }
    last = m.index + token.length;
  }
  if (last < textSegment.length) {
    const tail = stripSafeInlineHtmlTags(textSegment.slice(last));
    if (tail) tokens.push({ kind: 'plain', text: tail });
  }
  return tokens;
}

/**
 * 一行文本的渲染分段：链接目标已在模型期解析完（target 供渲染期建导航闭包）；
 * inline 段存预切分令牌，key 方案保持稳定（seg-{偏移}/seg-end/seg-all、{href}-{偏移}）。
 */
export type LinkPart =
  | { kind: 'inline'; key: string; text: string; tokens: InlineToken[] }
  | { kind: 'image'; key: string; alt: string; src: string; width?: number; height?: number }
  | {
      kind: 'link';
      key: string;
      label: string;
      href: string;
      target: FileRecord | null;
      officeAnchor?: OfficeEvidenceAnchor;
      pdfAnchor?: PdfEvidenceAnchor;
    };

/** 链接行渲染的模型期：正则切分 Markdown 与安全 HTML 图片/链接并解析目标文件。 */
export function buildLinkParts(lineText: string, index: MarkdownLinkIndex): LinkPart[] {
  const linkRegex =
    /`[^`]+`|!\[([^\]]*)\]\(([^)]+)\)|\[([^\]]+)\]\(([^)]+)\)|<a\b([^>]*)>([\s\S]*?)<\/a>|<img\b([^>]*?)\/?>/gi;
  const parts: LinkPart[] = [];
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  const pushInline = (segText: string, key: string) => {
    if (!segText) return;
    const tokens = tokenizeInline(segText);
    const cleaned = tokens.map((t) => t.text).join('');
    if (!cleaned && segText.trim() && SAFE_STRIP_HTML_TAG_RE.test(segText)) {
      SAFE_STRIP_HTML_TAG_RE.lastIndex = 0;
      return;
    }
    SAFE_STRIP_HTML_TAG_RE.lastIndex = 0;
    parts.push({
      kind: 'inline',
      key,
      text: segText,
      tokens,
    });
  };

  while ((match = linkRegex.exec(lineText)) !== null) {
    if (match[0].startsWith('`')) {
      continue;
    }
    if (match.index > lastIdx) {
      pushInline(lineText.slice(lastIdx, match.index), `seg-${match.index}`);
    }
    if (match[1] !== undefined) {
      parts.push({
        kind: 'image',
        key: `img-${match.index}`,
        alt: match[1],
        src: match[2].trim(),
      });
    } else if (match[3] !== undefined) {
      const label = match[3];
      const href = match[4];
      const resolved = resolveMarkdownHref(href, index);
      parts.push({
        kind: 'link',
        key: `${href}-${match.index}`,
        label,
        href,
        target: resolved?.file ?? null,
        officeAnchor: resolved?.officeAnchor,
        pdfAnchor: resolved?.pdfAnchor,
      });
    } else if (match[5] !== undefined) {
      const href = parseHtmlAttr(match[5], 'href') ?? '';
      const inner = match[6] ?? '';
      const innerImg = /<img\b([^>]*?)\/?>/i.exec(inner);
      const parsedImg = innerImg ? parseHtmlImageTag(innerImg[1], `img-${match.index}`) : null;
      if (parsedImg) {
        parts.push(parsedImg);
      } else if (href) {
        const label = stripSafeInlineHtmlTags(inner).trim() || href;
        const resolved = resolveMarkdownHref(href, index);
        parts.push({
          kind: 'link',
          key: `${href}-${match.index}`,
          label,
          href,
          target: resolved?.file ?? null,
          officeAnchor: resolved?.officeAnchor,
          pdfAnchor: resolved?.pdfAnchor,
        });
      } else {
        pushInline(stripSafeInlineHtmlTags(inner), `seg-${match.index}`);
      }
    } else if (match[7] !== undefined) {
      const parsedImg = parseHtmlImageTag(match[7], `img-${match.index}`);
      if (parsedImg) {
        parts.push(parsedImg);
      }
    }
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < lineText.length) {
    pushInline(lineText.slice(lastIdx), 'seg-end');
  }
  if (parts.length === 0) {
    parts.push({
      kind: 'inline',
      key: 'seg-all',
      text: lineText,
      tokens: tokenizeInline(lineText),
    });
  }
  return parts;
}

/**
 * 行模型：块粒度与旧解析循环一一对应。line=块起始行（wrapLine 的
 * data-event-source-line 锚点行）；excerpt=「+引用此段」按钮的摘录文案
 * （与旧 wrapLine 第三参逐字一致；h1/hr 无摘录）。
 */
export type MarkdownBlockAlign = 'left' | 'center' | 'right';

export type MarkdownBlock =
  | { kind: 'code'; line: number; text: string; excerpt: string; lang?: string }
  | {
      kind: 'table';
      line: number;
      headerCells: string[];
      rows: Array<{ line: number; cells: LinkPart[][] }>;
      excerpt: string;
    }
  | { kind: 'h1'; line: number; title: string; align?: MarkdownBlockAlign }
  | { kind: 'h2'; line: number; title: string; excerpt: string; align?: MarkdownBlockAlign }
  | { kind: 'h3'; line: number; title: string; excerpt: string; align?: MarkdownBlockAlign }
  | { kind: 'task'; line: number; checked: boolean; text: string; parts: LinkPart[]; excerpt: string }
  | { kind: 'quote'; line: number; parts: LinkPart[]; excerpt: string }
  | { kind: 'hr'; line: number }
  | { kind: 'ul'; line: number; parts: LinkPart[]; excerpt: string }
  | { kind: 'ol'; line: number; marker: string; parts: LinkPart[]; excerpt: string }
  | { kind: 'p'; line: number; parts: LinkPart[]; excerpt: string; align?: MarkdownBlockAlign };

function foldMultilineHtmlTags(lines: string[]): string[] {
  const out: string[] = [];
  let idx = 0;
  while (idx < lines.length) {
    const raw = lines[idx];
    const trimmed = raw.trim();
    if (/^<(?:img|a)\b/i.test(trimmed) && !trimmed.includes('>')) {
      const merged = [trimmed];
      idx += 1;
      while (idx < lines.length) {
        const piece = lines[idx].trim();
        merged.push(piece);
        idx += 1;
        if (piece.includes('>')) break;
      }
      out.push(merged.join(' '));
      continue;
    }
    out.push(raw);
    idx += 1;
  }
  return out;
}

function excerptFromParts(parts: LinkPart[], fallback: string): string {
  const pieces = parts
    .map((part) => {
      if (part.kind === 'inline') return part.tokens.map((t) => t.text).join('');
      if (part.kind === 'link') return part.label;
      return part.alt;
    })
    .join('')
    .trim();
  return pieces || fallback;
}

/**
 * markdownContent → 行模型（纯函数）：按块切分围栏代码块、表格（滤除分隔行）、
 * 空行、各级标题、任务项、引用、分隔线、列表与段落，只输出纯数据结构。
 */
export function buildMarkdownBlocks(
  markdownContent: string,
  linkIndex: MarkdownLinkIndex
): MarkdownBlock[] {
  const rawLines = (markdownContent || '').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i];
    const lineNum = i + 1;
    const trimmed = line.trim();

    if (trimmed.startsWith('```')) {
      const codeStart = lineNum;
      const fenceInfo = trimmed.slice(3).trim().split(/\s+/)[0] ?? '';
      const codeLines: string[] = [];
      i++;
      while (i < rawLines.length && !rawLines[i].trim().startsWith('```')) {
        codeLines.push(rawLines[i]);
        i++;
      }
      i++;
      blocks.push({
        kind: 'code',
        line: codeStart,
        text: codeLines.join('\n'),
        excerpt: codeLines.join(' '),
        ...(fenceInfo ? { lang: fenceInfo } : {}),
      });
      continue;
    }

    if (trimmed.startsWith('|')) {
      const tableStart = lineNum;
      const tableRawRows: string[] = [];
      while (i < rawLines.length && rawLines[i].trim().startsWith('|')) {
        tableRawRows.push(rawLines[i].trim());
        i++;
      }
      const parsedRows = tableRawRows
        .filter((r) => !/^\|[\s\-:|]+\|$/.test(r))
        .map((r) =>
          r
            .replace(/^\|/, '')
            .replace(/\|$/, '')
            .split('|')
            .map((c) => c.trim())
        );
      const headerCells = parsedRows[0] || [];
      const bodyRows = parsedRows.slice(1);
      const rowLines = tableRawRows
        .map((text, rowIdx) => ({ text, line: tableStart + rowIdx }))
        .filter((row) => !/^\|[\s\-:|]+\|$/.test(row.text))
        .slice(1);

      blocks.push({
        kind: 'table',
        line: tableStart,
        headerCells,
        rows: bodyRows.map((row, rIdx) => ({
          line: rowLines[rIdx].line,
          cells: row.map((cell) => buildLinkParts(cell, linkIndex)),
        })),
        excerpt: tableRawRows.join(' '),
      });
      continue;
    }

    if (!trimmed) {
      i++;
      continue;
    }

    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) {
        i++;
        while (i < rawLines.length && !rawLines[i].includes('-->')) {
          i++;
        }
      }
      i++;
      continue;
    }

    if (/^<hr\b[^>]*\/?>$/i.test(trimmed)) {
      blocks.push({ kind: 'hr', line: lineNum });
      i++;
      continue;
    }

    if (/^<\/?(?:details|section|header|footer|figure|figcaption)(?:\s+[^>]*)?>$/i.test(trimmed) ||
      /^<\/(?:p|div|center|summary)>\s*$/i.test(trimmed)) {
      i++;
      continue;
    }

    const htmlHeadingMatch = /^<h([1-3])(\s+[^>]*)?>([\s\S]*?)<\/h\1>\s*$/i.exec(trimmed);
    if (htmlHeadingMatch) {
      const level = htmlHeadingMatch[1];
      const align = parseHtmlAlign(htmlHeadingMatch[2] ?? '');
      const titleText = stripSafeInlineHtmlTags(htmlHeadingMatch[3]).trim();
      if (titleText) {
        if (level === '1') {
          blocks.push({ kind: 'h1', line: lineNum, title: titleText, ...(align ? { align } : {}) });
        } else if (level === '2') {
          blocks.push({
            kind: 'h2',
            line: lineNum,
            title: titleText,
            excerpt: titleText,
            ...(align ? { align } : {}),
          });
        } else {
          blocks.push({
            kind: 'h3',
            line: lineNum,
            title: titleText,
            excerpt: titleText,
            ...(align ? { align } : {}),
          });
        }
      }
      i++;
      continue;
    }

    const htmlContainerOpen = /^<(p|div|center)(\s+[^>]*)?>([\s\S]*)$/i.exec(trimmed);
    if (htmlContainerOpen) {
      const tagName = htmlContainerOpen[1].toLowerCase();
      const attrs = htmlContainerOpen[2] ?? '';
      const align: MarkdownBlockAlign | undefined =
        tagName === 'center' ? 'center' : parseHtmlAlign(attrs);
      const closeRe = new RegExp(`<\\/${tagName}>`, 'i');
      const openRe = new RegExp(`<${tagName}(?:\\s+[^>]*)?>`, 'gi');
      const collected: string[] = [];
      const firstRest = htmlContainerOpen[3];
      const closeInFirst = closeRe.exec(firstRest);
      if (closeInFirst) {
        collected.push(firstRest.slice(0, closeInFirst.index));
        i++;
      } else {
        if (firstRest.trim()) collected.push(firstRest);
        let depth = 1;
        i++;
        while (i < rawLines.length && depth > 0) {
          const cur = rawLines[i];
          const opens = (cur.match(openRe) ?? []).length;
          const closeMatch = closeRe.exec(cur);
          if (closeMatch && depth - 1 + opens <= 0) {
            const beforeClose = cur.slice(0, closeMatch.index);
            if (beforeClose.trim()) collected.push(beforeClose);
            i++;
            break;
          }
          depth += opens - (closeMatch ? 1 : 0);
          collected.push(cur);
          i++;
        }
      }
      const folded = foldMultilineHtmlTags(collected)
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      if (folded.length > 0) {
        const innerText = folded.join(' ');
        const innerHeading = /^<h([1-3])(\s+[^>]*)?>([\s\S]*?)<\/h\1>$/i.exec(innerText);
        if (innerHeading) {
          const hLevel = innerHeading[1];
          const hAlign = parseHtmlAlign(innerHeading[2] ?? '') ?? align;
          const hTitle = stripSafeInlineHtmlTags(innerHeading[3]).trim();
          if (hTitle) {
            if (hLevel === '1') {
              blocks.push({ kind: 'h1', line: lineNum, title: hTitle, ...(hAlign ? { align: hAlign } : {}) });
            } else if (hLevel === '2') {
              blocks.push({
                kind: 'h2',
                line: lineNum,
                title: hTitle,
                excerpt: hTitle,
                ...(hAlign ? { align: hAlign } : {}),
              });
            } else {
              blocks.push({
                kind: 'h3',
                line: lineNum,
                title: hTitle,
                excerpt: hTitle,
                ...(hAlign ? { align: hAlign } : {}),
              });
            }
          }
        } else {
          const parts = buildLinkParts(innerText, linkIndex);
          const hasMeaningful = parts.some(
            (part) =>
              part.kind !== 'inline' ||
              part.tokens.some((t) => t.text.trim().length > 0)
          );
          if (hasMeaningful) {
            blocks.push({
              kind: 'p',
              line: lineNum,
              parts,
              excerpt: excerptFromParts(parts, innerText),
              ...(align ? { align } : {}),
            });
          }
        }
      }
      continue;
    }

    if (/^<img\b/i.test(trimmed) && !trimmed.includes('>')) {
      const imgStart = lineNum;
      const merged = [trimmed];
      i++;
      while (i < rawLines.length) {
        const piece = rawLines[i].trim();
        merged.push(piece);
        i++;
        if (piece.includes('>')) break;
      }
      const joined = merged.join(' ');
      const parts = buildLinkParts(joined, linkIndex);
      blocks.push({
        kind: 'p',
        line: imgStart,
        parts,
        excerpt: excerptFromParts(parts, joined),
      });
      continue;
    }

    if (trimmed.startsWith('# ')) {
      blocks.push({ kind: 'h1', line: lineNum, title: trimmed.slice(2) });
      i++;
      continue;
    }

    if (trimmed.startsWith('## ')) {
      const titleText = trimmed.slice(3);
      blocks.push({ kind: 'h2', line: lineNum, title: titleText, excerpt: titleText });
      i++;
      continue;
    }

    if (trimmed.startsWith('### ')) {
      const titleText = trimmed.slice(4);
      blocks.push({ kind: 'h3', line: lineNum, title: titleText, excerpt: titleText });
      i++;
      continue;
    }

    if (trimmed.startsWith('- [x] ') || trimmed.startsWith('- [ ] ')) {
      const textContent = trimmed.slice(6);
      blocks.push({
        kind: 'task',
        line: lineNum,
        checked: trimmed.startsWith('- [x] '),
        text: textContent,
        parts: buildLinkParts(textContent, linkIndex),
        excerpt: textContent,
      });
      i++;
      continue;
    }

    if (trimmed === '>' || trimmed.startsWith('> ')) {
      const quoteStart = lineNum;
      const quoteLines: string[] = [];
      while (i < rawLines.length) {
        const quoteLine = rawLines[i].trim();
        if (quoteLine === '>') {
          quoteLines.push('');
          i += 1;
          continue;
        }
        if (quoteLine.startsWith('>')) {
          quoteLines.push(quoteLine.slice(1).trimStart());
          i += 1;
          continue;
        }
        break;
      }
      const quoteText = quoteLines.join('\n').trim();
      blocks.push({
        kind: 'quote',
        line: quoteStart,
        parts: buildLinkParts(quoteText, linkIndex),
        excerpt: quoteText.replace(/\n/g, ' '),
      });
      continue;
    }

    if (trimmed === '---') {
      blocks.push({ kind: 'hr', line: lineNum });
      i++;
      continue;
    }

    if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
      const itemText = trimmed.slice(2);
      blocks.push({
        kind: 'ul',
        line: lineNum,
        parts: buildLinkParts(itemText, linkIndex),
        excerpt: itemText,
      });
      i++;
      continue;
    }

    const orderedMatch = /^(\d+)\. (.+)$/.exec(trimmed);
    if (orderedMatch) {
      blocks.push({
        kind: 'ol',
        line: lineNum,
        marker: orderedMatch[1],
        parts: buildLinkParts(orderedMatch[2], linkIndex),
        excerpt: orderedMatch[2],
      });
      i++;
      continue;
    }

    blocks.push({
      kind: 'p',
      line: lineNum,
      parts: buildLinkParts(line, linkIndex),
      excerpt: trimmed,
    });
    i++;
  }

  for (let index = 0; index < blocks.length - 1; index += 1) {
    const block = blocks[index];
    const next = blocks[index + 1];
    if (
      block.kind === 'quote' &&
      next.kind === 'quote' &&
      /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.test(block.excerpt.trim())
    ) {
      blocks[index] = {
        ...block,
        parts: [...block.parts, ...next.parts],
        excerpt: `${block.excerpt} ${next.excerpt}`.trim(),
      };
      blocks.splice(index + 1, 1);
      index -= 1;
    }
  }

  return blocks;
}


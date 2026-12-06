
import React, { useMemo, useState } from 'react';
import { Check, Copy, ImageOff } from 'lucide-react';
import { formatOfficeAnchorLabel } from '../../utils/officeAnchor';
import { formatPdfAnchorLabel } from '../../utils/pdfAnchor';
import {
  buildLinkParts,
  tokenizeInline,
  type InlineToken,
  type LinkPart,
  type MarkdownBlock,
  type MarkdownLinkIndex,
} from './readerMarkdownModel';
import {
  fillPromptOf,
  type DecisionFormItem,
} from './readerDecisionModel';
import type { ReaderAnnotation } from '../../utils/readerAnnotations';
import type { FileRecord } from '../../types/guanlan';
import { tokenizeCodeLines } from '../../utils/codeSyntax';
import { revisionRawUrl } from '../../services/workspaceClient';
import { copyTextWithDesktopFallback } from '../../services/desktopBridge';
import { ImageLightbox } from '../ImageLightbox';

function resolveMarkdownImage(
  src: string,
  activeFile: FileRecord,
  files: FileRecord[]
): { url: string; missing: boolean } {
  if (/^(https?:|data:|blob:)/i.test(src)) return { url: src, missing: false };
  const decoded = (() => {
    try {
      return decodeURIComponent(src);
    } catch {
      return src;
    }
  })();
  const base = activeFile.relative_path.replace(/\\/g, '/').split('/').slice(0, -1);
  const segments = [...base];
  for (const raw of decoded.split('#')[0].split('?')[0].split('/')) {
    if (!raw || raw === '.') continue;
    if (raw === '..') {
      if (segments.length === 0) return { url: '', missing: true };
      segments.pop();
      continue;
    }
    segments.push(raw);
  }
  const target = segments.join('/');
  const file = files.find((item) => item.relative_path.replace(/\\/g, '/') === target);
  if (!file) return { url: '', missing: true };
  const rev =
    file.revisions.find((r) => r.revision_id === file.current_revision_id) ??
    file.revisions[file.revisions.length - 1];
  if (!rev?.snapshotAvailable) return { url: '', missing: true };
  return { url: revisionRawUrl(rev.revision_id), missing: false };
}

function MarkdownImage({
  alt,
  src,
  activeFile,
  files,
  resolveLocalImage,
  block = false,
  width,
  height,
}: {
  alt: string;
  src: string;
  activeFile?: FileRecord;
  files?: FileRecord[];
  resolveLocalImage?: (src: string) => { url: string | null; missing?: boolean } | null;
  block?: boolean;
  width?: number;
  height?: number;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const resolved = useMemo(() => {
    if (activeFile && files) return resolveMarkdownImage(src, activeFile, files);
    if (resolveLocalImage) {
      const local = resolveLocalImage(src);
      if (local && local.url) return { url: local.url, missing: false };
      if (local && local.missing) return { url: '', missing: true };
    }
    return null;
  }, [src, activeFile, files, resolveLocalImage]);
  if (!resolved) {
    return <span title={src} className="text-[color:var(--ink-soft)]">[图片：{alt || src}]</span>;
  }
  if (resolved.missing || failed) {
    return (
      <span
        data-markdown-image-missing={src}
        className="my-2 inline-flex max-w-full items-center gap-1.5 rounded-lg border border-dashed border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)] px-3 py-2 text-[11.5px] leading-4 text-[color:var(--ink-soft)]"
      >
        <ImageOff className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate">图片未找到：{src}</span>
      </span>
    );
  }
  const isCompactSized =
    (width !== undefined && width <= 160) || (height !== undefined && height <= 160);
  const sizeStyle: React.CSSProperties | undefined =
    width !== undefined || height !== undefined
      ? {
          ...(width !== undefined ? { width: `${width}px` } : {}),
          ...(height !== undefined ? { height: `${height}px` } : {}),
        }
      : undefined;
  return (
    <span className={block ? 'my-4 flex flex-col items-center' : 'inline-flex align-middle'}>
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-label={`查看图片 ${alt || src}`}
        title="点击放大查看"
        className={
          block
            ? 'block max-w-full cursor-zoom-in rounded-lg focus-visible:outline-2'
            : 'inline-flex cursor-zoom-in items-baseline rounded align-baseline focus-visible:outline-2'
        }
      >
        <img
          src={resolved.url}
          alt={alt}
          width={width}
          height={height}
          style={sizeStyle}
          loading="lazy"
          onError={() => setFailed(true)}
          className={
            block
              ? isCompactSized
                ? 'max-w-full rounded-xl object-contain'
                : 'max-h-[520px] w-auto max-w-full rounded-lg object-contain shadow-[0_10px_30px_-20px_rgba(30,28,58,0.35)] ring-1 ring-[color:var(--glass-hairline)]'
              : 'inline-block max-h-[1.6em] max-w-[12em] rounded align-baseline'
          }
        />
      </button>
      {block && alt && !isCompactSized && (
        <span className="mt-1.5 text-center text-[11.5px] leading-4 text-[color:var(--ink-faint)]">
          {alt}
        </span>
      )}
      {open && (
        <ImageLightbox src={resolved.url} alt={alt || src} onClose={() => setOpen(false)} />
      )}
    </span>
  );
}

const CODE_TOKEN_CLASS: Record<string, string> = {
  keyword: 'text-[color:var(--accent-iris-deep)] font-medium',
  string: 'text-[color:var(--stage-ink-deliver-text)]',
  comment: 'text-[color:var(--ink-faint)] italic',
  number: 'text-[color:var(--stage-ink-decision-text)] tabular-nums',
  type: 'text-[color:var(--accent-wave)]',
  attr: 'text-[color:var(--accent-iris-ink)]',
};

function CodeBlockView({
  text,
  lang,
  paperLightMode,
}: {
  text: string;
  lang?: string;
  paperLightMode: boolean;
}): React.ReactElement {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const tokenized = useMemo(() => (lang ? tokenizeCodeLines(text, lang) : null), [text, lang]);
  const lineCount = text.split('\n').length;
  const isLong = lineCount > 45;
  const isCollapsed = isLong && !expanded;
  return (
    <div className="group/code relative" data-code-block-lang={lang}>
      <button
        type="button"
        onClick={() => {
          void copyTextWithDesktopFallback(text).then((ok) => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1500);
          });
        }}
        title="复制这段代码"
        className={`absolute right-2 top-2 z-10 inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 font-mono text-[10.5px] leading-none backdrop-blur transition-all ${
          copied
            ? 'border-[color:var(--sem-memory)] bg-[color:color-mix(in_srgb,var(--sem-memory)_18%,transparent)] text-[color:var(--sem-memory-ink)] opacity-100'
            : paperLightMode
              ? 'border-[#DDD9CF]/70 bg-white/75 text-[#8A857C] opacity-60 hover:opacity-100'
              : 'border-white/10 bg-black/25 text-[#A5A9BC] opacity-60 hover:opacity-100'
        }`}
      >
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        <span>{copied ? '已复制' : lang || '复制'}</span>
      </button>
      <div className="relative">
      <pre
        className={`p-4 rounded-lg font-mono text-[13px] leading-[1.6] overflow-x-auto border ${
          paperLightMode
            ? 'bg-[#F0EEE6] text-[#1F1E1D] border-[#DDD9CF]'
            : 'bg-[#262524] text-[#C9C5BD] border-[#383633]'
        } ${isCollapsed ? 'max-h-[28lh] overflow-y-hidden' : ''}`}
      >
        <code>
          {tokenized
            ? tokenized.map((line, li) => (
                <React.Fragment key={li}>
                  {line.tokens.map((tok, ti) => (
                    <span
                      key={ti}
                      data-code-token={tok.kind}
                      className={CODE_TOKEN_CLASS[tok.kind] ?? ''}
                    >
                      {tok.text}
                    </span>
                  ))}
                  {li < tokenized.length - 1 ? '\n' : null}
                </React.Fragment>
              ))
            : text}
        </code>
      </pre>
      {isCollapsed && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 rounded-b-lg bg-gradient-to-t from-[#F0EEE6] to-transparent dark:from-[#262524]" />
      )}
      {isCollapsed && (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className={`flex w-full cursor-pointer items-center justify-center gap-1 border-x border-b rounded-b-lg py-1.5 text-[11px] transition-colors ${
            paperLightMode
              ? 'border-[#DDD9CF] bg-[#F0EEE6] text-[#8A857C] hover:bg-[#E8E4DB]'
              : 'border-[#383633] bg-[#262524] text-[#A5A9BC] hover:bg-[#2E2B28]'
          }`}
        >
          <span aria-hidden="true">▾</span>
          <span>展开全部 {lineCount} 行代码</span>
        </button>
      )}
      {!isCollapsed && isLong && (
        <button
          type="button"
          onClick={() => setExpanded(false)}
          className={`flex w-full cursor-pointer items-center justify-center gap-1 border-x border-b rounded-b-lg py-1 text-[11px] transition-colors ${
            paperLightMode
              ? 'border-[#DDD9CF] bg-[#F0EEE6] text-[#8A857C] hover:bg-[#E8E4DB]'
              : 'border-[#383633] bg-[#262524] text-[#A5A9BC] hover:bg-[#2E2B28]'
          }`}
        >
          <span aria-hidden="true">▴</span>
          <span>收起代码</span>
        </button>
      )}
      </div>
    </div>
  );
}

interface ReaderRenderInputs {
  paperLightMode: boolean;
  sourceLine?: number;
  flashSourceLine?: number;
  annotationsByLine: Map<number, ReaderAnnotation[]>;
  onAnnotateBlock: (line: number, excerpt: string) => void;
  onOpenAnnotations: () => void;
  showLineNumbers: boolean;
  activeSectionId: string;
  activeFile: FileRecord;
  workspaceFiles: FileRecord[];
  currentRev: FileRecord['revisions'][number];
  receiptState: { key: string; checks: Record<string, boolean>; fills: Record<string, string> } | null;
  receiptStorageKey: string;
  decisionFormItems: Map<number, DecisionFormItem>;
  markdownLinkIndex: MarkdownLinkIndex;
  markdownScrollRef: React.MutableRefObject<HTMLDivElement | null>;
  onNavigateLinkedFile: (
    targetFileId: string,
    returnOrigin: { fileId: string; revisionId: string; sectionId?: string; title: string },
    officeAnchor?: import('../../types/guanlan').OfficeEvidenceAnchor,
    pdfAnchor?: import('../../types/guanlan').PdfEvidenceAnchor
  ) => void;
  onMarkReadHere: (fileId: string, revisionId: string, sectionId?: string) => void;
  readingState?: import('../../types/guanlan').ReadingState;
  handleAddSectionToContext: (
    startLine: number,
    endLine: number,
    excerptText: string,
    noteText?: string
  ) => void;
  toggleDecisionCheck: (line: number) => void;
  setDecisionFillValue: (slotKey: string, value: string) => void;
}

export interface QuickFileRenderOptions {
  typography?: 'modern' | 'serif';
  resolveLocalImage?: (src: string) => { url: string | null; missing?: boolean } | null;
  onCopySection?: (headingLine: number, title: string) => void;
  copiedSection?: { line: number; chars: number } | null;
  changedBlockLines?: ReadonlySet<number>;
  onDoubleClickLine?: (line: number) => void;
}

export function useReaderRender(
  inputs:
    | ReaderRenderInputs
    | (Pick<ReaderRenderInputs, 'paperLightMode' | 'markdownLinkIndex'> & {
        quickFile?: QuickFileRenderOptions;
      })
) {
  const { paperLightMode, markdownLinkIndex } = inputs;
  const workspace = 'activeFile' in inputs ? inputs : undefined;
  const quickFile = 'quickFile' in inputs ? inputs.quickFile : undefined;
  const {
    sourceLine, flashSourceLine, showLineNumbers, activeSectionId, activeFile, workspaceFiles,
    receiptState, receiptStorageKey, decisionFormItems, readingState,
  } = workspace ?? {};



  const renderInlineTokens = (tokens: import('./readerMarkdownModel').InlineToken[], keyPrefix: string): React.ReactNode => {
    if (tokens.length === 0) return '';
    const nodes: React.ReactNode[] = [];
    for (const token of tokens) {
      if (token.kind === 'plain') {
        nodes.push(token.text);
      } else if (token.kind === 'bold') {
        nodes.push(
          <strong key={`${keyPrefix}-b-${token.at}`} className="font-semibold">
            {token.text}
          </strong>
        );
      } else if (token.kind === 'italic') {
        nodes.push(
          <em key={`${keyPrefix}-i-${token.at}`} className="italic">
            {token.text}
          </em>
        );
      } else {
        nodes.push(
          <code
            key={`${keyPrefix}-c-${token.at}`}
            className={`mx-0.5 rounded-[4px] border px-1.5 py-0.5 font-mono text-[0.88em] ${
              paperLightMode
                ? 'border-[color:color-mix(in_srgb,#8B7355_18%,transparent)] bg-[color:color-mix(in_srgb,#8B7355_10%,transparent)] text-[#7C5E42]'
                : 'border-[color:color-mix(in_srgb,#D8C7B0_18%,transparent)] bg-[color:color-mix(in_srgb,#D8C7B0_10%,transparent)] text-[#D8B98F]'
            }`}
          >
            {token.text}
          </code>
        );
      }
    }
    return nodes;
  };

  const renderLinkParts = (parts: LinkPart[], sectionHint?: string): React.ReactNode[] => {
    const nodes: React.ReactNode[] = [];
    for (const part of parts) {
      if (part.kind === 'inline') {
        nodes.push(renderInlineTokens(part.tokens, part.key));
      } else if (part.kind === 'image') {
        nodes.push(
          <MarkdownImage
            key={part.key}
            alt={part.alt}
            src={part.src}
            width={part.width}
            height={part.height}
            activeFile={activeFile}
            files={workspaceFiles}
            resolveLocalImage={quickFile?.resolveLocalImage}
          />
        );
      } else if (part.target && workspace) {
        const targetFile = part.target;
        const anchorTag = part.officeAnchor
          ? formatOfficeAnchorLabel(part.officeAnchor)
          : part.pdfAnchor
            ? formatPdfAnchorLabel(part.pdfAnchor)
            : '';
        nodes.push(
          <button
            key={part.key}
            type="button"
            onClick={() =>
              workspace.onNavigateLinkedFile(
                targetFile.file_id,
                {
                  fileId: workspace.activeFile.file_id,
                  revisionId: workspace.currentRev.revision_id,
                  sectionId: sectionHint || activeSectionId || '正文段落',
                  title: workspace.activeFile.title,
                },
                part.officeAnchor,
                part.pdfAnchor
              )
            }
            className={`inline-flex items-center gap-1 font-medium underline underline-offset-4 mx-0.5 transition-colors ${
              paperLightMode
                ? 'text-[#9A6A45] hover:text-[#7C5436] decoration-[#D8B79B]'
                : 'text-[#D99B52] hover:text-[#E5B071] decoration-[#8A6A4F]'
            }`}
          >
            <span>{part.label}</span>
            <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-mono text-[#8A857C]">
              [{targetFile.format.toUpperCase()}
              {anchorTag ? ` · ${anchorTag}` : ''}]
            </span>
          </button>
        );
      } else {
        const cleanLabel = part.label.replace(/`+/g, '').trim();
        const showHref = Boolean(part.href && cleanLabel !== part.href);
        nodes.push(
          <span
            key={part.key}
            className={`inline-flex items-baseline gap-1 whitespace-nowrap rounded px-1 py-0.5 font-mono text-[0.86em] underline decoration-dotted underline-offset-2 ${
              paperLightMode
                ? 'bg-[#F5EFE6] text-[#9A5B33] decoration-[#C99B72]'
                : 'bg-[#282420] text-[#E3A963] decoration-[#8A6A4F]'
            }`}
            title={`未解析链接: ${part.href}`}
          >
            <span>{cleanLabel || part.label}</span>
            {showHref && <span className="opacity-70 text-[0.9em]">({part.href})</span>}
          </span>
        );
      }
    }
    return nodes;
  };

  const wrapLine = (
    lineNum: number,
    node: React.ReactNode,
    excerptForCopy?: string
  ) => {
    if (!workspace) {
      if (!quickFile) return <React.Fragment key={lineNum}>{node}</React.Fragment>;
      const isChanged = Boolean(quickFile.changedBlockLines?.has(lineNum));
      return (
        <div
          key={lineNum}
          data-event-source-line={lineNum}
          data-qf-changed-block={isChanged ? 'true' : undefined}
          onDoubleClick={
            quickFile.onDoubleClickLine ? () => quickFile.onDoubleClickLine?.(lineNum) : undefined
          }
          className={
            isChanged
              ? 'border-l-[3px] border-l-[color:var(--sem-iteration)] pl-3 -ml-3 rounded-r transition-colors'
              : undefined
          }
        >
          {node}
        </div>
      );
    }
    const lineAnnotations = workspace.annotationsByLine.get(lineNum);
    const isAnchorLine = lineNum === sourceLine;
    return (
      <div
        key={lineNum}
        data-event-source-line={lineNum}
        data-anchor-highlight={isAnchorLine ? 'true' : undefined}
        data-flash-anchor={lineNum === flashSourceLine ? String(lineNum) : undefined}
        className={`group relative flex items-baseline gap-3 rounded px-1.5 -mx-1.5 border-l-[3px] transition-colors ${
          isAnchorLine
            ? 'border-l-[color:var(--accent-iris-deep)] bg-[color:color-mix(in_srgb,var(--accent-iris)_11%,transparent)]'
            : 'border-l-transparent'
        } ${
          lineNum === flashSourceLine ? 'glx-anchor-flash' : ''
        } ${
          paperLightMode ? 'hover:bg-[#1F1E1D]/[0.04]' : 'hover:bg-white/[0.04]'
        }`}
      >
        {showLineNumbers && (
          <span
            className={`w-9 shrink-0 text-right font-mono text-xs select-none tabular-nums ${
              paperLightMode ? 'text-[#8A857C]' : 'text-[#6E6D68]'
            }`}
          >
            L{lineNum}
          </span>
        )}
        <div className="flex-1 min-w-0">{node}</div>
        {lineAnnotations && (
          <button
            type="button"
            onClick={workspace.onOpenAnnotations}
            data-block-annotation-badge={lineAnnotations.length}
            title={`本行有 ${lineAnnotations.length} 条本地批注，点击打开批注清单`}
            className="shrink-0 self-center flex items-center gap-0.5 text-[length:var(--text-micro)] font-sans px-1.5 py-0.5 rounded-[var(--r-ctl)] text-[#7A5130] dark:text-[#E5A96A] bg-[#FBF3E4] dark:bg-[#3A322A] opacity-90 hover:opacity-100 transition-opacity"
          >
            批注 {lineAnnotations.length}
          </button>
        )}
        {excerptForCopy && excerptForCopy.length > 8 && (
          <>
            <button
              type="button"
              onClick={() => workspace.onAnnotateBlock(lineNum, excerptForCopy)}
              className={`opacity-0 group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity text-[length:var(--text-micro)] font-sans px-2 py-0.5 rounded-[var(--r-ctl)] shrink-0 ${
                paperLightMode
                  ? 'bg-[#EFE4D5] text-[#6B4728] hover:bg-[#E8DCC8]'
                  : 'bg-[#3A322A] text-[#E5B372]'
              }`}
              title="为该段落添加本地批注（按版本哈希绑定，不改原文）"
            >
              批注
            </button>
            <button
              type="button"
              onClick={() =>
                workspace.handleAddSectionToContext(
                  lineNum,
                  lineNum + 2,
                  excerptForCopy,
                  `行段引用 L${lineNum}`
                )
              }
              className={`opacity-0 group-hover:opacity-100 focus-visible:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100 transition-opacity text-[length:var(--text-micro)] font-sans px-2 py-0.5 rounded-[var(--r-ctl)] shrink-0 ${
                paperLightMode
                  ? 'bg-[#EFE4D5] text-[#6B4728] hover:bg-[#E8DCC8]'
                  : 'bg-[#3A322A] text-[#E5B372]'
              }`}
              title="将该段落加入复制给智能体的上下文清单"
            >
              +引用此段
            </button>
          </>
        )}
      </div>
    );
  };

  const renderDecisionItemRow = (item: DecisionFormItem): React.ReactNode => {
    if (!workspace) return null;
    const segments = item.text.split(/(_{3,})/);
    const nodes: React.ReactNode[] = [];
    segments.forEach((seg, idx) => {
      if (idx % 2 === 1) {
        const slotKey = `${item.line}:${Math.floor(idx / 2)}`;
        nodes.push(
          <input
            key={`fill-${slotKey}`}
            type="text"
            value={receiptState && receiptState.key === receiptStorageKey ? receiptState.fills[slotKey] ?? '' : ''}
            onChange={(e) => workspace.setDecisionFillValue(slotKey, e.target.value)}
            aria-label={`填空：${fillPromptOf(item.text)}`}
            data-decision-fill={slotKey}
            placeholder="填写…"
            className="mx-1 inline-block w-40 rounded-sm border-b bg-transparent px-1 py-0 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] transition-colors border-[color:var(--glass-hairline-strong)] focus:border-[color:var(--stage-ink-decision)] focus:outline-none"
          />
        );
      } else if (seg) {
        nodes.push(
          <React.Fragment key={`seg-${idx}`}>
            {renderLinkParts(buildLinkParts(seg, markdownLinkIndex), activeSectionId)}
          </React.Fragment>
        );
      }
    });
    if (item.checkbox) {
      const checked =
        receiptState && receiptState.key === receiptStorageKey
          ? Boolean(receiptState.checks[item.line])
          : Boolean(item.checkbox.initialChecked);
      return (
        <label className="flex items-start gap-2.5 py-0.5 cursor-pointer">
          <input
            type={item.radio ? 'radio' : 'checkbox'}
            name={item.radio ? `decision-radio-${item.radio.zoneId}` : undefined}
            checked={checked}
            onChange={() => workspace.toggleDecisionCheck(item.line)}
            data-decision-check={item.line}
            aria-label={`决策项：${item.text}`}
            className={`mt-[0.3em] shrink-0 accent-[color:var(--stage-ink-decision)] ${
              item.radio ? 'rounded-full' : 'rounded'
            }`}
          />
          <span className="min-w-0">{nodes}</span>
        </label>
      );
    }
    return <div className="py-0.5">{nodes}</div>;
  };

  const renderSectionCopyButton = (lineNum: number, title: string) => {
    if (!quickFile?.onCopySection) return null;
    const isCopied = quickFile.copiedSection?.line === lineNum;
    return (
      <button
        type="button"
        data-qf-copy-section={lineNum}
        onClick={(e) => {
          e.stopPropagation();
          quickFile.onCopySection?.(lineNum, title);
        }}
        title={`复制「${title}」小节纯文本`}
        className={`shrink-0 inline-flex cursor-pointer items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] leading-none transition-opacity ${
          isCopied
            ? 'opacity-100 border-[color:var(--sem-memory)] bg-[color:color-mix(in_srgb,var(--sem-memory)_14%,transparent)] text-[color:var(--sem-memory-ink)]'
            : 'opacity-0 group-hover/heading:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/90 text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
        }`}
      >
        {isCopied ? <Check className="size-3" /> : <Copy className="size-3" />}
        <span>{isCopied ? `已复制 · ${quickFile.copiedSection?.chars ?? 0} 字` : '复制本节'}</span>
      </button>
    );
  };

  const renderMarkdownBlock = (block: MarkdownBlock): React.ReactNode => {
    const modernFont = quickFile?.typography === 'modern';
    switch (block.kind) {
      case 'code':
        return wrapLine(
          block.line,
          <CodeBlockView
            text={block.text}
            lang={block.lang}
            paperLightMode={paperLightMode}
          />,
          block.excerpt
        );

      case 'table':
        return wrapLine(
          block.line,
          <div className="relative my-3" data-markdown-table="">
            <div
              className={`overflow-x-auto rounded-lg border ${
                paperLightMode ? 'border-[#DDD9CF]' : 'border-[#383633]'
              }`}
            >
            <table className="w-full text-left border-collapse text-[length:var(--text-ui-body)] leading-[1.6] tabular-nums">
              <thead
                className={
                  paperLightMode
                    ? 'bg-[#F4F2EC] text-[#6E6A61]'
                    : 'bg-[#211F1D] text-[#A1A09A]'
                }
              >
                <tr
                  className={`font-medium text-[length:var(--text-ui)] border-b ${
                    paperLightMode
                      ? 'border-[#DDD9CF]'
                      : 'border-[#383633]'
                  }`}
                >
                  {block.headerCells.map((cell, cIdx) => (
                    <th key={cIdx} className="py-2.5 px-4 whitespace-nowrap">
                      {cell}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody
                className={`divide-y ${
                  paperLightMode ? 'divide-[#EFEDE7]' : 'divide-[#31302D]'
                }`}
              >
                {block.rows.map((row, rIdx) => (
                  <tr
                    key={rIdx}
                    data-event-source-line={row.line}
                    data-anchor-highlight={row.line === sourceLine ? 'true' : undefined}
                    className={
                      row.line === sourceLine
                        ? 'bg-[color:color-mix(in_srgb,var(--accent-iris)_12%,transparent)] ring-1 ring-inset ring-[color:var(--accent-iris-deep)]'
                        : paperLightMode
                          ? 'hover:bg-[#F5F4EE]'
                          : 'hover:bg-[#2A2825]'
                    }
                  >
                    {row.cells.map((cell, cIdx) => (
                      <td
                        key={cIdx}
                        className="py-2.5 px-4 align-top min-w-[8em]"
                      >
                        {renderLinkParts(cell, activeSectionId)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute inset-y-0 left-0 w-6 rounded-l-lg bg-gradient-to-r to-transparent ${
                paperLightMode ? 'from-[#FFFEFA]' : 'from-[#171921]'
              }`}
            />
            <span
              aria-hidden="true"
              className={`pointer-events-none absolute inset-y-0 right-0 w-6 rounded-r-lg bg-gradient-to-l to-transparent ${
                paperLightMode ? 'from-[#FFFEFA]' : 'from-[#171921]'
              }`}
            />
          </div>,
          block.excerpt
        );

      case 'h1': {
        const headingEl = (
          <h1
            className={
              modernFont
                ? 'text-[1.75em] leading-[1.32] font-semibold tracking-[-0.02em] mt-[0.2em] mb-[0.75em]'
                : 'font-serif-claude text-[length:var(--text-display)] leading-[var(--lh-display)] font-bold tracking-tight mt-[34px] mb-[13px]'
            }
          >
            {block.title}
          </h1>
        );
        return wrapLine(
          block.line,
          quickFile?.onCopySection ? (
            <div className="group/heading flex items-baseline justify-between gap-3">
              {headingEl}
              {renderSectionCopyButton(block.line, block.title)}
            </div>
          ) : (
            headingEl
          )
        );
      }

      case 'h2': {
        const isHighlighted = activeSectionId === block.title;
        const headingEl = (
          <h2
            className={
              modernFont
                ? 'text-[1.32em] leading-[1.38] font-semibold tracking-[-0.015em]'
                : 'font-serif-claude text-[length:var(--text-title)] leading-[var(--lh-title)] font-semibold'
            }
          >
            {block.title}
          </h2>
        );
        return wrapLine(
          block.line,
          <div
            className={`group/heading flex items-baseline justify-between gap-3 ${
              modernFont ? 'mt-[2.2em] mb-[0.6em]' : 'pt-8 pb-2'
            } ${
              isHighlighted
                ? paperLightMode
                  ? 'text-[#9A5B33]'
                  : 'text-[#D99B52]'
                : ''
            }`}
          >
            {headingEl}
            {quickFile?.onCopySection
              ? renderSectionCopyButton(block.line, block.title)
              : workspace && (
                  <button
                    type="button"
                    onClick={() =>
                      workspace.onMarkReadHere(
                        workspace.activeFile.file_id,
                        workspace.currentRev.revision_id,
                        block.title
                      )
                    }
                    className={`text-xs font-normal ${
                      paperLightMode
                        ? 'text-[#5E5A52] hover:text-[#3A342C]'
                        : 'text-[#A8A6A0] hover:text-[#E5B372]'
                    }`}
                  >
                    {readingState?.last_section_id === block.title
                      ? '已读到这里'
                      : '标记已读到这里'}
                  </button>
                )}
          </div>,
          block.excerpt
        );
      }

      case 'h3': {
        const headingEl = (
          <h3
            className={
              modernFont
                ? 'text-[1.1em] leading-[1.45] font-semibold mt-[1.6em] mb-[0.45em]'
                : 'font-serif-claude text-[18px] font-semibold mt-5 mb-2'
            }
          >
            {block.title}
          </h3>
        );
        return wrapLine(
          block.line,
          quickFile?.onCopySection ? (
            <div className="group/heading flex items-baseline justify-between gap-3">
              {headingEl}
              {renderSectionCopyButton(block.line, block.title)}
            </div>
          ) : (
            headingEl
          ),
          block.excerpt
        );
      }

      case 'task': {
        const decisionItem = decisionFormItems?.get(block.line);
        if (decisionItem) {
          return wrapLine(block.line, renderDecisionItemRow(decisionItem), block.excerpt);
        }
        return wrapLine(
          block.line,
          <div className="flex items-center gap-2.5 py-0.5">
            <input
              type="checkbox"
              checked={block.checked}
              readOnly
              disabled
              aria-label={`只读任务项：${block.text}`}
              title={`只读任务项：${block.text}（只读 · 不回写源文件）`}
              className={`rounded border-slate-400 ${
                paperLightMode ? 'accent-[#9A6A45]' : 'accent-[#D99B52]'
              }`}
            />
            <span>{renderLinkParts(block.parts)}</span>
          </div>,
          block.excerpt
        );
      }

      case 'quote': {
        const firstPart = block.parts[0];
        const marker =
          firstPart?.kind === 'inline'
            ? /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i.exec(firstPart.text)
            : null;
        const calloutKind = marker?.[1]?.toUpperCase() ?? null;
        const parts =
          marker && firstPart?.kind === 'inline'
            ? [
                {
                  ...firstPart,
                  text: firstPart.text.slice(marker[0].length),
                  tokens: tokenizeInline(firstPart.text.slice(marker[0].length)),
                },
                ...block.parts.slice(1),
              ]
            : block.parts;
        const tone =
          calloutKind === 'WARNING' || calloutKind === 'CAUTION'
            ? { border: 'border-[color:var(--stage-ink-decision)]', bg: 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_7%,transparent)]' }
            : calloutKind
              ? { border: 'border-[color:var(--accent-iris-deep)]', bg: 'bg-[color:color-mix(in_srgb,var(--accent-iris)_6%,transparent)]' }
              : { border: 'border-[#D97757]', bg: paperLightMode ? 'bg-[#F5F0E8]' : 'bg-[#262320]' };
        return wrapLine(
          block.line,
          <blockquote
            data-markdown-callout={calloutKind ?? undefined}
            className={`border-l-[3px] pl-4 pr-2 py-1 my-[0.9em] rounded-r-md ${tone.border} ${tone.bg} ${
              paperLightMode ? 'text-[#4A463F]' : 'text-[#B8B3A8]'
            }`}
          >
            {calloutKind && (
              <span className="mb-1 block text-[10.5px] font-semibold uppercase tracking-[0.12em] text-[color:var(--ink-soft)]">
                {calloutKind === 'TIP'
                  ? '提示'
                  : calloutKind === 'NOTE'
                    ? '说明'
                    : calloutKind === 'IMPORTANT'
                      ? '重要'
                      : '注意'}
              </span>
            )}
            {renderLinkParts(parts, activeSectionId)}
          </blockquote>,
          block.excerpt
        );
      }

      case 'hr':
        return wrapLine(
          block.line,
          <hr
            className={`border-t ${
              quickFile
                ? 'w-24 mx-auto my-8'
                : 'my-[0.9em]'
            } ${
              paperLightMode ? 'border-[#DDD9CF]' : 'border-[#383633]'
            }`}
          />
        );

      case 'ul': {
        const decisionItemUl = decisionFormItems?.get(block.line);
        if (decisionItemUl) {
          return wrapLine(block.line, renderDecisionItemRow(decisionItemUl), block.excerpt);
        }
        return wrapLine(
          block.line,
          <div className="flex items-baseline gap-2.5 my-[0.9em]">
            <span
              aria-hidden="true"
              className={`select-none shrink-0 ${
                paperLightMode ? 'text-[#9A6A45]' : 'text-[#D99B52]'
              }`}
            >
              •
            </span>
            <span>
              {renderLinkParts(block.parts, activeSectionId)}
            </span>
          </div>,
          block.excerpt
        );
      }

      case 'ol':
        return wrapLine(
          block.line,
          <div className="flex items-baseline gap-2.5 my-[0.9em]">
            <span
              aria-hidden="true"
              className={`select-none shrink-0 font-mono text-[0.88em] ${
                paperLightMode ? 'text-[#9A6A45]' : 'text-[#D99B52]'
              }`}
            >
              {block.marker}.
            </span>
            <span>
              {renderLinkParts(block.parts, activeSectionId)}
            </span>
          </div>,
          block.excerpt
        );

      case 'p': {
        const decisionItemP = decisionFormItems?.get(block.line);
        if (decisionItemP) {
          return wrapLine(block.line, renderDecisionItemRow(decisionItemP), block.excerpt);
        }
        const meaningfulParts = block.parts.filter(
          (part) => !(part.kind === 'inline' && !part.text.trim())
        );
        const onlyImage =
          meaningfulParts.length === 1 && meaningfulParts[0].kind === 'image'
            ? meaningfulParts[0]
            : null;
        const alignCls =
          block.align === 'center'
            ? 'text-center'
            : block.align === 'right'
              ? 'text-right'
              : '';
        if (onlyImage) {
          return wrapLine(
            block.line,
            <figure
              className={`my-4 ${alignCls || 'text-center'}`}
              data-markdown-figure=""
              data-markdown-align={block.align}
            >
              <MarkdownImage
                block
                alt={onlyImage.alt}
                src={onlyImage.src}
                width={onlyImage.width}
                height={onlyImage.height}
                activeFile={activeFile}
                files={workspaceFiles}
                resolveLocalImage={quickFile?.resolveLocalImage}
              />
            </figure>,
            block.excerpt
          );
        }
        return wrapLine(
          block.line,
          <p className={`my-[0.9em] ${alignCls}`.trim()} data-markdown-align={block.align}>
            {renderLinkParts(block.parts, activeSectionId)}
          </p>,
          block.excerpt
        );
      }
    }
  };
  return {
    renderInlineTokens,
    renderLinkParts,
    wrapLine,
    renderDecisionItemRow,
    renderMarkdownBlock,
  };
}

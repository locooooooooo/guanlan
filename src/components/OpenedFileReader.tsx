import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  Check,
  Code,
  Copy,
  ExternalLink,
  Film,
  FolderOpen,
  FolderSearch,
  GitCompareArrows,
  Menu,
  Minus,
  PenLine,
  Pin,
  Square,
  X,
} from 'lucide-react';
import {
  copyTextWithDesktopFallback,
  subscribeOpenedFileChanged,
  subscribeOpenedFileDrop,
  type DesktopOpenedFile,
  type OpenedFileSwitchMeta,
  type OpenedSiblingFile,
} from '../services/desktopBridge';
import {
  applyAppTheme,
  getResolvedAppTheme,
  subscribeAppTheme,
} from '../stores/appThemeStore';
import {
  clampQuickFileFontSize,
  computeIncrementalChangedLines,
  countReadableChars,
  estimateReadingMinutes,
  extractMarkdownSectionPlainText,
  findTextMatches,
  guessImageMimeFromPath,
  mapChangedLinesToBlocks,
  readQuickFilePrefs,
  saveQuickFilePrefs,
  stripMarkdownToPlainText,
  type QuickFilePaperTheme,
  type QuickFilePrefs,
} from '../utils/quickFileMarkdown';
import { QuickFileDiffView } from './quickfile/QuickFileDiffView';
import { QuickFileEdgeToc, type QuickFileTocSection } from './quickfile/QuickFileEdgeToc';
import { QuickFileSiblingDrawer } from './quickfile/QuickFileSiblingDrawer';
import {
  buildMarkdownBlocks,
  type LinkPart,
  type MarkdownBlock,
  type MarkdownLinkIndex,
} from './reader/readerMarkdownModel';
import { useReaderRender } from './reader/readerRender';

/** 解码单文件阅读器加载的 UTF-8 或带 BOM 的 UTF-16 文本。 */
export function decodeOpenedText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (!text.includes('\0')) return text;
  } catch {
  }
  throw new Error('无法按文本读取此文件。支持 UTF-8 和带 BOM 的 UTF-16。');
}

function collectRelativeImagesFromParts(parts: readonly LinkPart[], out: Set<string>): void {
  for (const part of parts) {
    if (part.kind === 'image' && part.src && !/^(https?:|data:|blob:)/i.test(part.src)) {
      out.add(part.src);
    }
  }
}

function collectRelativeImageSrcs(blocks: readonly MarkdownBlock[]): string[] {
  const out = new Set<string>();
  for (const block of blocks) {
    if (block.kind === 'p' || block.kind === 'quote' || block.kind === 'ul' || block.kind === 'ol' || block.kind === 'task') {
      collectRelativeImagesFromParts(block.parts, out);
    } else if (block.kind === 'table') {
      for (const row of block.rows) {
        for (const cell of row.cells) {
          collectRelativeImagesFromParts(cell, out);
        }
      }
    }
  }
  return Array.from(out);
}

function extractSectionsFromBlocks(blocks: readonly MarkdownBlock[]): QuickFileTocSection[] {
  const sections: QuickFileTocSection[] = [];
  for (const block of blocks) {
    if (block.kind === 'h1') {
      sections.push({ title: block.title, level: 1, startLine: block.line });
    } else if (block.kind === 'h2') {
      sections.push({ title: block.title, level: 2, startLine: block.line });
    } else if (block.kind === 'h3') {
      sections.push({ title: block.title, level: 3, startLine: block.line });
    }
  }
  return sections;
}

export interface OpenedMarkdownProps {
  text: string;
  name: string;
  paperLightMode?: boolean;
  typography?: 'modern' | 'serif';
  onCopySection?: (headingLine: number, title: string) => void;
  copiedSection?: { line: number; chars: number } | null;
  changedBlockLines?: ReadonlySet<number>;
  resolveLocalImage?: (src: string) => { url: string | null; missing?: boolean } | null;
  onDoubleClickLine?: (line: number) => void;
}

/** 渲染单文件 Markdown 正文（复用主站块解析与渲染，按传入开关启用现代纸面、节复制与增量线）。 */
export function OpenedMarkdown({
  text,
  name,
  paperLightMode,
  typography = 'modern',
  onCopySection,
  copiedSection = null,
  changedBlockLines,
  resolveLocalImage,
  onDoubleClickLine,
}: OpenedMarkdownProps) {
  const globalTheme = useSyncExternalStore(
    subscribeAppTheme,
    getResolvedAppTheme,
    getResolvedAppTheme
  );
  const lightMode = paperLightMode ?? globalTheme === 'light';
  const index = useMemo<MarkdownLinkIndex>(
    () => ({
      files: [],
      sourceFilePath: name,
      exactPath: new Map(),
      firstExactIdx: new Map(),
      resolveCache: new Map(),
    }),
    [name, text]
  );
  const blocks = useMemo(() => buildMarkdownBlocks(text, index), [text, index]);
  const { renderMarkdownBlock } = useReaderRender({
    paperLightMode: lightMode,
    markdownLinkIndex: index,
    quickFile: {
      typography,
      onCopySection,
      copiedSection,
      changedBlockLines,
      resolveLocalImage,
      onDoubleClickLine,
    },
  });
  return (
    <article
      className={`${
        typography === 'modern' ? 'qf-paper-prose' : 'font-serif-claude text-[17px] leading-[1.88]'
      } break-words`}
    >
      {blocks.map(renderMarkdownBlock)}
    </article>
  );
}

type FileBody =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'handoff' }
  | { kind: 'text'; text: string }
  | { kind: 'media'; url: string };

type ViewMode = 'paper' | 'edit' | 'source' | 'diff';

type PendingConfirm =
  | { action: 'close' }
  | { action: 'switch-sibling'; siblingName: string }
  | { action: 'open-drop'; absPath: string };

/** 桌面轻量卷宗窗：一体化无框顶栏、现代纸面排版、节净拷、原位轻改、外部热刷新与同目录连读。 */
export function OpenedFileReader({ file }: { file: DesktopOpenedFile }) {
  const [meta, setMeta] = useState<OpenedFileSwitchMeta>({
    name: file.name,
    fullPath: file.fullPath ?? file.name,
    mimeType: file.mimeType,
    matchedWorkspace: file.matchedWorkspace ?? null,
    mediaHandoff: file.mediaHandoff,
  });
  const [body, setBody] = useState<FileBody>({ kind: 'loading' });
  const [baselineText, setBaselineText] = useState<string | null>(null);
  const [externalUpdated, setExternalUpdated] = useState(false);
  const [externalUpdatedWhileEditing, setExternalUpdatedWhileEditing] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>('paper');
  const [draftText, setDraftText] = useState('');
  const [saving, setSaving] = useState(false);
  const [saveConflict, setSaveConflict] = useState<string | null>(null);
  const [saveFlash, setSaveFlash] = useState(false);

  const [prefs, setPrefs] = useState<QuickFilePrefs>(readQuickFilePrefs);
  const [pinned, setPinned] = useState(false);
  const [aaOpen, setAaOpen] = useState(false);
  const [siblingOverlay, setSiblingOverlay] = useState<'drawer' | 'palette' | null>(null);
  const [siblings, setSiblings] = useState<OpenedSiblingFile[]>([]);

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCursor, setFindCursor] = useState(0);

  const [chromeDimmed, setChromeDimmed] = useState(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);
  const [copiedSection, setCopiedSection] = useState<{ line: number; chars: number } | null>(null);
  const [selectionInfo, setSelectionInfo] = useState<{ text: string; charCount: number } | null>(
    null
  );
  const [selectionCopied, setSelectionCopied] = useState(false);
  const [activeSectionLine, setActiveSectionLine] = useState<number | null>(null);
  const [fileEpoch, setFileEpoch] = useState(0);

  const [localImages, setLocalImages] = useState<
    Record<string, { url: string | null; missing?: boolean }>
  >({});
  const objectUrlsRef = useRef<string[]>([]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const articleWrapRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const idleTimerRef = useRef<number | null>(null);
  const pendingScrollRatioRef = useRef<number | null>(null);
  const pendingEditorLineRef = useRef<number | null>(null);

  const isText = body.kind === 'text';
  const isMarkdown = meta.mimeType === 'text/markdown';
  const isRichMarkdown =
    isText &&
    isMarkdown &&
    body.text.length > 0 &&
    body.text.length <= 256 * 1024 &&
    body.text.split('\n', 4001).length <= 4000;
  const isDirty = viewMode === 'edit' && isText && draftText !== body.text;
  const paperLightMode = prefs.paperTheme !== 'dark';

  useEffect(() => {
    applyAppTheme(prefs.paperTheme === 'dark' ? 'dark' : 'light');
    saveQuickFilePrefs(prefs);
  }, [prefs]);

  const resetForFileSwitch = useCallback((nextMeta: OpenedFileSwitchMeta) => {
    objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
    objectUrlsRef.current = [];
    setLocalImages({});
    setMeta(nextMeta);
    setBody({ kind: 'loading' });
    setBaselineText(null);
    setExternalUpdated(false);
    setExternalUpdatedWhileEditing(false);
    setSaveConflict(null);
    setPendingConfirm(null);
    setViewMode('paper');
    setActiveSectionLine(null);
    setSelectionInfo(null);
    setFileEpoch((e) => e + 1);
  }, []);

  const refreshSiblings = useCallback(async () => {
    if (!file.listSiblings) return;
    try {
      const list = await file.listSiblings();
      if (Array.isArray(list)) setSiblings(list);
    } catch {
    }
  }, [file]);

  useEffect(() => {
    let active = true;
    let mediaUrl: string | undefined;
    const targetMime = meta.mimeType;
    if (meta.mediaHandoff) {
      setBody({ kind: 'handoff' });
      void refreshSiblings();
      return () => {
        active = false;
      };
    }
    void file
      .read()
      .then((bytes) => {
        if (!active || !targetMime) return;
        if (targetMime.startsWith('text/')) {
          const decoded = decodeOpenedText(bytes);
          setBody({ kind: 'text', text: decoded });
          setBaselineText((prev) => (prev === null ? decoded : prev));
          setDraftText(decoded);
        } else {
          mediaUrl = URL.createObjectURL(new Blob([bytes], { type: targetMime }));
          setBody({ kind: 'media', url: mediaUrl });
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setBody({
            kind: 'error',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      });
    void refreshSiblings();
    return () => {
      active = false;
      if (mediaUrl) URL.revokeObjectURL(mediaUrl);
    };
  }, [file, fileEpoch, meta.mimeType, refreshSiblings]);

  useEffect(() => {
    return () => {
      objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      objectUrlsRef.current = [];
    };
  }, []);

  useEffect(() => {
    return subscribeOpenedFileChanged(() => {
      if (viewMode === 'edit' && isText && draftText !== body.text) {
        setExternalUpdatedWhileEditing(true);
        return;
      }
      const scroller = scrollRef.current;
      if (scroller && scroller.scrollHeight > scroller.clientHeight) {
        pendingScrollRatioRef.current =
          scroller.scrollTop / Math.max(1, scroller.scrollHeight - scroller.clientHeight);
      }
      void file
        .read()
        .then((bytes) => {
          if (!meta.mimeType?.startsWith('text/')) return;
          const nextText = decodeOpenedText(bytes);
          setBody({ kind: 'text', text: nextText });
          if (viewMode !== 'edit') setDraftText(nextText);
          setExternalUpdated(
            baselineText !== null &&
              nextText.replace(/\r\n/g, '\n') !== baselineText.replace(/\r\n/g, '\n')
          );
          setExternalUpdatedWhileEditing(false);
          if (pendingScrollRatioRef.current !== null) {
            const ratio = pendingScrollRatioRef.current;
            pendingScrollRatioRef.current = null;
            window.requestAnimationFrame(() => {
              const el = scrollRef.current;
              if (!el) return;
              el.scrollTop = ratio * Math.max(0, el.scrollHeight - el.clientHeight);
            });
          }
        })
        .catch(() => {
        });
    });
  }, [file, viewMode, isText, draftText, body, meta.mimeType, baselineText]);

  const performSwitchSibling = useCallback(
    async (siblingName: string) => {
      if (!file.switchSibling) return;
      try {
        const nextMeta = await file.switchSibling(siblingName);
        setSiblingOverlay(null);
        resetForFileSwitch(nextMeta);
      } catch {
      }
    },
    [file, resetForFileSwitch]
  );

  const performOpenDropped = useCallback(
    async (absPath: string) => {
      if (!file.openDroppedFile) return;
      try {
        const nextMeta = await file.openDroppedFile(absPath);
        setSiblingOverlay(null);
        resetForFileSwitch(nextMeta);
      } catch {
      }
    },
    [file, resetForFileSwitch]
  );

  useEffect(() => {
    return subscribeOpenedFileDrop((payload) => {
      if (!payload.path) return;
      if (isDirty) {
        setPendingConfirm({ action: 'open-drop', absPath: payload.path });
        return;
      }
      void performOpenDropped(payload.path);
    });
  }, [isDirty, performOpenDropped]);

  const parsedBlocks = useMemo(() => {
    if (!isRichMarkdown || body.kind !== 'text') return [];
    return buildMarkdownBlocks(body.text, {
      files: [],
      sourceFilePath: meta.name,
      exactPath: new Map(),
      firstExactIdx: new Map(),
      resolveCache: new Map(),
    });
  }, [isRichMarkdown, body, meta.name]);

  const sections = useMemo(() => extractSectionsFromBlocks(parsedBlocks), [parsedBlocks]);

  const changedBlockLines = useMemo(() => {
    if (!isText || baselineText === null || parsedBlocks.length === 0) return undefined;
    if (body.text.replace(/\r\n/g, '\n') === baselineText.replace(/\r\n/g, '\n')) return undefined;
    const changedLines = computeIncrementalChangedLines(baselineText, body.text);
    const blockSet = mapChangedLinesToBlocks(parsedBlocks, changedLines);
    return blockSet.size > 0 ? blockSet : undefined;
  }, [isText, body, baselineText, parsedBlocks]);

  const changedRawLines = useMemo(() => {
    if (!isText || baselineText === null) return new Set<number>();
    return computeIncrementalChangedLines(baselineText, body.text);
  }, [isText, body, baselineText]);

  useEffect(() => {
    if (!file.readLocalImage || parsedBlocks.length === 0) return;
    const srcs = collectRelativeImageSrcs(parsedBlocks);
    let active = true;
    for (const src of srcs) {
      if (Object.prototype.hasOwnProperty.call(localImages, src)) continue;
      void file
        .readLocalImage(src)
        .then((bytes) => {
          if (!active) return;
          const url = URL.createObjectURL(
            new Blob([bytes], { type: guessImageMimeFromPath(src) })
          );
          objectUrlsRef.current.push(url);
          setLocalImages((prev) => ({ ...prev, [src]: { url } }));
        })
        .catch(() => {
          if (!active) return;
          setLocalImages((prev) => ({ ...prev, [src]: { url: null, missing: true } }));
        });
    }
    return () => {
      active = false;
    };
  }, [file, parsedBlocks, localImages]);

  const resolveLocalImage = useCallback(
    (src: string) => {
      if (/^(https?:|data:|blob:)/i.test(src)) return null;
      return localImages[src] ?? { url: null };
    },
    [localImages]
  );

  const writeClipboard = useCallback(
    async (text: string): Promise<boolean> => {
      if (file.writeClipboardText) {
        try {
          await file.writeClipboardText(text);
          return true;
        } catch {
        }
      }
      const res = await copyTextWithDesktopFallback(text);
      return res.ok;
    },
    [file]
  );

  const handleCopySection = useCallback(
    (headingLine: number) => {
      if (body.kind !== 'text') return;
      const extracted = extractMarkdownSectionPlainText(body.text, headingLine);
      const payload = extracted.plainText || body.text.split('\n')[headingLine - 1] || '';
      const chars = countReadableChars(payload);
      void writeClipboard(payload).then((ok) => {
        if (!ok) return;
        setCopiedSection({ line: headingLine, chars });
        window.setTimeout(() => {
          setCopiedSection((prev) => (prev?.line === headingLine ? null : prev));
        }, 1500);
      });
    },
    [body, writeClipboard]
  );

  const saveDraft = useCallback(
    async (nextDraft: string): Promise<boolean> => {
      if (body.kind !== 'text' || !file.save) return false;
      if (nextDraft === body.text) return true;
      setSaving(true);
      setSaveConflict(null);
      try {
        await file.save(body.text, nextDraft);
        setBody({ kind: 'text', text: nextDraft });
        setBaselineText(nextDraft);
        setExternalUpdated(false);
        setExternalUpdatedWhileEditing(false);
        setSaveFlash(true);
        window.setTimeout(() => setSaveFlash(false), 1500);
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes('CONFLICT:')) {
          setSaveConflict(msg.replace(/^CONFLICT:\s*/, ''));
        } else {
          setSaveConflict(msg);
        }
        return false;
      } finally {
        setSaving(false);
      }
    },
    [body, file]
  );

  const enterEditMode = useCallback(
    (targetLine?: number) => {
      if (body.kind !== 'text') return;
      setDraftText(body.text);
      setSaveConflict(null);
      setExternalUpdatedWhileEditing(false);
      pendingEditorLineRef.current = targetLine ?? null;
      setViewMode('edit');
      setChromeDimmed(false);
    },
    [body]
  );

  useEffect(() => {
    if (viewMode !== 'edit') return;
    window.requestAnimationFrame(() => {
      const ta = editorRef.current;
      if (!ta) return;
      ta.focus();
      const targetLine = pendingEditorLineRef.current;
      pendingEditorLineRef.current = null;
      if (targetLine && targetLine > 1) {
        const lines = ta.value.split('\n');
        let offset = 0;
        for (let i = 0; i < Math.min(targetLine - 1, lines.length); i += 1) {
          offset += lines[i].length + 1;
        }
        ta.setSelectionRange(offset, offset);
      }
    });
  }, [viewMode]);

  const handleModeSwitch = useCallback(
    async (nextMode: 'paper' | 'edit' | 'source') => {
      if (nextMode === viewMode) return;
      if (viewMode === 'edit' && nextMode === 'paper' && isDirty) {
        const ok = await saveDraft(draftText);
        if (!ok) return;
      }
      if (nextMode === 'edit') {
        enterEditMode();
      } else {
        setViewMode(nextMode);
      }
    },
    [viewMode, isDirty, saveDraft, draftText, enterEditMode]
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onSelectionChange = () => {
      if (viewMode !== 'paper') {
        setSelectionInfo(null);
        return;
      }
      const sel = window.getSelection();
      const container = articleWrapRef.current;
      if (!sel || sel.isCollapsed || !container) {
        setSelectionInfo(null);
        return;
      }
      const anchor = sel.anchorNode;
      if (!anchor || !container.contains(anchor)) {
        setSelectionInfo(null);
        return;
      }
      const text = sel.toString();
      const charCount = countReadableChars(text);
      setSelectionInfo(charCount > 0 ? { text, charCount } : null);
    };
    document.addEventListener('selectionchange', onSelectionChange);
    return () => document.removeEventListener('selectionchange', onSelectionChange);
  }, [viewMode]);

  const findMatches = useMemo(() => {
    if (!findOpen || body.kind !== 'text') return [];
    return findTextMatches(body.text, findQuery);
  }, [findOpen, body, findQuery]);

  const jumpToFindMatch = useCallback(
    (nextIndex: number) => {
      if (findMatches.length === 0) return;
      const safe = ((nextIndex % findMatches.length) + findMatches.length) % findMatches.length;
      setFindCursor(safe);
      const match = findMatches[safe];
      if (!match) return;
      const root = scrollRef.current;
      if (!root) return;
      const nodes = Array.from(root.querySelectorAll<HTMLElement>('[data-event-source-line]'));
      let target: HTMLElement | null = null;
      for (const node of nodes) {
        const ln = Number(node.getAttribute('data-event-source-line') ?? 0);
        if (ln <= match.line) target = node;
        else break;
      }
      target?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
    [findMatches]
  );

  const stepSibling = useCallback(
    (delta: 1 | -1) => {
      if (siblings.length < 2) return;
      const idx = siblings.findIndex((s) => s.isCurrent);
      if (idx === -1) return;
      const next = siblings[(idx + delta + siblings.length) % siblings.length];
      if (!next || next.isCurrent) return;
      if (isDirty) {
        setPendingConfirm({ action: 'switch-sibling', siblingName: next.name });
        return;
      }
      void performSwitchSibling(next.name);
    },
    [siblings, isDirty, performSwitchSibling]
  );

  const togglePin = useCallback(() => {
    setPinned((prev) => {
      const next = !prev;
      void file.setAlwaysOnTop?.(next);
      return next;
    });
  }, [file]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const inEditable = Boolean(
        target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      );

      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
        event.preventDefault();
        setFindOpen(true);
        setChromeDimmed(false);
        window.requestAnimationFrame(() => findInputRef.current?.focus());
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'p') {
        event.preventDefault();
        setSiblingOverlay((prev) => (prev === 'palette' ? null : 'palette'));
        setChromeDimmed(false);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
        if (viewMode === 'edit') {
          event.preventDefault();
          void saveDraft(draftText);
        }
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'o') {
        event.preventDefault();
        void file.openInExternalEditor?.();
        return;
      }
      if (event.altKey && event.key.toLowerCase() === 't') {
        event.preventDefault();
        togglePin();
        return;
      }
      if (event.altKey && event.key === 'ArrowLeft') {
        event.preventDefault();
        stepSibling(-1);
        return;
      }
      if (event.altKey && event.key === 'ArrowRight') {
        event.preventDefault();
        stepSibling(1);
        return;
      }
      if ((event.ctrlKey || event.metaKey) && (event.key === '=' || event.key === '+')) {
        event.preventDefault();
        setPrefs((p) => ({ ...p, fontSize: clampQuickFileFontSize(p.fontSize + 0.5) }));
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === '-') {
        event.preventDefault();
        setPrefs((p) => ({ ...p, fontSize: clampQuickFileFontSize(p.fontSize - 0.5) }));
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key === '0') {
        event.preventDefault();
        setPrefs((p) => ({ ...p, fontSize: 16.5 }));
        return;
      }
      if (!inEditable && !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'e') {
        if (isText && viewMode === 'paper') {
          event.preventDefault();
          enterEditMode();
        }
        return;
      }
      if (event.key === 'Escape') {
        if (document.querySelector('[data-image-lightbox="open"]')) return;
        if (pendingConfirm) {
          event.preventDefault();
          setPendingConfirm(null);
          return;
        }
        if (aaOpen) {
          event.preventDefault();
          setAaOpen(false);
          return;
        }
        if (siblingOverlay) {
          event.preventDefault();
          setSiblingOverlay(null);
          return;
        }
        if (findOpen) {
          event.preventDefault();
          setFindOpen(false);
          return;
        }
        if (viewMode === 'diff') {
          event.preventDefault();
          setViewMode('paper');
          return;
        }
        if (viewMode === 'edit') {
          event.preventDefault();
          if (isDirty) {
            setPendingConfirm({ action: 'close' });
          } else {
            setViewMode('paper');
          }
          return;
        }
        event.preventDefault();
        void file.closeWindow?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    viewMode,
    draftText,
    saveDraft,
    file,
    togglePin,
    stepSibling,
    isText,
    enterEditMode,
    pendingConfirm,
    aaOpen,
    siblingOverlay,
    findOpen,
    isDirty,
  ]);

  const scheduleChromeDim = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
    if (viewMode !== 'paper' || aaOpen || siblingOverlay || findOpen || pendingConfirm) {
      setChromeDimmed(false);
      return;
    }
    idleTimerRef.current = window.setTimeout(() => {
      setChromeDimmed(true);
    }, 1500);
  }, [viewMode, aaOpen, siblingOverlay, findOpen, pendingConfirm]);

  useEffect(() => {
    if (viewMode !== 'paper' || aaOpen || siblingOverlay || findOpen || pendingConfirm) {
      setChromeDimmed(false);
    }
    return () => {
      if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current);
    };
  }, [viewMode, aaOpen, siblingOverlay, findOpen, pendingConfirm]);

  const handleBodyScroll = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    if (scroller.scrollTop > 16 && viewMode === 'paper' && !aaOpen && !siblingOverlay && !findOpen) {
      setChromeDimmed(true);
    }
    if (sections.length >= 2) {
      const top = scroller.getBoundingClientRect().top + 96;
      const headings = Array.from(
        scroller.querySelectorAll<HTMLElement>('[data-event-source-line]')
      );
      const sectionLines = new Set(sections.map((s) => s.startLine));
      let current: number | null = sections[0]?.startLine ?? null;
      for (const el of headings) {
        const ln = Number(el.getAttribute('data-event-source-line') ?? 0);
        if (!sectionLines.has(ln)) continue;
        if (el.getBoundingClientRect().top <= top) current = ln;
        else break;
      }
      setActiveSectionLine(current);
    }
  }, [viewMode, aaOpen, siblingOverlay, findOpen, sections]);

  const totalCharCount = useMemo(
    () => (body.kind === 'text' ? countReadableChars(body.text) : 0),
    [body]
  );
  const readingMinutes = useMemo(
    () => estimateReadingMinutes(totalCharCount),
    [totalCharCount]
  );

  const shellPalette =
    prefs.paperTheme === 'dark'
      ? {
          outer: 'bg-[#101116] text-[#E5E3DC]',
          topbar: 'bg-[#101116]/90 text-[#E5E3DC]',
          paper: 'bg-[#161820] text-[#E5E3DC] border border-white/[0.06] shadow-[0_14px_40px_-18px_rgba(0,0,0,0.65)]',
        }
      : prefs.paperTheme === 'white'
        ? {
            outer: 'bg-[#F4F5F7] text-[#1F2024]',
            topbar: 'bg-[#F4F5F7]/92 text-[#1F2024]',
            paper: 'bg-[#FFFFFF] text-[#1F2024] border border-black/[0.05] shadow-[0_10px_34px_-16px_rgba(17,24,39,0.10)]',
          }
        : {
            outer: 'bg-[#F2EFE8] text-[#262522]',
            topbar: 'bg-[#F2EFE8]/92 text-[#262522]',
            paper: 'bg-[#FBF9F4] text-[#262522] border border-[#E6E0D4]/80 shadow-[0_12px_36px_-18px_rgba(38,37,34,0.14)]',
          };

  const resolveConfirmAndContinue = async (saveBeforeContinue: boolean) => {
    const pending = pendingConfirm;
    if (!pending) return;
    if (saveBeforeContinue) {
      const ok = await saveDraft(draftText);
      if (!ok) return;
    }
    setPendingConfirm(null);
    if (pending.action === 'close') {
      void file.closeWindow?.();
    } else if (pending.action === 'switch-sibling') {
      void performSwitchSibling(pending.siblingName);
    } else if (pending.action === 'open-drop') {
      void performOpenDropped(pending.absPath);
    }
  };

  return (
    <main
      data-qf-window=""
      data-qf-theme={prefs.paperTheme}
      onWheel={(event) => {
        if (event.ctrlKey || event.metaKey) {
          event.preventDefault();
          setPrefs((p) => ({
            ...p,
            fontSize: clampQuickFileFontSize(p.fontSize + (event.deltaY < 0 ? 0.5 : -0.5)),
          }));
        }
      }}
      className={`relative flex h-screen select-text flex-col overflow-hidden transition-colors duration-150 ${shellPalette.outer}`}
      style={{ '--qf-font-size': `${prefs.fontSize}px` } as React.CSSProperties}
    >
      <header
        data-qf-topbar=""
        onMouseEnter={() => {
          if (idleTimerRef.current !== null) window.clearTimeout(idleTimerRef.current);
          setChromeDimmed(false);
        }}
        onMouseDown={(event) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="group"]')) return;
          void file.startDrag?.();
        }}
        onDoubleClick={(event) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest('button, a, input, [role="group"]')) return;
          void file.toggleMaximizeWindow?.();
        }}
        className={`relative z-30 flex h-10 shrink-0 select-none items-center justify-between gap-2 px-3 backdrop-blur-md ${shellPalette.topbar}`}
      >
        <div
          className={`flex min-w-0 items-center gap-1.5 transition-opacity duration-[120ms] ${
            chromeDimmed ? 'opacity-35' : 'opacity-100'
          }`}
        >
          <button
            type="button"
            data-qf-siblings-toggle=""
            onClick={() => setSiblingOverlay((v) => (v === 'drawer' ? null : 'drawer'))}
            title="同目录文档 (Ctrl+P 快切 · Alt+←/→ 上下篇)"
            aria-label="打开同目录文档列表"
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-md text-[color:var(--ink-soft)] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] hover:text-[color:var(--ink-strong)]"
          >
            <Menu className="size-3.5" />
          </button>

          <h1
            className="min-w-0 truncate text-[12.5px] font-medium tracking-tight"
            title={meta.fullPath}
          >
            {meta.name}
          </h1>

          {isDirty && (
            <span
              title="有未保存修改 (Ctrl+S 保存)"
              className="size-1.5 shrink-0 rounded-full bg-[color:var(--stage-ink-decision)]"
            />
          )}

          {meta.matchedWorkspace && (
            <button
              type="button"
              data-qf-open-workspace=""
              onClick={() => void file.openInWorkspace?.()}
              title={`在主工作台打开「${meta.matchedWorkspace.name}」(${meta.matchedWorkspace.root})`}
              className="hidden sm:inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/75 px-2 py-0.5 text-[10.5px] text-[color:var(--ink-soft)] hover:border-[color:var(--accent-iris)] hover:text-[color:var(--accent-iris-deep)]"
            >
              <ArrowUpRight className="size-3" />
              <span>归属：{meta.matchedWorkspace.name}</span>
            </button>
          )}
        </div>

        <div
          className={`flex shrink-0 items-center gap-1 transition-opacity duration-[120ms] ${
            chromeDimmed ? 'opacity-35' : 'opacity-100'
          }`}
        >
          {externalUpdated && isText && (
            <button
              type="button"
              data-qf-external-updated=""
              onClick={() => setViewMode((v) => (v === 'diff' ? 'paper' : 'diff'))}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[color:var(--sem-iteration)]/45 bg-[color:color-mix(in_srgb,var(--sem-iteration)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[color:var(--sem-iteration-ink)] hover:brightness-95"
            >
              <span className="size-1.5 rounded-full bg-[color:var(--sem-iteration)]" />
              <GitCompareArrows className="size-3" />
              <span>{viewMode === 'diff' ? '回到正文' : '外部已更新 · 查看改动'}</span>
            </button>
          )}

          {isText && (
            <div
              role="group"
              aria-label="阅读视图切换"
              data-qf-mode-switch=""
              className="inline-flex items-center rounded-lg border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/70 p-0.5"
            >
              {isRichMarkdown && (
                <button
                  type="button"
                  aria-pressed={viewMode === 'paper'}
                  onClick={() => void handleModeSwitch('paper')}
                  className={`cursor-pointer rounded-md px-2 py-0.5 text-[11px] leading-none transition-colors ${
                    viewMode === 'paper'
                      ? 'bg-[color:var(--depth-2-bg)] font-medium text-[color:var(--ink-strong)] shadow-xs'
                      : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                  }`}
                >
                  纸面
                </button>
              )}
              <button
                type="button"
                aria-pressed={viewMode === 'edit'}
                onClick={() => void handleModeSwitch('edit')}
                title="原位轻改 (E)"
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-none transition-colors ${
                  viewMode === 'edit'
                    ? 'bg-[color:var(--depth-2-bg)] font-medium text-[color:var(--ink-strong)] shadow-xs'
                    : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                }`}
              >
                <PenLine className="size-2.5" />
                <span>轻改</span>
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'source'}
                onClick={() => void handleModeSwitch('source')}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-[11px] leading-none transition-colors ${
                  viewMode === 'source'
                    ? 'bg-[color:var(--depth-2-bg)] font-medium text-[color:var(--ink-strong)] shadow-xs'
                    : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                }`}
              >
                <Code className="size-2.5" />
                <span>源码</span>
              </button>
            </div>
          )}

          <div className="relative">
            <button
              type="button"
              data-qf-aa-toggle=""
              aria-expanded={aaOpen}
              onClick={() => setAaOpen((v) => !v)}
              title="纸面外观与字号 (Ctrl + / -)"
              className={`inline-flex h-7 cursor-pointer items-center rounded-md px-2 font-serif-claude text-[12px] font-semibold transition-colors ${
                aaOpen
                  ? 'bg-black/[0.08] dark:bg-white/[0.12] text-[color:var(--ink-strong)]'
                  : 'text-[color:var(--ink-soft)] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] hover:text-[color:var(--ink-strong)]'
              }`}
            >
              Aa
            </button>
            {aaOpen && (
              <div
                data-qf-aa-popover=""
                className="absolute right-0 top-full z-40 mt-1.5 w-60 rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)] p-3 text-[color:var(--ink-strong)] shadow-xl space-y-3"
              >
                <div className="space-y-1.5">
                  <div className="text-[10.5px] font-medium text-[color:var(--ink-faint)]">
                    纸面底色
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'warm' as QuickFilePaperTheme, label: '暖纸', swatch: '#FBF9F4' },
                        { id: 'white' as QuickFilePaperTheme, label: '纯白', swatch: '#FFFFFF' },
                        { id: 'dark' as QuickFilePaperTheme, label: '夜航', swatch: '#161820' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setPrefs((p) => ({ ...p, paperTheme: opt.id }))}
                        className={`flex cursor-pointer items-center justify-center gap-1.5 rounded-lg border px-2 py-1.5 text-[11px] font-medium ${
                          prefs.paperTheme === opt.id
                            ? 'border-[color:var(--accent-iris)] bg-[color:color-mix(in_srgb,var(--accent-iris)_12%,transparent)]'
                            : 'border-[color:var(--glass-hairline)] hover:border-[color:var(--glass-hairline-strong)]'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className="size-3 rounded-full border border-black/15"
                          style={{ backgroundColor: opt.swatch }}
                        />
                        <span>{opt.label}</span>
                      </button>
                    ))}
                  </div>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[10.5px] text-[color:var(--ink-faint)]">
                    <span>正文字号</span>
                    <span className="font-mono tabular-nums">{prefs.fontSize}px</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        setPrefs((p) => ({ ...p, fontSize: clampQuickFileFontSize(p.fontSize - 0.5) }))
                      }
                      className="flex-1 cursor-pointer rounded-lg border border-[color:var(--glass-hairline)] py-1 text-xs hover:bg-accent/60"
                    >
                      A-
                    </button>
                    <button
                      type="button"
                      onClick={() => setPrefs((p) => ({ ...p, fontSize: 16.5 }))}
                      className="cursor-pointer rounded-lg border border-[color:var(--glass-hairline)] px-2.5 py-1 text-[11px] text-[color:var(--ink-soft)] hover:bg-accent/60"
                    >
                      默认
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPrefs((p) => ({ ...p, fontSize: clampQuickFileFontSize(p.fontSize + 0.5) }))
                      }
                      className="flex-1 cursor-pointer rounded-lg border border-[color:var(--glass-hairline)] py-1 text-xs hover:bg-accent/60"
                    >
                      A+
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2 border-t border-[color:var(--glass-hairline)] pt-2">
                  <button
                    type="button"
                    onClick={() => void file.revealInExplorer?.()}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
                  >
                    <FolderOpen className="size-3" />
                    <span>所在目录</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void file.openInExternalEditor?.()}
                    title="调用系统其他应用打开 (Ctrl+Shift+O)"
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
                  >
                    <ExternalLink className="size-3" />
                    <span>外部打开</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            data-qf-pin-toggle=""
            aria-pressed={pinned}
            onClick={togglePin}
            title="窗口置顶 (Alt+T)"
            aria-label="窗口置顶"
            className={`inline-flex size-7 cursor-pointer items-center justify-center rounded-md transition-colors ${
              pinned
                ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_18%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                : 'text-[color:var(--ink-soft)] hover:bg-black/[0.06] dark:hover:bg-white/[0.08] hover:text-[color:var(--ink-strong)]'
            }`}
          >
            <Pin className="size-3.5" />
          </button>

          <div className="ml-1 flex items-center gap-0.5 border-l border-[color:var(--glass-hairline)] pl-1.5">
            <button
              type="button"
              data-qf-win-min=""
              aria-label="最小化"
              onClick={() => void file.minimizeWindow?.()}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[color:var(--ink-soft)] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
            >
              <Minus className="size-3.5" />
            </button>
            <button
              type="button"
              data-qf-win-max=""
              aria-label="最大化或还原"
              onClick={() => void file.toggleMaximizeWindow?.()}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[color:var(--ink-soft)] hover:bg-black/[0.06] dark:hover:bg-white/[0.08]"
            >
              <Square className="size-3" />
            </button>
            <button
              type="button"
              data-qf-win-close=""
              aria-label="关闭窗口 (Esc)"
              onClick={() => {
                if (isDirty) setPendingConfirm({ action: 'close' });
                else void file.closeWindow?.();
              }}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-md text-[color:var(--ink-soft)] hover:bg-[color:var(--stage-ink-exec)]/15 hover:text-[color:var(--stage-ink-exec-text)]"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>
      </header>

      {findOpen && isText && (
        <div
          data-qf-find-bar=""
          className="relative z-20 mx-auto mt-1 flex w-full max-w-[520px] items-center gap-2 rounded-xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)] px-3 py-1.5 text-xs shadow-md"
        >
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => {
              setFindQuery(e.target.value);
              setFindCursor(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                jumpToFindMatch(findCursor + (e.shiftKey ? -1 : 1));
              }
            }}
            placeholder="页内查找…"
            className="min-w-0 flex-1 bg-transparent text-xs text-[color:var(--ink-strong)] placeholder:text-[color:var(--ink-faint)] focus:outline-none"
          />
          <span className="font-mono text-[10.5px] tabular-nums text-[color:var(--ink-faint)]">
            {findMatches.length > 0 ? `${(findCursor % findMatches.length) + 1}/${findMatches.length}` : '0 项'}
          </span>
          <button
            type="button"
            aria-label="上一匹配"
            onClick={() => jumpToFindMatch(findCursor - 1)}
            className="cursor-pointer rounded p-1 text-[color:var(--ink-soft)] hover:bg-accent/60"
          >
            <ArrowUp className="size-3" />
          </button>
          <button
            type="button"
            aria-label="下一匹配"
            onClick={() => jumpToFindMatch(findCursor + 1)}
            className="cursor-pointer rounded p-1 text-[color:var(--ink-soft)] hover:bg-accent/60"
          >
            <ArrowDown className="size-3" />
          </button>
          <button
            type="button"
            aria-label="关闭查找"
            onClick={() => setFindOpen(false)}
            className="cursor-pointer rounded p-1 text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)]"
          >
            <X className="size-3" />
          </button>
        </div>
      )}

      {externalUpdatedWhileEditing && viewMode === 'edit' && (
        <div className="mx-auto mt-2 flex w-full max-w-[700px] items-center justify-between gap-2 rounded-xl border border-[color:var(--sem-iteration)]/40 bg-[color:color-mix(in_srgb,var(--sem-iteration)_10%,transparent)] px-3.5 py-2 text-xs">
          <span>磁盘文件已被外部更新；为保护当前编辑未自动覆写。</span>
          <button
            type="button"
            onClick={() => {
              void file.read().then((bytes) => {
                const latest = decodeOpenedText(bytes);
                setBody({ kind: 'text', text: latest });
                setExternalUpdated(true);
                setViewMode('diff');
              });
            }}
            className="cursor-pointer font-medium text-[color:var(--sem-iteration-ink)] underline underline-offset-2"
          >
            查看磁盘改动
          </button>
        </div>
      )}

      {saveConflict && (
        <div className="mx-auto mt-2 flex w-full max-w-[700px] flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:var(--stage-ink-decision)]/50 bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] px-3.5 py-2 text-xs text-[color:var(--stage-ink-decision-text)]">
          <span className="inline-flex items-center gap-1.5">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>{saveConflict}</span>
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                void file.read().then((bytes) => {
                  const latest = decodeOpenedText(bytes);
                  setBody({ kind: 'text', text: latest });
                  setDraftText(latest);
                  setBaselineText(latest);
                  setSaveConflict(null);
                });
              }}
              className="cursor-pointer rounded border border-current/30 px-2 py-0.5 font-medium"
            >
              载入磁盘最新版（放弃冲突草稿）
            </button>
          </div>
        </div>
      )}

      {pendingConfirm && (
        <div
          data-qf-unsaved-confirm=""
          className="mx-auto mt-2 flex w-full max-w-[700px] flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:var(--stage-ink-decision)]/45 bg-[color:var(--depth-2-bg)] px-3.5 py-2 text-xs shadow-md"
        >
          <span className="font-medium text-[color:var(--ink-strong)]">
            当前有未保存的修改，是否先保存再继续？
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={saving}
              onClick={() => void resolveConfirmAndContinue(true)}
              className="cursor-pointer rounded-md bg-[color:var(--ink-anchor)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--paper-on-ink)]"
            >
              {saving ? '保存中…' : '保存并继续'}
            </button>
            <button
              type="button"
              onClick={() => void resolveConfirmAndContinue(false)}
              className="cursor-pointer rounded-md border border-[color:var(--glass-hairline)] px-2.5 py-1 text-[11px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
            >
              放弃修改
            </button>
            <button
              type="button"
              onClick={() => setPendingConfirm(null)}
              className="cursor-pointer rounded-md px-2 py-1 text-[11px] text-[color:var(--ink-faint)]"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {body.kind === 'media' ? (
        meta.mimeType === 'application/pdf' ? (
          <iframe src={body.url} title={meta.name} className="min-h-0 w-full flex-1 border-0" />
        ) : (
          <div className="grid min-h-0 flex-1 place-items-center p-5">
            <img
              src={body.url}
              alt={meta.name}
              className="h-full min-h-0 w-full object-contain"
              onError={() => setBody({ kind: 'error', message: '无法解码此图片。' })}
            />
          </div>
        )
      ) : (
        <div
          ref={scrollRef}
          onScroll={handleBodyScroll}
          onMouseMove={scheduleChromeDim}
          onClick={() => {
            if (aaOpen) setAaOpen(false);
          }}
          className="qf-slim-scroll relative min-h-0 flex-1 overflow-y-auto px-0 min-[760px]:px-6 min-[760px]:py-4"
        >
          <div
            ref={articleWrapRef}
            className={`mx-auto w-full min-h-full min-[760px]:min-h-0 min-[760px]:max-w-[700px] min-[760px]:rounded-2xl pt-12 pb-20 px-4 min-[460px]:px-8 min-[760px]:px-12 ${shellPalette.paper}`}
          >
            {body.kind === 'loading' && (
              <p role="status" className="text-sm text-[color:var(--ink-soft)]">
                正在读取文件…
              </p>
            )}
            {body.kind === 'error' && (
              <p role="alert" className="text-sm text-[color:var(--stage-ink-exec-text)]">
                {body.message}
              </p>
            )}
            {body.kind === 'handoff' && (
              <div
                data-qf-media-handoff=""
                className="flex flex-col items-center gap-4 rounded-xl border border-[color:var(--glass-hairline)] px-6 py-10 text-center"
              >
                <Film className="size-8 text-[color:var(--ink-soft)]" aria-hidden="true" />
                <div className="space-y-1.5">
                  <p className="text-[15px] font-semibold text-[color:var(--ink-strong)]">
                    {meta.name}
                  </p>
                  <p className="text-[12px] leading-relaxed text-[color:var(--ink-soft)]">
                    观澜窗口内暂不支持内联播放视频，可直接调用本机默认播放器，或回到工作台享受封面网格与连读。
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  {file.openWithDefaultApp && (
                    <button
                      type="button"
                      onClick={() => void file.openWithDefaultApp?.()}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md bg-[color:var(--ink-anchor)] px-3 py-1.5 text-[12px] font-medium text-[color:var(--paper-on-ink)]"
                    >
                      <ExternalLink className="size-3.5" />
                      <span>用系统默认播放器打开</span>
                    </button>
                  )}
                  {file.revealInExplorer && (
                    <button
                      type="button"
                      onClick={() => void file.revealInExplorer?.()}
                      className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[color:var(--glass-hairline)] px-3 py-1.5 text-[12px] text-[color:var(--ink-strong)]"
                    >
                      <FolderSearch className="size-3.5" />
                      <span>在资源管理器中显示</span>
                    </button>
                  )}
                </div>
              </div>
            )}
            {body.kind === 'text' && viewMode === 'diff' && baselineText !== null ? (
              <QuickFileDiffView
                baselineText={baselineText}
                currentText={body.text}
                paperLightMode={paperLightMode}
                onAcceptBaseline={() => {
                  setBaselineText(body.text);
                  setExternalUpdated(false);
                  setViewMode('paper');
                }}
                onClose={() => setViewMode('paper')}
              />
            ) : body.kind === 'text' && viewMode === 'edit' ? (
              <div className="space-y-3" data-qf-editor="">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--glass-hairline)] pb-2 text-xs text-[color:var(--ink-soft)]">
                  <span>原位轻改 · Ctrl+S 保存 · Esc 退出</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={saving || !isDirty}
                      onClick={() => void saveDraft(draftText)}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-md bg-[color:var(--ink-anchor)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--paper-on-ink)] disabled:cursor-default disabled:opacity-45"
                    >
                      <Check className="size-3" />
                      <span>{saving ? '保存中…' : isDirty ? '保存改动' : '已同步'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleModeSwitch('paper')}
                      className="cursor-pointer rounded-md border border-[color:var(--glass-hairline)] px-2.5 py-1 text-[11px] text-[color:var(--ink-strong)]"
                    >
                      完成返回纸面
                    </button>
                  </div>
                </div>
                <textarea
                  ref={editorRef}
                  value={draftText}
                  onChange={(e) => setDraftText(e.target.value)}
                  spellCheck={false}
                  className="qf-paper-prose qf-slim-scroll min-h-[62vh] w-full resize-none bg-transparent focus:outline-none"
                />
              </div>
            ) : body.kind === 'text' && body.text.length === 0 ? (
              <div className="space-y-2">
                <p className="text-[color:var(--ink-soft)]">空文件</p>
                <button
                  type="button"
                  onClick={() => enterEditMode()}
                  className="cursor-pointer text-xs text-[color:var(--accent-iris-deep)] hover:underline"
                >
                  点击开始编写
                </button>
              </div>
            ) : body.kind === 'text' && isRichMarkdown && viewMode === 'paper' ? (
              <OpenedMarkdown
                name={meta.name}
                text={body.text}
                paperLightMode={paperLightMode}
                typography="modern"
                onCopySection={(line) => handleCopySection(line)}
                copiedSection={copiedSection}
                changedBlockLines={changedBlockLines}
                resolveLocalImage={file.readLocalImage ? resolveLocalImage : undefined}
                onDoubleClickLine={(line) => enterEditMode(line)}
              />
            ) : body.kind === 'text' ? (
              <>
                {isMarkdown && !isRichMarkdown && (
                  <p className="mb-4 text-sm text-[color:var(--ink-soft)]">长文档以原文显示。</p>
                )}
                <pre className="whitespace-pre-wrap break-words font-mono text-[13.5px] leading-7">
                  {body.text.split('\n').map((line, idx) => {
                    const lineNum = idx + 1;
                    const changed = changedRawLines.has(lineNum);
                    return (
                      <div
                        key={lineNum}
                        data-event-source-line={lineNum}
                        className={
                          changed
                            ? 'border-l-[3px] border-l-[color:var(--sem-iteration)] pl-2.5 -ml-2.5'
                            : undefined
                        }
                      >
                        {line || ' '}
                      </div>
                    );
                  })}
                </pre>
              </>
            ) : null}
          </div>

          {viewMode === 'paper' && isRichMarkdown && sections.length >= 2 && (
            <QuickFileEdgeToc
              sections={sections}
              activeSectionLine={activeSectionLine}
              changedLines={changedRawLines}
              onJump={(sec) => {
                const root = scrollRef.current;
                const target = root?.querySelector<HTMLElement>(
                  `[data-event-source-line="${sec.startLine}"]`
                );
                target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                setActiveSectionLine(sec.startLine);
              }}
            />
          )}
        </div>
      )}

      {isText && (
        <div
          data-qf-word-ruler=""
          className="pointer-events-none fixed bottom-3 right-4 z-20 flex flex-wrap items-center justify-end gap-2"
        >
          {selectionInfo && (
            <div
              data-qf-selection-actions=""
              className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)]/95 px-2.5 py-1 text-[11px] shadow-md backdrop-blur"
            >
              <button
                type="button"
                onClick={() => {
                  const clean = stripMarkdownToPlainText(selectionInfo.text) || selectionInfo.text;
                  void writeClipboard(clean).then((ok) => {
                    if (!ok) return;
                    setSelectionCopied(true);
                    window.setTimeout(() => setSelectionCopied(false), 1200);
                  });
                }}
                className="inline-flex cursor-pointer items-center gap-1 text-[color:var(--ink-strong)] hover:text-[color:var(--accent-iris-deep)]"
              >
                <Copy className="size-3" />
                <span>{selectionCopied ? '已复制' : '复制纯文本'}</span>
              </button>
              <span className="text-[color:var(--glass-hairline-strong)]">|</span>
              <button
                type="button"
                onClick={() => {
                  void writeClipboard(selectionInfo.text).then((ok) => {
                    if (!ok) return;
                    setSelectionCopied(true);
                    window.setTimeout(() => setSelectionCopied(false), 1200);
                  });
                }}
                className="cursor-pointer text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
              >
                复制原文
              </button>
            </div>
          )}

          <div
            className={`pointer-events-auto inline-flex items-center gap-2 rounded-full border px-2.5 py-1 font-mono text-[10.5px] tabular-nums backdrop-blur transition-colors ${
              selectionInfo
                ? 'border-[color:var(--accent-iris)] bg-[color:var(--depth-2-bg)]/95 text-[color:var(--accent-iris-deep)] shadow-md'
                : 'border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/85 text-[color:var(--ink-faint)]'
            }`}
          >
            {saveFlash && (
              <span className="inline-flex items-center gap-1 font-sans text-[color:var(--sem-memory-ink)]">
                <Check className="size-3" />
                <span>已保存</span>
              </span>
            )}
            {selectionInfo ? (
              <span>已选 {selectionInfo.charCount} 字</span>
            ) : (
              <span>
                全文 {totalCharCount} 字 · 约 {readingMinutes} 分钟阅读
              </span>
            )}
          </div>
        </div>
      )}

      <QuickFileSiblingDrawer
        open={siblingOverlay !== null}
        mode={siblingOverlay ?? 'drawer'}
        siblings={siblings}
        onSelect={(name) => {
          if (isDirty) {
            setPendingConfirm({ action: 'switch-sibling', siblingName: name });
            setSiblingOverlay(null);
            return;
          }
          void performSwitchSibling(name);
        }}
        onClose={() => setSiblingOverlay(null)}
      />
    </main>
  );
}

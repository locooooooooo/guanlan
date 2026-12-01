import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { FileText } from 'lucide-react';
import type { DesktopOpenedFile } from '../services/desktopBridge';
import { getResolvedAppTheme, subscribeAppTheme } from '../stores/appThemeStore';
import { buildMarkdownBlocks, type MarkdownLinkIndex } from './reader/readerMarkdownModel';
import { useReaderRender } from './reader/readerRender';

export function decodeOpenedText(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    if (!text.includes('\0')) return text;
  } catch {}
  throw new Error('无法按文本读取此文件。支持 UTF-8 和带 BOM 的 UTF-16。');
}

export function OpenedMarkdown({ text, name }: { text: string; name: string }) {
  const theme = useSyncExternalStore(subscribeAppTheme, getResolvedAppTheme, getResolvedAppTheme);
  const index = useMemo<MarkdownLinkIndex>(() => ({
    files: [], sourceFilePath: name, exactPath: new Map(), firstExactIdx: new Map(), resolveCache: new Map(),
  }), [name, text]);
  const blocks = useMemo(() => buildMarkdownBlocks(text, index), [text, index]);
  const { renderMarkdownBlock } = useReaderRender({ paperLightMode: theme === 'light', markdownLinkIndex: index });
  return <article className="font-serif-claude break-words text-[17px] leading-[1.88]">{blocks.map(renderMarkdownBlock)}</article>;
}

type FileBody =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'text'; text: string }
  | { kind: 'media'; url: string };

export function OpenedFileReader({ file }: { file: DesktopOpenedFile }) {
  const [body, setBody] = useState<FileBody>({ kind: 'loading' });
  const [source, setSource] = useState(false);
  useEffect(() => {
    let active = true;
    let url: string | undefined;
    void file.read().then((bytes) => {
      if (!active || !file.mimeType) return;
      if (file.mimeType.startsWith('text/')) {
        setBody({ kind: 'text', text: decodeOpenedText(bytes) });
      } else {
        url = URL.createObjectURL(new Blob([bytes], { type: file.mimeType }));
        setBody({ kind: 'media', url });
      }
    }).catch((err: unknown) => {
      if (active) setBody({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      active = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);

  const markdown = body.kind === 'text' && file.mimeType === 'text/markdown';
  const rich = markdown && body.text.length > 0 && body.text.length <= 256 * 1024
    && body.text.split('\n', 4001).length <= 4000;
  return (
    <main className="glass-page flex h-screen flex-col text-[color:var(--ink-strong)]">
      <header className="flex min-h-14 shrink-0 items-center gap-3 border-b border-[color:var(--glass-hairline)] px-5">
        <FileText aria-hidden="true" className="size-5 shrink-0 text-[color:var(--ink-soft)]" />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold" title={file.name}>{file.name}</h1>
        {rich && (
          <button type="button" aria-pressed={source} onClick={() => setSource(!source)}
            className="rounded-md border border-[color:var(--glass-hairline)] px-3 py-1 text-xs">
            {source ? '查看排版' : '查看原文'}
          </button>
        )}
      </header>
      {body.kind === 'media' ? (
        file.mimeType === 'application/pdf'
          ? <iframe src={body.url} title={file.name} className="min-h-0 w-full flex-1 border-0" />
          : <div className="grid min-h-0 flex-1 place-items-center p-5">
              <img src={body.url} alt={file.name} className="h-full min-h-0 w-full object-contain"
                onError={() => setBody({ kind: 'error', message: '无法解码此图片。' })} />
            </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-auto">
          <div className="mx-auto max-w-[820px] px-6 py-8 sm:px-12">
            {body.kind === 'loading' && <p role="status">正在读取文件…</p>}
            {body.kind === 'error' && <p role="alert">{body.message}</p>}
            {body.kind === 'text' && (body.text.length === 0
              ? <p className="text-[color:var(--ink-soft)]">空文件</p>
              : rich && !source ? <OpenedMarkdown name={file.name} text={body.text} />
              : <>
                  {markdown && !rich && <p className="mb-4 text-sm text-[color:var(--ink-soft)]">长文档以原文显示。</p>}
                  <pre className="whitespace-pre-wrap break-words font-mono text-sm leading-7">{body.text}</pre>
                </>)}
          </div>
        </div>
      )}
    </main>
  );
}

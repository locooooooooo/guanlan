import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FileText, Search, X } from 'lucide-react';
import type { OpenedSiblingFile } from '../../services/desktopBridge';

export interface QuickFileSiblingDrawerProps {
  open: boolean;
  mode: 'drawer' | 'palette';
  siblings: readonly OpenedSiblingFile[];
  onSelect: (name: string) => void;
  onClose: () => void;
}

function formatShortSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatSiblingTime(ms: number): string {
  if (!ms) return '';
  const d = new Date(ms);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${m}-${day} ${hh}:${mm}`;
}

/** 同目录兄弟文档抽屉与 Ctrl+P 快切面板：免建库浅层枚举同级 .md 并支持键盘快切。 */
export const QuickFileSiblingDrawer: React.FC<QuickFileSiblingDrawerProps> = ({
  open,
  mode,
  siblings,
  onSelect,
  onClose,
}) => {
  const [query, setQuery] = useState('');
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return siblings;
    return siblings.filter((s) => s.name.toLowerCase().includes(q));
  }, [siblings, query]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      return;
    }
    const curIdx = filtered.findIndex((s) => s.isCurrent);
    setCursor(curIdx >= 0 ? curIdx : 0);
    window.requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (cursor >= filtered.length) {
      setCursor(Math.max(0, filtered.length - 1));
    }
  }, [filtered.length, cursor]);

  if (!open) return null;

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (filtered.length > 0) setCursor((c) => (c + 1) % filtered.length);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (filtered.length > 0) setCursor((c) => (c - 1 + filtered.length) % filtered.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const target = filtered[cursor];
      if (target) onSelect(target.name);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  if (mode === 'palette') {
    return (
      <div
        role="dialog"
        aria-modal="true"
        aria-label="同目录文档快切"
        data-qf-sibling-palette=""
        className="fixed inset-0 z-50 flex items-start justify-center bg-black/30 px-4 pt-16 backdrop-blur-[2px]"
        onClick={onClose}
      >
        <div
          className="w-full max-w-md overflow-hidden rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)] shadow-2xl"
          onClick={(e) => e.stopPropagation()}
          onKeyDown={handleKeyDown}
        >
          <div className="flex items-center gap-2 border-b border-[color:var(--glass-hairline)] px-3.5 py-2.5">
            <Search className="size-4 shrink-0 text-[color:var(--ink-faint)]" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="快速切换同目录文档…"
              className="min-w-0 flex-1 bg-transparent text-xs text-[color:var(--ink-strong)] placeholder:text-[color:var(--ink-faint)] focus:outline-none"
            />
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭快切面板"
              className="cursor-pointer rounded p-1 text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)]"
            >
              <X className="size-3.5" />
            </button>
          </div>
          <div className="qf-slim-scroll max-h-72 overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <p className="py-6 text-center text-xs text-[color:var(--ink-faint)]">
                未找到匹配的同级文档
              </p>
            ) : (
              filtered.map((item, idx) => (
                <button
                  key={item.name}
                  type="button"
                  onClick={() => onSelect(item.name)}
                  className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs ${
                    idx === cursor
                      ? 'bg-accent text-[color:var(--ink-strong)]'
                      : 'text-[color:var(--ink-soft)] hover:bg-accent/60'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <FileText className="size-3.5 shrink-0 opacity-75" />
                    <span className="truncate font-medium">{item.name}</span>
                    {item.isCurrent && (
                      <span className="shrink-0 rounded bg-[color:color-mix(in_srgb,var(--accent-iris)_14%,transparent)] px-1.5 py-0.5 font-mono text-[10px] text-[color:var(--accent-iris-deep)]">
                        当前
                      </span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-[10.5px] text-[color:var(--ink-faint)] tabular-nums">
                    {formatSiblingTime(item.modifiedMs)}
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="同目录文档列表"
      data-qf-sibling-drawer=""
      className="fixed inset-0 z-40 flex bg-black/25 backdrop-blur-[1px]"
      onClick={onClose}
    >
      <aside
        className="flex h-full w-72 max-w-[85vw] flex-col border-r border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)] shadow-xl"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        <div className="flex items-center justify-between border-b border-[color:var(--glass-hairline)] px-3.5 py-2.5">
          <span className="text-xs font-semibold text-[color:var(--ink-strong)]">
            同目录文档（{siblings.length}）
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label="收起同目录抽屉"
            className="cursor-pointer rounded p-1 text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)]"
          >
            <X className="size-3.5" />
          </button>
        </div>
        <div className="border-b border-[color:var(--glass-hairline)] px-3 py-2">
          <div className="flex items-center gap-1.5 rounded-lg border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/60 px-2 py-1">
            <Search className="size-3.5 shrink-0 text-[color:var(--ink-faint)]" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="筛选文件名…"
              className="min-w-0 flex-1 bg-transparent text-[11.5px] text-[color:var(--ink-strong)] placeholder:text-[color:var(--ink-faint)] focus:outline-none"
            />
          </div>
        </div>
        <div className="qf-slim-scroll flex-1 overflow-y-auto p-1.5 space-y-0.5">
          {filtered.length === 0 ? (
            <p className="py-8 text-center text-xs text-[color:var(--ink-faint)]">
              当前目录下暂无其他 Markdown 文档
            </p>
          ) : (
            filtered.map((item) => (
              <button
                key={item.name}
                type="button"
                onClick={() => onSelect(item.name)}
                className={`flex w-full cursor-pointer flex-col gap-0.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                  item.isCurrent
                    ? 'bg-[color:color-mix(in_srgb,var(--accent-iris)_12%,transparent)] text-[color:var(--ink-strong)]'
                    : 'text-[color:var(--ink-soft)] hover:bg-accent/60 hover:text-[color:var(--ink-strong)]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="truncate text-[12px] font-medium">{item.name}</span>
                  {item.isCurrent && (
                    <span className="shrink-0 font-mono text-[10px] text-[color:var(--accent-iris-deep)]">
                      当前
                    </span>
                  )}
                </div>
                <div className="flex items-center justify-between font-mono text-[10px] text-[color:var(--ink-faint)] tabular-nums">
                  <span>{formatShortSize(item.sizeBytes)}</span>
                  <span>{formatSiblingTime(item.modifiedMs)}</span>
                </div>
              </button>
            ))
          )}
        </div>
        <div className="border-t border-[color:var(--glass-hairline)] px-3 py-2 font-mono text-[10px] text-[color:var(--ink-faint)]">
          Alt+←/→ 切换上下篇 · Ctrl+P 快切
        </div>
      </aside>
    </div>
  );
};

export default QuickFileSiblingDrawer;

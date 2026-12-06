import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronDown, Code } from 'lucide-react';
import { computeLineDiffRows } from '../../utils/multimodalDiff';

export interface QuickFileDiffViewProps {
  baselineText: string;
  currentText: string;
  paperLightMode: boolean;
  onAcceptBaseline: () => void;
  onClose: () => void;
}

/** 单文件窗外部变更护眼红绿 Diff 视图：支持未变更折叠、n/p 跳变更块与确认新基线。 */
export const QuickFileDiffView: React.FC<QuickFileDiffViewProps> = ({
  baselineText,
  currentText,
  paperLightMode,
  onAcceptBaseline,
  onClose,
}) => {
  const [foldContext, setFoldContext] = useState(true);
  const [expandedGaps, setExpandedGaps] = useState<Set<number>>(new Set());
  const containerRef = useRef<HTMLDivElement | null>(null);
  const cursorRef = useRef(-1);

  const diffResult = useMemo(
    () => computeLineDiffRows(baselineText.replace(/\r\n/g, '\n'), currentText.replace(/\r\n/g, '\n')),
    [baselineText, currentText]
  );

  const rows = diffResult.ok ? diffResult.rows : [];
  const changeStarts = useMemo(() => {
    const starts: number[] = [];
    rows.forEach((row, idx) => {
      if (row.type === 'unchanged') return;
      if (idx === 0 || rows[idx - 1]?.type === 'unchanged') starts.push(idx);
    });
    return starts;
  }, [rows]);

  const changeStartsRef = useRef(changeStarts);
  changeStartsRef.current = changeStarts;

  const jumpToChange = (dir: 1 | -1) => {
    const starts = changeStartsRef.current;
    if (starts.length === 0) return;
    const next =
      dir === 1
        ? (cursorRef.current + 1) % starts.length
        : (cursorRef.current - 1 + starts.length) % starts.length;
    cursorRef.current = next;
    containerRef.current
      ?.querySelector<HTMLElement>(`[data-qf-diff-index="${starts[next]}"]`)
      ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const el = event.target as HTMLElement | null;
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) {
        return;
      }
      if (event.key === 'n' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        jumpToChange(1);
      } else if (event.key === 'p' && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        jumpToChange(-1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const items = useMemo(() => {
    type Item =
      | { kind: 'line'; row: (typeof rows)[number]; index: number }
      | { kind: 'gap'; start: number; count: number };
    if (!foldContext || rows.length < 40 || changeStarts.length === 0) {
      return rows.map((row, index): Item => ({ kind: 'line', row, index }));
    }
    const keep = new Set<number>();
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].type === 'unchanged') continue;
      for (let j = Math.max(0, i - 3); j <= Math.min(rows.length - 1, i + 3); j += 1) {
        keep.add(j);
      }
    }
    const result: Item[] = [];
    let i = 0;
    while (i < rows.length) {
      if (keep.has(i) || rows[i].type !== 'unchanged') {
        result.push({ kind: 'line', row: rows[i], index: i });
        i += 1;
        continue;
      }
      const start = i;
      while (i < rows.length && !keep.has(i) && rows[i].type === 'unchanged') i += 1;
      const count = i - start;
      if (count > 8 && !expandedGaps.has(start)) {
        result.push({ kind: 'gap', start, count });
      } else {
        for (let j = start; j < i; j += 1) {
          result.push({ kind: 'line', row: rows[j], index: j });
        }
      }
    }
    return result;
  }, [rows, foldContext, changeStarts.length, expandedGaps]);

  return (
    <div ref={containerRef} data-qf-diff-view="" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/80 px-3.5 py-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-[color:var(--ink-strong)]">
            <Code className="size-3.5 text-[color:var(--sem-iteration)]" />
            <span>对比打开时基线与当前磁盘内容</span>
          </span>
          {diffResult.ok && (
            <span className="font-mono text-[11px] tabular-nums text-[color:var(--ink-soft)]">
              <span className="text-[color:var(--sem-memory-ink)]">+{diffResult.added}</span>
              {' / '}
              <span className="text-[color:var(--stage-ink-exec-text)]">-{diffResult.removed}</span>
              {' 行'}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {changeStarts.length > 0 && (
            <>
              <button
                type="button"
                onClick={() => jumpToChange(-1)}
                title="上一处改动 (p)"
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[color:var(--glass-hairline)] px-2 py-1 text-[11px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
              >
                <ArrowUp className="size-3" />
                <span>上一处</span>
              </button>
              <button
                type="button"
                onClick={() => jumpToChange(1)}
                title="下一处改动 (n)"
                className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[color:var(--glass-hairline)] px-2 py-1 text-[11px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
              >
                <ArrowDown className="size-3" />
                <span>下一处</span>
              </button>
            </>
          )}
          {rows.length >= 40 && changeStarts.length > 0 && (
            <button
              type="button"
              onClick={() => setFoldContext((v) => !v)}
              className="cursor-pointer rounded-md border border-[color:var(--glass-hairline)] px-2 py-1 text-[11px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
            >
              {foldContext ? '展开全部未改动行' : '折叠未改动行'}
            </button>
          )}
          <button
            type="button"
            onClick={onAcceptBaseline}
            className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[color:var(--sem-memory)]/40 bg-[color:color-mix(in_srgb,var(--sem-memory)_12%,transparent)] px-2.5 py-1 text-[11px] font-medium text-[color:var(--sem-memory-ink)] hover:brightness-95"
          >
            <Check className="size-3" />
            <span>确认为新基线</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="cursor-pointer rounded-md border border-[color:var(--glass-hairline)] px-2.5 py-1 text-[11px] text-[color:var(--ink-strong)] hover:bg-accent/60"
          >
            回到阅读
          </button>
        </div>
      </div>

      {!diffResult.ok ? (
        <p className="rounded-xl border border-dashed border-[color:var(--glass-hairline)] p-4 text-xs text-[color:var(--ink-soft)]">
          {diffResult.message}
        </p>
      ) : diffResult.added === 0 && diffResult.removed === 0 ? (
        <p className="rounded-xl border border-dashed border-[color:var(--glass-hairline)] p-6 text-center text-xs text-[color:var(--ink-soft)]">
          当前内容与基线完全一致，暂无差异。
        </p>
      ) : (
        <div
          className={`overflow-hidden rounded-xl border font-mono text-[12.5px] leading-[1.65] ${
            paperLightMode
              ? 'border-[#E2DDD2] bg-[#FCFBF7]'
              : 'border-[#2D313F] bg-[#141720]'
          }`}
        >
          {items.map((item) => {
            if (item.kind === 'gap') {
              return (
                <button
                  key={`gap-${item.start}`}
                  type="button"
                  onClick={() =>
                    setExpandedGaps((prev) => {
                      const next = new Set(prev);
                      next.add(item.start);
                      return next;
                    })
                  }
                  className="flex w-full cursor-pointer items-center justify-center gap-1 border-y border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/55 py-1 text-[11px] text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)]"
                >
                  <ChevronDown className="size-3" />
                  <span>展开未改动的 {item.count} 行</span>
                </button>
              );
            }
            const { row, index } = item;
            const toneClass =
              row.type === 'added'
                ? paperLightMode
                  ? 'bg-[#E9F7EF] text-[#1D5E3A]'
                  : 'bg-[#143322] text-[#8CE9B1]'
                : row.type === 'removed'
                  ? paperLightMode
                    ? 'bg-[#FCECE9] text-[#8C2D21]'
                    : 'bg-[#361B1B] text-[#F7A399]'
                  : 'text-[color:var(--ink-soft)]';
            const prefix = row.type === 'added' ? '+' : row.type === 'removed' ? '-' : ' ';
            return (
              <div
                key={index}
                data-qf-diff-index={index}
                className={`flex items-baseline gap-3 px-3 py-0.5 ${toneClass}`}
              >
                <span className="w-8 shrink-0 select-none text-right text-[10.5px] opacity-55 tabular-nums">
                  {row.newLine ?? row.oldLine ?? ''}
                </span>
                <span className="w-3 shrink-0 select-none opacity-75">{prefix}</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                  {row.text || ' '}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default QuickFileDiffView;

import React from 'react';

export interface QuickFileTocSection {
  title: string;
  level: number;
  startLine: number;
}

export interface QuickFileEdgeTocProps {
  sections: readonly QuickFileTocSection[];
  activeSectionLine: number | null;
  changedLines: ReadonlySet<number>;
  onJump: (section: QuickFileTocSection) => void;
}

/** 单文件窗右缘微缩大纲：窗口 ≥ 960px 且至少 2 个标题时挂出，标示当前章与外部增量变动。 */
export const QuickFileEdgeToc: React.FC<QuickFileEdgeTocProps> = ({
  sections,
  activeSectionLine,
  changedLines,
  onJump,
}) => {
  if (sections.length < 2) return null;
  const visible = sections.slice(0, 48);
  const changed = Array.from(changedLines);
  const endOf = (index: number) => visible[index + 1]?.startLine ?? Number.POSITIVE_INFINITY;

  return (
    <div
      data-reader-edge-toc=""
      className="pointer-events-none fixed right-3 top-1/2 z-20 hidden -translate-y-1/2 min-[960px]:block"
    >
      <div className="group pointer-events-auto relative flex flex-col items-end gap-1 rounded-full border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/82 px-1.5 py-2 shadow-sm backdrop-blur">
        {visible.map((sec, index) => {
          const start = sec.startLine;
          const end = endOf(index);
          const active = activeSectionLine === start;
          const hasChanged = changed.some((line) => line >= start && line < end);
          const width = sec.level <= 1 ? 16 : sec.level === 2 ? 12 : 8;
          return (
            <button
              key={`${sec.title}-${sec.startLine}`}
              type="button"
              onClick={() => onJump(sec)}
              title={`${sec.title}${hasChanged ? ' · 外部有改动' : ''}`}
              className="flex h-2 cursor-pointer items-center gap-1"
            >
              {hasChanged && (
                <span className="size-1 shrink-0 rounded-full bg-[color:var(--sem-iteration)]" />
              )}
              <span
                className={`h-px rounded-full transition-all ${
                  active
                    ? 'bg-[color:var(--ink-strong)]'
                    : 'bg-[color:var(--ink-faint)]/55 group-hover:bg-[color:var(--ink-soft)]'
                }`}
                style={{ width }}
              />
            </button>
          );
        })}
        <div className="pointer-events-none absolute right-full top-1/2 mr-2 w-60 -translate-y-1/2 rounded-xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)] p-2 opacity-0 shadow-lg transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100">
          <div className="mb-1 px-1 text-[10.5px] text-[color:var(--ink-faint)]">文档大纲</div>
          <div className="qf-slim-scroll max-h-[60vh] space-y-0.5 overflow-y-auto">
            {visible.map((sec) => {
              const active = activeSectionLine === sec.startLine;
              return (
                <button
                  key={`toc-${sec.title}-${sec.startLine}`}
                  type="button"
                  onClick={() => onJump(sec)}
                  className={`block w-full cursor-pointer truncate rounded px-1.5 py-1 text-left text-[11.5px] ${
                    active
                      ? 'bg-accent font-medium text-[color:var(--ink-strong)]'
                      : 'text-[color:var(--ink-soft)] hover:bg-accent/70 hover:text-[color:var(--ink-strong)]'
                  }`}
                  style={{ paddingLeft: 6 + Math.max(0, sec.level - 1) * 10 }}
                >
                  {sec.title}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};

export default QuickFileEdgeToc;

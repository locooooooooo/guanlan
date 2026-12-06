import React, { useState } from 'react';
import {
  formatContributionTooltip,
  type ContributionCell,
  type ContributionGridModel,
  type ContributionLevel,
} from '../utils/contributionGraph';

export interface ContributionHeatmapRangeOption {
  key: string;
  label: string;
}

export interface ContributionHeatmapProps {
  model: ContributionGridModel;
  variant: 'compact' | 'full';
  selectedDate?: string | null;
  onSelectDate?: (date: string) => void;
  title?: string;
  rangeOptions?: readonly ContributionHeatmapRangeOption[];
  activeRangeKey?: string;
  onSelectRange?: (key: string) => void;
  showBreakdown?: boolean;
}

const LEVEL_BG: Record<ContributionLevel, string> = {
  0: 'var(--contrib-l0)',
  1: 'var(--contrib-l1)',
  2: 'var(--contrib-l2)',
  3: 'var(--contrib-l3)',
  4: 'var(--contrib-l4)',
};

const WEEKDAY_AXIS_LABELS: Array<{ row: number; label: string }> = [
  { row: 0, label: '一' },
  { row: 2, label: '三' },
  { row: 4, label: '五' },
];

const BREAKDOWN_META = [
  { key: 'modified' as const, label: '修改', color: 'var(--sem-iteration)' },
  { key: 'added' as const, label: '新增', color: 'var(--contrib-l3)' },
  { key: 'organized' as const, label: '整理', color: 'var(--accent-iris)' },
  { key: 'decision' as const, label: '决策', color: 'var(--sem-decision)' },
  { key: 'removed' as const, label: '移除', color: 'var(--stage-ink-exec)' },
] as const;

export const ContributionHeatmap: React.FC<ContributionHeatmapProps> = ({
  model,
  variant,
  selectedDate = null,
  onSelectDate,
  title,
  rangeOptions,
  activeRangeKey,
  onSelectRange,
  showBreakdown = false,
}) => {
  const [hoveredCell, setHoveredCell] = useState<ContributionCell | null>(null);
  const isCompact = variant === 'compact';
  const cellSizeClass = isCompact ? 'size-[10px]' : 'size-[12px]';
  const colStepPx = isCompact ? 13 : 15;

  const hoverSummary = hoveredCell
    ? `${hoveredCell.date.slice(5)} · ${hoveredCell.count > 0 ? `${hoveredCell.count} 条` : '无记录'}`
    : model.currentStreak > 0
      ? `连更 ${model.currentStreak} 天`
      : `共 ${model.totalEvents} 条`;

  const breakdownSegments = BREAKDOWN_META.map((item) => ({
    ...item,
    count: model.breakdown[item.key],
    pct:
      model.breakdown.total > 0
        ? Math.round((model.breakdown[item.key] / model.breakdown.total) * 100)
        : 0,
  })).filter((item) => item.count > 0);

  return (
    <div
      data-contribution-heatmap={variant}
      className={
        isCompact
          ? 'space-y-1.5'
          : 'rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/85 p-4 shadow-[var(--depth-2-shadow)] space-y-3'
      }
    >
      {!isCompact && (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="min-w-0 space-y-0.5">
            <div className="flex flex-wrap items-baseline gap-2">
              <h3 className="text-[13.5px] font-semibold text-[color:var(--ink-strong)]">
                {title ?? '活跃贡献记录'}
              </h3>
              <span className="font-mono text-[11.5px] tabular-nums text-[color:var(--ink-soft)]">
                共 {model.totalEvents} 条记录 · 活跃 {model.activeDays} 天
              </span>
              {model.currentStreak >= 2 && (
                <span className="rounded-full bg-[color:color-mix(in_srgb,var(--contrib-l3)_14%,transparent)] px-2 py-0.5 font-mono text-[10.5px] font-medium tabular-nums text-[color:var(--ink-strong)]">
                  当前连更 {model.currentStreak} 天
                </span>
              )}
              {model.longestStreak >= 2 && (
                <span className="font-mono text-[10.5px] tabular-nums text-[color:var(--ink-faint)]">
                  最长连更 {model.longestStreak} 天
                </span>
              )}
            </div>
            {model.truncatedEarlier && (
              <p
                data-contrib-truncated-notice=""
                className="text-[11px] text-[color:var(--ink-faint)]"
              >
                仅含已载入的近期活跃日，另有 {model.hiddenDaysCount} 个更早活跃日
              </p>
            )}
          </div>

          {rangeOptions && rangeOptions.length > 0 && onSelectRange && (
            <div
              role="group"
              aria-label="贡献热力图年份区间"
              data-contrib-year-switch=""
              className="inline-flex flex-wrap items-center rounded-lg border border-border/80 bg-muted/60 p-0.5"
            >
              {rangeOptions.map((opt) => {
                const active = activeRangeKey === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    aria-pressed={active}
                    data-contrib-range-btn={opt.key}
                    onClick={() => onSelectRange(opt.key)}
                    className={`cursor-pointer whitespace-nowrap rounded-md px-2.5 py-1 font-mono text-[11px] font-medium tabular-nums motion-safe:transition-colors ${
                      active
                        ? 'bg-card text-foreground shadow-xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      <div className={isCompact ? 'overflow-hidden' : 'overflow-x-auto pb-0.5'}>
        <div className="inline-block min-w-max">
          {model.monthLabels.length > 0 && (
            <div className="mb-1 flex items-center">
              <span className={isCompact ? 'w-4 shrink-0' : 'w-6 shrink-0'} aria-hidden="true" />
              <div
                className="relative h-3.5"
                style={{ width: `${Math.max(1, model.columns.length * colStepPx - 3)}px` }}
              >
                {model.monthLabels.map((m) => (
                  <span
                    key={`${m.colIndex}-${m.label}`}
                    className="absolute top-0 whitespace-nowrap font-mono text-[9.5px] leading-none text-[color:var(--ink-faint)] tabular-nums"
                    style={{ left: `${m.colIndex * colStepPx}px` }}
                  >
                    {m.label}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-start">
            <div
              className={`${
                isCompact ? 'w-4 pr-1' : 'w-6 pr-1.5'
              } grid shrink-0 grid-rows-7 gap-[3px]`}
              aria-hidden="true"
            >
              {Array.from({ length: 7 }, (_, row) => {
                const found = WEEKDAY_AXIS_LABELS.find((w) => w.row === row);
                return (
                  <span
                    key={row}
                    className={`flex items-center justify-end font-mono text-[9px] leading-none text-[color:var(--ink-faint)] ${
                      isCompact ? 'h-[10px]' : 'h-[12px]'
                    }`}
                  >
                    {found?.label ?? ''}
                  </span>
                );
              })}
            </div>

            <div className="flex items-start gap-[3px]">
              {model.columns.map((col) => (
                <div key={col.weekKey} className="grid grid-rows-7 gap-[3px]">
                  {col.cells.map((cell) => {
                    if (!cell.inRange || cell.isFuture) {
                      return (
                        <span
                          key={cell.date}
                          aria-hidden="true"
                          className={`${cellSizeClass} rounded-[2.5px] border border-transparent opacity-20`}
                          style={{
                            backgroundColor: cell.isFuture ? 'transparent' : 'var(--contrib-l0)',
                          }}
                        />
                      );
                    }
                    const isSelected = selectedDate === cell.date;
                    const tooltip = formatContributionTooltip(cell);
                    return (
                      <button
                        key={cell.date}
                        type="button"
                        data-contrib-cell={cell.date}
                        data-contrib-level={cell.level}
                        aria-label={tooltip}
                        aria-pressed={isSelected}
                        title={tooltip}
                        onMouseEnter={() => setHoveredCell(cell)}
                        onMouseLeave={() => setHoveredCell((prev) => (prev?.date === cell.date ? null : prev))}
                        onFocus={() => setHoveredCell(cell)}
                        onBlur={() => setHoveredCell((prev) => (prev?.date === cell.date ? null : prev))}
                        onClick={() => onSelectDate?.(cell.date)}
                        style={{
                          backgroundColor: LEVEL_BG[cell.level],
                          borderColor: isSelected
                            ? 'var(--accent-iris)'
                            : cell.isToday
                              ? 'var(--ink-soft)'
                              : 'var(--contrib-border)',
                        }}
                        className={`${cellSizeClass} rounded-[2.5px] border ${
                          onSelectDate ? 'cursor-pointer' : 'cursor-default'
                        } ${
                          isSelected
                            ? 'ring-2 ring-[color:color-mix(in_srgb,var(--accent-iris)_45%,transparent)]'
                            : 'hover:brightness-95 dark:hover:brightness-110'
                        } motion-safe:transition-transform`}
                      />
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10px] text-[color:var(--ink-faint)]">
        <div className="min-w-0 flex-1">
          {!isCompact && showBreakdown && model.breakdown.total > 0 ? (
            <div data-contrib-breakdown="" className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <div className="flex h-2 w-32 overflow-hidden rounded-full bg-muted/60">
                {breakdownSegments.map((seg) => (
                  <span
                    key={seg.key}
                    title={`${seg.label} ${seg.count} 条（${seg.pct}%）`}
                    style={{
                      width: `${Math.max(4, (seg.count / model.breakdown.total) * 100)}%`,
                      backgroundColor: seg.color,
                    }}
                  />
                ))}
              </div>
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10.5px] tabular-nums text-[color:var(--ink-soft)]">
                {breakdownSegments.map((seg) => (
                  <span key={seg.key} className="inline-flex items-center gap-1">
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full"
                      style={{ backgroundColor: seg.color }}
                    />
                    <span>
                      {seg.label} {seg.count}
                    </span>
                  </span>
                ))}
              </div>
            </div>
          ) : (
            <span className="font-mono tabular-nums truncate">{hoverSummary}</span>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {!isCompact && hoveredCell && (
            <span className="hidden sm:inline font-mono text-[10.5px] tabular-nums text-[color:var(--ink-soft)]">
              {formatContributionTooltip(hoveredCell)}
            </span>
          )}
          <div
            data-contrib-legend=""
            aria-label="活跃度图例"
            className="inline-flex items-center gap-1 font-mono text-[9.5px] text-[color:var(--ink-faint)]"
          >
            <span>少</span>
            {([0, 1, 2, 3, 4] as const).map((lvl) => (
              <span
                key={lvl}
                aria-hidden="true"
                className="size-[9px] rounded-[2px] border"
                style={{
                  backgroundColor: LEVEL_BG[lvl],
                  borderColor: 'var(--contrib-border)',
                }}
              />
            ))}
            <span>多</span>
          </div>
        </div>
      </div>
    </div>
  );
};

export default ContributionHeatmap;

import React from 'react';
import {
  Brain,
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  Scale,
} from 'lucide-react';
import {
  cellMatchesWallFilter,
  type WallCalendarFilter,
  type WallMonthModel,
} from '../utils/deskCalendar';

export interface WallCalendarViewProps {
  model: WallMonthModel;
  filter: WallCalendarFilter;
  onChangeFilter: (next: WallCalendarFilter) => void;
  onShiftMonth: (delta: number) => void;
  onSelectDate: (date: string) => void;
  onBackToDeskDay: () => void;
  onJumpToToday: () => void;
}

const WEEKDAY_COLS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

/** 墙上整月挂历（远景宏观预览）：7 列月历格严格只承载日期微印、≤12 字日签与青蓝脉冲条，留白不填废话。 */
export const WallCalendarView: React.FC<WallCalendarViewProps> = ({
  model,
  filter,
  onChangeFilter,
  onShiftMonth,
  onSelectDate,
  onBackToDeskDay,
  onJumpToToday,
}) => {
  return (
    <div
      data-wall-calendar=""
      className="flex-1 min-h-full bg-[color:var(--desk-backdrop)] px-4 sm:px-8 py-6 sm:py-8"
    >
      <div className="glx-calendar-zoom-enter mx-auto max-w-[1040px] space-y-4">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex items-center gap-1 rounded-full border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] px-2 py-1">
              <button
                type="button"
                data-wall-prev-month=""
                onClick={() => onShiftMonth(-1)}
                aria-label="上一月"
                className="cursor-pointer rounded-full p-1 text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
              >
                <ChevronLeft className="size-4" aria-hidden="true" />
              </button>
              <span
                data-wall-month-label=""
                className="px-2 font-serif-claude text-[15px] font-bold text-[color:var(--ink-strong)] tabular-nums"
              >
                {model.monthLabel}
              </span>
              <button
                type="button"
                data-wall-next-month=""
                onClick={() => onShiftMonth(1)}
                aria-label="下一月"
                className="cursor-pointer rounded-full p-1 text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
              >
                <ChevronRight className="size-4" aria-hidden="true" />
              </button>
            </div>

            <button
              type="button"
              data-wall-back-desk=""
              onClick={onBackToDeskDay}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] px-3 py-1.5 text-[12px] font-medium text-[color:var(--ink-strong)] hover:border-[color:var(--accent-iris)]"
            >
              <span>回到案头台历 (M)</span>
            </button>

            <button
              type="button"
              data-wall-today=""
              onClick={onJumpToToday}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[color:var(--ink-anchor)] px-3 py-1.5 text-[12px] font-medium text-[color:var(--paper-on-ink)] hover:opacity-90"
            >
              <CornerDownLeft className="size-3" aria-hidden="true" />
              <span>今日 (T)</span>
            </button>
          </div>

          <p className="text-[12.5px] text-[color:var(--ink-soft)] tabular-nums">
            本月活跃 {model.monthStats.activeDays} 天 · {model.monthStats.totalBursts} 个回合 · 拍板{' '}
            {model.monthStats.resolvedDecisionCount} 项
          </p>

          <div
            role="group"
            aria-label="整月挂历高亮滤镜"
            data-wall-filter-bar=""
            className="inline-flex items-center gap-1 rounded-full border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] p-1"
          >
            <button
              type="button"
              aria-pressed={filter === 'all'}
              data-wall-filter="all"
              onClick={() => onChangeFilter('all')}
              className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                filter === 'all'
                  ? 'bg-[color:var(--ink-anchor)] text-[color:var(--paper-on-ink)]'
                  : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
              }`}
            >
              全部
            </button>
            <button
              type="button"
              aria-pressed={filter === 'decisions'}
              data-wall-filter="decisions"
              onClick={() => onChangeFilter('decisions')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                filter === 'decisions'
                  ? 'bg-[color:var(--sem-decision-ink)] text-[color:var(--paper-on-ink)]'
                  : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
              }`}
            >
              <Scale className="size-3" aria-hidden="true" />
              <span>仅看拍板日</span>
            </button>
            <button
              type="button"
              aria-pressed={filter === 'memory'}
              data-wall-filter="memory"
              onClick={() => onChangeFilter('memory')}
              className={`inline-flex cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                filter === 'memory'
                  ? 'bg-[color:var(--sem-memory-ink)] text-[color:var(--paper-on-ink)]'
                  : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
              }`}
            >
              <Brain className="size-3" aria-hidden="true" />
              <span>记忆演进</span>
            </button>
          </div>
        </header>

        <div className="rounded-[18px] border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] p-3 sm:p-4 shadow-[var(--desk-paper-shadow)]">
          <div className="grid grid-cols-7 gap-2 pb-2 text-center text-[11.5px] font-medium text-[color:var(--ink-soft)]">
            {WEEKDAY_COLS.map((w) => (
              <div key={w}>{w}</div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-2" data-wall-grid="">
            {model.cells.map((cell) => {
              const matched = cellMatchesWallFilter(cell, filter);
              const faded = !cell.inCurrentMonth || (filter !== 'all' && !matched);
              const bars = [1, 2, 3] as const;
              return (
                <button
                  key={cell.date}
                  type="button"
                  data-wall-cell={cell.date}
                  data-wall-cell-matched={matched ? 'yes' : 'no'}
                  onClick={() => onSelectDate(cell.date)}
                  className={`flex min-h-[92px] cursor-pointer flex-col justify-between rounded-xl border p-2.5 text-left transition-all ${
                    cell.isToday
                      ? 'border-[color:var(--ink-strong)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_7%,transparent)]'
                      : 'border-[color:var(--desk-paper-edge)] hover:border-[color:var(--accent-iris)]'
                  } ${faded ? 'opacity-30' : 'opacity-100'}`}
                >
                  <div className="flex items-start justify-between gap-1">
                    <span
                      className={`inline-flex size-6 items-center justify-center rounded-full font-mono text-[12px] tabular-nums ${
                        cell.isToday
                          ? 'bg-[color:var(--ink-anchor)] text-[color:var(--paper-on-ink)] font-bold'
                          : 'text-[color:var(--ink-strong)] font-medium'
                      }`}
                    >
                      {cell.dayOfMonth}
                    </span>

                    <div className="flex items-center gap-1">
                      {cell.resolvedDecisionCount > 0 && (
                        <span
                          data-wall-decision-stamp={cell.resolvedDecisionCount}
                          className="inline-flex items-center gap-0.5 rounded-full bg-[color:color-mix(in_srgb,var(--sem-decision)_15%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[color:var(--sem-decision-ink)] tabular-nums"
                        >
                          <Scale className="size-2.5" aria-hidden="true" />
                          <span>{cell.resolvedDecisionCount}</span>
                        </span>
                      )}
                      {cell.memoryCount > 0 && (
                        <span
                          data-wall-memory-stamp={cell.memoryCount}
                          className="inline-flex items-center gap-0.5 rounded-full bg-[color:color-mix(in_srgb,var(--sem-memory)_15%,transparent)] px-1.5 py-0.5 font-mono text-[10px] font-semibold text-[color:var(--sem-memory-ink)] tabular-nums"
                        >
                          <Brain className="size-2.5" aria-hidden="true" />
                          <span>{cell.memoryCount}</span>
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="min-h-[20px] py-1">
                    {cell.dailySign && (
                      <p
                        data-wall-daily-sign=""
                        className="truncate text-[11.5px] font-medium text-[color:var(--ink-strong)]"
                      >
                        {cell.dailySign}
                      </p>
                    )}
                  </div>

                  <div
                    data-wall-pulse={cell.pulseStrength}
                    aria-hidden="true"
                    className="flex items-end gap-1 h-2"
                  >
                    {cell.pulseStrength > 0 &&
                      bars.map((idx) => (
                        <span
                          key={idx}
                          className={`block w-2 rounded-xs transition-opacity ${
                            idx <= cell.pulseStrength
                              ? 'bg-[color:var(--sem-iteration)] opacity-90'
                              : 'bg-[color:var(--glass-hairline)] opacity-35'
                          }`}
                          style={{ height: `${idx * 2 + 2}px` }}
                        />
                      ))}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
};

export default WallCalendarView;

import React, { useEffect, useMemo, useState } from 'react';
import {
  Brain,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  Compass,
  GitCommitHorizontal,
  Grid2x2,
  Scale,
  Zap,
} from 'lucide-react';
import type { EventDaysResult } from '../services/apiTypes';
import {
  availableContributionYears,
  buildCalendarYearContributionGrid,
  buildRollingContributionGrid,
  eventKindDisplayMeta,
  type ActivityKindBucket,
  type ContributionLevel,
} from '../utils/contributionGraph';
import type { DailyReviewDay } from '../utils/dailyReview';
import {
  buildDailyCalendarIndex,
  buildDayActivityMap,
  buildMonthCalendarGrid,
  buildYearMonthsGrid,
  pickInitialCalendarMonth,
  shiftYearMonth,
  weekdayLabelOf,
  type DailyCalendarIndexEntry,
  type DailyCalendarScale,
} from '../utils/dailyCalendar';
import { cleanDisplayText } from '../utils/displayText';
import { STAGE_ACCENT } from '../utils/taskPackages';
import { formatLocalClock } from '../utils/timeFormat';
import ContributionHeatmap, {
  type ContributionHeatmapRangeOption,
} from './ContributionHeatmap';
import { Button } from './ui/primitives';

export interface DailyReviewCalendarProps {
  days: readonly DailyReviewDay[];
  eventDays?: EventDaysResult | null;
  focusDate?: { date: string; seq: number } | null;
  loadingPage?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onOpenFile: (fileId: string, revisionId: string) => void;
  onOpenDecision: (decisionId: string) => void;
  onJumpToStarMap?: (day: string) => void;
  onOpenMatrixView?: () => void;
  initialScale?: DailyCalendarScale;
}

const WEEKDAY_HEADERS = ['一', '二', '三', '四', '五', '六', '日'] as const;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const CELL_HEAT_BG: Record<0 | 1 | 2 | 3, string> = {
  0: 'bg-card/55',
  1: 'bg-[color:color-mix(in_srgb,var(--contrib-l1)_28%,var(--card))]',
  2: 'bg-[color:color-mix(in_srgb,var(--contrib-l2)_22%,var(--card))]',
  3: 'bg-[color:color-mix(in_srgb,var(--contrib-l3)_26%,var(--card))]',
};

const DOT_LEVEL_BG: Record<ContributionLevel, string> = {
  0: 'var(--contrib-l0)',
  1: 'var(--contrib-l1)',
  2: 'var(--contrib-l2)',
  3: 'var(--contrib-l3)',
  4: 'var(--contrib-l4)',
};

const BUCKET_STYLE: Record<
  ActivityKindBucket,
  { dot: string; bg: string; ink: string }
> = {
  added: {
    dot: 'var(--contrib-l3)',
    bg: 'color-mix(in srgb, var(--contrib-l3) 16%, transparent)',
    ink: 'var(--ink-strong)',
  },
  modified: {
    dot: 'var(--sem-iteration)',
    bg: 'color-mix(in srgb, var(--sem-iteration) 14%, transparent)',
    ink: 'var(--sem-iteration-ink)',
  },
  organized: {
    dot: 'var(--accent-iris)',
    bg: 'color-mix(in srgb, var(--accent-iris) 14%, transparent)',
    ink: 'var(--accent-iris-ink)',
  },
  removed: {
    dot: 'var(--stage-ink-exec)',
    bg: 'color-mix(in srgb, var(--stage-ink-exec) 14%, transparent)',
    ink: 'var(--stage-ink-exec-text)',
  },
  decision: {
    dot: 'var(--sem-decision)',
    bg: 'color-mix(in srgb, var(--sem-decision) 15%, transparent)',
    ink: 'var(--sem-decision-ink)',
  },
};

function localTodayStr(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate()
  ).padStart(2, '0')}`;
}

function summarizeEntryKinds(byKind: Record<string, number>) {
  return Object.entries(byKind)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([kind, count]) => ({
      kind,
      count,
      meta: eventKindDisplayMeta(kind),
    }));
}

/** 每日脉络 · 日历模式：顶部 GitHub 贡献热力图 + 月历/年度切换 + GitHub 风格修改动态明细。 */
export const DailyReviewCalendar: React.FC<DailyReviewCalendarProps> = ({
  days,
  eventDays = null,
  focusDate = null,
  loadingPage = false,
  hasMore = false,
  onLoadMore,
  onOpenFile,
  onOpenDecision,
  onJumpToStarMap,
  onOpenMatrixView,
  initialScale = 'month',
}) => {
  const todayStr = useMemo(localTodayStr, []);
  const index = useMemo(() => buildDailyCalendarIndex(days, eventDays), [days, eventDays]);
  const dayActivityMap = useMemo(() => buildDayActivityMap(index), [index]);
  const [scale, setScale] = useState<DailyCalendarScale>(initialScale);
  const [selection, setSelection] = useState<{
    year: number;
    month: number;
    selectedDate: string;
  } | null>(null);
  const [heatmapRange, setHeatmapRange] = useState<'rolling' | number | null>(null);
  const [showAllDayChanges, setShowAllDayChanges] = useState(false);

  const cursor = selection ?? pickInitialCalendarMonth(index, todayStr);
  const { selectedDate } = cursor;

  useEffect(() => {
    if (!focusDate?.date || !DAY_RE.test(focusDate.date)) return;
    const [year, month] = focusDate.date.split('-').map(Number);
    setSelection({ year, month, selectedDate: focusDate.date });
    setHeatmapRange((prev) => (prev === 'rolling' ? 'rolling' : year));
    setScale('month');
    setShowAllDayChanges(false);
  }, [focusDate?.date, focusDate?.seq]);

  useEffect(() => {
    setShowAllDayChanges(false);
  }, [selectedDate]);

  const effectiveHeatmapRange: 'rolling' | number = heatmapRange ?? cursor.year;
  const yearOptions = useMemo(
    () => availableContributionYears(index.sortedDates, todayStr),
    [index.sortedDates, todayStr]
  );
  const rangeOptions = useMemo<ContributionHeatmapRangeOption[]>(
    () => [
      { key: 'rolling', label: '近一年' },
      ...yearOptions.map((y) => ({ key: String(y), label: String(y) })),
    ],
    [yearOptions]
  );

  const heatmapModel = useMemo(
    () =>
      effectiveHeatmapRange === 'rolling'
        ? buildRollingContributionGrid({
            dayMap: dayActivityMap,
            weeks: 53,
            todayStr,
            hiddenDaysCount: index.hiddenDaysCount,
          })
        : buildCalendarYearContributionGrid({
            dayMap: dayActivityMap,
            year: effectiveHeatmapRange,
            todayStr,
            hiddenDaysCount: index.hiddenDaysCount,
          }),
    [effectiveHeatmapRange, dayActivityMap, todayStr, index.hiddenDaysCount]
  );

  const monthGrid = useMemo(
    () => buildMonthCalendarGrid(cursor.year, cursor.month, index, todayStr),
    [cursor.year, cursor.month, index, todayStr]
  );

  const yearCards = useMemo(
    () => buildYearMonthsGrid(cursor.year, index),
    [cursor.year, index]
  );

  const yearTotals = useMemo(
    () =>
      yearCards.reduce(
        (acc, card) => ({
          activeDays: acc.activeDays + card.activeDays,
          totalEvents: acc.totalEvents + card.totalEvents,
          iterationCount: acc.iterationCount + card.iterationCount,
          decisionCount: acc.decisionCount + card.decisionCount,
          memoryCount: acc.memoryCount + card.memoryCount,
        }),
        {
          activeDays: 0,
          totalEvents: 0,
          iterationCount: 0,
          decisionCount: 0,
          memoryCount: 0,
        }
      ),
    [yearCards]
  );

  const yearActivityMonths = useMemo(() => {
    const yearPrefix = `${cursor.year}-`;
    const byMonth = new Map<string, DailyCalendarIndexEntry[]>();
    for (let i = index.sortedDates.length - 1; i >= 0; i -= 1) {
      const date = index.sortedDates[i];
      if (!date.startsWith(yearPrefix)) continue;
      const entry = index.byDate.get(date);
      if (!entry || entry.eventCount <= 0) continue;
      const ym = date.slice(0, 7);
      const list = byMonth.get(ym) ?? [];
      list.push(entry);
      byMonth.set(ym, list);
    }
    return Array.from(byMonth.entries()).map(([monthKey, entries]) => ({
      monthKey,
      label: `${Number(monthKey.slice(5, 7))}月`,
      totalEvents: entries.reduce((sum, e) => sum + e.eventCount, 0),
      entries,
    }));
  }, [cursor.year, index]);

  const selectedEntry = index.byDate.get(selectedDate) ?? null;
  const selectedRecord = selectedEntry?.record ?? null;
  const selectedKinds = useMemo(
    () => (selectedEntry ? summarizeEntryKinds(selectedEntry.byKind) : []),
    [selectedEntry]
  );

  const jumpToMonth = (year: number, month: number) => {
    const prefix = `${year}-${String(month).padStart(2, '0')}-`;
    const activeInMonth = index.sortedDates.filter((d) => d.startsWith(prefix));
    setSelection({ year, month, selectedDate: activeInMonth.at(-1) ?? `${prefix}01` });
  };

  const handleStep = (delta: number) => {
    if (scale === 'month') {
      const next = shiftYearMonth(cursor.year, cursor.month, delta);
      jumpToMonth(next.year, next.month);
    } else {
      const nextYear = cursor.year + delta;
      jumpToMonth(nextYear, cursor.month);
      setHeatmapRange((prev) => (prev === 'rolling' ? 'rolling' : nextYear));
    }
  };

  const handleSelectCell = (date: string) => {
    const [year, month] = date.split('-').map(Number);
    setSelection({ year, month, selectedDate: date });
  };

  const handleSelectHeatmapRange = (key: string) => {
    if (key === 'rolling') {
      setHeatmapRange('rolling');
      return;
    }
    const year = Number(key);
    if (!Number.isFinite(year)) return;
    setHeatmapRange(year);
    const activeInYear = index.sortedDates.filter((d) => d.startsWith(`${year}-`));
    if (activeInYear.length > 0) {
      const latest = activeInYear[activeInYear.length - 1];
      const [, m] = latest.split('-').map(Number);
      setSelection({ year, month: m, selectedDate: latest });
    } else {
      setSelection({ year, month: cursor.month, selectedDate: `${year}-${String(cursor.month).padStart(2, '0')}-01` });
    }
  };

  const periodStats = scale === 'month' ? monthGrid : yearTotals;
  const visibleChanges = selectedRecord
    ? showAllDayChanges
      ? selectedRecord.changes
      : selectedRecord.changes.slice(0, 10)
    : [];

  return (
    <div
      data-daily-review-calendar=""
      data-daily-calendar-scale={scale}
      className="mx-auto flex w-full max-w-[1260px] flex-col gap-4 px-4 pb-12 pt-4 sm:px-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/85 px-4 py-2.5 shadow-[var(--depth-2-shadow)]">
        <div className="flex flex-wrap items-center gap-2.5">
          <div
            role="group"
            aria-label="日历粒度切换"
            data-daily-calendar-scale-switch=""
            className="inline-flex items-center rounded-lg border border-border/80 bg-muted/60 p-0.5"
          >
            <button
              type="button"
              aria-pressed={scale === 'month'}
              data-daily-calendar-scale-btn="month"
              onClick={() => setScale('month')}
              className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium motion-safe:transition-colors ${
                scale === 'month'
                  ? 'bg-card text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <CalendarDays className="size-3" aria-hidden="true" />
              <span>月历 · 按天</span>
            </button>
            <button
              type="button"
              aria-pressed={scale === 'year'}
              data-daily-calendar-scale-btn="year"
              onClick={() => setScale('year')}
              className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] font-medium motion-safe:transition-colors ${
                scale === 'year'
                  ? 'bg-card text-foreground shadow-xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <Grid2x2 className="size-3" aria-hidden="true" />
              <span>年度 · 按月</span>
            </button>
          </div>

          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              aria-label={scale === 'month' ? '上个月' : '上一年'}
              onClick={() => handleStep(-1)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/75 bg-card text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <ChevronLeft className="size-3.5" aria-hidden="true" />
            </button>
            <span
              data-daily-calendar-period=""
              className="min-w-[104px] text-center font-serif-claude text-[15px] font-semibold text-[color:var(--ink-strong)] tabular-nums"
            >
              {scale === 'month' ? monthGrid.label : `${cursor.year}年`}
            </span>
            <button
              type="button"
              aria-label={scale === 'month' ? '下个月' : '下一年'}
              onClick={() => handleStep(1)}
              className="inline-flex size-7 cursor-pointer items-center justify-center rounded-lg border border-border/75 bg-card text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <ChevronRight className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              onClick={() => {
                setSelection(null);
                setHeatmapRange(null);
              }}
              className="ml-1 cursor-pointer rounded-full border border-border/75 bg-card px-2.5 py-1 text-[11px] font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              最新活跃
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] tabular-nums text-[color:var(--ink-soft)]">
          <span className="rounded-full bg-muted/55 px-2.5 py-0.5 text-[color:var(--ink-strong)]">
            活跃 {periodStats.activeDays} 天
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-muted/45 px-2 py-0.5">
            <Zap className="size-3 text-[color:var(--sem-iteration)]" aria-hidden="true" />
            迭代 {periodStats.iterationCount}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-muted/45 px-2 py-0.5">
            <Scale className="size-3 text-[color:var(--sem-decision)]" aria-hidden="true" />
            拍板 {periodStats.decisionCount}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full bg-muted/45 px-2 py-0.5">
            <Brain className="size-3 text-[color:var(--sem-memory)]" aria-hidden="true" />
            记忆 {periodStats.memoryCount}
          </span>
          {onOpenMatrixView && (
            <button
              type="button"
              onClick={onOpenMatrixView}
              className="cursor-pointer font-sans text-[11px] text-[color:var(--ink-faint)] hover:text-[color:var(--accent-iris-deep)] motion-safe:transition-colors"
            >
              文档矩阵 →
            </button>
          )}
        </div>
      </div>

      <ContributionHeatmap
        model={heatmapModel}
        variant="full"
        selectedDate={selectedDate}
        onSelectDate={(date) => {
          handleSelectCell(date);
          if (scale === 'year') setScale('month');
        }}
        title={
          effectiveHeatmapRange === 'rolling'
            ? '近一年贡献热力图'
            : `${effectiveHeatmapRange} 年贡献热力图`
        }
        rangeOptions={rangeOptions}
        activeRangeKey={String(effectiveHeatmapRange)}
        onSelectRange={handleSelectHeatmapRange}
        showBreakdown
      />

      {scale === 'month' ? (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1fr)_372px]">
          <section
            aria-label={`${monthGrid.label} 每日记录网格`}
            className="rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/85 p-3.5 shadow-[var(--depth-2-shadow)]"
          >
            <div className="mb-2 grid grid-cols-7 gap-1.5 px-1">
              {WEEKDAY_HEADERS.map((wd) => (
                <div
                  key={wd}
                  className="text-center text-[11px] font-medium text-[color:var(--ink-faint)]"
                >
                  周{wd}
                </div>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-1.5">
              {monthGrid.cells.map((cell) => {
                const isSelected = cell.date === selectedDate;
                return (
                  <button
                    key={cell.date}
                    type="button"
                    data-calendar-day-cell={cell.date}
                    aria-pressed={isSelected}
                    onClick={() => handleSelectCell(cell.date)}
                    className={`group relative flex min-h-[84px] cursor-pointer flex-col justify-between rounded-xl border p-2 text-left motion-safe:transition-all ${
                      CELL_HEAT_BG[cell.heatLevel]
                    } ${
                      isSelected
                        ? 'border-[color:var(--accent-iris)] ring-2 ring-[color:color-mix(in_srgb,var(--accent-iris)_26%,transparent)] shadow-xs'
                        : 'border-border/70 hover:border-[color:color-mix(in_srgb,var(--accent-iris)_45%,transparent)]'
                    } ${cell.inCurrentMonth ? '' : 'opacity-45'}`}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className={`inline-flex items-center gap-1 font-mono text-[12px] tabular-nums ${
                          cell.isToday
                            ? 'font-bold text-[color:var(--accent-iris-deep)]'
                            : cell.eventCount > 0
                              ? 'font-semibold text-[color:var(--ink-strong)]'
                              : 'text-[color:var(--ink-soft)]'
                        }`}
                      >
                        {cell.dayOfMonth}
                        {cell.isToday && (
                          <span className="rounded bg-[color:color-mix(in_srgb,var(--accent-iris)_14%,transparent)] px-1 text-[9px] font-sans font-semibold text-[color:var(--accent-iris-deep)]">
                            今
                          </span>
                        )}
                      </span>
                      {cell.eventCount > 0 && (
                        <span className="rounded-full bg-[color:var(--depth-2-bg)]/90 px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold text-[color:var(--ink-strong)] tabular-nums">
                          {cell.eventCount}
                        </span>
                      )}
                    </div>

                    {cell.entry?.theme && (
                      <p className="mt-1 line-clamp-1 text-[10.5px] leading-tight text-[color:var(--ink-soft)]">
                        {cell.entry.theme}
                      </p>
                    )}

                    <div className="mt-1.5 flex flex-wrap items-center gap-1 font-mono text-[9.5px] leading-none tabular-nums">
                      {cell.iterationCount > 0 && (
                        <span
                          title={`迭代 ${cell.iterationCount}`}
                          className="inline-flex items-center gap-0.5 text-[color:var(--sem-iteration-ink)]"
                        >
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--sem-iteration)' }}
                          />
                          {cell.iterationCount}
                        </span>
                      )}
                      {cell.decisionCount > 0 && (
                        <span
                          title={`拍板 ${cell.decisionCount}`}
                          className="inline-flex items-center gap-0.5 text-[color:var(--sem-decision-ink)]"
                        >
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--sem-decision)' }}
                          />
                          {cell.decisionCount}
                        </span>
                      )}
                      {cell.memoryCount > 0 && (
                        <span
                          title={`记忆 ${cell.memoryCount}`}
                          className="inline-flex items-center gap-0.5 text-[color:var(--sem-memory-ink)]"
                        >
                          <span
                            aria-hidden="true"
                            className="size-1.5 rounded-full"
                            style={{ backgroundColor: 'var(--sem-memory)' }}
                          />
                          {cell.memoryCount}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>

          <aside
            aria-label={`${selectedDate} 当日记录明细`}
            data-calendar-day-detail={selectedDate}
            className="flex flex-col rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/90 p-4 shadow-[var(--depth-2-shadow)]"
          >
            <div className="flex items-start justify-between gap-2 pb-3 border-b border-[color:var(--glass-hairline)]">
              <div className="min-w-0">
                <div className="flex items-baseline gap-2">
                  <h3 className="font-mono text-[15px] font-semibold text-[color:var(--ink-strong)] tabular-nums">
                    {selectedDate}
                  </h3>
                  <span className="text-[11.5px] text-[color:var(--ink-faint)]">
                    {weekdayLabelOf(selectedDate)}
                  </span>
                </div>
                <p className="mt-0.5 text-[11.5px] text-[color:var(--ink-soft)]">
                  {selectedRecord && selectedEntry ? (
                    <>
                      迭代 {selectedEntry.iterationCount} · 拍板 {selectedEntry.decisionCount} · 记忆{' '}
                      {selectedEntry.memoryCount}
                      {selectedEntry.eventCount > selectedRecord.totalEventCount && (
                        <span className="ml-1.5 font-mono text-[10.5px] text-[color:var(--ink-faint)]">
                          （全天 {selectedEntry.eventCount} 条）
                        </span>
                      )}
                    </>
                  ) : selectedEntry ? (
                    `已索引 ${selectedEntry.eventCount} 条记录`
                  ) : (
                    '当日暂无沉淀记录'
                  )}
                </p>
                {selectedKinds.length > 0 && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-1">
                    {selectedKinds.map((item) => {
                      const tone = BUCKET_STYLE[item.meta.bucket];
                      return (
                        <span
                          key={item.kind}
                          className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums"
                          style={{ backgroundColor: tone.bg, color: tone.ink }}
                        >
                          {item.meta.label} {item.count}
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
              {onJumpToStarMap && selectedEntry && selectedEntry.eventCount > 0 && (
                <button
                  type="button"
                  onClick={() => onJumpToStarMap(selectedDate)}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-border/75 bg-card px-2.5 py-1 text-[11px] font-medium text-[color:var(--accent-iris-deep)] hover:border-[color:var(--accent-iris)]"
                >
                  <Compass className="size-3" aria-hidden="true" />
                  <span>星图</span>
                </button>
              )}
            </div>

            <div className="mt-3 flex-1 space-y-3.5 overflow-y-auto max-h-[580px] pr-0.5">
              {selectedRecord ? (
                <>
                  {selectedRecord.changes.length > 0 && (
                    <div data-calendar-day-changes="" className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[color:var(--ink-strong)]">
                        <span className="inline-flex items-center gap-1">
                          <GitCommitHorizontal
                            className="size-3.5 text-[color:var(--contrib-l3)]"
                            aria-hidden="true"
                          />
                          <span>修改动态（{selectedRecord.changes.length}）</span>
                        </span>
                      </div>
                      <ul className="relative pl-4 space-y-2">
                        <span
                          aria-hidden="true"
                          className="pointer-events-none absolute left-[5px] top-2 bottom-2 w-px bg-[color:var(--glass-hairline)]"
                        />
                        {visibleChanges.map((item) => {
                          const meta = eventKindDisplayMeta(item.kind);
                          const tone = BUCKET_STYLE[meta.bucket];
                          const clock = formatLocalClock(item.timestamp);
                          const showHeadline =
                            item.headline && item.headline !== item.fileTitle;
                          return (
                            <li key={item.eventId} className="relative">
                              <span
                                aria-hidden="true"
                                className="absolute -left-[14px] top-2 size-2 rounded-full ring-2 ring-[color:var(--depth-1-bg)]"
                                style={{ backgroundColor: tone.dot }}
                              />
                              <div className="rounded-xl border border-border/70 bg-card/85 px-2.5 py-2 space-y-1">
                                <div className="flex items-center justify-between gap-1.5">
                                  <div className="flex min-w-0 items-center gap-1.5">
                                    <span
                                      className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[9.5px] leading-none font-medium"
                                      style={{ backgroundColor: tone.bg, color: tone.ink }}
                                    >
                                      {meta.shortTag}
                                    </span>
                                    {item.revisionId ? (
                                      <button
                                        type="button"
                                        onClick={() =>
                                          onOpenFile(item.fileId, item.revisionId!)
                                        }
                                        title={`${item.relativePath} · 查看该记录版本`}
                                        className="truncate cursor-pointer text-[11.5px] font-semibold text-[color:var(--ink-strong)] hover:text-[color:var(--accent-iris-deep)] hover:underline underline-offset-2 text-left"
                                      >
                                        {item.fileTitle}
                                      </button>
                                    ) : item.decisionId ? (
                                      <button
                                        type="button"
                                        onClick={() => onOpenDecision(item.decisionId!)}
                                        className="truncate cursor-pointer text-[11.5px] font-semibold text-[color:var(--sem-decision-ink)] hover:underline underline-offset-2 text-left"
                                      >
                                        {item.fileTitle}
                                      </button>
                                    ) : (
                                      <span className="truncate text-[11.5px] font-semibold text-[color:var(--ink-soft)]">
                                        {item.fileTitle} · 未记录版本
                                      </span>
                                    )}
                                  </div>
                                  {clock && (
                                    <span className="shrink-0 font-mono text-[10px] text-[color:var(--ink-faint)] tabular-nums">
                                      {clock}
                                    </span>
                                  )}
                                </div>
                                {showHeadline && (
                                  <p className="line-clamp-2 text-[11px] leading-snug text-[color:var(--ink-soft)]">
                                    {item.headline}
                                  </p>
                                )}
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                      {selectedRecord.changes.length > 10 && (
                        <button
                          type="button"
                          onClick={() => setShowAllDayChanges((v) => !v)}
                          className="cursor-pointer font-mono text-[10.5px] text-[color:var(--accent-iris-deep)] hover:underline underline-offset-2"
                        >
                          {showAllDayChanges
                            ? '收起部分动态'
                            : `展开全部 ${selectedRecord.changes.length} 条动态`}
                        </button>
                      )}
                    </div>
                  )}

                  {selectedRecord.iterations.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1 text-[11px] font-semibold text-[color:var(--sem-iteration-ink)]">
                        <Zap className="size-3" aria-hidden="true" />
                        <span>迭代推进（{selectedRecord.iterations.length}）</span>
                      </div>
                      {selectedRecord.iterations.map((pkg) => (
                        <div
                          key={pkg.packageId}
                          className="rounded-xl border border-border/70 bg-card/85 p-2.5 space-y-1.5"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-[12px] font-semibold text-[color:var(--ink-strong)]">
                              {pkg.name}
                            </span>
                            <span
                              className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                              style={{
                                backgroundColor: `color-mix(in srgb, ${STAGE_ACCENT[pkg.stage] ?? 'var(--accent-iris)'} 14%, transparent)`,
                                color: STAGE_ACCENT[pkg.stage] ?? 'var(--accent-iris-deep)',
                              }}
                            >
                              {pkg.stage}
                            </span>
                          </div>
                          <p className="line-clamp-2 text-[11.5px] text-[color:var(--ink-soft)]">
                            {pkg.headline}
                          </p>
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {pkg.files.slice(0, 4).map((f) => (
                              <button
                                key={f.fileId}
                                type="button"
                                disabled={!f.revisionId}
                                onClick={() =>
                                  f.revisionId && onOpenFile(f.fileId, f.revisionId)
                                }
                                title={
                                  f.revisionId
                                    ? `查看记录版本 · ${f.title}`
                                    : `${f.title} · 未记录版本`
                                }
                                className="max-w-[140px] cursor-pointer truncate rounded-md border border-border/75 bg-muted/45 px-1.5 py-0.5 text-[10.5px] text-[color:var(--ink-strong)] hover:border-[color:var(--accent-iris)] disabled:cursor-default"
                              >
                                {f.title}
                                {!f.revisionId && ' · 未记录版本'}
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {selectedRecord.decisions.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1 text-[11px] font-semibold text-[color:var(--sem-decision-ink)]">
                        <Scale className="size-3" aria-hidden="true" />
                        <span>人类拍板（{selectedRecord.decisions.length}）</span>
                      </div>
                      {selectedRecord.decisions.map((dec) => (
                        <button
                          key={dec.decisionId}
                          type="button"
                          onClick={() => onOpenDecision(dec.decisionId)}
                          className="block w-full cursor-pointer rounded-xl border border-border/70 bg-card/85 p-2.5 text-left hover:border-[color:var(--sem-decision)]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-mono text-[10.5px] text-[color:var(--sem-decision-ink)]">
                              {dec.code}
                            </span>
                            <span className="text-[10px] text-[color:var(--ink-faint)]">
                              {dec.status}
                            </span>
                          </div>
                          <p className="mt-1 line-clamp-2 text-[12px] font-medium text-[color:var(--ink-strong)]">
                            {dec.question}
                          </p>
                        </button>
                      ))}
                    </div>
                  )}

                  {selectedRecord.memory.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1 text-[11px] font-semibold text-[color:var(--sem-memory-ink)]">
                        <Brain className="size-3" aria-hidden="true" />
                        <span>记忆演进（{selectedRecord.memory.length}）</span>
                      </div>
                      {selectedRecord.memory.map((mem) => (
                        <button
                          key={`${mem.fileId}-${mem.kind}`}
                          type="button"
                          disabled={!mem.revisionId}
                          onClick={() =>
                            mem.revisionId && onOpenFile(mem.fileId, mem.revisionId)
                          }
                          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/85 px-2.5 py-2 text-left hover:border-[color:var(--sem-memory)] disabled:cursor-default"
                        >
                          <span className="truncate text-[12px] font-medium text-[color:var(--ink-strong)]">
                            {mem.title}
                          </span>
                          <span className="shrink-0 text-[10px] text-[color:var(--ink-faint)]">
                            {mem.revisionId ? '查看记录版本' : '未记录版本'}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : selectedEntry && selectedEntry.eventCount > 0 ? (
                <div className="space-y-3">
                  <div className="rounded-xl border border-dashed border-border/80 bg-muted/35 p-4 text-center space-y-2">
                    <p className="text-[12px] text-[color:var(--ink-soft)]">
                      当日已索引 {selectedEntry.eventCount} 条记录，尚未加载到当前事件窗口。
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      {hasMore && onLoadMore && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={loadingPage}
                          onClick={onLoadMore}
                        >
                          {loadingPage ? '加载中…' : '加载更早明细'}
                        </Button>
                      )}
                      {onJumpToStarMap && (
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() => onJumpToStarMap(selectedDate)}
                        >
                          在星图定位当日
                        </Button>
                      )}
                    </div>
                  </div>

                  {selectedEntry.samples.length > 0 && (
                    <div data-calendar-day-samples="" className="space-y-1.5">
                      <div className="font-mono text-[10.5px] text-[color:var(--ink-faint)] tabular-nums">
                        代表样本（{selectedEntry.samples.length}/{selectedEntry.eventCount} 条）
                      </div>
                      {selectedEntry.samples.map((sample) => {
                        const meta = eventKindDisplayMeta(sample.action ?? 'modified');
                        const tone = BUCKET_STYLE[meta.bucket];
                        const title = sample.file_title || sample.file_path || '未命名记录';
                        const headline = cleanDisplayText(sample.headline);
                        return (
                          <div
                            key={sample.event_id}
                            className="rounded-xl border border-border/70 bg-card/85 px-2.5 py-2 space-y-1"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span
                                  className="shrink-0 rounded px-1.5 py-0.5 font-mono text-[9.5px] leading-none font-medium"
                                  style={{ backgroundColor: tone.bg, color: tone.ink }}
                                >
                                  {meta.shortTag}
                                </span>
                                <span className="truncate text-[11.5px] font-semibold text-[color:var(--ink-strong)]">
                                  {title}
                                </span>
                              </div>
                              {sample.file_id && sample.revision_id ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    onOpenFile(sample.file_id!, sample.revision_id!)
                                  }
                                  className="shrink-0 cursor-pointer text-[10.5px] font-medium text-[color:var(--accent-iris-deep)] hover:underline underline-offset-2"
                                >
                                  查看版本
                                </button>
                              ) : (
                                <span className="shrink-0 text-[10px] text-[color:var(--ink-faint)]">
                                  未记录版本
                                </span>
                              )}
                            </div>
                            {headline && headline !== title && (
                              <p className="line-clamp-2 text-[11px] text-[color:var(--ink-soft)]">
                                {headline}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center py-12 text-center text-[12px] text-[color:var(--ink-faint)]">
                  <CalendarDays className="mb-2 size-6 opacity-40" aria-hidden="true" />
                  <p>这一天暂无沉淀记录</p>
                  <p className="mt-1 text-[11px]">点击日历或热力图上的活跃日期即可查看当日推进</p>
                </div>
              )}
            </div>
          </aside>
        </div>
      ) : (
        <div className="space-y-5">
          <section
            aria-label={`${cursor.year}年 各月记录汇总`}
            data-daily-calendar-year-grid={cursor.year}
            className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
          >
            {yearCards.map((card) => (
              <button
                key={card.monthKey}
                type="button"
                data-calendar-month-card={card.monthKey}
                onClick={() => {
                  setScale('month');
                  jumpToMonth(card.year, card.month);
                }}
                className={`group flex cursor-pointer flex-col justify-between rounded-2xl border p-4 text-left shadow-[var(--depth-2-shadow)] motion-safe:transition-all ${
                  card.activeDays > 0
                    ? 'border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/90 hover:border-[color:var(--accent-iris)]'
                    : 'border-border/60 bg-card/55 opacity-70 hover:opacity-100'
                }`}
              >
                <div>
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="font-serif-claude text-[17px] font-bold text-[color:var(--ink-strong)]">
                      {card.label}
                    </span>
                    <span
                      className={`rounded-full px-2 py-0.5 font-mono text-[10.5px] tabular-nums ${
                        card.activeDays > 0
                          ? 'bg-[color:color-mix(in_srgb,var(--contrib-l3)_14%,transparent)] text-[color:var(--ink-strong)]'
                          : 'bg-muted/60 text-[color:var(--ink-faint)]'
                      }`}
                    >
                      {card.activeDays > 0 ? `活跃 ${card.activeDays} 天` : '暂无记录'}
                    </span>
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center gap-2 font-mono text-[10.5px] tabular-nums text-[color:var(--ink-soft)]">
                    <span>迭代 {card.iterationCount}</span>
                    <span>·</span>
                    <span>拍板 {card.decisionCount}</span>
                    <span>·</span>
                    <span>记忆 {card.memoryCount}</span>
                  </div>

                  {card.topTheme && (
                    <p className="mt-2 line-clamp-1 text-[11.5px] text-[color:var(--ink-soft)]">
                      {card.topTheme}
                    </p>
                  )}
                </div>

                <div className="mt-3.5 pt-2.5 border-t border-[color:var(--glass-hairline)]/70">
                  <div className="grid grid-cols-7 gap-1">
                    {Array.from({ length: card.leadingEmpty }, (_, idx) => (
                      <span key={`empty-${idx}`} aria-hidden="true" className="h-2.5" />
                    ))}
                    {card.dailyDots.map((dot) => (
                      <span
                        key={dot.date}
                        title={`${dot.date} · ${dot.count} 条`}
                        className="h-2.5 rounded-[2.5px] border"
                        style={{
                          backgroundColor: DOT_LEVEL_BG[dot.level],
                          borderColor: 'var(--contrib-border)',
                        }}
                      />
                    ))}
                  </div>
                </div>
              </button>
            ))}
          </section>

          <section
            aria-label={`${cursor.year} 年贡献动态`}
            data-calendar-activity-feed={cursor.year}
            className="rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/85 p-4 shadow-[var(--depth-2-shadow)] space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[13.5px] font-semibold text-[color:var(--ink-strong)]">
                <GitCommitHorizontal
                  className="size-4 text-[color:var(--contrib-l3)]"
                  aria-hidden="true"
                />
                <span>{cursor.year} 年贡献动态</span>
              </div>
              <span className="font-mono text-[11px] text-[color:var(--ink-faint)] tabular-nums">
                点击日期可进入当月逐条明细
              </span>
            </div>

            {yearActivityMonths.length === 0 ? (
              <p className="py-4 text-center text-[12px] text-[color:var(--ink-faint)]">
                {cursor.year} 年暂未索引到活跃记录。
              </p>
            ) : (
              <div className="space-y-4">
                {yearActivityMonths.map((monthGroup) => (
                  <div key={monthGroup.monthKey} className="space-y-2">
                    <div className="flex items-center justify-between gap-2 border-b border-[color:var(--glass-hairline)] pb-1">
                      <span className="font-mono text-[12px] font-semibold text-[color:var(--ink-strong)] tabular-nums">
                        {cursor.year} 年 {monthGroup.label}
                      </span>
                      <span className="font-mono text-[10.5px] text-[color:var(--ink-faint)] tabular-nums">
                        活跃 {monthGroup.entries.length} 天 · {monthGroup.totalEvents} 条记录
                      </span>
                    </div>

                    <ul className="relative pl-4 space-y-2">
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute left-[5px] top-2 bottom-2 w-px bg-[color:var(--glass-hairline)]"
                      />
                      {monthGroup.entries.map((entry) => {
                        const kinds = summarizeEntryKinds(entry.byKind);
                        const firstChange = entry.record?.changes[0] ?? null;
                        return (
                          <li key={entry.date} className="relative">
                            <span
                              aria-hidden="true"
                              className="absolute -left-[14px] top-2.5 size-2 rounded-full ring-2 ring-[color:var(--depth-1-bg)]"
                              style={{ backgroundColor: 'var(--contrib-l3)' }}
                            />
                            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/70 bg-card/85 px-3 py-2">
                              <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    handleSelectCell(entry.date);
                                    setScale('month');
                                  }}
                                  className="cursor-pointer font-mono text-[11.5px] font-semibold text-[color:var(--accent-iris-deep)] hover:underline underline-offset-2 tabular-nums"
                                >
                                  {entry.date}
                                </button>
                                <span className="text-[11px] text-[color:var(--ink-faint)]">
                                  {weekdayLabelOf(entry.date)}
                                </span>
                                <span className="truncate text-[12px] font-medium text-[color:var(--ink-strong)]">
                                  {entry.theme}
                                </span>
                                {kinds.map((k) => {
                                  const tone = BUCKET_STYLE[k.meta.bucket];
                                  return (
                                    <span
                                      key={k.kind}
                                      className="rounded px-1.5 py-0.5 font-mono text-[9.5px] leading-none tabular-nums"
                                      style={{ backgroundColor: tone.bg, color: tone.ink }}
                                    >
                                      {k.meta.shortTag} {k.count}
                                    </span>
                                  );
                                })}
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                {firstChange?.revisionId && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenFile(
                                        firstChange.fileId,
                                        firstChange.revisionId!
                                      )
                                    }
                                    className="max-w-[160px] cursor-pointer truncate font-mono text-[10.5px] text-[color:var(--ink-soft)] hover:text-[color:var(--accent-iris-deep)] hover:underline underline-offset-2"
                                  >
                                    {firstChange.fileTitle}
                                  </button>
                                )}
                                <span className="rounded-full bg-muted/55 px-2 py-0.5 font-mono text-[10.5px] text-[color:var(--ink-strong)] tabular-nums">
                                  {entry.eventCount} 条
                                </span>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
};

export default DailyReviewCalendar;

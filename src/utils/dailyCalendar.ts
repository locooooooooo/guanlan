import type { EventDayItem, EventDaysResult } from '../services/apiTypes';
import type { FileRecord } from '../types/guanlan';
import {
  computeContributionThresholds,
  contributionLevelOf,
  type ContributionLevel,
  type DayActivityStats,
} from './contributionGraph';
import type { DailyReviewDay } from './dailyReview';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

export type DailyCalendarScale = 'month' | 'year';

/** 文档矩阵的日期来自首个版本。旧服务只下发摘要时，单凭当前版本无法推回首版。 */
export function calendarDocumentRevisionId(file: FileRecord): string | null {
  return file.first_revision_id || file.revisions.find((revision) => revision.versionNumber === 1)?.revision_id || null;
}

export interface DailyCalendarIndexEntry {
  date: string;
  record: DailyReviewDay | null;
  eventCount: number;
  iterationCount: number;
  decisionCount: number;
  memoryCount: number;
  theme: string;
  byKind: Record<string, number>;
  samples: EventDayItem[];
}

export interface DailyCalendarIndex {
  byDate: Map<string, DailyCalendarIndexEntry>;
  sortedDates: string[];
  latestDate: string | null;
  earliestDate: string | null;
  hiddenDaysCount: number;
}

export interface DailyCalendarCell {
  date: string;
  dayOfMonth: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  entry: DailyCalendarIndexEntry | null;
  eventCount: number;
  iterationCount: number;
  decisionCount: number;
  memoryCount: number;
  heatLevel: 0 | 1 | 2 | 3;
}

export interface MonthCalendarGrid {
  year: number;
  month: number;
  monthKey: string;
  label: string;
  cells: DailyCalendarCell[];
  activeDays: number;
  totalEvents: number;
  iterationCount: number;
  decisionCount: number;
  memoryCount: number;
}

export interface MonthlySummaryCard {
  monthKey: string;
  year: number;
  month: number;
  label: string;
  leadingEmpty: number;
  activeDays: number;
  totalEvents: number;
  iterationCount: number;
  decisionCount: number;
  memoryCount: number;
  topTheme: string;
  dailyDots: Array<{ date: string; count: number; level: ContributionLevel }>;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatDateKey(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function heatLevelOf(count: number): 0 | 1 | 2 | 3 {
  if (count <= 0) return 0;
  if (count <= 3) return 1;
  if (count <= 15) return 2;
  return 3;
}

/** 获取某个 YYYY-MM-DD 对应的中文星期名（如「周二」）。 */
export function weekdayLabelOf(dateStr: string): string {
  if (!DAY_RE.test(dateStr)) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return WEEKDAY_NAMES[dt.getDay()] ?? '';
}

/** 按月平移（自动处理跨年进退位）。 */
export function shiftYearMonth(
  year: number,
  month: number,
  delta: number
): { year: number; month: number } {
  const zeroBased = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(zeroBased / 12);
  const nextMonth = ((zeroBased % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

/** 将每日三轨复盘记录与服务端全量日聚合索引合并，供按日与按月日历网格共同消费。 */
export function buildDailyCalendarIndex(
  days: readonly DailyReviewDay[],
  eventDays?: EventDaysResult | null
): DailyCalendarIndex {
  const byDate = new Map<string, DailyCalendarIndexEntry>();

  for (const day of days) {
    if (!DAY_RE.test(day.key)) continue;
    byDate.set(day.key, {
      date: day.key,
      record: day,
      eventCount: day.totalEventCount,
      iterationCount: day.iterationEventCount,
      decisionCount: day.decisionEventCount,
      memoryCount: day.memoryEventCount,
      theme: day.theme,
      byKind: { ...(day.byKind ?? {}) },
      samples: [],
    });
  }

  let hiddenDaysCount = 0;
  if (eventDays?.granularity === 'day') {
    hiddenDaysCount = Math.max(0, eventDays.hidden_days ?? 0);
    for (const group of eventDays.groups) {
      if (!DAY_RE.test(group.date) || group.count <= 0) continue;
      const existing = byDate.get(group.date);
      if (existing) {
        const preferServerKinds = group.count >= existing.eventCount;
        if (group.count > existing.eventCount) {
          existing.eventCount = group.count;
        }
        if (
          group.by_kind &&
          Object.keys(group.by_kind).length > 0 &&
          (Object.keys(existing.byKind).length === 0 || preferServerKinds)
        ) {
          existing.byKind = { ...group.by_kind };
        }
        if (group.samples && group.samples.length > 0) {
          existing.samples = [...group.samples];
        }
      } else {
        byDate.set(group.date, {
          date: group.date,
          record: null,
          eventCount: group.count,
          iterationCount: 0,
          decisionCount: 0,
          memoryCount: 0,
          theme: `共 ${group.count} 条记录`,
          byKind: { ...(group.by_kind ?? {}) },
          samples: [...(group.samples ?? [])],
        });
      }
    }
  }

  const sortedDates = Array.from(byDate.keys()).sort();
  return {
    byDate,
    sortedDates,
    earliestDate: sortedDates[0] ?? null,
    latestDate: sortedDates[sortedDates.length - 1] ?? null,
    hiddenDaysCount,
  };
}

/** 将日历索引转换为贡献热力图所需的按日活动统计映射。 */
export function buildDayActivityMap(
  index: DailyCalendarIndex
): Map<string, DayActivityStats> {
  const map = new Map<string, DayActivityStats>();
  for (const [date, entry] of index.byDate) {
    if (entry.eventCount <= 0) continue;
    map.set(
      date,
      Object.keys(entry.byKind).length > 0
        ? { count: entry.eventCount, byKind: entry.byKind }
        : { count: entry.eventCount }
    );
  }
  return map;
}

/** 选定日历初始落点年月：有数据时落在最新活跃月，无数据时落在今日所在月。 */
export function pickInitialCalendarMonth(
  index: DailyCalendarIndex,
  todayStr: string
): { year: number; month: number; selectedDate: string } {
  const anchor = index.latestDate ?? (DAY_RE.test(todayStr) ? todayStr : '2026-12-01');
  const [y, m] = anchor.split('-').map(Number);
  return { year: y, month: m, selectedDate: anchor };
}

/** 构建某年某月的周一优先 7 列月历网格与月度合计。 */
export function buildMonthCalendarGrid(
  year: number,
  month: number,
  index: DailyCalendarIndex,
  todayStr: string
): MonthCalendarGrid {
  const firstOfMonth = new Date(year, month - 1, 1);
  const daysInMonth = new Date(year, month, 0).getDate();
  const mondayBasedStart = (firstOfMonth.getDay() + 6) % 7;
  const totalSlots = mondayBasedStart + daysInMonth <= 35 ? 35 : 42;

  const prev = shiftYearMonth(year, month, -1);
  const daysInPrevMonth = new Date(prev.year, prev.month, 0).getDate();
  const next = shiftYearMonth(year, month, 1);

  const cells: DailyCalendarCell[] = [];
  let activeDays = 0;
  let totalEvents = 0;
  let iterationCount = 0;
  let decisionCount = 0;
  let memoryCount = 0;

  for (let slot = 0; slot < totalSlots; slot += 1) {
    let cellYear = year;
    let cellMonth = month;
    let dayNum = slot - mondayBasedStart + 1;
    let inCurrentMonth = true;

    if (dayNum < 1) {
      cellYear = prev.year;
      cellMonth = prev.month;
      dayNum = daysInPrevMonth + dayNum;
      inCurrentMonth = false;
    } else if (dayNum > daysInMonth) {
      cellYear = next.year;
      cellMonth = next.month;
      dayNum -= daysInMonth;
      inCurrentMonth = false;
    }

    const date = formatDateKey(cellYear, cellMonth, dayNum);
    const entry = index.byDate.get(date) ?? null;
    const count = entry?.eventCount ?? 0;
    const iter = entry?.iterationCount ?? 0;
    const dec = entry?.decisionCount ?? 0;
    const mem = entry?.memoryCount ?? 0;

    if (inCurrentMonth && count > 0) {
      activeDays += 1;
      totalEvents += count;
      iterationCount += iter;
      decisionCount += dec;
      memoryCount += mem;
    }

    cells.push({
      date,
      dayOfMonth: dayNum,
      inCurrentMonth,
      isToday: date === todayStr,
      entry,
      eventCount: count,
      iterationCount: iter,
      decisionCount: dec,
      memoryCount: mem,
      heatLevel: heatLevelOf(count),
    });
  }

  return {
    year,
    month,
    monthKey: `${year}-${pad2(month)}`,
    label: `${year}年${month}月`,
    cells,
    activeDays,
    totalEvents,
    iterationCount,
    decisionCount,
    memoryCount,
  };
}

/** 构建某自然年 1–12 月的月度汇总卡片与周对齐每日热力点阵。 */
export function buildYearMonthsGrid(
  year: number,
  index: DailyCalendarIndex
): MonthlySummaryCard[] {
  const yearPrefix = `${year}-`;
  const yearCounts: number[] = [];
  for (const [date, entry] of index.byDate) {
    if (date.startsWith(yearPrefix) && entry.eventCount > 0) {
      yearCounts.push(entry.eventCount);
    }
  }
  const thresholds = computeContributionThresholds(yearCounts);

  const cards: MonthlySummaryCard[] = [];
  for (let month = 1; month <= 12; month += 1) {
    const monthKey = `${year}-${pad2(month)}`;
    const firstOfMonth = new Date(year, month - 1, 1);
    const leadingEmpty = (firstOfMonth.getDay() + 6) % 7;
    const daysInMonth = new Date(year, month, 0).getDate();
    let activeDays = 0;
    let totalEvents = 0;
    let iterationCount = 0;
    let decisionCount = 0;
    let memoryCount = 0;
    let topDayCount = -1;
    let topTheme = '';
    const dailyDots: Array<{ date: string; count: number; level: ContributionLevel }> = [];

    for (let day = 1; day <= daysInMonth; day += 1) {
      const date = formatDateKey(year, month, day);
      const entry = index.byDate.get(date);
      const count = entry?.eventCount ?? 0;
      if (count > 0 && entry) {
        activeDays += 1;
        totalEvents += count;
        iterationCount += entry.iterationCount;
        decisionCount += entry.decisionCount;
        memoryCount += entry.memoryCount;
        if (count >= topDayCount && entry.theme) {
          topDayCount = count;
          topTheme = entry.theme;
        }
      }
      dailyDots.push({ date, count, level: contributionLevelOf(count, thresholds) });
    }

    cards.push({
      monthKey,
      year,
      month,
      label: `${month}月`,
      leadingEmpty,
      activeDays,
      totalEvents,
      iterationCount,
      decisionCount,
      memoryCount,
      topTheme,
      dailyDots,
    });
  }
  return cards;
}

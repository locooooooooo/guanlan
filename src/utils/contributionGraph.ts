const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;
const FALLBACK_THRESHOLDS: [number, number, number] = [2, 6, 15];
const WEEKDAY_NAMES = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'] as const;

export type ContributionLevel = 0 | 1 | 2 | 3 | 4;

export type ActivityKindBucket = 'added' | 'modified' | 'organized' | 'removed' | 'decision';

export interface ActivityKindBreakdown {
  added: number;
  modified: number;
  organized: number;
  removed: number;
  decision: number;
  total: number;
}

export interface DayActivityStats {
  count: number;
  byKind?: Record<string, number>;
}

export interface EventKindDisplayMeta {
  label: string;
  shortTag: string;
  bucket: ActivityKindBucket;
}

export interface ContributionCell {
  date: string;
  weekday: number;
  count: number;
  level: ContributionLevel;
  inRange: boolean;
  isToday: boolean;
  isFuture: boolean;
  breakdown: ActivityKindBreakdown | null;
}

export interface ContributionWeekColumn {
  weekKey: string;
  cells: ContributionCell[];
}

export interface ContributionMonthLabel {
  colIndex: number;
  label: string;
}

export interface ContributionGridModel {
  columns: ContributionWeekColumn[];
  monthLabels: ContributionMonthLabel[];
  totalEvents: number;
  activeDays: number;
  currentStreak: number;
  longestStreak: number;
  breakdown: ActivityKindBreakdown;
  startDate: string;
  endDate: string;
  truncatedEarlier: boolean;
  hiddenDaysCount: number;
}

function dayToUtcMs(day: string): number | null {
  if (!DAY_RE.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return null;
  const ms = Date.UTC(y, m - 1, d);
  return utcMsToDay(ms) === day ? ms : null;
}

function utcMsToDay(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function weekdayMon0(utcMs: number): number {
  return (new Date(utcMs).getUTCDay() + 6) % 7;
}

function emptyBreakdown(): ActivityKindBreakdown {
  return { added: 0, modified: 0, organized: 0, removed: 0, decision: 0, total: 0 };
}

function addBreakdown(target: ActivityKindBreakdown, source: ActivityKindBreakdown): void {
  target.added += source.added;
  target.modified += source.modified;
  target.organized += source.organized;
  target.removed += source.removed;
  target.decision += source.decision;
  target.total += source.total;
}

/** 将事件类型归入 GitHub 风格五大变更桶（新增/修改/整理/移除/决策）。 */
export function classifyEventKindBucket(kind: string): ActivityKindBucket {
  switch (kind) {
    case 'appeared':
    case 'discovered':
    case 'workspace_baseline':
      return 'added';
    case 'modified':
    case 'read_recovered':
      return 'modified';
    case 'file_renamed':
    case 'file_moved':
    case 'moved_or_copied':
      return 'organized';
    case 'file_trashed':
    case 'missing':
    case 'read_error':
      return 'removed';
    case 'decision_raised':
    case 'decision_changed':
      return 'decision';
    default:
      return 'modified';
  }
}

/** 返回事件类型的中文标签、短徽标与归桶。 */
export function eventKindDisplayMeta(kind: string): EventKindDisplayMeta {
  switch (kind) {
    case 'appeared':
      return { label: '新增', shortTag: '新增', bucket: 'added' };
    case 'discovered':
      return { label: '首次基线', shortTag: '基线', bucket: 'added' };
    case 'workspace_baseline':
      return { label: '首次纳入', shortTag: '基线', bucket: 'added' };
    case 'modified':
      return { label: '内容修改', shortTag: '修改', bucket: 'modified' };
    case 'read_recovered':
      return { label: '读取恢复', shortTag: '恢复', bucket: 'modified' };
    case 'file_renamed':
      return { label: '重命名', shortTag: '重命名', bucket: 'organized' };
    case 'file_moved':
      return { label: '移动路径', shortTag: '移动', bucket: 'organized' };
    case 'moved_or_copied':
      return { label: '副本迁移', shortTag: '迁移', bucket: 'organized' };
    case 'file_trashed':
      return { label: '移入回收站', shortTag: '移除', bucket: 'removed' };
    case 'missing':
      return { label: '路径缺失', shortTag: '缺失', bucket: 'removed' };
    case 'read_error':
      return { label: '读取异常', shortTag: '异常', bucket: 'removed' };
    case 'decision_raised':
      return { label: '提出决策', shortTag: '决策', bucket: 'decision' };
    case 'decision_changed':
      return { label: '决策更新', shortTag: '拍板', bucket: 'decision' };
    default:
      return { label: kind || '变更', shortTag: '变更', bucket: 'modified' };
  }
}

/** 按五大变更桶汇总事件类型计数。 */
export function summarizeKinds(
  byKind?: Readonly<Record<string, number>> | null
): ActivityKindBreakdown {
  const result = emptyBreakdown();
  if (!byKind) return result;
  for (const [kind, rawCount] of Object.entries(byKind)) {
    const count = typeof rawCount === 'number' && Number.isFinite(rawCount) ? Math.max(0, Math.floor(rawCount)) : 0;
    if (count === 0) continue;
    const bucket = classifyEventKindBucket(kind);
    result[bucket] += count;
    result.total += count;
  }
  return result;
}

/** 基于非零活跃日分布计算四分位阈值，样本不足或全等时回退固定档位。 */
export function computeContributionThresholds(counts: readonly number[]): [number, number, number] {
  const nonZero = counts
    .filter((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)
    .map((n) => Math.floor(n))
    .sort((a, b) => a - b);
  if (nonZero.length < 4) return [...FALLBACK_THRESHOLDS];
  const last = nonZero.length - 1;
  const t1 = Math.max(1, nonZero[Math.floor(last * 0.25)]);
  const t2 = Math.max(t1, nonZero[Math.floor(last * 0.5)]);
  const t3 = Math.max(t2, nonZero[Math.floor(last * 0.75)]);
  if (t1 === t2 && t2 === t3) return [...FALLBACK_THRESHOLDS];
  return [t1, t2, t3];
}

/** 根据阈值将单日计数映射为 0..4 五档贡献热力级别。 */
export function contributionLevelOf(
  count: number,
  thresholds: readonly [number, number, number]
): ContributionLevel {
  if (!Number.isFinite(count) || count <= 0) return 0;
  if (count <= thresholds[0]) return 1;
  if (count <= thresholds[1]) return 2;
  if (count <= thresholds[2]) return 3;
  return 4;
}

function buildMonthLabels(columns: readonly ContributionWeekColumn[]): ContributionMonthLabel[] {
  const raw: ContributionMonthLabel[] = [];
  for (let colIndex = 0; colIndex < columns.length; colIndex += 1) {
    const firstDayCell = columns[colIndex].cells.find((c) => c.inRange && c.date.endsWith('-01'));
    if (firstDayCell) {
      raw.push({ colIndex, label: `${Number(firstDayCell.date.slice(5, 7))}月` });
    }
  }
  if (columns.length > 0 && !raw.some((l) => l.colIndex === 0)) {
    const firstInRange = columns[0].cells.find((c) => c.inRange);
    if (firstInRange) {
      raw.unshift({ colIndex: 0, label: `${Number(firstInRange.date.slice(5, 7))}月` });
    }
  }
  const filtered: ContributionMonthLabel[] = [];
  for (const item of raw) {
    const prev = filtered[filtered.length - 1];
    if (prev && item.colIndex - prev.colIndex < 2) {
      if (prev.colIndex === 0) {
        filtered[filtered.length - 1] = item;
      }
      continue;
    }
    filtered.push(item);
  }
  return filtered;
}

function finalizeGridModel(input: {
  rawColumns: Array<{
    weekKey: string;
    cells: Array<{
      date: string;
      weekday: number;
      inRange: boolean;
      isToday: boolean;
      isFuture: boolean;
      count: number;
      breakdown: ActivityKindBreakdown | null;
    }>;
  }>;
  startDate: string;
  endDate: string;
  todayStr: string;
  includeCurrentStreak: boolean;
  hiddenDaysCount: number;
}): ContributionGridModel {
  const inRangeCounts: number[] = [];
  for (const col of input.rawColumns) {
    for (const cell of col.cells) {
      if (cell.inRange && cell.count > 0) inRangeCounts.push(cell.count);
    }
  }
  const thresholds = computeContributionThresholds(inRangeCounts);

  let totalEvents = 0;
  let activeDays = 0;
  let longestStreak = 0;
  let running = 0;
  const totalBreakdown = emptyBreakdown();
  const inRangeChronological: Array<{ date: string; count: number }> = [];

  const columns: ContributionWeekColumn[] = input.rawColumns.map((col) => ({
    weekKey: col.weekKey,
    cells: col.cells.map((cell) => {
      const level = cell.inRange ? contributionLevelOf(cell.count, thresholds) : 0;
      if (cell.inRange) {
        inRangeChronological.push({ date: cell.date, count: cell.count });
        if (cell.count > 0) {
          activeDays += 1;
          totalEvents += cell.count;
          running += 1;
          if (running > longestStreak) longestStreak = running;
        } else {
          running = 0;
        }
        if (cell.breakdown) {
          addBreakdown(totalBreakdown, cell.breakdown);
        }
      }
      return {
        date: cell.date,
        weekday: cell.weekday,
        count: cell.count,
        level,
        inRange: cell.inRange,
        isToday: cell.isToday,
        isFuture: cell.isFuture,
        breakdown: cell.breakdown,
      };
    }),
  }));

  let currentStreak = 0;
  if (input.includeCurrentStreak && inRangeChronological.length > 0) {
    let idx = inRangeChronological.length - 1;
    if (inRangeChronological[idx].date === input.todayStr && inRangeChronological[idx].count === 0) {
      idx -= 1;
    }
    while (idx >= 0 && inRangeChronological[idx].count > 0) {
      currentStreak += 1;
      idx -= 1;
    }
  }

  return {
    columns,
    monthLabels: buildMonthLabels(columns),
    totalEvents,
    activeDays,
    currentStreak,
    longestStreak,
    breakdown: totalBreakdown,
    startDate: input.startDate,
    endDate: input.endDate,
    truncatedEarlier: input.hiddenDaysCount > 0,
    hiddenDaysCount: input.hiddenDaysCount,
  };
}

/** 构建截至 todayStr 的近 N 周滚动 GitHub 贡献热力网格（周一为首行）。 */
export function buildRollingContributionGrid(input: {
  dayMap: ReadonlyMap<string, DayActivityStats>;
  weeks: number;
  todayStr: string;
  hiddenDaysCount?: number;
}): ContributionGridModel {
  const safeToday = dayToUtcMs(input.todayStr) !== null ? input.todayStr : utcMsToDay(Date.now());
  const todayMs = dayToUtcMs(safeToday)!;
  const weeks = Math.max(1, Math.floor(input.weeks));
  const lastMondayMs = todayMs - weekdayMon0(todayMs) * MS_PER_DAY;
  const firstMondayMs = lastMondayMs - (weeks - 1) * 7 * MS_PER_DAY;

  const rawColumns = [];
  for (let col = 0; col < weeks; col += 1) {
    const colStartMs = firstMondayMs + col * 7 * MS_PER_DAY;
    const weekKey = utcMsToDay(colStartMs);
    const cells = [];
    for (let wd = 0; wd < 7; wd += 1) {
      const cellDate = utcMsToDay(colStartMs + wd * MS_PER_DAY);
      const isFuture = cellDate > safeToday;
      const inRange = !isFuture;
      const stats = inRange ? input.dayMap.get(cellDate) : undefined;
      const count = stats && stats.count > 0 ? Math.floor(stats.count) : 0;
      const breakdown = inRange && stats?.byKind ? summarizeKinds(stats.byKind) : null;
      cells.push({
        date: cellDate,
        weekday: wd,
        inRange,
        isToday: cellDate === safeToday,
        isFuture,
        count,
        breakdown,
      });
    }
    rawColumns.push({ weekKey, cells });
  }

  return finalizeGridModel({
    rawColumns,
    startDate: utcMsToDay(firstMondayMs),
    endDate: safeToday,
    todayStr: safeToday,
    includeCurrentStreak: true,
    hiddenDaysCount: Math.max(0, Math.floor(input.hiddenDaysCount ?? 0)),
  });
}

/** 构建指定自然年的完整 52–53 周 GitHub 贡献热力网格。 */
export function buildCalendarYearContributionGrid(input: {
  dayMap: ReadonlyMap<string, DayActivityStats>;
  year: number;
  todayStr: string;
  hiddenDaysCount?: number;
}): ContributionGridModel {
  const safeToday = dayToUtcMs(input.todayStr) !== null ? input.todayStr : utcMsToDay(Date.now());
  const year = Math.floor(input.year);
  const jan1Ms = Date.UTC(year, 0, 1);
  const dec31Ms = Date.UTC(year, 11, 31);
  const firstMondayMs = jan1Ms - weekdayMon0(jan1Ms) * MS_PER_DAY;
  const lastSundayMs = dec31Ms + (6 - weekdayMon0(dec31Ms)) * MS_PER_DAY;
  const weeks = Math.round((lastSundayMs - firstMondayMs) / MS_PER_DAY + 1) / 7;
  const yearPrefix = `${year}-`;

  const rawColumns = [];
  for (let col = 0; col < weeks; col += 1) {
    const colStartMs = firstMondayMs + col * 7 * MS_PER_DAY;
    const weekKey = utcMsToDay(colStartMs);
    const cells = [];
    for (let wd = 0; wd < 7; wd += 1) {
      const cellDate = utcMsToDay(colStartMs + wd * MS_PER_DAY);
      const inYear = cellDate.startsWith(yearPrefix);
      const isFuture = cellDate > safeToday;
      const inRange = inYear && !isFuture;
      const stats = inRange ? input.dayMap.get(cellDate) : undefined;
      const count = stats && stats.count > 0 ? Math.floor(stats.count) : 0;
      const breakdown = inRange && stats?.byKind ? summarizeKinds(stats.byKind) : null;
      cells.push({
        date: cellDate,
        weekday: wd,
        inRange,
        isToday: cellDate === safeToday,
        isFuture,
        count,
        breakdown,
      });
    }
    rawColumns.push({ weekKey, cells });
  }

  return finalizeGridModel({
    rawColumns,
    startDate: `${year}-01-01`,
    endDate: `${year}-12-31`,
    todayStr: safeToday,
    includeCurrentStreak: Number(safeToday.slice(0, 4)) === year,
    hiddenDaysCount: Math.max(0, Math.floor(input.hiddenDaysCount ?? 0)),
  });
}

/** 从活跃日期与今日日期中提取可选年份（去重降序）。 */
export function availableContributionYears(dates: readonly string[], todayStr: string): number[] {
  const years = new Set<number>();
  if (DAY_RE.test(todayStr)) {
    years.add(Number(todayStr.slice(0, 4)));
  }
  for (const d of dates) {
    if (!DAY_RE.test(d)) continue;
    years.add(Number(d.slice(0, 4)));
  }
  return Array.from(years).sort((a, b) => b - a);
}

/** 格式化单日贡献方格的悬停说明文案。 */
export function formatContributionTooltip(cell: ContributionCell): string {
  const wdName = WEEKDAY_NAMES[cell.weekday] ?? '';
  const datePart = wdName ? `${cell.date}（${wdName}）` : cell.date;
  if (cell.isFuture) return `${datePart} · 未来日期`;
  if (!cell.inRange) return `${datePart} · 范围外`;
  if (cell.count <= 0) return `${datePart} · 无记录`;
  const parts: string[] = [];
  if (cell.breakdown && cell.breakdown.total > 0) {
    if (cell.breakdown.modified > 0) parts.push(`修改 ${cell.breakdown.modified}`);
    if (cell.breakdown.added > 0) parts.push(`新增 ${cell.breakdown.added}`);
    if (cell.breakdown.organized > 0) parts.push(`整理 ${cell.breakdown.organized}`);
    if (cell.breakdown.decision > 0) parts.push(`决策 ${cell.breakdown.decision}`);
    if (cell.breakdown.removed > 0) parts.push(`移除 ${cell.breakdown.removed}`);
  }
  return parts.length > 0
    ? `${datePart} · ${cell.count} 条记录（${parts.join(' · ')}）`
    : `${datePart} · ${cell.count} 条记录`;
}

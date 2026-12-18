import type { DispatchSummaryDto, EventDaysResult } from '../services/apiTypes';
import type { DecisionAssertion, FileRecord } from '../types/guanlan';
import { isNoiseFilePath, semanticRoleOfPath } from './assetRoles';
import type { DailyReviewDay } from './dailyReview';
import { displayLabelWithFallback } from './displayText';
import { decisionStallDays } from './homeBrief';
import { stripCommitPrefix } from './focusBubbles';
import type { MemoryRule, MemoryRuleWall } from './memoryRules';
import type { WorkBurst } from './sessionBursts';
import { DECIDED_DECISION_STATUSES, isUnresolvedDecision } from './stateProjection';
import { localDay } from './timeFormat';

export type CalendarViewMode = 'day' | 'month';
export type WallCalendarFilter = 'all' | 'decisions' | 'memory';

export interface ActiveDaySummary {
  date: string;
  monthDayLabel: string;
  burstCount: number;
  resolvedDecisionCount: number;
  memoryCount: number;
  eventCount: number;
  dailySign: string;
  pulseStrength: 0 | 1 | 2 | 3;
}

export interface DeskPendingDecisionItem {
  decisionId: string;
  question: string;
  status: string;
  options: string[];
  recommendation: string;
  impactCount: number;
  conflictNote: string;
  sourcePath: string;
  sourceFileId: string;
  originDay: string | null;
  originMonthDay: string | null;
  isCarriedOver: boolean;
  stallDays: number | null;
}

export interface DeskResolvedDecisionItem {
  decisionId: string;
  question: string;
  decisionText: string;
  confirmer: string;
  confirmedDay: string;
  sourcePath: string;
}

export interface DeskMemoryItem {
  key: string;
  text: string;
  fileId: string;
  path: string;
  line: number | null;
  date: string;
  originLabel: string;
}

export interface DeskCoreDocItem {
  fileId: string;
  title: string;
  relativePath: string;
  roleLabel: string;
}

export interface DeskDayPageModel {
  selectedDate: string;
  todayKey: string;
  isToday: boolean;
  monthLabel: string;
  dayNumberLabel: string;
  weekdayLabel: string;
  summaryLine: string;
  pendingDecisions: DeskPendingDecisionItem[];
  resolvedDecisions: DeskResolvedDecisionItem[];
  bursts: WorkBurst[];
  newMemories: DeskMemoryItem[];
  dispatches: DispatchSummaryDto[];
  runningDispatches: DispatchSummaryDto[];
  totalActivePrinciplesCount: number;
  serverEventCountForDay: number;
  isPeacefulEmpty: boolean;
  prevActiveDay: ActiveDaySummary | null;
  nextActiveDay: ActiveDaySummary | null;
  coreDocuments: DeskCoreDocItem[];
}

export interface MonthRibbonDay {
  date: string;
  dayNumber: number;
  hasIteration: boolean;
  hasDecision: boolean;
  hasMemory: boolean;
  isToday: boolean;
  isSelected: boolean;
}

export interface WallCalendarCell {
  date: string;
  dayOfMonth: number;
  inCurrentMonth: boolean;
  isToday: boolean;
  burstCount: number;
  resolvedDecisionCount: number;
  memoryCount: number;
  eventCount: number;
  dailySign: string;
  pulseStrength: 0 | 1 | 2 | 3;
}

export interface WallMonthModel {
  year: number;
  month: number;
  monthLabel: string;
  ribbonDays: MonthRibbonDay[];
  cells: WallCalendarCell[];
  monthStats: {
    activeDays: number;
    totalBursts: number;
    resolvedDecisionCount: number;
    memoryCount: number;
  };
}

const WEEKDAY_FULL = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
] as const;

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatYmd(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function decisionOriginDay(d: DecisionAssertion): string | null {
  const days = d.evidences
    .map((ev) => localDay(ev.observed_at))
    .filter((day) => DAY_KEY_RE.test(day))
    .sort();
  return days[0] ?? null;
}

function decisionConfirmedDay(d: DecisionAssertion): string | null {
  const confirmed = d.confirmationBasis?.confirmedAt
    ? localDay(d.confirmationBasis.confirmedAt)
    : '';
  if (DAY_KEY_RE.test(confirmed)) return confirmed;
  const fallback = d.evidences[0]?.observed_at ? localDay(d.evidences[0].observed_at) : '';
  return DAY_KEY_RE.test(fallback) ? fallback : null;
}

function burstLocalDay(burst: WorkBurst): string {
  const raw = burst.endedAt || burst.startedAt || burst.day;
  const d = localDay(raw);
  if (DAY_KEY_RE.test(d)) return d;
  return DAY_KEY_RE.test(burst.day) ? burst.day : '';
}

function pulseStrengthOf(burstCount: number, eventCount: number): 0 | 1 | 2 | 3 {
  const weight = burstCount > 0 ? burstCount : eventCount > 0 ? Math.ceil(eventCount / 4) : 0;
  if (weight <= 0) return 0;
  if (weight === 1) return 1;
  if (weight <= 3) return 2;
  return 3;
}

function monthDayShort(dateStr: string): string {
  if (!DAY_KEY_RE.test(dateStr)) return dateStr;
  const [, m, d] = dateStr.split('-').map(Number);
  return `${m}月${d}日`;
}

function monthDayDash(dateStr: string | null): string | null {
  if (!dateStr || !DAY_KEY_RE.test(dateStr)) return null;
  return dateStr.slice(5);
}

function pickCoreDocuments(files: readonly FileRecord[], limit = 3): DeskCoreDocItem[] {
  const scored: Array<{ item: DeskCoreDocItem; rank: number }> = [];
  for (const file of files) {
    if (isNoiseFilePath(file.relative_path)) continue;
    const role = semanticRoleOfPath(file.relative_path, file.format);
    let rank = 4;
    let roleLabel = '卷宗';
    if (role === 'memory') {
      rank = 0;
      roleLabel = '长期记忆';
    } else if (role === 'contract') {
      rank = 1;
      roleLabel = '架构与契约';
    } else if (role === 'decision') {
      rank = 2;
      roleLabel = '决策档案';
    } else if (role === 'business') {
      rank = 3;
      roleLabel = '业务文档';
    } else {
      continue;
    }
    scored.push({
      rank,
      item: {
        fileId: file.file_id,
        title: file.title || file.relative_path.split('/').pop() || file.file_id,
        relativePath: file.relative_path,
        roleLabel,
      },
    });
  }
  scored.sort((a, b) => a.rank - b.rank || a.item.relativePath.localeCompare(b.item.relativePath));
  return scored.slice(0, limit).map((s) => s.item);
}

/** 返回本地时区今天的 YYYY-MM-DD 日期键。 */
export function localTodayKey(now = new Date()): string {
  return formatYmd(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/** 返回某个 YYYY-MM-DD 对应的完整中文星期名（如「星期一」）。 */
export function fullWeekdayLabelOf(dateStr: string): string {
  if (!DAY_KEY_RE.test(dateStr)) return '';
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  return WEEKDAY_FULL[dt.getDay()] ?? '';
}

/** 提取确定性的「当日日签」（去提交前缀与装饰符号，严格截断至 ≤ maxChars 字）。 */
export function extractDailySign(raw: string, maxChars = 12): string {
  const stripped = stripCommitPrefix(raw)
    .replace(/[`*_#[\]()（）<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return '';
  const withoutTrailingPunct = stripped.replace(/[：:；;，,。.!！?？—\-]+$/, '').trim();
  const chars = Array.from(withoutTrailingPunct || stripped);
  if (chars.length <= maxChars) return chars.join('');
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

/** 汇总所有存在实质活动（回合、拍板、记忆或服务端事件）的活跃日索引。 */
export function buildActiveDaysIndex(input: {
  bursts: readonly WorkBurst[];
  decisions: readonly DecisionAssertion[];
  ruleWall: MemoryRuleWall;
  reviewDays?: readonly DailyReviewDay[];
  eventDays?: EventDaysResult | null;
}): ActiveDaySummary[] {
  const map = new Map<
    string,
    {
      bursts: WorkBurst[];
      resolved: DecisionAssertion[];
      memories: string[];
      eventCount: number;
      fallbackHeadline: string;
    }
  >();

  const ensure = (date: string) => {
    let cur = map.get(date);
    if (!cur) {
      cur = { bursts: [], resolved: [], memories: [], eventCount: 0, fallbackHeadline: '' };
      map.set(date, cur);
    }
    return cur;
  };

  for (const b of input.bursts) {
    const d = burstLocalDay(b);
    if (!d) continue;
    ensure(d).bursts.push(b);
  }

  for (const dec of input.decisions) {
    if (dec.isCandidateOnly || !DECIDED_DECISION_STATUSES.includes(dec.status)) continue;
    const d = decisionConfirmedDay(dec);
    if (!d) continue;
    ensure(d).resolved.push(dec);
  }

  for (const rule of input.ruleWall.rules) {
    if (rule.deprecated || !rule.date || !DAY_KEY_RE.test(rule.date)) continue;
    ensure(rule.date).memories.push(rule.text);
  }

  for (const dayRec of input.reviewDays ?? []) {
    if (!DAY_KEY_RE.test(dayRec.key)) continue;
    const entry = ensure(dayRec.key);
    entry.eventCount = Math.max(entry.eventCount, dayRec.totalEventCount);
    if (dayRec.memory.length > 0 && entry.memories.length === 0) {
      for (const m of dayRec.memory) {
        entry.memories.push(m.title);
      }
    }
    if (!entry.fallbackHeadline && dayRec.theme) {
      entry.fallbackHeadline = dayRec.theme;
    }
  }

  for (const grp of input.eventDays?.groups ?? []) {
    if (!DAY_KEY_RE.test(grp.date) || grp.count <= 0) continue;
    const entry = ensure(grp.date);
    entry.eventCount = Math.max(entry.eventCount, grp.count);
    if (!entry.fallbackHeadline && grp.samples?.[0]?.headline) {
      entry.fallbackHeadline = grp.samples[0].headline;
    }
  }

  const out: ActiveDaySummary[] = [];
  for (const [date, item] of map.entries()) {
    const burstCount = item.bursts.length;
    const resolvedDecisionCount = item.resolved.length;
    const memoryCount = item.memories.length;
    const eventCount = item.eventCount;
    if (burstCount === 0 && resolvedDecisionCount === 0 && memoryCount === 0 && eventCount === 0) {
      continue;
    }
    const signSource =
      item.bursts[0]?.headline ||
      item.resolved[0]?.question ||
      item.memories[0] ||
      item.fallbackHeadline ||
      `${monthDayShort(date)}记录`;
    out.push({
      date,
      monthDayLabel: monthDayShort(date),
      burstCount,
      resolvedDecisionCount,
      memoryCount,
      eventCount,
      dailySign: extractDailySign(signSource, 12),
      pulseStrength: pulseStrengthOf(burstCount, eventCount),
    });
  }

  out.sort((a, b) => a.date.localeCompare(b.date));
  return out;
}

/** 仅跨越有内容的工作日定位紧邻的前后活跃日（自动跳过空白周末）。 */
export function findAdjacentActiveDays(
  activeDays: readonly ActiveDaySummary[],
  selectedDate: string
): { prevActiveDay: ActiveDaySummary | null; nextActiveDay: ActiveDaySummary | null } {
  let prevActiveDay: ActiveDaySummary | null = null;
  let nextActiveDay: ActiveDaySummary | null = null;
  for (const item of activeDays) {
    if (item.date < selectedDate) {
      if (!prevActiveDay || item.date > prevActiveDay.date) {
        prevActiveDay = item;
      }
    } else if (item.date > selectedDate) {
      if (!nextActiveDay || item.date < nextActiveDay.date) {
        nextActiveDay = item;
      }
    }
  }
  return { prevActiveDay, nextActiveDay };
}

/**
 * 构建案头单页台历视图模型：
 * 严格执行时间诚实法则——工作回合与新立记忆按自然日精确过滤，绝不拿旧日冒充今天；
 * 今日页置顶全部未决待拍板并标注历史遗留来源日，全部清零且无提交时呈现「今日清平」。
 */
export function buildDeskDayPageModel(input: {
  selectedDate: string;
  todayKey?: string;
  files: readonly FileRecord[];
  bursts: readonly WorkBurst[];
  decisions: readonly DecisionAssertion[];
  ruleWall: MemoryRuleWall;
  reviewDays?: readonly DailyReviewDay[];
  eventDays?: EventDaysResult | null;
  dispatches?: readonly DispatchSummaryDto[];
  recentlyResolvedIds?: ReadonlySet<string>;
  nowMs?: number;
}): DeskDayPageModel {
  const todayKey = input.todayKey ?? localTodayKey();
  const isToday = input.selectedDate === todayKey;
  const nowMs = input.nowMs ?? Date.now();
  const [, mRaw, dRaw] = input.selectedDate.split('-');
  const monthNum = Number(mRaw || 1);

  const dayBursts = input.bursts.filter((b) => burstLocalDay(b) === input.selectedDate);

  const pendingDecisions: DeskPendingDecisionItem[] = [];
  const resolvedDecisions: DeskResolvedDecisionItem[] = [];
  for (const dec of input.decisions) {
    if (dec.isCandidateOnly) continue;
    if (isUnresolvedDecision(dec) && !input.recentlyResolvedIds?.has(dec.decision_id)) {
      const origin = decisionOriginDay(dec);
      if (isToday || origin === input.selectedDate) {
        const primary = dec.evidences[0];
        const { stallDays } = decisionStallDays(dec, nowMs);
        const isCarriedOver = Boolean(isToday && origin && origin < todayKey);
        pendingDecisions.push({
          decisionId: dec.decision_id,
          question: displayLabelWithFallback(dec.question, {
            fileName: primary?.relative_path?.split('/').pop() ?? null,
          }),
          status: dec.status,
          options: dec.options,
          recommendation: dec.recommendation,
          impactCount: dec.impactBlocked.length + dec.impactAllowed.length,
          conflictNote: dec.status === '来源不一致' ? '存在多处依据表述冲突' : '',
          sourcePath: primary?.relative_path ?? '',
          sourceFileId: primary?.file_id ?? '',
          originDay: origin,
          originMonthDay: monthDayDash(origin),
          isCarriedOver,
          stallDays,
        });
      }
    } else if (DECIDED_DECISION_STATUSES.includes(dec.status)) {
      const confirmedDay = decisionConfirmedDay(dec);
      if (confirmedDay === input.selectedDate) {
        const primary = dec.evidences[0];
        resolvedDecisions.push({
          decisionId: dec.decision_id,
          question: dec.question,
          decisionText: dec.confirmationBasis?.recordText || dec.question,
          confirmer: dec.confirmationBasis?.confirmer || '已定案',
          confirmedDay,
          sourcePath: primary?.relative_path ?? '',
        });
      }
    }
  }

  const seenMemKeys = new Set<string>();
  const newMemories: DeskMemoryItem[] = [];
  for (const rule of input.ruleWall.rules as readonly MemoryRule[]) {
    if (rule.deprecated || rule.date !== input.selectedDate) continue;
    seenMemKeys.add(rule.key);
    newMemories.push({
      key: rule.key,
      text: rule.text,
      fileId: rule.fileId,
      path: rule.path,
      line: rule.line,
      date: rule.date,
      originLabel: isToday ? '源自今日记忆载体' : `记录于 ${rule.date}`,
    });
  }
  const dayReview = (input.reviewDays ?? []).find((d) => d.key === input.selectedDate);
  if (dayReview) {
    for (const mem of dayReview.memory) {
      const k = `${mem.fileId}#${input.selectedDate}`;
      if (seenMemKeys.has(k) || newMemories.some((m) => m.fileId === mem.fileId)) continue;
      seenMemKeys.add(k);
      newMemories.push({
        key: k,
        text: `${mem.title}（${mem.kind}）`,
        fileId: mem.fileId,
        path: mem.title,
        line: null,
        date: input.selectedDate,
        originLabel: isToday ? '今日更新记忆卷宗' : `${input.selectedDate} 更新`,
      });
    }
  }

  const dayDispatches = (input.dispatches ?? []).filter((d) => {
    if (isToday) {
      return d.status === 'ready_for_review' || d.status === 'suspended_hitl';
    }
    return localDay(new Date(d.updated_at_ms).toISOString()) === input.selectedDate;
  });

  const runningDispatches = isToday
    ? (input.dispatches ?? []).filter((d) => d.status === 'in_progress')
    : [];

  const serverEventCountForDay =
    input.eventDays?.groups?.find((g) => g.date === input.selectedDate)?.count ?? 0;

  const activeDays = buildActiveDaysIndex({
    bursts: input.bursts,
    decisions: input.decisions,
    ruleWall: input.ruleWall,
    reviewDays: input.reviewDays,
    eventDays: input.eventDays,
  });
  const { prevActiveDay, nextActiveDay } = findAdjacentActiveDays(activeDays, input.selectedDate);

  const hasAnyContent =
    pendingDecisions.length > 0 ||
    resolvedDecisions.length > 0 ||
    dayBursts.length > 0 ||
    newMemories.length > 0 ||
    dayDispatches.length > 0 ||
    runningDispatches.length > 0;
  const isPeacefulEmpty = isToday && !hasAnyContent && serverEventCountForDay === 0;

  let summaryLine: string;
  if (isPeacefulEmpty) {
    summaryLine = '今日清平 · 案头无阻塞卡点，智能体今日尚无新提交。';
  } else if (isToday) {
    const parts: string[] = [];
    if (runningDispatches.length > 0) {
      parts.push(`Orca 正在 ${runningDispatches.length} 个独立沙盒中推进任务`);
    } else if (dayBursts.length > 0) {
      parts.push(`智能体今日完成 ${dayBursts.length} 个工作回合`);
    } else {
      parts.push('智能体今日尚无新工作回合');
    }
    if (pendingDecisions.length > 0) parts.push(`当前有 ${pendingDecisions.length} 项待你拍板`);
    else if (dayDispatches.length > 0) parts.push(`有 ${dayDispatches.length} 份任务单待验看`);
    else if (runningDispatches.length === 0) parts.push('当前无阻塞卡点');
    summaryLine = `${parts.join('，')}。`;
  } else {
    const parts: string[] = [];
    if (dayBursts.length > 0) parts.push(`${dayBursts.length} 个工作回合`);
    if (resolvedDecisions.length > 0) parts.push(`${resolvedDecisions.length} 项拍板定案`);
    if (newMemories.length > 0) parts.push(`${newMemories.length} 条新立记忆`);
    summaryLine =
      parts.length > 0
        ? `${monthDayShort(input.selectedDate)}存档：${parts.join(' · ')}。`
        : serverEventCountForDay > 0
          ? `${monthDayShort(input.selectedDate)}存在 ${serverEventCountForDay} 条历史索引变更。`
          : `${monthDayShort(input.selectedDate)}无工程迭代与拍板记录。`;
  }

  return {
    selectedDate: input.selectedDate,
    todayKey,
    isToday,
    monthLabel: `${monthNum}月`,
    dayNumberLabel: dRaw || '01',
    weekdayLabel: fullWeekdayLabelOf(input.selectedDate),
    summaryLine,
    pendingDecisions,
    resolvedDecisions,
    bursts: dayBursts,
    newMemories,
    dispatches: dayDispatches,
    runningDispatches,
    totalActivePrinciplesCount: input.ruleWall.activeCount,
    serverEventCountForDay,
    isPeacefulEmpty,
    prevActiveDay,
    nextActiveDay,
    coreDocuments: pickCoreDocuments(input.files, 3),
  };
}

/** 判定整月挂历格子是否命中当前顶部滤镜（全部 / 仅看拍板日 / 记忆演进）。 */
export function cellMatchesWallFilter(
  cell: Pick<WallCalendarCell, 'resolvedDecisionCount' | 'memoryCount'>,
  filter: WallCalendarFilter
): boolean {
  if (filter === 'all') return true;
  if (filter === 'decisions') return cell.resolvedDecisionCount > 0;
  return cell.memoryCount > 0;
}

/** 构建当月微缩刻度眉与 7 列墙上整月挂历视图模型。 */
export function buildWallMonthModel(input: {
  year: number;
  month: number;
  selectedDate: string;
  todayKey?: string;
  bursts: readonly WorkBurst[];
  decisions: readonly DecisionAssertion[];
  ruleWall: MemoryRuleWall;
  reviewDays?: readonly DailyReviewDay[];
  eventDays?: EventDaysResult | null;
}): WallMonthModel {
  const todayKey = input.todayKey ?? localTodayKey();
  const activeDays = buildActiveDaysIndex({
    bursts: input.bursts,
    decisions: input.decisions,
    ruleWall: input.ruleWall,
    reviewDays: input.reviewDays,
    eventDays: input.eventDays,
  });
  const byDate = new Map(activeDays.map((d) => [d.date, d]));

  const daysInMonth = new Date(input.year, input.month, 0).getDate();
  const ribbonDays: MonthRibbonDay[] = [];
  let activeDaysCount = 0;
  let totalBursts = 0;
  let resolvedDecisionCount = 0;
  let memoryCount = 0;

  for (let d = 1; d <= daysInMonth; d += 1) {
    const date = formatYmd(input.year, input.month, d);
    const hit = byDate.get(date);
    if (hit) {
      activeDaysCount += 1;
      totalBursts += hit.burstCount;
      resolvedDecisionCount += hit.resolvedDecisionCount;
      memoryCount += hit.memoryCount;
    }
    ribbonDays.push({
      date,
      dayNumber: d,
      hasIteration: Boolean(hit && (hit.burstCount > 0 || hit.eventCount > 0)),
      hasDecision: Boolean(hit && hit.resolvedDecisionCount > 0),
      hasMemory: Boolean(hit && hit.memoryCount > 0),
      isToday: date === todayKey,
      isSelected: date === input.selectedDate,
    });
  }

  const firstDay = new Date(input.year, input.month - 1, 1);
  const mondayBasedOffset = (firstDay.getDay() + 6) % 7;
  const totalSlots = Math.ceil((mondayBasedOffset + daysInMonth) / 7) * 7;
  const startCursor = new Date(input.year, input.month - 1, 1 - mondayBasedOffset);
  const cells: WallCalendarCell[] = [];

  for (let idx = 0; idx < totalSlots; idx += 1) {
    const cur = new Date(
      startCursor.getFullYear(),
      startCursor.getMonth(),
      startCursor.getDate() + idx
    );
    const date = formatYmd(cur.getFullYear(), cur.getMonth() + 1, cur.getDate());
    const hit = byDate.get(date);
    cells.push({
      date,
      dayOfMonth: cur.getDate(),
      inCurrentMonth:
        cur.getFullYear() === input.year && cur.getMonth() + 1 === input.month,
      isToday: date === todayKey,
      burstCount: hit?.burstCount ?? 0,
      resolvedDecisionCount: hit?.resolvedDecisionCount ?? 0,
      memoryCount: hit?.memoryCount ?? 0,
      eventCount: hit?.eventCount ?? 0,
      dailySign: hit?.dailySign ?? '',
      pulseStrength: hit?.pulseStrength ?? 0,
    });
  }

  return {
    year: input.year,
    month: input.month,
    monthLabel: `${input.year}年 ${input.month}月`,
    ribbonDays,
    cells,
    monthStats: {
      activeDays: activeDaysCount,
      totalBursts,
      resolvedDecisionCount,
      memoryCount,
    },
  };
}

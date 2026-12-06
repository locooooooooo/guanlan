import type { DecisionAssertion, FileRecord, TimelineEvent } from '../types/guanlan';
import type { EventDaysResult } from '../services/apiTypes';
import { isNoiseFilePath } from './assetRoles';
import type { DayActivityStats } from './contributionGraph';
import { classifyAssetDomain } from './formatMeta';
import { isUnresolvedDecision } from './stateProjection';
import { localDay } from './timeFormat';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

export interface ProjectPulseDay {
  day: string;
  shortLabel: string;
  count: number;
  level: 0 | 1 | 2 | 3;
}

export interface ProjectIterationSummary {
  projectName: string;
  rootPath: string;
  todayDay: string;
  startedDay: string | null;
  latestDay: string | null;
  spanDays: number;
  durationLabel: string;
  activeDaysCount: number;
  totalEvents: number;
  docCount: number;
  codeCount: number;
  resolvedDecisionCount: number;
  pendingDecisionCount: number;
  recentSevenDays: ProjectPulseDay[];
  activityByDay: Record<string, DayActivityStats>;
  hiddenDaysCount: number;
}

function dayToUtcMs(day: string): number | null {
  if (!DAY_RE.test(day)) return null;
  const [y, m, d] = day.split('-').map(Number);
  if (!y || !m || !d) return null;
  return Date.UTC(y, m - 1, d);
}

function utcMsToDay(ms: number): string {
  const dt = new Date(ms);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function basenameOfPath(rawPath: string): string {
  const normalized = rawPath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** 将持续天数格式化为自然中文跨度（如「8 天」「2 个月 5 天」「1 年 3 个月」）。 */
export function formatIterationDuration(days: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(days) ? days : 0));
  if (safe === 0) return '暂无记录';
  if (safe < 31) return `${safe} 天`;
  if (safe < 365) {
    const months = Math.floor(safe / 30);
    const rem = safe % 30;
    return rem > 0 ? `${months} 个月 ${rem} 天` : `${months} 个月`;
  }
  const years = Math.floor(safe / 365);
  const months = Math.floor((safe % 365) / 30);
  return months > 0 ? `${years} 年 ${months} 个月` : `${years} 年`;
}

/** 汇总已载入记录的日期跨度和活跃日，近七日窗口截止到本地今天。 */
export function computeProjectIterationSummary(input: {
  projectName?: string | null;
  rootPath?: string | null;
  files: readonly FileRecord[];
  events: readonly TimelineEvent[];
  eventDays?: EventDaysResult | null;
  totalEventCount?: number | null;
  decisions?: readonly DecisionAssertion[];
  nowMs?: number;
}): ProjectIterationSummary {
  const nowMs = input.nowMs ?? Date.now();
  const rootPath = (input.rootPath ?? '').trim();
  const derivedName = (input.projectName ?? '').trim() || basenameOfPath(rootPath) || '当前项目';

  const dayCounts = new Map<string, number>();
  const dayKinds = new Map<string, Record<string, number>>();
  const hiddenDaysCount =
    input.eventDays?.granularity === 'day'
      ? Math.max(0, input.eventDays.hidden_days ?? 0)
      : 0;
  if (input.eventDays?.granularity === 'day') {
    for (const group of input.eventDays.groups) {
      if (DAY_RE.test(group.date) && group.count > 0) {
        const prev = dayCounts.get(group.date) ?? 0;
        if (group.count >= prev) {
          dayCounts.set(group.date, group.count);
          if (group.by_kind && Object.keys(group.by_kind).length > 0) {
            dayKinds.set(group.date, { ...group.by_kind });
          }
        }
      }
    }
  }
  const eventLocalCounts = new Map<string, number>();
  const eventLocalKinds = new Map<string, Record<string, number>>();
  for (const ev of input.events) {
    const day = localDay(ev.source_time || ev.observed_at);
    if (!DAY_RE.test(day)) continue;
    eventLocalCounts.set(day, (eventLocalCounts.get(day) ?? 0) + 1);
    const bag = eventLocalKinds.get(day) ?? {};
    bag[ev.kind] = (bag[ev.kind] ?? 0) + 1;
    eventLocalKinds.set(day, bag);
  }
  for (const [day, count] of eventLocalCounts) {
    const serverCount = dayCounts.get(day) ?? 0;
    if (count > serverCount) {
      dayCounts.set(day, count);
      const localKinds = eventLocalKinds.get(day);
      if (localKinds) dayKinds.set(day, localKinds);
    } else if (!dayKinds.has(day)) {
      const localKinds = eventLocalKinds.get(day);
      if (localKinds) dayKinds.set(day, localKinds);
    }
  }

  let docCount = 0;
  let codeCount = 0;
  const fallbackFileDays = new Map<string, number>();
  for (const file of input.files) {
    if (isNoiseFilePath(file.relative_path)) continue;
    if (classifyAssetDomain(file.format) === 'code') codeCount += 1;
    else docCount += 1;
    if (dayCounts.size === 0) {
      for (const rev of file.revisions) {
        const day = localDay(rev.source_time || rev.observed_at);
        if (!DAY_RE.test(day)) continue;
        fallbackFileDays.set(day, (fallbackFileDays.get(day) ?? 0) + 1);
      }
    }
  }

  const effectiveDays = dayCounts.size > 0 ? dayCounts : fallbackFileDays;
  const sortedDays = Array.from(effectiveDays.keys()).sort();
  const startedDay = sortedDays[0] ?? null;
  const latestDay = sortedDays[sortedDays.length - 1] ?? null;

  let spanDays = 0;
  if (startedDay && latestDay) {
    const startMs = dayToUtcMs(startedDay);
    const endMs = dayToUtcMs(latestDay);
    if (startMs !== null && endMs !== null) {
      spanDays = Math.max(1, Math.floor((endMs - startMs) / MS_PER_DAY) + 1);
    }
  }

  let sumDayCounts = 0;
  for (const c of dayCounts.values()) sumDayCounts += c;
  const totalEvents = Math.max(
    typeof input.totalEventCount === 'number' && Number.isFinite(input.totalEventCount)
      ? input.totalEventCount
      : 0,
    sumDayCounts,
    input.events.length
  );

  let resolvedDecisionCount = 0;
  let pendingDecisionCount = 0;
  for (const dec of input.decisions ?? []) {
    if (isUnresolvedDecision(dec)) pendingDecisionCount += 1;
    else resolvedDecisionCount += 1;
  }

  const today = new Date(nowMs);
  const endAnchorMs = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate());
  const todayDay = utcMsToDay(endAnchorMs);
  const recentSevenDays: ProjectPulseDay[] = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = utcMsToDay(endAnchorMs - offset * MS_PER_DAY);
    const count = effectiveDays.get(day) ?? 0;
    const level: 0 | 1 | 2 | 3 =
      count === 0 ? 0 : count <= 3 ? 1 : count <= 15 ? 2 : 3;
    recentSevenDays.push({
      day,
      shortLabel: day.slice(8),
      count,
      level,
    });
  }

  const activityByDay: Record<string, DayActivityStats> = {};
  for (const day of sortedDays) {
    const count = effectiveDays.get(day) ?? 0;
    const byKind = dayKinds.get(day);
    activityByDay[day] = byKind ? { count, byKind } : { count };
  }

  return {
    projectName: derivedName,
    rootPath,
    todayDay,
    startedDay,
    latestDay,
    spanDays,
    durationLabel: formatIterationDuration(spanDays),
    activeDaysCount: sortedDays.length,
    totalEvents,
    docCount,
    codeCount,
    resolvedDecisionCount,
    pendingDecisionCount,
    recentSevenDays,
    activityByDay,
    hiddenDaysCount,
  };
}

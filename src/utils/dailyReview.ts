import type { DecisionAssertion, FileRecord, TimelineEvent } from '../types/guanlan';
import { cleanDisplayText } from './displayText';
import { basenameOf } from './documentIdentity';
import { isNoiseFilePath, semanticRoleOfPath } from './assetRoles';
import { localDay } from './timeFormat';
import {
  groupFilesIntoPackages,
  stageOfPath,
  taskPackageOf,
  type StageRole,
} from './taskPackages';

const ITERATION_EVENT_KINDS = new Set([
  'appeared',
  'discovered',
  'workspace_baseline',
  'modified',
  'moved_or_copied',
  'file_renamed',
  'file_moved',
  'read_recovered',
]);

const DECISION_EVENT_KINDS = new Set(['decision_raised', 'decision_changed']);

const MEMORY_EVENT_KINDS = new Set(['appeared', 'modified', 'discovered', 'workspace_baseline']);

export type DailyReviewUnit = 'day' | 'week';

export interface DailyReviewFileRef {
  fileId: string;
  title: string;
}

export interface DailyReviewIterationCard {
  packageId: string;
  name: string;
  stage: StageRole;
  fileCount: number;
  eventCount: number;
  headline: string;
  files: DailyReviewFileRef[];
}

export interface DailyReviewDecisionCard {
  decisionId: string;
  code: string;
  question: string;
  status: string;
}

export interface DailyReviewMemoryCard {
  fileId: string;
  title: string;
  kind: string;
}

export interface DailyReviewDay {
  key: string;
  label: string;
  theme: string;
  iterationEventCount: number;
  decisionEventCount: number;
  memoryEventCount: number;
  totalEventCount: number;
  iterations: DailyReviewIterationCard[];
  decisions: DailyReviewDecisionCard[];
  memory: DailyReviewMemoryCard[];
}

function mondayOf(dateStr: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  const d = new Date(`${dateStr}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  const weekday = d.getDay() === 0 ? 7 : d.getDay();
  d.setDate(d.getDate() - (weekday - 1));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

function eventDayOf(ev: TimelineEvent, order: 'occurred' | 'observed'): string {
  const basis = order === 'occurred' ? ev.source_time || ev.observed_at : ev.observed_at;
  return localDay(basis);
}

/** 语义角色过滤：只保留文件语义角色命中的事件；记忆/决策等角色由路径与格式判定。 */
export function filterEventsBySemanticRole(
  events: readonly TimelineEvent[],
  fileById: ReadonlyMap<string, FileRecord>,
  role: 'all' | 'memory' | 'decision' | 'contract' | 'business' | 'engineering'
): TimelineEvent[] {
  if (role === 'all') return [...events];
  return events.filter((ev) => {
    const file = fileById.get(ev.file_id);
    if (!file) return false;
    return semanticRoleOfPath(file.relative_path, file.format) === role;
  });
}

/**
 * 构建每日三轨复盘流。key 在 day 单元为 YYYY-MM-DD，week 单元为该周周一；
 * label 是摘要条日期文案。三轨口径：行（迭代）= 文件活动事件按任务包归组，
 * 工具噪音与黑名单文件不进流；断（拍板）= 决策事件 + 当日确认的拍板账本
 * 条目，按 decision_id 去重；知（记忆）= 记忆载体文件在窗口内的变更。
 * 计数全部来自真实事件与账本，读不到就少展示，零捏造。
 */
export function buildDailyReviewStream(input: {
  events: readonly TimelineEvent[];
  decisions: readonly DecisionAssertion[];
  files: readonly FileRecord[];
  unit?: DailyReviewUnit;
  order?: 'occurred' | 'observed';
  dayLimit?: number;
}): DailyReviewDay[] {
  const { events, decisions, files } = input;
  const unit = input.unit ?? 'day';
  const order = input.order ?? 'occurred';
  const dayLimit = input.dayLimit ?? 30;

  const fileById = new Map(files.map((f) => [f.file_id, f]));
  const packages = groupFilesIntoPackages([...files]);
  const packageById = new Map(packages.map((p) => [p.id, p]));

  const decisionById = new Map(decisions.map((d) => [d.decision_id, d]));
  const confirmedByDay = new Map<string, DecisionAssertion[]>();
  for (const d of decisions) {
    if (!d.confirmationBasis?.confirmedAt) continue;
    const day = localDay(d.confirmationBasis.confirmedAt);
    if (!confirmedByDay.has(day)) confirmedByDay.set(day, []);
    confirmedByDay.get(day)!.push(d);
  }

  interface Working {
    date: string;
    iterationEvents: TimelineEvent[];
    decisionEvents: TimelineEvent[];
    memoryEvents: TimelineEvent[];
  }
  const buckets = new Map<string, Working>();
  const bucketOrder: string[] = [];

  const workingFor = (date: string): Working | null => {
    const key = unit === 'week' ? mondayOf(date) : date;
    if (!key) return null;
    let w = buckets.get(key);
    if (!w) {
      w = { date: key, iterationEvents: [], decisionEvents: [], memoryEvents: [] };
      buckets.set(key, w);
      bucketOrder.push(key);
    }
    return w;
  };

  for (const ev of events) {
    const file = fileById.get(ev.file_id);
    if (!file || isNoiseFilePath(file.relative_path)) continue;
    const date = eventDayOf(ev, order);
    const w = workingFor(date);
    if (!w) continue;
    if (DECISION_EVENT_KINDS.has(ev.kind)) {
      w.decisionEvents.push(ev);
      continue;
    }
    if (ITERATION_EVENT_KINDS.has(ev.kind)) {
      const isMemory =
        file && MEMORY_EVENT_KINDS.has(ev.kind)
          ? semanticRoleOfPath(file.relative_path, file.format) === 'memory'
          : false;
      if (isMemory) w.memoryEvents.push(ev);
      else w.iterationEvents.push(ev);
    }
  }

  const days: DailyReviewDay[] = bucketOrder.map((key) => {
    const w = buckets.get(key)!;

    const touchedFileIds: string[] = [];
    const eventsByFile = new Map<string, TimelineEvent[]>();
    for (const ev of w.iterationEvents) {
      if (!eventsByFile.has(ev.file_id)) {
        eventsByFile.set(ev.file_id, []);
        touchedFileIds.push(ev.file_id);
      }
      eventsByFile.get(ev.file_id)!.push(ev);
    }

    const packageAgg = new Map<
      string,
      { files: DailyReviewFileRef[]; eventCount: number; topHeadline: string }
    >();
    for (const fileId of touchedFileIds) {
      const file = fileById.get(fileId);
      if (!file) continue;
      const pkg = packageById.get(taskPackageOf(file.relative_path).id);
      if (!pkg) continue;
      let agg = packageAgg.get(pkg.id);
      if (!agg) {
        agg = { files: [], eventCount: 0, topHeadline: '' };
        packageAgg.set(pkg.id, agg);
      }
      if (!agg.files.some((f) => f.fileId === fileId))
        agg.files.push({ fileId, title: file.title || basenameOf(file.relative_path) });
      const evs = eventsByFile.get(fileId) ?? [];
      agg.eventCount += evs.length;
      if (!agg.topHeadline) {
        const headline = evs.map((e) => cleanDisplayText(e.headline)).find(Boolean);
        if (headline) agg.topHeadline = headline;
      }
    }
    const iterations: DailyReviewIterationCard[] = [...packageAgg.entries()]
      .map(([packageId, agg]) => {
        const pkg = packageById.get(packageId)!;
        const stage = agg.files
          .map((f) => stageOfPath(fileById.get(f.fileId)!.relative_path))
          .reduce<StageRole>((best, role) => {
            const order: StageRole[] = ['交付', '执行', '决策', '计划', '蓝图'];
            const rank = (r: StageRole) => {
              const i = order.indexOf(r);
              return i === -1 ? order.length : i;
            };
            return rank(role) < rank(best) ? role : best;
          }, '待分类');
        return {
          packageId,
          name: pkg.name,
          stage,
          fileCount: agg.files.length,
          eventCount: agg.eventCount,
          headline: agg.topHeadline || cleanDisplayText(pkg.latestConclusion),
          files: agg.files.slice(0, 8),
        };
      })
      .sort(
        (a, b) =>
          b.eventCount - a.eventCount ||
          b.packageId.split('/').length - a.packageId.split('/').length ||
          a.name.localeCompare(b.name, 'zh-Hans-CN')
      );

    const seenDecisions = new Set<string>();
    const decisionCards: DailyReviewDecisionCard[] = [];
    for (const ev of w.decisionEvents) {
      if (ev.decision_id && seenDecisions.has(ev.decision_id)) continue;
      const ledger = ev.decision_id ? decisionById.get(ev.decision_id) : undefined;
      const decisionId = ledger?.decision_id ?? ev.decision_id ?? ev.event_id;
      if (seenDecisions.has(decisionId)) continue;
      seenDecisions.add(decisionId);
      decisionCards.push({
        decisionId,
        code: ledger?.code || '',
        question:
          cleanDisplayText(ledger?.question ?? '') || cleanDisplayText(ev.headline) || ev.headline,
        status: ledger?.status ?? '',
      });
    }
    for (const d of confirmedByDay.get(w.date) ?? []) {
      if (seenDecisions.has(d.decision_id)) continue;
      seenDecisions.add(d.decision_id);
      decisionCards.push({
        decisionId: d.decision_id,
        code: d.code,
        question: cleanDisplayText(d.question) || d.question,
        status: d.status,
      });
    }

    const memory: DailyReviewMemoryCard[] = [];
    const seenMemoryFiles = new Set<string>();
    for (const ev of w.memoryEvents) {
      if (seenMemoryFiles.has(ev.file_id)) continue;
      const file = fileById.get(ev.file_id);
      if (!file) continue;
      seenMemoryFiles.add(ev.file_id);
      memory.push({ fileId: ev.file_id, title: file.title || basenameOf(file.relative_path), kind: ev.kind });
    }

    const theme =
      iterations[0]?.name ||
      (decisionCards.length > 0
        ? '拍板与决策'
        : memory.length > 0
          ? '记忆沉淀'
          : '文档演进');

    return {
      key: w.date,
      label:
        unit === 'week'
          ? `${w.date.slice(5).replace('-', '/')} 当周`
          : w.date,
      theme,
      iterationEventCount: w.iterationEvents.length,
      decisionEventCount: w.decisionEvents.length + (confirmedByDay.get(w.date)?.length ?? 0),
      memoryEventCount: w.memoryEvents.length,
      totalEventCount:
        w.iterationEvents.length + w.decisionEvents.length + w.memoryEvents.length,
      iterations,
      decisions: decisionCards,
      memory,
    };
  });

  days.sort((a, b) => (a.key < b.key ? 1 : -1));
  return days.slice(0, dayLimit);
}

/** 每日摘要条右侧的三计数短语（⚡ 迭代 · ⚖ 拍板 · 🧠 记忆）。 */
export function dailyTrackCountsLine(day: Pick<
  DailyReviewDay,
  'iterationEventCount' | 'decisionEventCount' | 'memoryEventCount'
>): string {
  return `迭代 ${day.iterationEventCount} · 拍板 ${day.decisionEventCount} · 记忆 ${day.memoryEventCount}`;
}

/** 两个活跃日之间超过这个自然日数时，脉络流插入空缺折叠标签。 */
export const DAILY_REVIEW_GAP_THRESHOLD_DAYS = 3;

/**
 * 相邻两个日键之间的空缺自然日数（不含两端活跃日本身）；任一键不是
 * YYYY-MM-DD（周视图等）或次序颠倒时返回 null，调用方不画空缺标签。
 */
export function dayGapBetween(newerKey: string, olderKey: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(newerKey) || !/^\d{4}-\d{2}-\d{2}$/.test(olderKey)) {
    return null;
  }
  const newerMs = Date.parse(`${newerKey}T00:00:00Z`);
  const olderMs = Date.parse(`${olderKey}T00:00:00Z`);
  if (!Number.isFinite(newerMs) || !Number.isFinite(olderMs) || newerMs <= olderMs) return null;
  return Math.round((newerMs - olderMs) / 86_400_000) - 1;
}


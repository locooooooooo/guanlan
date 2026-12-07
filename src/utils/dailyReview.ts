import type { DecisionAssertion, FileRecord, TimelineEvent } from '../types/guanlan';
import { cleanDisplayText } from './displayText';
import { basenameOf, isToolNoisePath } from './documentIdentity';
import { isNoiseFilePath, semanticRoleOfPath } from './assetRoles';
import { classifyEventKindBucket, type ActivityKindBucket } from './contributionGraph';
import { localDay, type EventTimeOrder } from './timeFormat';
import { stageOfPath, taskPackageOf, type StageRole } from './taskPackages';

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
  revisionId: string | null;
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

export interface DailyReviewMemoryCard extends DailyReviewFileRef {
  kind: string;
}

export interface DailyReviewChangeItem {
  eventId: string;
  kind: string;
  bucket: ActivityKindBucket;
  fileId: string;
  fileTitle: string;
  relativePath: string;
  revisionId: string | null;
  headline: string;
  timestamp: string;
  decisionId: string | null;
}

export interface DailyReviewDay {
  key: string;
  label: string;
  theme: string;
  iterationEventCount: number;
  decisionEventCount: number;
  memoryEventCount: number;
  totalEventCount: number;
  byKind: Record<string, number>;
  changes: DailyReviewChangeItem[];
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

function reviewTime(ev: TimelineEvent, order: EventTimeOrder): string {
  return order === 'occurred' && ev.source_time ? ev.source_time : ev.observed_at;
}

function compareReviewTime(a: TimelineEvent, b: TimelineEvent, order: EventTimeOrder): number {
  return Date.parse(reviewTime(a, order)) - Date.parse(reviewTime(b, order)) ||
    Date.parse(a.observed_at) - Date.parse(b.observed_at) ||
    a.event_id.localeCompare(b.event_id);
}

function activityByFile(events: readonly TimelineEvent[], order: EventTimeOrder) {
  const groups = new Map<string, { latest: TimelineEvent; count: number }>();
  for (const event of events) {
    const group = groups.get(event.file_id);
    if (group) {
      group.count++;
      if (compareReviewTime(event, group.latest, order) > 0) group.latest = event;
    } else {
      groups.set(event.file_id, { latest: event, count: 1 });
    }
  }
  return groups;
}

function reviewFileRef(file: FileRecord, event: TimelineEvent): DailyReviewFileRef {
  return {
    fileId: file.file_id,
    title: file.title || basenameOf(file.relative_path),
    revisionId: event.revision_id || null,
  };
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

function createPackageResolver(files: readonly FileRecord[]) {
  const names = new Map<string, string>();
  const missing = new Set<string>();
  let inhabited: Set<string> | null = null;
  return (file: FileRecord): { id: string; name: string } | null => {
    const { id, name } = taskPackageOf(file.relative_path);
    if (names.has(id)) return { id, name: names.get(id)! };
    if (missing.has(id)) return null;
    if (isToolNoisePath(file.relative_path)) {
      if (inhabited === null) {
        inhabited = new Set(
          files
            .filter((f) => !isToolNoisePath(f.relative_path))
            .map((f) => taskPackageOf(f.relative_path).id)
        );
      }
      if (!inhabited.has(id)) {
        missing.add(id);
        return null;
      }
    }
    names.set(id, name);
    return { id, name };
  };
}

/**
 * 构建每日三轨复盘流。key 在 day 单元为 YYYY-MM-DD，week 单元为该周周一；
 * label 是摘要条日期文案。三轨口径：行（迭代）= 文件活动事件按任务包归组，
 * 工具噪音与黑名单文件不进流；断（拍板）= 决策事件 + 当日确认的拍板账本
 * 条目，按 decision_id 去重；知（记忆）= 记忆载体文件在窗口内的变更。
 * 计数全部来自真实事件与账本，读不到就少展示，零捏造。
 * 任务包按需解析：只有出现迭代事件的文件才落到包上，不把全部文件预先归组成包。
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
  const packageOf = createPackageResolver(files);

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
    const date = localDay(reviewTime(ev, order));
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

    const packageAgg = new Map<
      string,
      { name: string; files: DailyReviewFileRef[]; eventCount: number; latest: TimelineEvent }
    >();
    for (const [fileId, { latest, count }] of activityByFile(w.iterationEvents, order)) {
      const file = fileById.get(fileId);
      if (!file) continue;
      const pkg = packageOf(file);
      if (!pkg) continue;
      let agg = packageAgg.get(pkg.id);
      if (!agg) {
        agg = { name: pkg.name, files: [], eventCount: 0, latest };
        packageAgg.set(pkg.id, agg);
      }
      agg.files.push(reviewFileRef(file, latest));
      agg.eventCount += count;
      if (compareReviewTime(latest, agg.latest, order) > 0) agg.latest = latest;
    }
    const iterations: DailyReviewIterationCard[] = [...packageAgg.entries()]
      .map(([packageId, agg]) => {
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
          name: agg.name,
          stage,
          fileCount: agg.files.length,
          eventCount: agg.eventCount,
          headline: cleanDisplayText(agg.latest.headline),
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
    for (const [fileId, { latest }] of activityByFile(w.memoryEvents, order)) {
      const file = fileById.get(fileId)!;
      memory.push({ ...reviewFileRef(file, latest), kind: latest.kind });
    }

    const theme =
      iterations[0]?.name ||
      (decisionCards.length > 0
        ? '拍板与决策'
        : memory.length > 0
          ? '记忆沉淀'
          : '文档演进');

    const seenEventIds = new Set<string>();
    const allBucketEvents = [...w.iterationEvents, ...w.decisionEvents, ...w.memoryEvents].sort(
      (a, b) => compareReviewTime(b, a, order)
    );
    const byKind: Record<string, number> = {};
    const changes: DailyReviewChangeItem[] = [];
    for (const ev of allBucketEvents) {
      if (seenEventIds.has(ev.event_id)) continue;
      seenEventIds.add(ev.event_id);
      byKind[ev.kind] = (byKind[ev.kind] ?? 0) + 1;
      if (changes.length < 80) {
        const file = fileById.get(ev.file_id);
        if (file) {
          changes.push({
            eventId: ev.event_id,
            kind: ev.kind,
            bucket: classifyEventKindBucket(ev.kind),
            fileId: file.file_id,
            fileTitle: file.title || basenameOf(file.relative_path),
            relativePath: file.relative_path,
            revisionId: ev.revision_id || null,
            headline: cleanDisplayText(ev.headline),
            timestamp: reviewTime(ev, order),
            decisionId: ev.decision_id ?? null,
          });
        }
      }
    }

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
      byKind,
      changes,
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


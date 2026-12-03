import type {
  DecisionAssertion,
  EvidencePointer,
  FileRecord,
  TimelineEvent,
} from '../types/guanlan';
import type { WorkBurst } from './sessionBursts';
import { cleanDisplayText, displayLabelWithFallback } from './displayText';
import { semanticRoleOfPath } from './assetRoles';
import { firstDecisionObservation, unresolvedByPriority } from './decisionLists';
import { formatLocalStamp, localDay } from './timeFormat';
import {
  DECIDED_DECISION_STATUSES,
  DECISION_STATUS_CONFIRMED,
} from './stateProjection';

const MEMORY_EVENT_KINDS = new Set(['appeared', 'modified', 'discovered', 'workspace_baseline']);
const DAY_MS = 86_400_000;

export interface BriefPendingDecision {
  decisionId: string;
  question: string;
  status: string;
  options: string[];
  recommendation: string;
  impactCount: number;
  conflictNote: string;
  sourcePath: string;
  stallDays: number | null;
  firstObservedDay: string | null;
}

/**
 * 计算待拍板事项已悬置天数：取全部证据中最早的有效采集时刻到 nowMs 的整天数；
 * 没有任何有效采集时间时返回 null（绝不编造紧迫天数）。
 */
export function decisionStallDays(
  decision: Pick<DecisionAssertion, 'evidences'>,
  nowMs = Date.now()
): { stallDays: number | null; firstObservedDay: string | null } {
  const first = firstDecisionObservation(decision, nowMs);
  if (!first) {
    return { stallDays: null, firstObservedDay: null };
  }
  return {
    stallDays: Math.floor((nowMs - first.ms) / DAY_MS),
    firstObservedDay: localDay(first.iso) || null,
  };
}

/**
 * 格式化距今已过时长（如「刚刚」「不到 1 小时」「3 小时」「2 天」）；
 * 无法解析或晚于 nowMs 时返回 null。
 */
export function formatElapsedSince(
  isoOrMs: string | number | null | undefined,
  nowMs = Date.now()
): string | null {
  if (isoOrMs == null || isoOrMs === '') return null;
  const ms = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(isoOrMs);
  if (!Number.isFinite(ms) || ms > nowMs) return null;
  const diffMs = nowMs - ms;
  if (diffMs < 300_000) return '刚刚';
  if (diffMs < 3_600_000) return '不到 1 小时';
  if (diffMs < DAY_MS) return `${Math.floor(diffMs / 3_600_000)} 小时`;
  return `${Math.floor(diffMs / DAY_MS)} 天`;
}

/**
 * 首页待拍板项与雷达共用顺序，按来源冲突、阻塞面、最早采集时刻排列。
 * isCandidateOnly 只作线索不入列；占位符由 cleanDisplayText 折叠。
 */
export function buildBriefPendingDecisions(
  decisions: readonly DecisionAssertion[],
  limit = 2,
  nowMs = Date.now()
): BriefPendingDecision[] {
  return unresolvedByPriority(decisions, nowMs).slice(0, limit).map((d) => {
    const primary = d.evidences[0];
    const evidenceName = primary?.relative_path?.split('/').pop() ?? null;
    const { stallDays, firstObservedDay } = decisionStallDays(d, nowMs);
    return {
      decisionId: d.decision_id,
      question: displayLabelWithFallback(d.question, { fileName: evidenceName }),
      status: d.status,
      options: d.options.map((o) => cleanDisplayText(o)).filter(Boolean).slice(0, 3),
      recommendation: cleanDisplayText(d.recommendation),
      impactCount: d.impactBlocked.length,
      conflictNote: cleanDisplayText(d.conflictExplanation ?? ''),
      sourcePath: primary?.relative_path ?? '',
      stallDays,
      firstObservedDay,
    };
  });
}

export interface BriefResolvedEntry {
  decisionId: string;
  date: string;
  headline: string;
}

/**
 * 已拍板历史一行时间线：已确认/已否决/已搁置/已取代，取拍板确认时间
 * （无确认凭据时回退首条证据的采集时刻），无任何可判时间的不入列——
 * 宁可少展示，不造时间。
 */
export function buildBriefResolvedTimeline(
  decisions: readonly DecisionAssertion[],
  limit = 4
): BriefResolvedEntry[] {
  const entries: BriefResolvedEntry[] = [];
  for (const d of decisions) {
    if (!DECIDED_DECISION_STATUSES.includes(d.status)) continue;
    const date = d.confirmationBasis?.confirmedAt
      ? localDay(d.confirmationBasis.confirmedAt)
      : (d.evidences[0]?.observed_at ? localDay(d.evidences[0].observed_at) : '');
    if (!date) continue;
    const headline =
      cleanDisplayText(d.confirmationBasis?.recordText ?? '') ||
      cleanDisplayText(d.question) ||
      d.question;
    entries.push({ decisionId: d.decision_id, date, headline });
  }
  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return entries.slice(0, limit);
}

export interface BriefMemoryEntry {
  kind: 'decision' | 'memoryFile';
  date: string;
  headline: string;
  decisionId?: string;
  fileId?: string;
}

/**
 * 项目长期记忆词条：已拍板内容沉淀（源自人工拍板）+ 记忆载体文件
 * （AGENTS.md 等智能体记忆角色）当日窗口内的变更事件。全部来自真实
 * 决定账本与事件流，判定不出就少展示，零捏造。
 */
export function buildBriefMemoryEntries(input: {
  decisions: readonly DecisionAssertion[];
  files: readonly FileRecord[];
  events: readonly TimelineEvent[];
  sinceDay: string;
  limit?: number;
}): BriefMemoryEntry[] {
  const { decisions, files, events, sinceDay } = input;
  const limit = input.limit ?? 3;
  const entries: BriefMemoryEntry[] = [];

  for (const d of decisions) {
    if (d.status !== DECISION_STATUS_CONFIRMED || !d.confirmationBasis?.confirmedAt) continue;
    const date = localDay(d.confirmationBasis.confirmedAt);
    if (date < sinceDay) continue;
    const headline =
      cleanDisplayText(d.confirmationBasis.recordText) || cleanDisplayText(d.question) || d.question;
    entries.push({ kind: 'decision', date, headline, decisionId: d.decision_id });
  }

  const memoryFileIds = new Set(
    files
      .filter((f) => semanticRoleOfPath(f.relative_path, f.format) === 'memory')
      .map((f) => f.file_id)
  );
  if (memoryFileIds.size > 0) {
    const latestByFile = new Map<string, { date: string; kind: TimelineEvent['kind'] }>();
    for (const ev of events) {
      if (!memoryFileIds.has(ev.file_id)) continue;
      if (!MEMORY_EVENT_KINDS.has(ev.kind)) continue;
      const date = localDay(ev.observed_at);
      if (date < sinceDay) continue;
      const prev = latestByFile.get(ev.file_id);
      if (!prev || date > prev.date) latestByFile.set(ev.file_id, { date, kind: ev.kind });
    }
    for (const [fileId, hit] of latestByFile) {
      const file = files.find((f) => f.file_id === fileId);
      if (!file) continue;
      entries.push({
        kind: 'memoryFile',
        date: hit.date,
        headline: `${file.title} 更新`,
        fileId,
      });
    }
  }

  entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
  return entries.slice(0, limit);
}

/** 生效中的核心原则数：已确认拍板条数（候选只作线索不计；已否决/已搁置/已取代不算生效）。 */
export function countEffectivePrinciples(decisions: readonly DecisionAssertion[]): number {
  return decisions.filter(
    (d) => d.status === DECISION_STATUS_CONFIRMED && !d.isCandidateOnly
  ).length;
}

export interface MorningBriefInput {
  dateLabel: string;
  iterationCount: number;
  memoryCount: number;
  pendingCount: number | null;
  anchorLabel?: string | null;
  fallbackPulse?: string | null;
}

/**
 * 一句话司辰晨报：计数全部来自真实派生，负值/NaN 视为 0（诚实下界）；
 * pendingCount 传 null 表示数据未就绪，措辞如实降级，绝不拿 0 冒充已对账。
 * anchorLabel 传上次批阅锚点的人话标签（如「11-25 14:00」），null 表示尚无
 * 批阅记录（沿用「昨日至今」措辞）；锚点窗口零增量时用 fallbackPulse
 * （最近活跃日脉搏短语）回退，消灭跨天打开的空卡冷场。
 */
export function buildMorningBriefLine(input: MorningBriefInput): string {
  const safe = (n: number) =>
    Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  const iteration = safe(input.iterationCount);
  const memory = safe(input.memoryCount);
  const pendingReady = typeof input.pendingCount === 'number';
  const pending = pendingReady ? safe(input.pendingCount as number) : 0;

  const parts: string[] = [];
  const windowLabel = input.anchorLabel ? `自上次批阅（${input.anchorLabel}）以来` : '昨日至今';
  if (iteration > 0) {
    parts.push(`${windowLabel}记录了 ${iteration} 个工作回合`);
  } else if (input.anchorLabel && input.fallbackPulse) {
    parts.push(`上次批阅后暂无新改动；最近活跃日：${input.fallbackPulse}`);
  } else {
    parts.push(`${windowLabel}暂无迭代`);
  }
  if (memory > 0) {
    parts.push(`新增 ${memory} 条记忆`);
  }
  if (!pendingReady) {
    parts.push('待拍板统计就绪中');
  } else if (pending > 0) {
    parts.push(`当前有 ${pending} 项待你拍板`);
  } else {
    parts.push('当前暂无待拍板');
  }
  return `${input.dateLabel} · ${parts.join('，')}。`;
}

export interface BriefTimelineEntry {
  id: string;
  kind: 'decision' | 'iteration';
  date: string;
  stamp: string;
  sortKey: string;
  title: string;
  meta: string;
  decisionId?: string;
  fileId?: string;
}

/**
 * 首页「决策与迭代 Timeline」：把已定案决策（人拍板里程碑）与工作回合
 * （智能体演进节点）按真实时间倒序合流，无有效时刻的项不造时间直接跳过。
 */
export function buildBriefProjectTimeline(input: {
  decisions: readonly DecisionAssertion[];
  bursts: readonly WorkBurst[];
  limit?: number;
}): BriefTimelineEntry[] {
  const limit = input.limit ?? 6;
  const entries: BriefTimelineEntry[] = [];

  for (const d of input.decisions) {
    if (!DECIDED_DECISION_STATUSES.includes(d.status)) continue;
    const rawTime = d.confirmationBasis?.confirmedAt || d.evidences[0]?.observed_at || '';
    const date = rawTime ? localDay(rawTime) : '';
    if (!date) continue;
    const title =
      cleanDisplayText(d.confirmationBasis?.recordText ?? '') ||
      cleanDisplayText(d.question) ||
      d.question;
    const confirmer = cleanDisplayText(d.confirmationBasis?.confirmer ?? '');
    entries.push({
      id: `tl_dec_${d.decision_id}`,
      kind: 'decision',
      date,
      stamp: formatLocalStamp(rawTime) || date.slice(5),
      sortKey: rawTime,
      title,
      meta: confirmer ? `${d.status} · ${confirmer}` : d.status,
      decisionId: d.decision_id,
      fileId: d.confirmationBasis?.file_id ?? d.evidences[0]?.file_id,
    });
  }

  for (const burst of input.bursts) {
    const rawTime = burst.endedAt || burst.startedAt;
    if (!rawTime && !burst.day) continue;
    entries.push({
      id: `tl_burst_${burst.id}`,
      kind: 'iteration',
      date: burst.day || localDay(rawTime),
      stamp: formatLocalStamp(rawTime) || burst.day.slice(5),
      sortKey: rawTime || burst.day,
      title: burst.headline,
      meta: `涉及 ${burst.fileIds.length} 份文件`,
      fileId: burst.files[0]?.fileId,
    });
  }

  entries.sort((a, b) => (a.sortKey < b.sortKey ? 1 : a.sortKey > b.sortKey ? -1 : 0));
  return entries.slice(0, limit);
}

/**
 * 从待拍板事项提取可一键「派给智能体」的证据指针（优先按行段锚定原文，
 * 无任何证据时如实返回空数组，绝不捏造文件引用）。
 */
export function buildDecisionDispatchPointers(
  decision: DecisionAssertion,
  files: readonly FileRecord[],
  indexGeneration: number
): EvidencePointer[] {
  const fileById = new Map(files.map((f) => [f.file_id, f]));
  const seenFiles = new Set<string>();
  const out: EvidencePointer[] = [];
  const rec = cleanDisplayText(decision.recommendation);
  const question = cleanDisplayText(decision.question) || decision.question;
  const note = rec ? `待拍板（建议：${rec}）` : `待拍板：${question}`;

  for (const ev of decision.evidences) {
    if (!ev.file_id || seenFiles.has(ev.file_id)) continue;
    seenFiles.add(ev.file_id);
    const file = fileById.get(ev.file_id);
    const rev =
      file?.revisions.find((r) => r.revision_id === ev.revision_id) ??
      file?.revisions.find((r) => r.revision_id === file.current_revision_id) ??
      file?.revisions[file.revisions.length - 1];
    const hasLineRange = Number.isFinite(ev.lineStart) && ev.lineStart > 0;
    out.push({
      file_id: ev.file_id,
      revision_id: ev.revision_id || rev?.revision_id || '',
      relative_path: ev.relative_path || file?.relative_path || '',
      content_sha256: rev?.content_sha256 ?? '',
      locator: hasLineRange
        ? {
            kind: 'lines',
            start: ev.lineStart,
            end: Math.max(ev.lineStart, ev.lineEnd || ev.lineStart),
          }
        : { kind: 'file' },
      evidence_kind: 'decision_record',
      index_generation: indexGeneration,
      observed_at: ev.observed_at || rev?.observed_at || '',
      coverage: file?.coverage ?? 'full_text',
      stale: false,
      excerpt: cleanDisplayText(ev.exactQuote) || question,
      note,
      granularity: 'decisions_only',
      sizeBytes: rev?.sizeBytes,
    });
    if (out.length >= 3) break;
  }
  return out;
}

/**
 * 从工作回合提取可一键「派给智能体」的证据指针（至多 4 份主力文件，
 * 有多版本时默认仅变更 Diff 粒度，单版本取大纲摘要，节约 Token 预算）。
 */
export function buildBurstDispatchPointers(
  burst: WorkBurst,
  files: readonly FileRecord[],
  indexGeneration: number
): EvidencePointer[] {
  const fileById = new Map(files.map((f) => [f.file_id, f]));
  const out: EvidencePointer[] = [];
  for (const fileId of burst.fileIds) {
    const file = fileById.get(fileId);
    if (!file) continue;
    const rev =
      file.revisions.find((r) => r.revision_id === file.current_revision_id) ??
      file.revisions[file.revisions.length - 1];
    if (!rev) continue;
    out.push({
      file_id: file.file_id,
      revision_id: rev.revision_id,
      relative_path: file.relative_path,
      content_sha256: rev.content_sha256,
      locator: { kind: 'file' },
      evidence_kind: rev.snapshotAvailable ? 'explicit_source' : 'metadata_only',
      index_generation: indexGeneration,
      observed_at: rev.observed_at,
      coverage: file.coverage,
      stale: false,
      excerpt: burst.changedSectionTitles.join('、') || burst.headline,
      note: `工作回合：${burst.headline}`,
      granularity: file.revisions.length >= 2 ? 'diff_only' : 'summary',
      sizeBytes: rev.sizeBytes,
    });
    if (out.length >= 4) break;
  }
  return out;
}

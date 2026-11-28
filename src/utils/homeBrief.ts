import type { DecisionAssertion, FileRecord, TimelineEvent } from '../types/guanlan';
import { cleanDisplayText } from './displayText';
import { semanticRoleOfPath } from './assetRoles';
import { localDay } from './timeFormat';
import {
  DECIDED_DECISION_STATUSES,
  DECISION_STATUS_CONFIRMED,
  DECISION_STATUS_CONFLICT,
  DECISION_STATUS_PENDING,
} from './stateProjection';
import type { TaskPackage } from './taskPackages';

const MEMORY_EVENT_KINDS = new Set(['appeared', 'modified', 'discovered', 'workspace_baseline']);

export interface BriefPendingDecision {
  decisionId: string;
  question: string;
  status: string;
  options: string[];
  recommendation: string;
  impactCount: number;
  conflictNote: string;
  sourcePath: string;
}

/**
 * 首页「待你拍板」焦点项：冲突优先、其余按阻塞面降序，各取清洗后议题。
 * isCandidateOnly 只作线索不入列；占位符由 cleanDisplayText 折叠。
 */
export function buildBriefPendingDecisions(
  decisions: readonly DecisionAssertion[],
  limit = 2
): BriefPendingDecision[] {
  const considered = decisions.filter((d) => !d.isCandidateOnly);
  const byBlocked = (a: DecisionAssertion, b: DecisionAssertion) =>
    b.impactBlocked.length - a.impactBlocked.length ||
    a.code.localeCompare(b.code, 'zh-Hans-CN');
  const conflicts = considered
    .filter((d) => d.status === DECISION_STATUS_CONFLICT)
    .sort(byBlocked);
  const pending = considered
    .filter((d) => d.status === DECISION_STATUS_PENDING)
    .sort(byBlocked);
  return [...conflicts, ...pending].slice(0, limit).map((d) => {
    const primary = d.evidences[0];
    return {
      decisionId: d.decision_id,
      question: cleanDisplayText(d.question) || d.question,
      status: d.status,
      options: d.options.map((o) => cleanDisplayText(o)).filter(Boolean).slice(0, 3),
      recommendation: cleanDisplayText(d.recommendation),
      impactCount: d.impactBlocked.length,
      conflictNote: cleanDisplayText(d.conflictExplanation ?? ''),
      sourcePath: primary?.relative_path ?? '',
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

export interface BriefIterationFile {
  fileId: string;
  title: string;
}

export interface BriefIterationPackage {
  id: string;
  name: string;
  stage: TaskPackage['stage'];
  fileCount: number;
  lastActivity: string;
  headline: string;
  files: BriefIterationFile[];
}

/**
 * 意图级工作包：按任务包口径把「动过的文件」聚合成 2–3 条「事」，替代
 * 逐文件罗列。headline 取包内最新结论（清洗后），窗口按本地日比较。
 */
export function buildBriefIterationPackages(input: {
  packages: readonly TaskPackage[];
  fileById: ReadonlyMap<string, FileRecord>;
  sinceDay: string;
  limit?: number;
}): BriefIterationPackage[] {
  const { packages, fileById, sinceDay } = input;
  const limit = input.limit ?? 3;
  const active = packages
    .filter((p) => p.lastActivity && localDay(p.lastActivity) >= sinceDay)
    .sort((a, b) => (a.lastActivity < b.lastActivity ? 1 : -1))
    .slice(0, limit);
  return active.map((p) => ({
    id: p.id,
    name: p.name,
    stage: p.stage,
    fileCount: p.docs.length,
    lastActivity: p.lastActivity,
    headline: cleanDisplayText(p.latestConclusion),
    files: p.docs.slice(0, 8).map((d) => {
      const f = fileById.get(d.fileId);
      return { fileId: d.fileId, title: f?.title || d.title };
    }),
  }));
}

export interface MorningBriefInput {
  dateLabel: string;
  iterationCount: number;
  memoryCount: number;
  pendingCount: number | null;
}

/**
 * 一句话司辰晨报：计数全部来自真实派生，负值/NaN 视为 0（诚实下界）；
 * pendingCount 传 null 表示数据未就绪，措辞如实降级，绝不拿 0 冒充已对账。
 */
export function buildMorningBriefLine(input: MorningBriefInput): string {
  const safe = (n: number) =>
    Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  const iteration = safe(input.iterationCount);
  const memory = safe(input.memoryCount);
  const pendingReady = typeof input.pendingCount === 'number';
  const pending = pendingReady ? safe(input.pendingCount as number) : 0;

  const parts: string[] = [];
  if (iteration > 0) {
    parts.push(`智能体昨日至今完成 ${iteration} 项迭代`);
  } else {
    parts.push('智能体昨日至今暂无迭代');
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

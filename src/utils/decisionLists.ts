import type { DecisionAssertion, DecisionSourceEvidence } from '../types/guanlan';
import {
  DECIDED_DECISION_STATUSES,
  DECISION_STATUS_CONFLICT,
  DECISION_STATUS_PENDING,
  isUnresolvedDecision,
} from './stateProjection';

const collator = new Intl.Collator('zh-Hans-CN');

export function decisionSourceVersionLabel(source: Pick<DecisionSourceEvidence, 'file_id' | 'revision_id'>): string {
  if (!source.revision_id) return '未记录版本';
  const prefix = `${source.file_id}_r`;
  const seq = source.revision_id.startsWith(prefix) ? source.revision_id.slice(prefix.length) : '';
  return /^[1-9]\d*$/.test(seq) ? `v${seq}` : `版本 ${source.revision_id}`;
}

export function compareBlockedImpact(a: DecisionAssertion, b: DecisionAssertion): number {
  return b.impactBlocked.length - a.impactBlocked.length || collator.compare(a.code, b.code);
}

export function firstDecisionObservation(
  decision: Pick<DecisionAssertion, 'evidences'>,
  nowMs: number
): { iso: string; ms: number } | null {
  let first: { iso: string; ms: number } | null = null;
  for (const evidence of decision.evidences) {
    const ms = Date.parse(evidence.observed_at);
    if (ms <= nowMs && (!first || ms < first.ms)) first = { iso: evidence.observed_at, ms };
  }
  return first;
}

function sortReviewQueue(items: DecisionAssertion[], nowMs: number): DecisionAssertion[] {
  const firstSeen = new Map(items.map((d) => [d, firstDecisionObservation(d, nowMs)?.ms ?? Infinity]));
  return items.sort((a, b) =>
    Number(b.status === DECISION_STATUS_CONFLICT) - Number(a.status === DECISION_STATUS_CONFLICT) ||
    b.impactBlocked.length - a.impactBlocked.length ||
    firstSeen.get(a)! - firstSeen.get(b)! ||
    collator.compare(a.code, b.code)
  );
}

export function unresolvedByPriority(decisions: readonly DecisionAssertion[], nowMs = Date.now()): DecisionAssertion[] {
  return sortReviewQueue(decisions.filter(isUnresolvedDecision), nowMs);
}

export type RadarViewMode = 'priority' | 'doc' | 'review';

export function buildDecisionRadarView(decisions: readonly DecisionAssertion[], mode: RadarViewMode, nowMs = Date.now()) {
  if (mode === 'review') return { mode, items: unresolvedByPriority(decisions, nowMs) };

  if (mode === 'doc') {
    const byPath = new Map<string, DecisionAssertion[]>();
    for (const decision of decisions) {
      if (decision.isCandidateOnly) continue;
      const paths = new Set(decision.evidences.map((source) => source.relative_path));
      if (paths.size === 0) paths.add('');
      for (const path of paths) {
        const group = byPath.get(path);
        if (group) group.push(decision);
        else byPath.set(path, [decision]);
      }
    }
    for (const group of byPath.values()) group.sort(compareBlockedImpact);
    const groups = [...byPath].sort(([a], [b]) =>
      Number(a === '') - Number(b === '') || collator.compare(a, b)
    );
    return { mode, groups };
  }

  const conflicts: DecisionAssertion[] = [];
  const pending: DecisionAssertion[] = [];
  const decided: DecisionAssertion[] = [];
  const unknown: DecisionAssertion[] = [];
  for (const decision of decisions) {
    if (decision.isCandidateOnly) continue;
    if (decision.status === DECISION_STATUS_CONFLICT) conflicts.push(decision);
    else if (decision.status === DECISION_STATUS_PENDING) pending.push(decision);
    else if (DECIDED_DECISION_STATUSES.includes(decision.status)) decided.push(decision);
    else unknown.push(decision);
  }
  sortReviewQueue(conflicts, nowMs);
  sortReviewQueue(pending, nowMs);
  return { mode, conflicts, pending, decided, unknown };
}

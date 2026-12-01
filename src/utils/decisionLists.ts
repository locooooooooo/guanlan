import type { DecisionAssertion } from '../types/guanlan';
import {
  DECIDED_DECISION_STATUSES,
  DECISION_STATUS_CONFLICT,
  DECISION_STATUS_PENDING,
  isUnresolvedDecision,
} from './stateProjection';

const collator = new Intl.Collator('zh-Hans-CN');

export function compareBlockedImpact(a: DecisionAssertion, b: DecisionAssertion): number {
  return b.impactBlocked.length - a.impactBlocked.length || collator.compare(a.code, b.code);
}

export function unresolvedByPriority(decisions: readonly DecisionAssertion[]): DecisionAssertion[] {
  return decisions.filter(isUnresolvedDecision).sort((a, b) =>
    Number(b.status === DECISION_STATUS_CONFLICT) - Number(a.status === DECISION_STATUS_CONFLICT) ||
    compareBlockedImpact(a, b)
  );
}

export type RadarViewMode = 'priority' | 'doc' | 'review';

export function buildDecisionRadarView(decisions: readonly DecisionAssertion[], mode: RadarViewMode) {
  if (mode === 'review') return { mode, items: unresolvedByPriority(decisions) };

  if (mode === 'doc') {
    const byPath = new Map<string, DecisionAssertion[]>();
    for (const decision of decisions) {
      if (decision.isCandidateOnly) continue;
      const path = decision.evidences[0]?.relative_path ?? '';
      const group = byPath.get(path);
      if (group) group.push(decision);
      else byPath.set(path, [decision]);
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
  conflicts.sort(compareBlockedImpact);
  pending.sort(compareBlockedImpact);
  return { mode, conflicts, pending, decided, unknown };
}

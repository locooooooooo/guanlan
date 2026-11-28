import type { DecisionAssertion } from '../types/guanlan';
import type { StatementDetailDTO } from '../services/apiTypes';
import {
  buildDecisionResolvePayload,
  pickStatementForDecision,
  type DecisionResolveFormValues,
} from './decisionBlocks';
import {
  extractJobBranch,
  fetchStatements,
  pollJobUntilSettled,
  postDecisionResolve,
} from '../services/workspaceClient';

export interface QuickResolveInput {
  decisionId: string;
  decision: string;
  confirmer: string;
  role?: string;
  effectiveScope?: string;
  effectiveDate?: string;
  note?: string;
  inscribeMemory?: boolean;
}

export type QuickResolveOutcome = 'ok' | 'conflict' | 'error';

interface WritebackBranch {
  cas_ok?: boolean;
}

/**
 * 原位拍板全链（纯编排，无 UI）：决策 → 证据文件反查待确认陈述 →
 * POST resolve（202）→ 轮询任务 → 读 writeback 分支的 CAS 结论。
 * 冲突时服务端已把拍板结果存草案（proposal toast 由既有 SSE 链弹出），
 * 这里只如实返回 'conflict'；成功后由调用方触发乐观更新与变更单。
 */
export async function runQuickResolve(
  input: QuickResolveInput,
  decisions: readonly DecisionAssertion[]
): Promise<QuickResolveOutcome> {
  const decision = decisions.find((d) => d.decision_id === input.decisionId);
  const fileId = decision?.evidences[0]?.file_id ?? '';
  if (!fileId) return 'error';
  const evidenceLine = decision?.evidences[0]?.lineStart ?? null;

  const statements = await fetchStatements({ file_id: fileId, status: 'pending' });
  if (!statements.ok) return 'error';
  const statementId = pickStatementForDecision(
    statements.data.items as StatementDetailDTO[],
    input.decisionId,
    evidenceLine
  );
  if (!statementId) return 'error';

  const payload = buildDecisionResolvePayload({
    decision: input.decision,
    confirmer: input.confirmer,
    role: input.role ?? '',
    effectiveScope: input.effectiveScope ?? '',
    effectiveDate: input.effectiveDate ?? '',
    note: input.note ?? '',
  });
  if (input.inscribeMemory) payload.inscribe_memory = true;
  const accepted = await postDecisionResolve(statementId, payload);
  if (!accepted.ok) return 'error';

  const job = await pollJobUntilSettled(accepted.data.job_id);
  if (!job.ok) return 'error';
  if (job.data.state === 'failed') return 'error';
  const branch = extractJobBranch<WritebackBranch>(job.data, 'writeback');
  if (branch?.cas_ok === false) return 'conflict';
  return 'ok';
}

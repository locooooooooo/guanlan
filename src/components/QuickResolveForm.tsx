import React, { useMemo, useState } from 'react';
import { Check, Loader2 } from 'lucide-react';
import type { DecisionAssertion } from '../types/guanlan';
import { cleanDisplayText } from '../utils/displayText';
import {
  loadDecisionIdentityMemory,
  rememberDecisionIdentity,
} from '../utils/decisionBlocks';
import { runQuickResolve, type QuickResolveOutcome } from '../utils/quickResolve';

interface QuickResolveFormProps {
  decision: DecisionAssertion;
  initialDecision?: string;
  decisions: readonly DecisionAssertion[];
  onQuickResolved: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onDispatchAfterResolve?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
  }) => void;
  paperLightMode?: boolean;
}

const NOTICE_TEXT: Record<QuickResolveOutcome, string> = {
  ok: '已拍板并回写原文。',
  conflict: '文件已被外部修改，拍板已存为草案——请到批阅看板比对后合并。',
  error: '拍板未完成：未匹配到待确认陈述或网络异常，可稍后重试或去原文操作。',
};

/**
 * 原位拍板轻表单：方案胶囊一键预选 + 确认人身份记忆预填 + 提交走
 * runQuickResolve 全链（202 → 轮询 → CAS 结论）。CAS 冲突时服务端已存
 * 草案，表单如实展示冲突文案；确认人必填，缺失时要求输入。
 */
export const QuickResolveForm: React.FC<QuickResolveFormProps> = ({
  decision,
  initialDecision = '',
  decisions,
  onQuickResolved,
  onDispatchAfterResolve,
  paperLightMode,
}) => {
  const identity = useMemo(() => loadDecisionIdentityMemory(), []);
  const lastConfirmer = identity.confirmers[0] ?? '';
  const [decisionText, setDecisionText] = useState(initialDecision);
  const [confirmer, setConfirmer] = useState(lastConfirmer);
  const [note, setNote] = useState('');
  const [inscribeMemory, setInscribeMemory] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [outcome, setOutcome] = useState<QuickResolveOutcome | null>(null);

  const options = (decision.options ?? []).map((o) => cleanDisplayText(o)).filter(Boolean);
  const recommendation = cleanDisplayText(decision.recommendation);
  const inkSoft =
    paperLightMode === true
      ? 'text-[#6E6A61]'
      : paperLightMode === false
        ? 'text-[#A5A9BC]'
        : 'text-[color:var(--ink-soft)]';
  const border =
    paperLightMode === true
      ? 'border-[#E3D9C8]'
      : paperLightMode === false
        ? 'border-white/[0.10]'
        : 'border-border/80';

  const chosen = decisionText.trim() || recommendation;

  const submit = async () => {
    if (submitting || !chosen.trim() || !confirmer.trim()) return;
    setSubmitting(true);
    setOutcome(null);
    const outcome = await runQuickResolve(
      {
        decisionId: decision.decision_id,
        decision: chosen,
        confirmer: confirmer.trim(),
        note: note.trim(),
        inscribeMemory,
      },
      decisions
    );
    rememberDecisionIdentity(identity, confirmer.trim(), '');
    setSubmitting(false);
    setOutcome(outcome);
    if (outcome === 'ok') {
      onQuickResolved({
        decisionId: decision.decision_id,
        fileId: decision.evidences[0]?.file_id ?? '',
        decisionText: chosen.trim(),
        confirmer: confirmer.trim(),
        blockingCleared: false,
      });
    }
  };

  return (
    <div
      data-quick-resolve-form={decision.decision_id}
      className={`mt-2 rounded-lg border ${border} p-2.5 space-y-2`}
    >
      {options.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {options.map((option) => (
            <button
              key={option}
              type="button"
              data-quick-resolve-option={option}
              onClick={() => setDecisionText(option)}
              className={`cursor-pointer rounded-full px-2 py-0.5 text-[11px] leading-none font-medium motion-safe:transition-colors ${
                decisionText.trim() === option
                  ? 'bg-[color:color-mix(in_srgb,var(--sem-decision)_16%,transparent)] text-[color:var(--sem-decision-ink)]'
                  : 'bg-muted/50 text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
              }`}
            >
              {option}
            </button>
          ))}
        </div>
      )}
      {!decisionText.trim() && options.length > 0 && recommendation && (
        <p className={`text-[11px] leading-4 ${inkSoft}`}>推荐：{recommendation}</p>
      )}
      <textarea
        value={decisionText}
        onChange={(e) => setDecisionText(e.target.value)}
        placeholder={options.length > 0 ? '或输入自定义决定…' : '决定：…'}
        rows={2}
        className="w-full rounded-md border border-border/70 bg-card px-2 py-1.5 text-[12px] leading-4 text-[color:var(--ink-strong)] outline-none focus:border-[color:var(--btn-secondary-border-hover)]"
      />
      <div className="flex flex-wrap items-center gap-1.5">
        <input
          value={confirmer}
          onChange={(e) => setConfirmer(e.target.value)}
          placeholder="确认人（必填）"
          className="min-w-0 flex-1 rounded-md border border-border/70 bg-card px-2 py-1 text-[12px] leading-4 text-[color:var(--ink-strong)] outline-none focus:border-[color:var(--btn-secondary-border-hover)]"
        />
        <button
          type="button"
          data-quick-resolve-submit=""
          disabled={submitting || !chosen.trim() || !confirmer.trim()}
          onClick={() => void submit()}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[color:color-mix(in_srgb,var(--sem-decision)_16%,transparent)] px-2.5 py-1 text-[11px] leading-none font-semibold text-[color:var(--sem-decision-ink)] disabled:cursor-not-allowed disabled:opacity-45"
        >
          {submitting ? (
            <Loader2 className="size-3 animate-spin" aria-hidden="true" />
          ) : (
            <Check className="size-3" aria-hidden="true" />
          )}
          确认拍板
        </button>
      </div>
      <input
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="批注（可选）"
        className="w-full rounded-md border border-border/70 bg-card px-2 py-1 text-[12px] leading-4 text-[color:var(--ink-soft)] outline-none focus:border-[color:var(--btn-secondary-border-hover)]"
      />
      <label className="flex cursor-pointer items-center gap-1.5 text-[11px] leading-4 text-[color:var(--ink-soft)]">
        <input
          type="checkbox"
          data-quick-resolve-inscribe=""
          checked={inscribeMemory}
          onChange={(e) => setInscribeMemory(e.target.checked)}
          className="size-3 cursor-pointer accent-[color:var(--sem-memory)]"
        />
        <span>同步写入项目长期记忆（AGENTS.md）</span>
      </label>
      {outcome && (
        <div
          data-quick-resolve-outcome={outcome}
          role="status"
          className={`flex flex-wrap items-center gap-2 text-[11px] leading-4 ${
            outcome === 'ok' ? 'text-[color:var(--sem-memory-ink)]' : 'text-[color:var(--stage-ink-exec-text)]'
          }`}
        >
          <span>{NOTICE_TEXT[outcome]}</span>
          {outcome === 'ok' && onDispatchAfterResolve && (
            <button
              type="button"
              data-quick-resolve-dispatch=""
              onClick={() =>
                onDispatchAfterResolve({
                  decisionId: decision.decision_id,
                  fileId: decision.evidences[0]?.file_id ?? '',
                  decisionText: chosen.trim(),
                })
              }
              className="cursor-pointer rounded-full border border-[color:color-mix(in_srgb,var(--sem-iteration)_40%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_10%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[color:var(--sem-iteration-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-iteration)_16%,transparent)]"
            >
              ↗ 就此决策签发任务单
            </button>
          )}
        </div>
      )}
    </div>
  );
};

export default QuickResolveForm;

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown } from 'lucide-react';
import type { StatementDetailDTO } from '../services/apiTypes';
import {
  loadDecisionIdentityMemory,
  rememberDecisionIdentity,
  type DecisionBlock,
  type DecisionResolveFormValues,
  type DecisionIdentityMemory,
} from '../utils/decisionBlocks';


const EFFECTIVE_SCOPE_PRESETS: readonly string[] = ['全量专项', '仅当前分支'];
const CUSTOM_OPTION = '__custom__';

export interface DecisionResolveCardProps {
  block: DecisionBlock;
  statement: StatementDetailDTO | null;
  presetOptions: readonly string[];
  recommendation?: string | null;
  impactBlocked?: readonly string[] | null;
  impactAllowed?: readonly string[] | null;
  paperLightMode: boolean;
  submitting: boolean;
  onSubmit: (values: DecisionResolveFormValues) => void;
  notice?: { kind: 'error' | 'ok' | 'conflict'; message: string } | null;
  onShowDiff?: () => void;
}

const DecisionResolveCard: React.FC<DecisionResolveCardProps> = ({
  block,
  statement,
  presetOptions,
  recommendation,
  impactBlocked,
  impactAllowed,
  paperLightMode,
  submitting,
  onSubmit,
  notice,
  onShowDiff,
}) => {
  const [identity, setIdentity] = useState<DecisionIdentityMemory>(() =>
    loadDecisionIdentityMemory()
  );
  const [choice, setChoice] = useState<string>('');
  const [customDecision, setCustomDecision] = useState<string>('');
  const [confirmer, setConfirmer] = useState<string>(
    statement?.confirmer_hint || identity.confirmers[0] || ''
  );
  const [role, setRole] = useState<string>(identity.roles[0] || '');
  const [scope, setScope] = useState<string>('');
  const [effectiveDate, setEffectiveDate] = useState<string>('');
  const [identityExpanded, setIdentityExpanded] = useState<boolean>(() => !confirmer.trim());
  const [note, setNote] = useState<string>('');
  const [settledChoice, setSettledChoice] = useState<string | null>(null);
  const [choicePopOpen, setChoicePopOpen] = useState(false);
  const choicePopRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!choicePopOpen) return;
    const handleDocMouseDown = (e: MouseEvent) => {
      if (choicePopRef.current && !choicePopRef.current.contains(e.target as Node)) {
        setChoicePopOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setChoicePopOpen(false);
      }
    };
    document.addEventListener('mousedown', handleDocMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleDocMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [choicePopOpen]);

  const listId = useMemo(() => `decision-identity-${block.line}`, [block.line]);
  const customMode = choice === CUSTOM_OPTION;
  const decisionValue = customMode ? customDecision : choice;

  const canSubmit =
    !!statement && !submitting && decisionValue.trim().length > 0 && confirmer.trim().length > 0;
  const canAcknowledge = !!statement && !submitting;

  const handleSubmit = () => {
    if (!canSubmit) return;
    const values: DecisionResolveFormValues = {
      decision: decisionValue,
      confirmer,
      role,
      effectiveScope: scope,
      effectiveDate,
      note,
    };
    setIdentity(rememberDecisionIdentity(identity, confirmer, role));
    setSettledChoice(decisionValue);
    onSubmit(values);
  };

  const handleAcknowledge = () => {
    if (!canAcknowledge) return;
    const effectiveConfirmer =
      confirmer.trim() || statement?.confirmer_hint || identity.confirmers[0] || '人工确认';
    const values: DecisionResolveFormValues = {
      decision: '已知悉（人工确认放行）',
      confirmer: effectiveConfirmer,
      role,
      effectiveScope: scope || '全量专项',
      effectiveDate,
      note: '已知悉快速放行',
    };
    setConfirmer(effectiveConfirmer);
    setIdentity(rememberDecisionIdentity(identity, effectiveConfirmer, role));
    setSettledChoice(values.decision);
    onSubmit(values);
  };

  const cardBorder = paperLightMode ? 'border-[#E3D9C8]' : 'border-[#3A3730]';
  const cardBg = paperLightMode ? 'bg-[#FBF7EF]' : 'bg-[#28241F]';
  const labelClass =
    'text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] shrink-0';
  const inputClass = `rounded border px-2 py-1 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] bg-transparent focus:outline-none focus:border-[color:var(--stage-ink-decision)] ${cardBorder} text-[color:var(--ink-strong)]`;
  const chipBase =
    'rounded-full px-2.5 py-0.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] transition-colors cursor-pointer border ';

  return (
    <div
      data-decision-card={block.line}
      className={`my-3 rounded-lg border ${cardBorder} ${cardBg} p-3.5`}
      aria-label={`拍板卡点：${block.title || block.priority}`}
    >
      <div className="flex flex-wrap items-center gap-2 mb-2.5">
        <span
          className={`rounded-full px-2 py-0.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium text-[color:var(--stage-ink-decision-text)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_12%,transparent)] tabular-nums`}
        >
          {block.priorities.join('/')} · 待拍板
        </span>
        <span className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)] truncate">
          {block.title || '（未命名卡点）'}
        </span>
        {statement && (
          <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-mono text-[color:var(--ink-soft)] truncate">
            {statement.code}
          </span>
        )}
      </div>

      {settledChoice ? (
        <div className="glx-fade-in flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:color-mix(in_srgb,var(--stage-ink-deliver)_35%,transparent)] bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_8%,transparent)] px-3 py-2">
          <span className="flex min-w-0 items-center gap-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--stage-ink-deliver-text)]">
            <CheckCircle2 className="size-4 shrink-0" />
            <span className="truncate">已确认：{settledChoice}</span>
          </span>
          <button
            type="button"
            data-decision-reopen={block.line}
            onClick={() => setSettledChoice(null)}
            className="shrink-0 cursor-pointer text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] underline decoration-dotted underline-offset-2 hover:text-[color:var(--ink-strong)]"
          >
            重审
          </button>
        </div>
      ) : (
      <>
      <div className="relative flex flex-wrap items-center gap-2 mb-2">
        <span className={labelClass}>决定</span>
        {!customMode ? (
          presetOptions.length > 0 && presetOptions.length <= 4 ? (
            <div
              role="radiogroup"
              aria-label="拍板决定（预设选项）"
              data-decision-choice={block.line}
              className="flex min-w-0 flex-wrap items-center gap-1.5"
            >
              {presetOptions.map((opt, i) => {
                const selected = choice === opt;
                return (
                  <button
                    key={opt}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-decision-option={i + 1}
                    onClick={() => setChoice(opt)}
                    className={`flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-left text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] motion-safe:transition-all ${
                      selected
                        ? 'border-[color:var(--stage-ink-decision)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] text-[color:var(--stage-ink-decision-text)] shadow-[0_2px_8px_-3px_rgba(168,118,43,0.35)]'
                        : `border-[color:var(--glass-hairline)] text-[color:var(--ink-soft)] hover:-translate-y-px hover:text-[color:var(--ink-strong)] ${cardBorder}`
                    }`}
                  >
                    <span
                      className={`inline-flex size-4 shrink-0 items-center justify-center rounded-full font-mono text-[10px] ${
                        selected
                          ? 'bg-[color:var(--stage-ink-decision)] text-white'
                          : 'bg-[color:var(--depth-1-bg)] text-[color:var(--ink-soft)]'
                      }`}
                    >
                      {i + 1}
                    </span>
                    <span className="line-clamp-2">{opt}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div ref={choicePopRef} className="relative min-w-0">
              <button
                type="button"
                aria-haspopup="listbox"
                aria-expanded={choicePopOpen}
                data-decision-choice={block.line}
                aria-label="拍板决定（预设选项）"
                onClick={() => setChoicePopOpen((v) => !v)}
                className={`flex max-w-full min-w-[14em] cursor-pointer items-center justify-between gap-2 rounded border px-2 py-1 text-left text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] ${cardBorder} motion-safe:transition-colors hover:border-[color:var(--stage-ink-decision)]`}
              >
                <span
                  className={`min-w-0 flex-1 truncate ${
                    choice ? 'text-[color:var(--ink-strong)]' : 'text-[color:var(--ink-soft)]'
                  }`}
                >
                  {choice || `选择决定（共 ${presetOptions.length} 项）…`}
                </span>
                <ChevronDown
                  className={`size-3.5 shrink-0 text-[color:var(--ink-soft)] motion-safe:transition-transform ${choicePopOpen ? 'rotate-180' : ''}`}
                />
              </button>
              {choicePopOpen && (
                <div
                  role="listbox"
                  aria-label="拍板决定（预设选项）"
                  data-decision-choice-pop=""
                  className="glx-popover-in absolute left-0 top-[calc(100%+4px)] z-30 max-h-[280px] w-[min(26rem,calc(100vw-4rem))] overflow-y-auto rounded-[12px] border border-border/80 bg-popover p-1.5 shadow-[var(--glass-shadow-pop)]"
                >
                  {presetOptions.map((opt, i) => {
                    const selected = choice === opt;
                    return (
                      <button
                        key={opt}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        data-decision-option={i + 1}
                        onClick={() => {
                          setChoice(opt);
                          setChoicePopOpen(false);
                        }}
                        className={`flex w-full cursor-pointer items-center gap-2 rounded-[8px] px-2 py-1.5 text-left text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] motion-safe:transition-colors ${
                          selected
                            ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                            : 'text-[color:var(--ink-strong)] hover:bg-accent/70'
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`inline-flex size-4 shrink-0 items-center justify-center rounded-full border font-mono text-[10px] ${
                            selected
                              ? 'border-[color:var(--stage-ink-decision)] bg-[color:var(--stage-ink-decision)] text-white'
                              : 'border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)] text-[color:var(--ink-soft)]'
                          }`}
                        >
                          {i + 1}
                        </span>
                        <span className="min-w-0 flex-1">{opt}</span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    role="option"
                    aria-selected={false}
                    data-decision-option="custom"
                    onClick={() => {
                      setChoice(CUSTOM_OPTION);
                      setChoicePopOpen(false);
                    }}
                    className="mt-0.5 flex w-full cursor-pointer items-center gap-2 rounded-[8px] border-t border-[color:var(--glass-hairline)] px-2 pt-2 text-left text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
                  >
                    <span
                      aria-hidden="true"
                      className="inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)] font-mono text-[10px] text-[color:var(--ink-soft)]"
                    >
                      ✎
                    </span>
                    自定义…
                  </button>
                </div>
              )}
            </div>
          )
        ) : (
          <input
            type="text"
            value={customDecision}
            onChange={(e) => setCustomDecision(e.target.value)}
            data-decision-custom={block.line}
            aria-label="拍板决定（自定义输入）"
            placeholder="填写决定…"
            className={`${inputClass} w-56`}
          />
        )}
        {!customMode && (
          <button
            type="button"
            onClick={() => setChoice(CUSTOM_OPTION)}
            className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] cursor-pointer"
          >
            自定义…
          </button>
        )}
        {customMode && (
          <button
            type="button"
            onClick={() => {
              setChoice('');
              setCustomDecision('');
            }}
            className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] cursor-pointer"
          >
            改用预设
          </button>
        )}
        {recommendation && (
          <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--stage-ink-deliver-text)] truncate max-w-[16em]">
            推荐：{recommendation}
          </span>
        )}
      </div>

      {identityExpanded ? (
        <div className="space-y-2 mb-2.5" data-decision-identity-editor="">
          <div className="flex flex-wrap items-center gap-2">
            <span className={labelClass}>确认人</span>
            <input
              type="text"
              value={confirmer}
              onChange={(e) => setConfirmer(e.target.value)}
              list={listId}
              data-decision-confirmer={block.line}
              aria-label="拍板确认人"
              placeholder="填写或从最近使用中选择…"
              className={`${inputClass} w-44`}
            />
            <span className={labelClass}>角色</span>
            <input
              type="text"
              value={role}
              onChange={(e) => setRole(e.target.value)}
              list={listId}
              data-decision-role={block.line}
              aria-label="拍板角色（可选）"
              placeholder="可选"
              className={`${inputClass} w-36`}
            />
            <datalist id={listId}>
              {identity.confirmers.map((c) => (
                <option key={`c-${c}`} value={c} />
              ))}
              {identity.roles.map((r) => (
                <option key={`r-${r}`} value={r} />
              ))}
            </datalist>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className={labelClass}>生效范围</span>
            {EFFECTIVE_SCOPE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                aria-pressed={scope === preset}
                onClick={() => setScope((prev) => (prev === preset ? '' : preset))}
                className={
                  chipBase +
                  (scope === preset
                    ? 'border-[color:var(--stage-ink-decision)] text-[color:var(--stage-ink-decision-text)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)]'
                    : `text-[color:var(--ink-soft)] ${cardBorder}`)
                }
              >
                {preset}
              </button>
            ))}
            <input
              type="text"
              value={scope}
              onChange={(e) => setScope(e.target.value)}
              aria-label="影响范围（自定义）"
              placeholder="或自定义…"
              className={`${inputClass} w-36`}
            />
            <span className={labelClass}>生效日期</span>
            <input
              type="date"
              value={effectiveDate}
              onChange={(e) => setEffectiveDate(e.target.value)}
              data-decision-date={block.line}
              aria-label="生效日期"
              className={`${inputClass} w-40`}
            />
          </div>

          <button
            type="button"
            data-decision-identity-collapse={block.line}
            onClick={() => setIdentityExpanded(false)}
            className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] cursor-pointer"
          >
            收起确认身份
          </button>
        </div>
      ) : (
        <button
          type="button"
          data-decision-identity-summary={block.line}
          onClick={() => setIdentityExpanded(true)}
          aria-expanded="false"
          className={`mb-2.5 flex w-full items-center justify-between gap-2 rounded border px-2 py-1 text-left text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] cursor-pointer ${cardBorder}`}
        >
          <span className="truncate">
            确认身份：{confirmer.trim() || '未填写'} {role.trim() ? `· ${role.trim()}` : ''} ·{' '}
            {scope.trim() || '全量专项'} · {effectiveDate || '今日生效'}
          </span>
          <span className="shrink-0 underline decoration-dotted underline-offset-2">修改</span>
        </button>
      )}

      <textarea
        rows={1}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onInput={(e) => {
          const el = e.currentTarget;
          el.style.height = 'auto';
          el.style.height = `${Math.min(120, el.scrollHeight)}px`;
        }}
        placeholder="补充说明（可选，随内容自动长高）"
        aria-label="拍板补充说明"
        className={`${inputClass} mb-2.5 w-full resize-none overflow-hidden`}
      />

      {(impactBlocked?.length ?? 0) + (impactAllowed?.length ?? 0) > 0 && (
        <div className="flex flex-wrap items-center gap-3 mb-2.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] tabular-nums">
          {!!impactBlocked?.length && <span>阻塞 {impactBlocked.length} 项事项</span>}
          {!!impactAllowed?.length && <span>放行 {impactAllowed.length} 项核对</span>}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          data-decision-submit={block.line}
          onClick={handleSubmit}
          disabled={!canSubmit}
          title={
            !statement
              ? '未匹配到服务端陈述（statement），拍板回写需本地服务端点支持'
              : canSubmit
                ? `回写 ${block.priorities.join('/')} 拍板结果至源文件（后端 CAS）`
                : '请先填写决定与确认人'
          }
          className={`rounded-md px-3.5 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium transition-colors ${
            canSubmit
              ? 'cursor-pointer bg-[color:var(--stage-ink-decision)] text-white hover:opacity-90'
              : 'cursor-not-allowed bg-[color:color-mix(in_srgb,var(--ink-soft)_14%,transparent)] text-[color:var(--ink-soft)]'
          }`}
        >
          {submitting ? '拍板回写中…' : '确认拍板'}
        </button>
        <button
          type="button"
          data-decision-ack={block.line}
          onClick={handleAcknowledge}
          disabled={!canAcknowledge}
          title={
            !statement
              ? '未匹配到服务端陈述（statement），无法写回源文件'
              : '以「已知悉（人工确认放行）」原位写回 .md、扣减未决计数并解除下游事项阻塞'
          }
          className={`rounded-md border px-3 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium transition-colors ${
            canAcknowledge
              ? 'cursor-pointer border-[color:var(--stage-ink-deliver)] text-[color:var(--stage-ink-deliver-text)] bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_8%,transparent)] hover:bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_16%,transparent)]'
              : 'cursor-not-allowed border-[color:var(--glass-hairline)] text-[color:var(--ink-soft)] opacity-60'
          }`}
        >
          已知悉
        </button>
        {!statement && (
          <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
            本地服务未提供该卡点的陈述（statement）——表单可预填，回写待端点可用
          </span>
        )}
        {statement && !canSubmit && (
          <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
            请先填写决定与确认人
          </span>
        )}
      </div>

      {notice && (
        <div
          className={`mt-2.5 rounded border px-2.5 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] ${
            notice.kind === 'ok'
              ? 'border-[color:var(--stage-ink-deliver)] text-[color:var(--stage-ink-deliver-text)]'
              : 'border-[color:var(--stage-ink-anomaly)] text-[color:var(--stage-ink-anomaly-text)]'
          }`}
          role="status"
        >
          <span>{notice.message}</span>
          {notice.kind === 'conflict' && onShowDiff && (
            <button
              type="button"
              onClick={onShowDiff}
              className="ml-2 underline underline-offset-2 cursor-pointer"
            >
              查看版本对比
            </button>
          )}
        </div>
      )}
      </>
      )}
    </div>
  );
};

export default DecisionResolveCard;

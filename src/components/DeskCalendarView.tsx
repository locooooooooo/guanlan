import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Brain,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ClipboardCopy,
  CornerDownLeft,
  FileText,
  GitCommitHorizontal,
  LayoutGrid,
  Scale,
  Send,
  Sparkles,
} from 'lucide-react';
import type { DispatchSummaryDto, OrcaStatusResponse } from '../services/apiTypes';
import type { DecisionAssertion } from '../types/guanlan';
import type { MemoryRuleWall } from '../utils/memoryRules';
import type {
  ActiveDaySummary,
  DeskDayPageModel,
  MonthRibbonDay,
} from '../utils/deskCalendar';
import type { WorkBurst } from '../utils/sessionBursts';
import { formatLocalClock } from '../utils/timeFormat';
import QuickResolveForm from './QuickResolveForm';

export interface DeskCalendarViewProps {
  model: DeskDayPageModel;
  ribbonDays: readonly MonthRibbonDay[];
  monthLabel: string;
  projectName: string;
  totalDocsCount: number;
  decisions: readonly DecisionAssertion[];
  ruleWall: MemoryRuleWall;
  recentlyResolvedTexts: Readonly<Record<string, string>>;
  onSelectDate: (date: string) => void;
  onJumpToToday: () => void;
  onZoomToMonth: () => void;
  onOpenHandoff?: () => void;
  onOpenDoc: (fileId: string) => void;
  onOpenDecision: (decisionId: string) => void;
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
  onDispatchBurst?: (burst: WorkBurst) => void;
  onDispatchDecision?: (decisionId: string) => void;
  onInspectDispatch?: (dispatchId: string) => void;
  orcaStatus?: OrcaStatusResponse | null;
  selectedOrcaAgent?: string;
  onSelectOrcaAgent?: (agentId: string) => void;
  evidenceCount?: number;
  quickDispatchFocusSeq?: number;
  onQuickDispatchToOrca?: (
    intentText: string,
    agentOverride?: string | null
  ) => Promise<{ ok: boolean; fallbackCopied?: boolean; dispatchId?: string }>;
  onCopyHandoff?: () => Promise<boolean> | boolean;
  onOpenInOrca?: (dispatchId: string, mode?: 'activate' | 'diff') => Promise<boolean> | void;
  onPrevActiveDay: (day: ActiveDaySummary) => void;
  onNextActiveDay: (day: ActiveDaySummary) => void;
}

/** 案头单页宣纸台历（近景默认首屏）：月微缩刻度眉 + 920px 暖宣纸页 + 去框三原色日课流 + 今日清平空态。 */
export const DeskCalendarView: React.FC<DeskCalendarViewProps> = ({
  model,
  ribbonDays,
  monthLabel,
  projectName,
  totalDocsCount,
  decisions,
  ruleWall,
  recentlyResolvedTexts,
  onSelectDate,
  onJumpToToday,
  onZoomToMonth,
  onOpenHandoff,
  onOpenDoc,
  onOpenDecision,
  onQuickResolved,
  onDispatchAfterResolve,
  onDispatchBurst,
  onDispatchDecision,
  onInspectDispatch,
  orcaStatus = null,
  selectedOrcaAgent = '',
  onSelectOrcaAgent,
  evidenceCount = 0,
  quickDispatchFocusSeq = 0,
  onQuickDispatchToOrca,
  onCopyHandoff,
  onOpenInOrca,
  onPrevActiveDay,
  onNextActiveDay,
}) => {
  const [expandedResolveId, setExpandedResolveId] = useState<string | null>(
    model.pendingDecisions[0]?.decisionId ?? null
  );
  const [preselectedOption, setPreselectedOption] = useState<Record<string, string>>({});
  const [expandedBurstIds, setExpandedBurstIds] = useState<Readonly<Record<string, boolean>>>({});
  const [showAllRules, setShowAllRules] = useState(false);
  const [quickIntent, setQuickIntent] = useState('');
  const [quickDispatchBusy, setQuickDispatchBusy] = useState(false);
  const quickInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (quickDispatchFocusSeq > 0) {
      quickInputRef.current?.focus();
    }
  }, [quickDispatchFocusSeq]);

  const orcaOnline = Boolean(orcaStatus?.running && orcaStatus.runtime_ready);
  const orcaAgents = orcaStatus?.agents ?? [];
  const effectiveAgent =
    selectedOrcaAgent && orcaAgents.some((a) => a.id === selectedOrcaAgent)
      ? selectedOrcaAgent
      : orcaStatus?.default_agent ?? orcaAgents[0]?.id ?? '';

  const submitQuickDispatch = async () => {
    if (quickDispatchBusy) return;
    if (!orcaOnline) {
      if (onCopyHandoff) {
        setQuickDispatchBusy(true);
        try {
          await onCopyHandoff();
        } finally {
          setQuickDispatchBusy(false);
        }
      } else {
        onOpenHandoff?.();
      }
      return;
    }
    const text = quickIntent.trim();
    if (!text || !onQuickDispatchToOrca) return;
    setQuickDispatchBusy(true);
    try {
      const res = await onQuickDispatchToOrca(text, effectiveAgent || null);
      if (res.ok) {
        setQuickIntent('');
      }
    } finally {
      setQuickDispatchBusy(false);
    }
  };

  const toggleBurst = (id: string) => {
    setExpandedBurstIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const activeDecisionsMap = new Map(decisions.map((d) => [d.decision_id, d]));
  const hasDecisionsSection =
    model.pendingDecisions.length > 0 ||
    model.resolvedDecisions.length > 0 ||
    model.dispatches.length > 0;
  const hasIterationsSection =
    model.bursts.length > 0 ||
    model.runningDispatches.length > 0 ||
    (!model.isPeacefulEmpty && model.serverEventCountForDay > 0);
  const hasMemorySection = model.newMemories.length > 0 || model.totalActivePrinciplesCount > 0;

  return (
    <div
      data-desk-calendar-stage=""
      className="flex-1 min-h-full bg-[color:var(--desk-backdrop)] px-4 sm:px-8 py-6 sm:py-8"
    >
      <div
        data-calendar-month-ribbon=""
        className="mx-auto mb-3 flex max-w-[920px] flex-wrap items-center justify-between gap-2 px-1"
      >
        <div className="flex flex-wrap items-center gap-0.5 sm:gap-1" aria-label={`${monthLabel}微缩日期刻度`}>
          {ribbonDays.map((day) => (
            <button
              key={day.date}
              type="button"
              data-ribbon-day={day.date}
              onClick={() => onSelectDate(day.date)}
              title={`${day.date}${day.hasDecision ? ' · 有拍板' : ''}${day.hasIteration ? ' · 有回合' : ''}`}
              className={`relative flex h-7 w-6 cursor-pointer flex-col items-center justify-center rounded-md font-mono text-[11px] tabular-nums transition-colors ${
                day.isSelected
                  ? 'bg-[color:var(--ink-anchor)] text-[color:var(--paper-on-ink)] font-semibold'
                  : day.isToday
                    ? 'ring-1 ring-[color:var(--ink-strong)] text-[color:var(--ink-strong)] font-semibold'
                    : 'text-[color:var(--ink-soft)] hover:bg-[color:color-mix(in_srgb,var(--ink-anchor)_7%,transparent)]'
              }`}
            >
              <span>{String(day.dayNumber).padStart(2, '0')}</span>
              <span className="flex items-center gap-0.5 h-1.5">
                {day.hasDecision && (
                  <span
                    aria-hidden="true"
                    className="size-1 rounded-full bg-[color:var(--sem-decision)]"
                  />
                )}
                {day.hasIteration && (
                  <span
                    aria-hidden="true"
                    className="size-1 rounded-full bg-[color:var(--sem-iteration)]"
                  />
                )}
              </span>
            </button>
          ))}
        </div>

        <button
          type="button"
          data-calendar-zoom-month=""
          onClick={onZoomToMonth}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] px-3 py-1 text-[11.5px] font-medium text-[color:var(--ink-strong)] hover:opacity-90"
        >
          <LayoutGrid className="size-3.5 text-[color:var(--ink-soft)]" aria-hidden="true" />
          <span>退后看整月挂历 (M)</span>
        </button>
      </div>

      <article
        data-desk-calendar-paper=""
        className="glx-calendar-zoom-enter relative mx-auto max-w-[920px] rounded-[18px] border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] px-6 py-7 sm:px-10 sm:py-9 shadow-[var(--desk-paper-shadow)]"
      >
        {!model.isToday && (
          <div
            data-calendar-history-bookmark=""
            className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--sem-decision)]/25 bg-[color:color-mix(in_srgb,var(--sem-decision)_8%,transparent)] px-3 py-1.5 text-[12px]"
          >
            <span className="font-medium text-[color:var(--sem-decision-ink)]">
              历史回放 · 正在查看 {model.monthLabel}{model.dayNumberLabel}日 日历存档
            </span>
            <button
              type="button"
              data-calendar-back-today=""
              onClick={onJumpToToday}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[color:var(--ink-anchor)] px-2.5 py-0.5 text-[11px] font-medium text-[color:var(--paper-on-ink)] hover:opacity-90"
            >
              <CornerDownLeft className="size-3" aria-hidden="true" />
              <span>回到今日 (T)</span>
            </button>
          </div>
        )}

        <header className="flex flex-col gap-4 pb-6 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0 space-y-2">
            <div className="flex items-baseline gap-3">
              <button
                type="button"
                data-calendar-header-date=""
                onClick={onZoomToMonth}
                title="点击退后展开整月挂历 (M)"
                className="group inline-flex cursor-pointer items-baseline gap-2.5 text-left"
              >
                <span className="font-serif-claude text-[15px] font-semibold tracking-wide text-[color:var(--ink-soft)] group-hover:text-[color:var(--accent-iris-deep)]">
                  {model.monthLabel}
                </span>
                <span className="font-serif-claude text-[40px] leading-none font-bold tracking-tight tabular-nums text-[color:var(--ink-strong)] group-hover:text-[color:var(--accent-iris-deep)]">
                  {model.dayNumberLabel}
                </span>
              </button>
              <div className="flex flex-wrap items-center gap-2 text-[13px] text-[color:var(--ink-soft)]">
                <span className="font-medium text-[color:var(--ink-strong)]">{model.weekdayLabel}</span>
                <span aria-hidden="true" className="opacity-40">·</span>
                <span className={model.isToday ? 'text-[color:var(--sem-iteration-ink)] font-medium' : ''}>
                  {model.isToday ? '今日' : '历史存档'}
                </span>
              </div>
            </div>
            <p data-home-brief="" className="text-[13.5px] leading-relaxed text-[color:var(--ink-soft)]">
              <span data-home-brief-line="">{model.summaryLine}</span>
            </p>
          </div>

          <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
            <div
              data-home-sidebar-project=""
              className="flex items-center gap-2 text-[12px] text-[color:var(--ink-soft)]"
            >
              <span>项目：{projectName || '当前工作区'}</span>
              <span aria-hidden="true" className="opacity-40">·</span>
              <span className="font-mono tabular-nums">{totalDocsCount} 份卷宗</span>
              {orcaOnline && (
                <>
                  <span aria-hidden="true" className="opacity-40">·</span>
                  <span
                    data-calendar-orca-status="running"
                    className="inline-flex items-center gap-1.5 font-medium text-[color:var(--sem-memory-ink)]"
                  >
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-[color:var(--sem-memory)]"
                    />
                    <span>Orca 运行中</span>
                  </span>
                </>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                data-calendar-prev-active=""
                disabled={!model.prevActiveDay}
                onClick={() => model.prevActiveDay && onPrevActiveDay(model.prevActiveDay)}
                title="上一活跃日 ([)"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[color:var(--desk-paper-edge)] px-2.5 py-1 text-[11.5px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ChevronLeft className="size-3.5" aria-hidden="true" />
                <span>上一活跃日</span>
              </button>
              {!model.isToday && (
                <button
                  type="button"
                  data-calendar-next-active=""
                  disabled={!model.nextActiveDay}
                  onClick={() => model.nextActiveDay && onNextActiveDay(model.nextActiveDay)}
                  title="下一活跃日 (])"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[color:var(--desk-paper-edge)] px-2.5 py-1 text-[11.5px] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <span>下一活跃日</span>
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </button>
              )}
              {!orcaOnline && onCopyHandoff ? (
                <button
                  type="button"
                  data-calendar-handoff="copy"
                  onClick={() => void onCopyHandoff()}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] px-3 py-1 text-[11.5px] font-medium text-[color:var(--ink-strong)] hover:border-[color:var(--ink-anchor)]"
                >
                  <ClipboardCopy className="size-3" aria-hidden="true" />
                  <span>复制交棒单</span>
                </button>
              ) : (
                onOpenHandoff && (
                  <button
                    type="button"
                    data-calendar-handoff=""
                    onClick={onOpenHandoff}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--ink-anchor)] px-3 py-1 text-[11.5px] font-medium text-[color:var(--paper-on-ink)] hover:opacity-90"
                  >
                    <Send className="size-3" aria-hidden="true" />
                    <span>交棒给智能体</span>
                  </button>
                )
              )}
            </div>
          </div>
        </header>

        {model.isToday && (onQuickDispatchToOrca || onCopyHandoff || onOpenHandoff) && (
          <div data-calendar-quick-dispatch="" className="pb-5 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[color:var(--desk-paper-edge)] bg-[color:color-mix(in_srgb,var(--desk-backdrop)_38%,var(--desk-paper))] px-3 py-2 focus-within:border-[color:var(--accent-iris)]">
              <span className="shrink-0 text-[12.5px] text-[color:var(--ink-soft)] select-none">
                ✎ 交代一件事：
              </span>
              <input
                ref={quickInputRef}
                type="text"
                value={quickIntent}
                disabled={quickDispatchBusy}
                onChange={(e) => setQuickIntent(e.target.value)}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                    e.preventDefault();
                    void submitQuickDispatch();
                  } else if (e.key === 'Escape') {
                    e.currentTarget.blur();
                  }
                }}
                placeholder={
                  orcaOnline
                    ? '按 D 聚焦，Ctrl+Enter 直发 Orca 独立沙盒…'
                    : 'Orca 未运行，可直接复制本轮增量交棒单…'
                }
                data-calendar-quick-dispatch-input=""
                className="min-w-[180px] flex-1 bg-transparent text-[13px] text-[color:var(--ink-strong)] placeholder:text-[color:var(--ink-soft)]/75 focus:outline-none"
              />
              {orcaOnline && orcaAgents.length > 0 && (
                <select
                  aria-label="选择 Orca 主控智能体"
                  data-calendar-orca-agent=""
                  value={effectiveAgent}
                  disabled={quickDispatchBusy}
                  onChange={(e) => onSelectOrcaAgent?.(e.target.value)}
                  className="cursor-pointer rounded-full border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] px-2.5 py-0.5 text-[11px] font-medium text-[color:var(--ink-strong)] focus:outline-none"
                >
                  {orcaAgents.map((agent) => (
                    <option key={agent.id} value={agent.id}>
                      {agent.name}
                    </option>
                  ))}
                </select>
              )}
              <button
                type="button"
                disabled={quickDispatchBusy || (orcaOnline && !quickIntent.trim())}
                data-calendar-dispatch-submit=""
                data-calendar-dispatch-mode={orcaOnline ? 'orca' : 'fallback'}
                onClick={() => void submitQuickDispatch()}
                className={`inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-3 py-1 text-[11.5px] font-medium transition-opacity disabled:cursor-not-allowed disabled:opacity-45 ${
                  orcaOnline
                    ? 'bg-[color:var(--ink-anchor)] text-[color:var(--paper-on-ink)] hover:opacity-90'
                    : 'border border-[color:var(--desk-paper-edge)] bg-[color:var(--desk-paper)] text-[color:var(--ink-strong)] hover:border-[color:var(--ink-anchor)]'
                }`}
              >
                {orcaOnline ? (
                  <>
                    <Send className="size-3" aria-hidden="true" />
                    <span>{quickDispatchBusy ? '派发中…' : '派给 Orca ⌘↵'}</span>
                  </>
                ) : (
                  <>
                    <ClipboardCopy className="size-3" aria-hidden="true" />
                    <span>复制交棒单</span>
                  </>
                )}
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 pl-1 text-[11px] text-[color:var(--ink-soft)]">
              <span>自动注入：🧠 {model.totalActivePrinciplesCount} 条现行铁律</span>
              {evidenceCount > 0 && (
                <>
                  <span aria-hidden="true" className="opacity-40">·</span>
                  <button
                    type="button"
                    data-calendar-evidence-badge=""
                    onClick={onOpenHandoff}
                    className="cursor-pointer hover:text-[color:var(--accent-iris-deep)] hover:underline"
                  >
                    📎 证据篮与批注 {evidenceCount} 处
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {model.isPeacefulEmpty ? (
          <section
            data-calendar-peaceful-empty=""
            className="border-t border-dashed border-[color:var(--desk-divider)] pt-12 pb-6"
          >
            <div className="mx-auto max-w-lg text-center space-y-2 py-8">
              <p className="font-serif-claude text-[19px] font-semibold text-[color:var(--ink-strong)]">
                今日清平
              </p>
              <p className="text-[13.5px] text-[color:var(--ink-soft)]">
                案头无阻塞卡点，智能体今日尚无新提交。
              </p>
            </div>

            <footer className="mt-8 border-t border-dashed border-[color:var(--desk-divider)] pt-5 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
              {model.prevActiveDay ? (
                <button
                  type="button"
                  data-calendar-peaceful-prev=""
                  onClick={() => model.prevActiveDay && onPrevActiveDay(model.prevActiveDay)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-[color:var(--desk-paper-edge)] px-3 py-1.5 text-[12px] font-medium text-[color:var(--ink-strong)] hover:border-[color:var(--accent-iris)]"
                >
                  <ChevronLeft className="size-3.5 text-[color:var(--sem-iteration-ink)]" aria-hidden="true" />
                  <span>
                    翻看上一活跃日：{model.prevActiveDay.monthDayLabel}
                    {model.prevActiveDay.burstCount > 0
                      ? `（完成 ${model.prevActiveDay.burstCount} 个工作回合）`
                      : ''}
                  </span>
                </button>
              ) : (
                <span className="text-[12px] text-[color:var(--ink-soft)]">工作区尚未记录过历史活跃日</span>
              )}

              {model.coreDocuments.length > 0 && (
                <div data-calendar-core-docs="" className="flex flex-wrap items-center gap-2">
                  <span className="text-[11.5px] text-[color:var(--ink-soft)]">常备核心卷宗：</span>
                  {model.coreDocuments.map((doc) => (
                    <button
                      key={doc.fileId}
                      type="button"
                      onClick={() => onOpenDoc(doc.fileId)}
                      title={doc.relativePath}
                      className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[color:var(--desk-paper-edge)] px-2.5 py-0.5 text-[11.5px] text-[color:var(--ink-strong)] hover:border-[color:var(--accent-iris)]"
                    >
                      <FileText className="size-3 text-[color:var(--ink-soft)]" aria-hidden="true" />
                      <span>{doc.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </footer>
          </section>
        ) : (
          <div className="space-y-0">
            {hasDecisionsSection && (
              <section
                data-calendar-section="decisions"
                className="border-t border-dashed border-[color:var(--desk-divider)] py-5 space-y-3.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <h2 className="inline-flex items-center gap-2 text-[13px] font-semibold text-[color:var(--sem-decision-ink)]">
                    <Scale className="size-3.5" aria-hidden="true" />
                    <span>待你拍板 ({model.pendingDecisions.length})</span>
                  </h2>
                  {model.resolvedDecisions.length > 0 && (
                    <span className="text-[11.5px] text-[color:var(--ink-soft)]">
                      当日已定案 {model.resolvedDecisions.length} 项
                    </span>
                  )}
                </div>

                {model.dispatches.length > 0 && (
                  <div className="space-y-1.5">
                    {model.dispatches.map((disp: DispatchSummaryDto) => (
                      <div
                        key={disp.dispatch_id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--sem-decision)]/25 bg-[color:color-mix(in_srgb,var(--sem-decision)_7%,transparent)] px-3 py-2 text-[12px]"
                      >
                        <div className="min-w-0 flex items-center gap-2">
                          <span className="font-mono font-semibold text-[color:var(--sem-decision-ink)]">
                            {disp.dispatch_id}
                          </span>
                          <span className="truncate text-[color:var(--ink-strong)]">{disp.title}</span>
                        </div>
                        <div className="flex items-center gap-3">
                          {onOpenInOrca &&
                            disp.target_platform === 'orca' &&
                            Boolean(disp.worktree_path || disp.branch) && (
                              <button
                                type="button"
                                data-calendar-jump-orca={disp.dispatch_id}
                                onClick={() => void onOpenInOrca(disp.dispatch_id, 'activate')}
                                className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
                              >
                                <span>跳去车间</span>
                                <ArrowUpRight className="size-3" aria-hidden="true" />
                              </button>
                            )}
                          {onInspectDispatch && (
                            <button
                              type="button"
                              onClick={() => onInspectDispatch(disp.dispatch_id)}
                              className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-[color:var(--sem-decision-ink)] hover:underline"
                            >
                              <span>进入验看</span>
                              <ArrowUpRight className="size-3" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {model.pendingDecisions.map((item) => {
                  const fullDecision = activeDecisionsMap.get(item.decisionId);
                  const resolvedLocally = recentlyResolvedTexts[item.decisionId];
                  const isExpanded = expandedResolveId === item.decisionId;
                  if (resolvedLocally) {
                    return (
                      <div
                        key={item.decisionId}
                        data-calendar-stamped={item.decisionId}
                        className="flex items-center justify-between gap-2 border-l-2 border-[color:var(--sem-memory)] pl-3.5 py-1 text-[13px]"
                      >
                        <span className="inline-flex items-center gap-2 text-[color:var(--sem-memory-ink)] font-medium">
                          <Check className="size-3.5 shrink-0" aria-hidden="true" />
                          <span>已定案：{resolvedLocally}</span>
                        </span>
                        <span className="text-[11.5px] text-[color:var(--ink-soft)]">{item.question}</span>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={item.decisionId}
                      data-calendar-decision-item={item.decisionId}
                      className="border-l-2 border-[color:var(--sem-decision)] pl-3.5 space-y-2"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <div className="min-w-0 flex flex-wrap items-center gap-2">
                          <span className="text-[14px] font-semibold text-[color:var(--ink-strong)]">
                            {item.question}
                          </span>
                          {item.isCarriedOver && item.originMonthDay && (
                            <span
                              data-calendar-carried-over={item.originMonthDay}
                              className="rounded-full bg-[color:color-mix(in_srgb,var(--sem-decision)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[color:var(--sem-decision-ink)]"
                            >
                              源自 {item.originMonthDay} 遗留
                            </span>
                          )}
                          {item.conflictNote && (
                            <span className="text-[11px] text-[color:var(--stage-ink-exec-text)]">
                              {item.conflictNote}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenDecision(item.decisionId)}
                          className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] text-[color:var(--ink-soft)] hover:text-[color:var(--accent-iris-deep)]"
                        >
                          <span>{item.sourcePath || '查看依据'}</span>
                          <ArrowUpRight className="size-3" aria-hidden="true" />
                        </button>
                      </div>

                      {fullDecision && (
                        <div className="space-y-2">
                          {item.options.length > 0 && !isExpanded && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              {item.options.map((opt, idx) => (
                                <button
                                  key={opt}
                                  type="button"
                                  onClick={() => {
                                    setPreselectedOption((prev) => ({
                                      ...prev,
                                      [item.decisionId]: opt,
                                    }));
                                    setExpandedResolveId(item.decisionId);
                                  }}
                                  className="cursor-pointer rounded-full border border-[color:var(--desk-paper-edge)] px-2.5 py-0.5 text-[11.5px] text-[color:var(--ink-strong)] hover:border-[color:var(--sem-decision)]"
                                >
                                  {idx + 1} {opt}
                                </button>
                              ))}
                              <button
                                type="button"
                                data-brief-quick-resolve={item.decisionId}
                                onClick={() => setExpandedResolveId(item.decisionId)}
                                className="cursor-pointer rounded-full bg-[color:var(--sem-decision-ink)] px-3 py-0.5 text-[11.5px] font-medium text-[color:var(--paper-on-ink)]"
                              >
                                确认拍板
                              </button>
                              {onDispatchDecision && (
                                <button
                                  type="button"
                                  onClick={() => onDispatchDecision(item.decisionId)}
                                  className="cursor-pointer text-[11.5px] text-[color:var(--ink-soft)] underline decoration-dotted underline-offset-2 hover:text-[color:var(--ink-strong)]"
                                >
                                  先交给智能体调研
                                </button>
                              )}
                            </div>
                          )}
                          {(isExpanded || item.options.length === 0) && (
                            <div data-brief-quick-resolve={item.decisionId} className="pt-1">
                              <QuickResolveForm
                                decision={fullDecision}
                                initialDecision={
                                  preselectedOption[item.decisionId] ??
                                  item.recommendation ??
                                  item.options[0] ??
                                  ''
                                }
                                decisions={decisions}
                                onQuickResolved={onQuickResolved}
                                onDispatchAfterResolve={onDispatchAfterResolve}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                {model.resolvedDecisions.length > 0 && (
                  <div className="space-y-1.5 pt-1">
                    {model.resolvedDecisions.map((res) => (
                      <div
                        key={res.decisionId}
                        data-calendar-resolved-item={res.decisionId}
                        className="flex flex-wrap items-center justify-between gap-2 text-[12.5px] text-[color:var(--ink-soft)]"
                      >
                        <span className="inline-flex items-center gap-1.5 text-[color:var(--ink-strong)]">
                          <Check className="size-3.5 text-[color:var(--sem-memory-ink)]" aria-hidden="true" />
                          <span>已定案：{res.decisionText}</span>
                        </span>
                        <span className="text-[11px]">
                          {res.confirmer}
                          {res.sourcePath ? ` · ${res.sourcePath}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {hasIterationsSection && (
              <section
                data-calendar-section="iterations"
                className="border-t border-dashed border-[color:var(--desk-divider)] py-5 space-y-3"
              >
                <h2 className="inline-flex items-center gap-2 text-[13px] font-semibold text-[color:var(--sem-iteration-ink)]">
                  <GitCommitHorizontal className="size-3.5" aria-hidden="true" />
                  <span>
                    {model.isToday ? '今日推进回合' : '当日推进回合'} (
                    {model.bursts.length + model.runningDispatches.length})
                  </span>
                </h2>

                {model.runningDispatches.length > 0 && (
                  <div className="space-y-1.5">
                    {model.runningDispatches.map((disp) => {
                      const clock = formatLocalClock(new Date(disp.created_at_ms).toISOString());
                      return (
                        <div
                          key={disp.dispatch_id}
                          data-calendar-running-dispatch={disp.dispatch_id}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--sem-iteration)]/25 bg-[color:color-mix(in_srgb,var(--sem-iteration)_6%,transparent)] px-3 py-2 text-[12.5px]"
                        >
                          <div className="min-w-0 flex items-center gap-2.5">
                            <span className="font-mono text-[11.5px] tabular-nums text-[color:var(--ink-soft)]">
                              {clock || '--:--'}
                            </span>
                            <span className="truncate font-medium text-[color:var(--ink-strong)]">
                              {disp.title}
                            </span>
                            {disp.branch && (
                              <span className="hidden sm:inline font-mono text-[11px] text-[color:var(--ink-soft)]">
                                {disp.branch}
                              </span>
                            )}
                          </div>
                          <div className="flex items-center gap-3 text-[11.5px]">
                            <span className="inline-flex items-center gap-1.5 font-medium text-[color:var(--sem-iteration-ink)]">
                              <span
                                aria-hidden="true"
                                className="size-1.5 rounded-full bg-[color:var(--sem-iteration)]"
                              />
                              <span>Orca 沙盒施工中</span>
                            </span>
                            {onOpenInOrca && Boolean(disp.worktree_path || disp.branch) && (
                              <button
                                type="button"
                                data-calendar-jump-orca={disp.dispatch_id}
                                onClick={() => void onOpenInOrca(disp.dispatch_id, 'activate')}
                                className="inline-flex cursor-pointer items-center gap-0.5 font-medium text-[color:var(--accent-iris-deep)] hover:underline"
                              >
                                <span>跳去车间</span>
                                <ArrowUpRight className="size-3" aria-hidden="true" />
                              </button>
                            )}
                            {onInspectDispatch && (
                              <button
                                type="button"
                                onClick={() => onInspectDispatch(disp.dispatch_id)}
                                className="cursor-pointer text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
                              >
                                验看
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {model.bursts.length > 0 ? (
                  <div className="space-y-2">
                    {model.bursts.map((burst) => {
                      const open = Boolean(expandedBurstIds[burst.id]);
                      const clock = formatLocalClock(burst.endedAt || burst.startedAt);
                      return (
                        <div
                          key={burst.id}
                          data-calendar-burst={burst.id}
                          className="space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <button
                              type="button"
                              onClick={() => toggleBurst(burst.id)}
                              className="inline-flex min-w-0 cursor-pointer items-center gap-2.5 text-left text-[13px] text-[color:var(--ink-strong)] hover:text-[color:var(--accent-iris-deep)]"
                            >
                              {open ? (
                                <ChevronDown className="size-3.5 shrink-0 text-[color:var(--ink-soft)]" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="size-3.5 shrink-0 text-[color:var(--ink-soft)]" aria-hidden="true" />
                              )}
                              <span className="font-mono text-[11.5px] tabular-nums text-[color:var(--ink-soft)]">
                                {clock || '--:--'}
                              </span>
                              <span className="truncate font-medium">{burst.headline}</span>
                            </button>
                            <div className="flex items-center gap-2 text-[11.5px] text-[color:var(--ink-soft)]">
                              <span className="tabular-nums">涉及 {burst.files.length} 份文件</span>
                              {onDispatchBurst && (
                                <button
                                  type="button"
                                  onClick={() => onDispatchBurst(burst)}
                                  className="cursor-pointer text-[color:var(--accent-iris-deep)] hover:underline"
                                >
                                  交棒复核
                                </button>
                              )}
                            </div>
                          </div>

                          {open && (
                            <div className="pl-6 flex flex-wrap items-center gap-1.5">
                              {burst.files.map((f) => (
                                <button
                                  key={f.fileId}
                                  type="button"
                                  onClick={() => onOpenDoc(f.fileId)}
                                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[color:var(--desk-paper-edge)] px-2.5 py-0.5 text-[11.5px] text-[color:var(--ink-strong)] hover:border-[color:var(--sem-iteration)]"
                                >
                                  <FileText className="size-3 text-[color:var(--ink-soft)]" aria-hidden="true" />
                                  <span>{f.title}</span>
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                ) : model.runningDispatches.length === 0 ? (
                  <p className="text-[12.5px] text-[color:var(--ink-soft)]">
                    当日本地索引共记录 {model.serverEventCountForDay} 条事件变更（详细摘要随查看按需加载）。
                  </p>
                ) : null}
              </section>
            )}

            {hasMemorySection && (
              <section
                data-calendar-section="memory"
                className="border-t border-dashed border-[color:var(--desk-divider)] py-5 space-y-2.5"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="inline-flex items-center gap-2 text-[13px] font-semibold text-[color:var(--sem-memory-ink)]">
                    <Brain className="size-3.5" aria-hidden="true" />
                    <span>新立长期记忆 ({model.newMemories.length})</span>
                  </h2>
                  {model.totalActivePrinciplesCount > 0 && (
                    <button
                      type="button"
                      data-calendar-toggle-all-rules=""
                      onClick={() => setShowAllRules((v) => !v)}
                      className="cursor-pointer text-[12px] text-[color:var(--sem-memory-ink)] hover:underline"
                    >
                      {showAllRules
                        ? '收起现行铁律'
                        : `查看全部 ${model.totalActivePrinciplesCount} 条现行铁律 →`}
                    </button>
                  )}
                </div>

                {model.newMemories.length > 0 ? (
                  <div className="space-y-1.5">
                    {model.newMemories.map((mem) => (
                      <div
                        key={mem.key}
                        className="flex flex-wrap items-baseline justify-between gap-2 text-[13px]"
                      >
                        <span className="inline-flex items-center gap-1.5 text-[color:var(--ink-strong)]">
                          <Sparkles className="size-3.5 shrink-0 text-[color:var(--sem-memory)]" aria-hidden="true" />
                          <span>{mem.text}</span>
                        </span>
                        <button
                          type="button"
                          onClick={() => onOpenDoc(mem.fileId)}
                          className="cursor-pointer text-[11.5px] text-[color:var(--ink-soft)] hover:text-[color:var(--accent-iris-deep)]"
                        >
                          {mem.originLabel}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-[12px] text-[color:var(--ink-soft)]">
                    当日无新增长期记忆条目；项目当前生效共 {model.totalActivePrinciplesCount} 条现行铁律。
                  </p>
                )}

                {showAllRules && (
                  <div
                    data-calendar-all-rules=""
                    className="mt-2 border-t border-dashed border-[color:var(--desk-divider)] pt-3 space-y-1.5"
                  >
                    {ruleWall.rules
                      .filter((r) => !r.deprecated)
                      .map((r) => (
                        <div
                          key={r.key}
                          className="flex items-baseline justify-between gap-2 text-[12px] text-[color:var(--ink-soft)]"
                        >
                          <span className="text-[color:var(--ink-strong)]">· {r.text}</span>
                          <button
                            type="button"
                            onClick={() => onOpenDoc(r.fileId)}
                            className="shrink-0 cursor-pointer hover:text-[color:var(--accent-iris-deep)]"
                          >
                            {r.path}#{r.line}
                          </button>
                        </div>
                      ))}
                  </div>
                )}
              </section>
            )}
          </div>
        )}
      </article>
    </div>
  );
};

export default DeskCalendarView;

import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Brain,
  CheckCircle2,
  ChevronDown,
  History,
  PlusCircle,
  Scale,
  Send,
  Zap,
} from 'lucide-react';
import type {
  BriefMemoryEntry,
  BriefPendingDecision,
  BriefResolvedEntry,
  BriefTimelineEntry,
} from '../utils/homeBrief';
import type { WorkBurst } from '../utils/sessionBursts';
import type { MemoryRuleWall } from '../utils/memoryRules';
import type { DecisionAssertion } from '../types/guanlan';
import QuickResolveForm from './QuickResolveForm';
import { STAGE_ACCENT } from '../utils/taskPackages';
import { cleanDisplayText } from '../utils/displayText';
import { formatLocalStamp } from '../utils/timeFormat';

const PRIMARY_CARD =
  'relative flex min-h-0 flex-col rounded-2xl border border-border/80 bg-card p-5 shadow-[var(--depth-2-shadow-hover)]';

const RAIL_SECTION =
  'relative flex min-h-0 flex-col rounded-2xl border border-border/55 bg-[color:var(--depth-1-bg)]/70 p-4';

const NESTED_SURFACE =
  'rounded-xl border border-border/70 bg-[color:var(--depth-1-bg-soft)]/75 dark:bg-white/[0.03]';

function CardHeader(props: {
  icon: React.ReactNode;
  tone: string;
  title: string;
  meta: React.ReactNode;
  quiet?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className={`inline-flex shrink-0 items-center justify-center rounded-[var(--r-ctl)] ${
            props.quiet ? 'size-6' : 'size-7'
          }`}
          style={{ backgroundColor: `color-mix(in srgb, ${props.tone} 14%, transparent)`, color: props.tone }}
        >
          {props.icon}
        </span>
        <h2
          className={`leading-5 font-semibold tracking-tight whitespace-nowrap ${
            props.quiet
              ? 'text-[13.5px] text-[color:var(--ink-soft)]'
              : 'text-[15px] text-[color:var(--ink-strong)]'
          }`}
        >
          {props.title}
        </h2>
      </div>
      <span className="flex shrink-0 items-center whitespace-nowrap">{props.meta}</span>
    </div>
  );
}

function PendingDecisionCard(props: {
  items: BriefPendingDecision[];
  totalPendingCount?: number;
  resolved: BriefResolvedEntry[];
  showResolvedInCard?: boolean;
  decisions: readonly DecisionAssertion[];
  focusId?: string | null;
  onFocusItem?: (id: string) => void;
  pendingOption?: { decisionId: string; option: string; seq?: number } | null;
  onOpenDecision: (decisionId: string) => void;
  onDispatchDecision?: (decisionId: string) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
}) {
  const [timelineOpen, setTimelineOpen] = useState(false);
  const [quickResolveId, setQuickResolveId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [selectedOpt, setSelectedOpt] = useState<{
    decisionId: string;
    option: string;
    key: string;
  } | null>(null);
  const pickSeqRef = useRef(0);

  useEffect(() => {
    if (!props.pendingOption?.decisionId) return;
    setQuickResolveId(props.pendingOption.decisionId);
    setSelectedOpt({
      decisionId: props.pendingOption.decisionId,
      option: props.pendingOption.option,
      key: `k:${props.pendingOption.seq ?? 0}:${props.pendingOption.option}`,
    });
  }, [props.pendingOption]);

  const visibleResolved = timelineOpen ? props.resolved : props.resolved.slice(0, 1);
  const showResolved = Boolean(props.showResolvedInCard && props.resolved.length > 0);
  const totalPending = props.totalPendingCount ?? props.items.length;
  const countBadge =
    props.items.length === 0
      ? '已收口'
      : totalPending > props.items.length
        ? `高优 ${props.items.length} / 待决 ${totalPending}`
        : `${props.items.length} 项高优`;

  if (props.items.length === 0 && !showResolved) {
    return (
      <section
        data-brief-card="decision"
        aria-label="待你拍板"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[color:color-mix(in_srgb,var(--sem-memory)_28%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-memory)_6%,transparent)] px-3.5 py-2"
      >
        <span className="inline-flex items-center gap-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
          <CheckCircle2 className="size-3.5 shrink-0 text-[color:var(--sem-memory-ink)]" aria-hidden="true" />
          <span>✓ 决策已全部收口 · 当前无阻塞卡点</span>
        </span>
        <span
          data-brief-decision-count=""
          className="rounded-full px-2 py-0.5 text-[11px] leading-none font-semibold text-[color:var(--sem-memory-ink)]"
          style={{ backgroundColor: 'color-mix(in srgb, var(--sem-memory) 14%, transparent)' }}
        >
          已收口
        </span>
      </section>
    );
  }

  return (
    <section
      data-brief-card="decision"
      className={`${PRIMARY_CARD} border-l-[3px] border-l-[color:var(--sem-decision)]`}
      aria-label="待你拍板"
    >
      <CardHeader
        icon={<Scale className="size-3.5" />}
        tone="var(--sem-decision)"
        title="待你拍板"
        meta={
          <span
            data-brief-decision-count=""
            className="rounded-full px-2 py-0.5 text-[11px] leading-none font-semibold tabular-nums"
            style={{
              backgroundColor: `color-mix(in srgb, var(--sem-decision) 14%, transparent)`,
              color: 'var(--sem-decision-ink)',
            }}
          >
            {countBadge}
          </span>
        }
      />
      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3">
        {props.items.length === 0 && (
          <p className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
            全部已定案，✓ 当前无阻塞卡点。
          </p>
        )}
        {props.items.map((item) => {
          const contextLine =
            item.conflictNote ||
            (item.sourcePath
              ? item.impactCount > 0
                ? `来自 ${item.sourcePath} · 阻塞 ${item.impactCount} 项推进`
                : `来自 ${item.sourcePath}`
              : item.impactCount > 0
                ? `阻塞 ${item.impactCount} 项推进`
                : '待确认事项');
          const formOpen = quickResolveId === item.decisionId;
          const activeOption =
            selectedOpt?.decisionId === item.decisionId ? selectedOpt : null;
          return (
          <article
            key={item.decisionId}
            data-brief-pending-item={item.decisionId}
            data-brief-focused={props.focusId === item.decisionId ? 'true' : undefined}
            onClick={() => props.onFocusItem?.(item.decisionId)}
            className={`${NESTED_SURFACE} px-3.5 py-2.5 shadow-xs motion-safe:transition-shadow ${
              props.focusId === item.decisionId
                ? 'border-[color:color-mix(in_srgb,var(--sem-decision)_60%,transparent)] ring-2 ring-[color:color-mix(in_srgb,var(--sem-decision)_28%,transparent)]'
                : ''
            }`}
          >
            <div className="flex items-start justify-between gap-2">
              <h3
                className={`text-[length:var(--text-item-title)] leading-[var(--lh-item-title)] font-semibold text-[color:var(--ink-strong)] ${
                  expandedId === item.decisionId ? '' : 'line-clamp-2'
                }`}
              >
                {item.question}
              </h3>
              <div className="mt-0.5 flex shrink-0 items-center gap-1">
                {item.stallDays !== null && (
                  <span
                    data-brief-stall-badge={item.stallDays}
                    title={item.firstObservedDay ? `首次采集于 ${item.firstObservedDay}` : undefined}
                    className={`whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium tabular-nums ${
                      item.stallDays >= 7
                        ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_14%,transparent)] text-[color:var(--stage-ink-exec-text)]'
                        : item.stallDays >= 1
                          ? 'bg-[color:color-mix(in_srgb,var(--sem-decision)_12%,transparent)] text-[color:var(--sem-decision-ink)]'
                          : 'bg-muted/70 text-[color:var(--ink-soft)]'
                    }`}
                  >
                    {item.stallDays === 0 ? '今日待决' : `悬置 ${item.stallDays} 天`}
                  </span>
                )}
                <span
                  className="whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium"
                  style={{
                    backgroundColor: `color-mix(in srgb, var(--sem-decision) 12%, transparent)`,
                    color: 'var(--sem-decision-ink)',
                  }}
                >
                  {item.status}
                </span>
              </div>
            </div>
            <p
              data-brief-pending-context=""
              className="mt-1 truncate text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]"
              title={contextLine}
            >
              {contextLine}
            </p>
            {expandedId === item.decisionId && (
              <div className="glx-fade-in mt-1.5 space-y-1 rounded-lg bg-card/80 px-2.5 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]">
                {item.recommendation && (
                  <p>
                    <span className="text-[color:var(--sem-decision-ink)]">建议</span> ·{' '}
                    {item.recommendation}
                  </p>
                )}
                <p className="tabular-nums">阻塞 {item.impactCount} 项推进</p>
                {item.sourcePath && (
                  <p className="break-all font-mono text-[10.5px] text-[color:var(--ink-faint)]">
                    {item.sourcePath}
                  </p>
                )}
              </div>
            )}
            <button
              type="button"
              data-brief-expand={item.decisionId}
              aria-expanded={expandedId === item.decisionId}
              onClick={() =>
                setExpandedId((prev) => (prev === item.decisionId ? null : item.decisionId))
              }
              className="mt-1 cursor-pointer text-[11px] leading-none text-[color:var(--ink-faint)] underline decoration-dotted underline-offset-2 hover:text-[color:var(--ink-strong)]"
            >
              {expandedId === item.decisionId ? '收起速览' : '展开速览'}
            </button>
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              {item.options.map((option) =>
                props.onQuickResolved ? (
                  <button
                    key={option}
                    type="button"
                    data-brief-option-chip={option}
                    onClick={() => {
                      pickSeqRef.current += 1;
                      setQuickResolveId(item.decisionId);
                      setSelectedOpt({
                        decisionId: item.decisionId,
                        option,
                        key: `c:${pickSeqRef.current}:${option}`,
                      });
                    }}
                    className={`max-w-[180px] cursor-pointer truncate rounded-full border px-2.5 py-1 text-[11px] leading-none motion-safe:transition-colors ${
                      formOpen && activeOption?.option === option
                        ? 'border-[color:color-mix(in_srgb,var(--sem-decision)_60%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-decision)_14%,transparent)] font-medium text-[color:var(--sem-decision-ink)]'
                        : 'border-border/70 bg-card/85 text-[color:var(--ink-strong)] hover:border-[color:color-mix(in_srgb,var(--sem-decision)_45%,transparent)] hover:bg-[color:color-mix(in_srgb,var(--sem-decision)_8%,transparent)]'
                    }`}
                    title={`预选「${option}」并展开原位拍板`}
                  >
                    {option}
                  </button>
                ) : (
                  <span
                    key={option}
                    className="max-w-[180px] truncate rounded-full border border-border/70 bg-muted/45 px-2 py-0.5 text-[11px] leading-none text-[color:var(--ink-strong)]"
                  >
                    {option}
                  </span>
                )
              )}
              {props.onQuickResolved && (
                <button
                  type="button"
                  data-brief-quick-resolve={item.decisionId}
                  aria-expanded={formOpen}
                  onClick={() => {
                    setQuickResolveId((prev) => {
                      const next = prev === item.decisionId ? null : item.decisionId;
                      if (next === null) {
                        setSelectedOpt((o) => (o?.decisionId === item.decisionId ? null : o));
                      }
                      return next;
                    });
                  }}
                  className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] leading-none font-medium text-[color:var(--sem-decision-ink)] hover:underline ${
                    formOpen ? 'bg-[color:color-mix(in_srgb,var(--sem-decision)_12%,transparent)]' : ''
                  }`}
                >
                  {formOpen ? '收起拍板' : '原位拍板'}
                </button>
              )}
              {props.onDispatchDecision && (
                <button
                  type="button"
                  data-brief-dispatch-decision={item.decisionId}
                  onClick={() => props.onDispatchDecision?.(item.decisionId)}
                  title="把这条卡点与原文证据装进交棒单，快速派给智能体处理"
                  className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] leading-none font-medium text-[color:var(--sem-iteration-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-iteration)_10%,transparent)] motion-safe:transition-colors"
                >
                  <Send className="size-3" aria-hidden="true" />
                  <span>派给智能体</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => props.onOpenDecision(item.decisionId)}
                className="ml-auto inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] leading-none font-medium text-[color:var(--sem-decision-ink)] hover:underline"
              >
                查看原文依据
                <ArrowRight className="size-3" aria-hidden="true" />
              </button>
            </div>
            {props.onQuickResolved && formOpen && (
              <QuickResolveForm
                key={`${item.decisionId}:${activeOption ? activeOption.key : ''}`}
                initialDecision={activeOption ? activeOption.option : ''}
                decision={
                  props.decisions.find((d) => d.decision_id === item.decisionId) ?? {
                    decision_id: item.decisionId,
                    options: item.options,
                    recommendation: item.recommendation,
                  } as DecisionAssertion
                }
                decisions={props.decisions}
                onQuickResolved={(p) => {
                  props.onQuickResolved?.(p);
                  setQuickResolveId(null);
                  setSelectedOpt(null);
                }}
              />
            )}
          </article>
          );
        })}
        {showResolved && (
          <div
            data-brief-resolved-timeline=""
            className="mt-auto border-t border-border/60 pt-2.5"
          >
            {visibleResolved.map((entry) => (
              <p
                key={entry.decisionId}
                className="flex items-baseline gap-1.5 truncate text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]"
              >
                <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-[color:var(--ink-faint)]">
                  {entry.date.slice(5)} 定
                </span>
                <span className="truncate">{entry.headline}</span>
              </p>
            ))}
            {props.resolved.length > 1 && (
              <button
                type="button"
                onClick={() => setTimelineOpen((prev) => !prev)}
                aria-expanded={timelineOpen}
                className="mt-1 inline-flex cursor-pointer items-center gap-1 text-[11px] leading-none font-medium text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)]"
              >
                {timelineOpen ? '收起已拍板' : `共 ${props.resolved.length} 条已拍板`}
                <ChevronDown
                  className={`size-3 motion-safe:transition-transform ${timelineOpen ? 'rotate-180' : ''}`}
                  aria-hidden="true"
                />
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

function Badge(props: { children: React.ReactNode }) {
  return (
    <span className="rounded-full border border-border/70 bg-muted/40 px-2 py-0.5 text-[10.5px] leading-none text-[color:var(--ink-soft)]">
      {props.children}
    </span>
  );
}

function IterationCard(props: {
  bursts: WorkBurst[];
  windowLabel: string;
  isPrimaryFocus?: boolean;
  focusId?: string | null;
  onFocusItem?: (id: string) => void;
  onOpenDoc: (fileId: string) => void;
  onOpenDailyReview?: () => void;
  onDispatchBurst?: (burst: WorkBurst) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const cardCls = props.isPrimaryFocus
    ? `${PRIMARY_CARD} border-l-[3px] border-l-[color:var(--sem-iteration)]`
    : RAIL_SECTION;
  return (
    <section data-brief-card="iteration" className={cardCls} aria-label="项目工作回合">
      <CardHeader
        icon={<Zap className="size-3.5" />}
        tone="var(--sem-iteration)"
        title="项目工作回合"
        quiet={!props.isPrimaryFocus}
        meta={
          <Badge>
            {props.bursts.length > 0 ? `${props.windowLabel} ${props.bursts.length} 个回合` : props.windowLabel}
          </Badge>
        }
      />
      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2">
        {props.bursts.length === 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
            <span>窗口内暂无活跃工作回合，进展见「全景溯源 · 每日脉络」。</span>
            {props.onOpenDailyReview && (
              <button
                type="button"
                data-brief-open-daily-review=""
                onClick={props.onOpenDailyReview}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[11px] leading-none font-medium text-[color:var(--sem-iteration-ink)] hover:underline"
              >
                查看每日脉络
                <ArrowRight className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {props.bursts.map((burst) => {
          const expanded = expandedId === burst.id;
          const stamp = formatLocalStamp(burst.endedAt || burst.startedAt);
          return (
            <div
              key={burst.id}
              data-brief-iteration-row={burst.id}
              data-brief-focused={props.focusId === burst.id ? 'true' : undefined}
              onClick={() => props.onFocusItem?.(burst.id)}
              className={
                props.focusId === burst.id
                  ? 'rounded-xl ring-2 ring-[color:color-mix(in_srgb,var(--sem-iteration)_28%,transparent)]'
                  : undefined
              }
            >
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setExpandedId(expanded ? null : burst.id)}
                className={`flex w-full cursor-pointer flex-col gap-1 ${NESTED_SURFACE} px-3.5 py-2.5 text-left shadow-xs hover:border-ring/40 motion-safe:transition-colors`}
              >
                <span className="flex w-full items-start gap-2">
                  <span
                    aria-hidden="true"
                    className="mt-1.5 size-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: STAGE_ACCENT[burst.dominantStage as keyof typeof STAGE_ACCENT] }}
                  />
                  <span className="line-clamp-2 min-w-0 flex-1 text-[length:var(--text-item-title)] leading-[var(--lh-item-title)] font-semibold text-[color:var(--ink-strong)]">
                    {burst.headline}
                  </span>
                  <ChevronDown
                    className={`mt-1 size-3.5 shrink-0 text-[color:var(--ink-faint)] motion-safe:transition-transform ${expanded ? 'rotate-180' : ''}`}
                    aria-hidden="true"
                  />
                </span>
                <span className="flex flex-wrap items-center gap-x-1.5 pl-3.5 text-[10.5px] leading-none text-[color:var(--ink-soft)]">
                  <span className="tabular-nums">涉及 {burst.fileIds.length} 份文件</span>
                  {burst.changedSectionTitles.length > 0 && (
                    <span className="text-[color:var(--ink-faint)]">
                      · {burst.headlineSource === 'sections' ? '按变更章节' : burst.headlineSource === 'commit' ? '按提交摘要' : burst.headlineSource === 'symbols' ? '按代码符号' : '按文件聚合'}
                    </span>
                  )}
                  {stamp && (
                    <span className="ml-auto font-mono tabular-nums text-[color:var(--ink-faint)]">
                      {stamp}
                    </span>
                  )}
                </span>
              </button>
              {expanded && (
                <div
                  data-brief-iteration-detail=""
                  className="mt-1.5 space-y-1.5 rounded-xl border border-border/60 bg-muted/30 px-3 py-2.5"
                >
                  {burst.changedSectionTitles.length > 0 && (
                    <p className="line-clamp-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-strong)]">
                      {burst.changedSectionTitles.join('、')}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {burst.files.map((file) => (
                      <button
                        key={file.fileId}
                        type="button"
                        data-brief-iteration-file={file.fileId}
                        onClick={() => props.onOpenDoc(file.fileId)}
                        className="max-w-full cursor-pointer truncate text-[11px] leading-4 text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:underline"
                        title={file.title}
                      >
                        {file.title}
                      </button>
                    ))}
                    {burst.fileIds.length > burst.files.length && (
                      <span className="text-[11px] leading-4 text-[color:var(--ink-faint)] tabular-nums">
                        等共 {burst.fileIds.length} 份
                      </span>
                    )}
                  </div>
                  {props.onDispatchBurst && (
                    <div className="flex justify-end pt-0.5">
                      <button
                        type="button"
                        data-brief-dispatch-burst={burst.id}
                        onClick={() => props.onDispatchBurst?.(burst)}
                        className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-0.5 text-[11px] leading-none font-medium text-[color:var(--sem-iteration-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-iteration)_10%,transparent)] motion-safe:transition-colors"
                      >
                        <Send className="size-3" aria-hidden="true" />
                        <span>基于此回合派给智能体</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function MemoryCard(props: {
  principleCount: number;
  windowLabel: string;
  entries: BriefMemoryEntry[];
  ruleWall: MemoryRuleWall;
  memoryHint?: string | null;
  pendingDecisionId?: string | null;
  onOpenDecision: (decisionId: string) => void;
  onOpenDoc: (fileId: string) => void;
}) {
  const [showAllRules, setShowAllRules] = useState(false);
  const activeRules = props.ruleWall.rules.filter((rule) => !rule.deprecated);
  const visibleRules = showAllRules ? activeRules.slice(0, 8) : activeRules.slice(0, 3);
  const leadCarrier = props.ruleWall.carriers[0] ?? null;
  const windowPrefix =
    props.windowLabel === '自上次批阅' ? '自上次批阅暂无新增记忆。' : '近两日无新增记忆。';

  return (
    <section data-brief-card="memory" className={RAIL_SECTION} aria-label="项目长期记忆">
      <CardHeader
        icon={<Brain className="size-3.5" />}
        tone="var(--sem-memory)"
        title="项目长期记忆"
        quiet
        meta={
          <span
            data-brief-memory-count=""
            className="rounded-full px-2 py-0.5 text-[11px] leading-none font-semibold tabular-nums"
            style={{
              backgroundColor: `color-mix(in srgb, var(--sem-memory) 14%, transparent)`,
              color: 'var(--sem-memory-ink)',
            }}
          >
            生效原则 {props.principleCount} 条
          </span>
        }
      />
      <div className="mt-2.5 flex min-h-0 flex-1 flex-col gap-2">
        {props.ruleWall.activeCount > 0 && (
          <div data-memory-rule-wall="" className="rounded-xl border border-border/55 bg-card/65 px-3 py-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11.5px] leading-4 font-semibold text-[color:var(--ink-strong)] tabular-nums">
                核心铁律（共 {props.ruleWall.activeCount} 条）
                {props.ruleWall.newThisWeek > 0 && (
                  <span className="ml-1.5 rounded-full bg-[color:color-mix(in_srgb,var(--sem-memory)_14%,transparent)] px-1.5 py-0.5 text-[10px] leading-none font-medium text-[color:var(--sem-memory-ink)]">
                    本周 +{props.ruleWall.newThisWeek}
                  </span>
                )}
              </span>
              <div className="flex items-center gap-2">
                {activeRules.length > 3 && (
                  <button
                    type="button"
                    onClick={() => setShowAllRules((prev) => !prev)}
                    aria-expanded={showAllRules}
                    className="cursor-pointer text-[11px] leading-none text-[color:var(--sem-memory-ink)] hover:underline"
                  >
                    {showAllRules ? '收起' : '展开更多'}
                  </button>
                )}
                {leadCarrier && (
                  <button
                    type="button"
                    onClick={() => props.onOpenDoc(leadCarrier.fileId)}
                    className="cursor-pointer text-[11px] leading-none text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)] hover:underline"
                    title={leadCarrier.path}
                  >
                    全文 →
                  </button>
                )}
              </div>
            </div>
            <ul className="mt-1.5 space-y-1">
              {visibleRules.map((rule) => (
                <li key={rule.key} data-memory-rule={rule.key}>
                  <button
                    type="button"
                    onClick={() => props.onOpenDoc(rule.fileId)}
                    className="group flex w-full cursor-pointer items-start justify-between gap-2 rounded-lg px-1.5 py-1 text-left hover:bg-card motion-safe:transition-colors"
                    title={`${rule.path}#L${rule.line}`}
                  >
                    <span className="line-clamp-2 min-w-0 flex-1 text-[11.5px] leading-4 text-[color:var(--ink-soft)] group-hover:text-[color:var(--ink-strong)]">
                      {cleanDisplayText(rule.text) || rule.text}
                    </span>
                    <span className="mt-0.5 shrink-0 font-mono text-[10px] leading-none text-[color:var(--ink-faint)]">
                      {rule.path.split('/').pop()}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {props.ruleWall.unreadable.length > 0 && (
              <p className="mt-1.5 text-[10.5px] leading-4 text-[color:var(--ink-faint)]">
                另有 {props.ruleWall.unreadable.length} 份载体正文未就绪，条目未计入
              </p>
            )}
          </div>
        )}
        {props.ruleWall.activeCount === 0 && props.ruleWall.carriers.length > 0 && (
          <div className="rounded-xl border border-border/55 bg-card/65 px-3 py-2">
            <p className="text-[11px] leading-4 text-[color:var(--ink-soft)]">
              已识别 {props.ruleWall.carriers.length} 份记忆载体，点击查看原文：
            </p>
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {props.ruleWall.carriers.slice(0, 4).map((carrier) => (
                <button
                  key={carrier.fileId}
                  type="button"
                  onClick={() => props.onOpenDoc(carrier.fileId)}
                  className="cursor-pointer rounded-full border border-border/70 bg-card/80 px-2 py-0.5 font-mono text-[10.5px] leading-none text-[color:var(--sem-memory-ink)] hover:underline"
                  title={carrier.path}
                >
                  {carrier.path.split('/').pop()}
                </button>
              ))}
            </div>
          </div>
        )}
        {props.entries.length === 0 && (
          <p className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]">
            {windowPrefix}拍板确认后会自动沉淀为长期记忆。
          </p>
        )}
        {props.memoryHint && (
          <p
            data-memory-empty-hint=""
            className="rounded-lg border border-dashed border-border/80 px-2.5 py-2 text-[11px] leading-4 text-[color:var(--ink-faint)]"
          >
            {props.memoryHint}
          </p>
        )}
        {props.principleCount === 0 && props.entries.length === 0 && props.pendingDecisionId && (
          <button
            type="button"
            data-memory-seed-cta=""
            onClick={() => props.onOpenDecision(props.pendingDecisionId as string)}
            title="拍板时勾选「同步写入项目长期记忆」，观澜会在根目录创建 AGENTS.md 并沉淀第一条铁律"
            className="mt-auto inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-[color:color-mix(in_srgb,var(--sem-memory)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-memory)_10%,transparent)] px-3 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--sem-memory-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-memory)_16%,transparent)] motion-safe:transition-colors"
          >
            <PlusCircle className="size-3.5 shrink-0" />
            <span>去拍板，沉淀第一条长期记忆</span>
          </button>
        )}
        {props.entries.map((entry) => (
          <button
            key={entry.decisionId ?? entry.fileId ?? entry.headline}
            type="button"
            data-brief-memory-entry=""
            onClick={() => {
              if (entry.decisionId) props.onOpenDecision(entry.decisionId);
              else if (entry.fileId) props.onOpenDoc(entry.fileId);
            }}
            className="flex w-full cursor-pointer flex-col gap-1 rounded-xl border border-border/55 bg-card/65 px-3 py-2 text-left hover:border-ring/40 hover:bg-card motion-safe:transition-colors"
          >
            <span className="line-clamp-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
              {entry.headline}
            </span>
            <span className="flex items-center gap-1.5 text-[10.5px] leading-none text-[color:var(--ink-faint)]">
              <span className="font-mono tabular-nums">{entry.date.slice(5)}</span>
              <span aria-hidden="true" className="opacity-40">
                ·
              </span>
              <span>{entry.kind === 'decision' ? '源自人工拍板' : '记忆载体更新'}</span>
            </span>
          </button>
        ))}
      </div>
    </section>
  );
}

function ProjectTimelineCard(props: {
  entries: BriefTimelineEntry[];
  onOpenDecision: (decisionId: string) => void;
  onOpenDoc: (fileId: string) => void;
  onOpenDailyReview?: () => void;
}) {
  return (
    <section data-brief-card="timeline" className={RAIL_SECTION} aria-label="决策与迭代 Timeline">
      <CardHeader
        icon={<History className="size-3.5" />}
        tone="var(--ink-soft)"
        title="项目脉络 Timeline"
        quiet
        meta={
          props.onOpenDailyReview ? (
            <button
              type="button"
              data-brief-open-timeline=""
              onClick={props.onOpenDailyReview}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/70 bg-card/70 px-2.5 py-0.5 text-[10.5px] leading-none font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <span>完整脉络</span>
              <ArrowRight className="size-2.5" aria-hidden="true" />
            </button>
          ) : (
            <Badge>{props.entries.length} 条记录</Badge>
          )
        }
      />
      <div className="mt-2.5 flex min-h-0 flex-1 flex-col">
        {props.entries.length === 0 ? (
          <p className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]">
            已定案拍板与历史工作回合会按时间轴归档在此，不与左侧聚焦重复。
          </p>
        ) : (
          <ol className="relative ml-1.5 space-y-2 border-l border-border/80 pl-3.5">
            {props.entries.map((entry) => {
              const clickable = Boolean(entry.decisionId || entry.fileId);
              const dotColor =
                entry.kind === 'decision' ? 'var(--sem-decision)' : 'var(--sem-iteration)';
              return (
                <li key={entry.id} data-brief-timeline-item={entry.id} className="relative">
                  <span
                    aria-hidden="true"
                    className="absolute -left-[19px] top-1.5 size-2 rounded-full ring-2 ring-[color:var(--depth-1-bg)]"
                    style={{ backgroundColor: dotColor }}
                  />
                  <button
                    type="button"
                    disabled={!clickable}
                    onClick={() => {
                      if (entry.decisionId) props.onOpenDecision(entry.decisionId);
                      else if (entry.fileId) props.onOpenDoc(entry.fileId);
                    }}
                    className={`flex w-full flex-col gap-0.5 rounded-lg px-2 py-1 text-left ${
                      clickable
                        ? 'cursor-pointer hover:bg-card/75 motion-safe:transition-colors'
                        : 'cursor-default'
                    }`}
                  >
                    <span className="flex flex-wrap items-center gap-x-1.5 text-[10.5px] leading-4 text-[color:var(--ink-faint)]">
                      <span className="font-mono tabular-nums">{entry.stamp}</span>
                      <span aria-hidden="true" className="opacity-40">
                        ·
                      </span>
                      <span
                        className="font-medium"
                        style={{
                          color:
                            entry.kind === 'decision'
                              ? 'var(--sem-decision-ink)'
                              : 'var(--sem-iteration-ink)',
                        }}
                      >
                        {entry.kind === 'decision' ? '人工拍板' : '工作回合'}
                      </span>
                      {entry.meta && (
                        <>
                          <span aria-hidden="true" className="opacity-40">
                            ·
                          </span>
                          <span className="truncate">{entry.meta}</span>
                        </>
                      )}
                    </span>
                    <span className="line-clamp-1 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
                      {entry.title}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        )}
      </div>
    </section>
  );
}

/**
 * 首页主卡区：待你拍板（琥珀·精力聚焦与紧迫度）、项目工作回合（青蓝·进展）、
 * 项目长期记忆（松石绿·积累）与决策迭代 Timeline。卡面文字克制，原文一律走「查看依据/展开」。
 */
export const HomeBriefCards: React.FC<{
  pending: BriefPendingDecision[];
  totalPendingCount?: number;
  resolved: BriefResolvedEntry[];
  bursts: WorkBurst[];
  timelineEntries?: BriefTimelineEntry[];
  iterationWindowLabel: string;
  principleCount: number;
  memoryEntries: BriefMemoryEntry[];
  ruleWall: MemoryRuleWall;
  memoryHint?: string | null;
  decisions: readonly DecisionAssertion[];
  focusId?: string | null;
  onFocusItem?: (id: string) => void;
  pendingOption?: { decisionId: string; option: string; seq?: number } | null;
  onOpenDecision: (decisionId: string) => void;
  onDispatchDecision?: (decisionId: string) => void;
  onDispatchBurst?: (burst: WorkBurst) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onOpenDoc: (fileId: string) => void;
  onOpenDailyReview?: () => void;
}> = (props) => {
  const timelineEntries = props.timelineEntries ?? [];
  const allQuiet =
    props.pending.length === 0 &&
    props.bursts.length === 0 &&
    props.principleCount === 0 &&
    props.memoryEntries.length === 0 &&
    props.ruleWall.activeCount === 0 &&
    timelineEntries.length === 0;

  if (allQuiet) {
    return (
      <div
        data-brief-cards-quiet=""
        className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl bg-[color:var(--depth-1-bg)] px-4 py-2.5"
      >
        <span className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-soft)]">
          当前记录中没有需要批阅的事项
        </span>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)] lg:items-start">
        <div className="flex min-w-0 flex-col gap-4">
          <PendingDecisionCard
            items={props.pending}
            totalPendingCount={props.totalPendingCount}
            resolved={props.resolved}
            showResolvedInCard={props.timelineEntries === undefined}
            decisions={props.decisions}
            focusId={props.focusId}
            onFocusItem={props.onFocusItem}
            pendingOption={props.pendingOption}
            onOpenDecision={props.onOpenDecision}
            onDispatchDecision={props.onDispatchDecision}
            onQuickResolved={props.onQuickResolved}
          />
          <IterationCard
            bursts={props.bursts}
            windowLabel={props.iterationWindowLabel}
            isPrimaryFocus={props.pending.length === 0}
            focusId={props.focusId}
            onFocusItem={props.onFocusItem}
            onOpenDoc={props.onOpenDoc}
            onOpenDailyReview={props.onOpenDailyReview}
            onDispatchBurst={props.onDispatchBurst}
          />
        </div>
        <aside className="flex min-w-0 flex-col gap-3.5" aria-label="项目背景与脉络">
          <MemoryCard
            principleCount={props.principleCount}
            windowLabel={props.iterationWindowLabel}
            entries={props.memoryEntries}
            ruleWall={props.ruleWall}
            memoryHint={props.memoryHint}
            pendingDecisionId={props.pending[0]?.decisionId ?? null}
            onOpenDecision={props.onOpenDecision}
            onOpenDoc={props.onOpenDoc}
          />
          <ProjectTimelineCard
            entries={timelineEntries}
            onOpenDecision={props.onOpenDecision}
            onOpenDoc={props.onOpenDoc}
            onOpenDailyReview={props.onOpenDailyReview}
          />
        </aside>
      </div>
      {(props.pending.length > 0 || props.bursts.length > 0) && (
        <p
          data-home-key-hints=""
          className="hidden items-center justify-end gap-3 px-1 text-[11px] leading-4 text-[color:var(--ink-faint)] sm:flex"
        >
          <span>j / k 巡检焦点</span>
          <span aria-hidden="true" className="opacity-40">·</span>
          <span>Space 轻预览</span>
          <span aria-hidden="true" className="opacity-40">·</span>
          <span>Enter 打开原文</span>
          {props.pending.some((item) => item.options.length > 0) && (
            <>
              <span aria-hidden="true" className="opacity-40">·</span>
              <span>1–9 预选方案</span>
            </>
          )}
        </p>
      )}
    </div>
  );
};

export default HomeBriefCards;

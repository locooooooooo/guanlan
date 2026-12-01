import React, { useState } from 'react';
import { ArrowRight, Brain, ChevronDown, PlusCircle, Scale, Zap } from 'lucide-react';
import type {
  BriefMemoryEntry,
  BriefPendingDecision,
  BriefResolvedEntry,
} from '../utils/homeBrief';
import type { WorkBurst } from '../utils/sessionBursts';
import type { MemoryRuleWall } from '../utils/memoryRules';
import type { DecisionAssertion } from '../types/guanlan';
import QuickResolveForm from './QuickResolveForm';
import { STAGE_ACCENT } from '../utils/taskPackages';

const CARD_BASE =
  'relative flex min-h-0 flex-col rounded-xl bg-card p-5 shadow-[var(--depth-2-shadow)]';

function CardHeader(props: {
  icon: React.ReactNode;
  tone: string;
  title: string;
  meta: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
      <div className="flex min-w-0 items-center gap-2">
        <span
          aria-hidden="true"
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--r-ctl)]"
          style={{ backgroundColor: `color-mix(in srgb, ${props.tone} 14%, transparent)`, color: props.tone }}
        >
          {props.icon}
        </span>
        <h2 className="text-[14.5px] leading-5 font-semibold tracking-tight whitespace-nowrap text-[color:var(--ink-strong)]">
          {props.title}
        </h2>
      </div>
      <span className="flex shrink-0 items-center whitespace-nowrap">{props.meta}</span>
    </div>
  );
}

function PendingDecisionCard(props: {
  items: BriefPendingDecision[];
  resolved: BriefResolvedEntry[];
  decisions: readonly DecisionAssertion[];
  focusId?: string | null;
  onFocusItem?: (id: string) => void;
  pendingOption?: { decisionId: string; option: string } | null;
  onOpenDecision: (decisionId: string) => void;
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
  const visibleResolved = timelineOpen ? props.resolved : props.resolved.slice(0, 1);
  return (
    <section data-brief-card="decision" className={CARD_BASE} aria-label="待你拍板">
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
            {props.items.length > 0 ? `${props.items.length} 项高优` : '已收口'}
          </span>
        }
      />
      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-3">
        {props.items.length === 0 && (
          <p className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
            全部已定案，✓ 当前无阻塞卡点。
          </p>
        )}
        {props.items.map((item) => (
          <article
            key={item.decisionId}
            data-brief-pending-item={item.decisionId}
            data-brief-focused={props.focusId === item.decisionId ? 'true' : undefined}
            onClick={() => props.onFocusItem?.(item.decisionId)}
            className={`rounded-xl border bg-card px-3 py-2.5 shadow-xs motion-safe:transition-shadow ${
              props.focusId === item.decisionId
                ? 'border-[color:color-mix(in_srgb,var(--sem-decision)_60%,transparent)] ring-2 ring-[color:color-mix(in_srgb,var(--sem-decision)_28%,transparent)]'
                : 'border-border/70'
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
              <span
                className="mt-0.5 shrink-0 whitespace-nowrap rounded-full px-1.5 py-0.5 text-[10px] leading-none font-medium"
                style={{
                  backgroundColor: `color-mix(in srgb, var(--sem-decision) 12%, transparent)`,
                  color: 'var(--sem-decision-ink)',
                }}
              >
                {item.status}
              </span>
            </div>
            <p
              data-brief-pending-context=""
              className="mt-1 truncate text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]"
              title={item.conflictNote || (item.sourcePath ? `来自 ${item.sourcePath}` : '')}
            >
              {item.conflictNote ||
                (item.sourcePath
                  ? `来自 ${item.sourcePath} · 阻塞 ${item.impactCount} 项推进`
                  : `阻塞 ${item.impactCount} 项推进`)}
            </p>
            {expandedId === item.decisionId && (
              <div className="glx-fade-in mt-1.5 space-y-1 rounded-lg bg-[color:var(--depth-1-bg)] px-2.5 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]">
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
              {item.options.map((option) => (
                <span
                  key={option}
                  className="max-w-[180px] truncate rounded-full border border-border/70 bg-muted/45 px-2 py-0.5 text-[11px] leading-none text-[color:var(--ink-strong)]"
                >
                  {option}
                </span>
              ))}
              {props.onQuickResolved && (
                <button
                  type="button"
                  data-brief-quick-resolve={item.decisionId}
                  onClick={() =>
                    setQuickResolveId((prev) =>
                      prev === item.decisionId ? null : item.decisionId
                    )
                  }
                  className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] leading-none font-medium text-[color:var(--sem-decision-ink)] hover:underline"
                >
                  原位拍板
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
            {props.onQuickResolved && quickResolveId === item.decisionId && (
              <QuickResolveForm
                key={`${item.decisionId}:${props.pendingOption?.decisionId === item.decisionId ? props.pendingOption.option : ''}`}
                initialDecision={
                  props.pendingOption?.decisionId === item.decisionId
                    ? props.pendingOption.option
                    : ''
                }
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
                }}
              />
            )}
          </article>
        ))}
        {props.resolved.length > 0 && (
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
  focusId?: string | null;
  onFocusItem?: (id: string) => void;
  onOpenDoc: (fileId: string) => void;
}) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  return (
    <section data-brief-card="iteration" className={CARD_BASE} aria-label="智能体每日迭代">
      <CardHeader
        icon={<Zap className="size-3.5" />}
        tone="var(--sem-iteration)"
        title="智能体每日迭代"
        meta={
          <Badge>
            {props.bursts.length > 0 ? `${props.windowLabel} ${props.bursts.length} 个回合` : props.windowLabel}
          </Badge>
        }
      />
      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2">
        {props.bursts.length === 0 && (
          <p className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
            窗口内暂无活跃工作回合，进展见「全景溯源 · 每日脉络」。
          </p>
        )}
        {props.bursts.map((burst) => {
          const expanded = expandedId === burst.id;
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
                className="flex w-full cursor-pointer flex-col gap-1 rounded-xl border border-border/70 bg-card px-3 py-2.5 text-left shadow-xs hover:border-ring/40 motion-safe:transition-colors"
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
                <span className="pl-3.5 text-[10.5px] leading-none text-[color:var(--ink-soft)]">
                  涉及 {burst.fileIds.length} 份文件
                  {burst.changedSectionTitles.length > 0 && (
                    <span className="ml-1.5 text-[color:var(--ink-faint)]">
                      · {burst.headlineSource === 'sections' ? '按变更章节' : burst.headlineSource === 'commit' ? '按提交摘要' : burst.headlineSource === 'symbols' ? '按代码符号' : '按文件聚合'}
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
                  <div className="flex flex-wrap gap-x-3 gap-y-1">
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
                  </div>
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
  entries: BriefMemoryEntry[];
  ruleWall: MemoryRuleWall;
  memoryHint?: string | null;
  pendingDecisionId?: string | null;
  onOpenDecision: (decisionId: string) => void;
  onOpenDoc: (fileId: string) => void;
}) {
  return (
    <section data-brief-card="memory" className={CARD_BASE} aria-label="项目长期记忆">
      <CardHeader
        icon={<Brain className="size-3.5" />}
        tone="var(--sem-memory)"
        title="项目长期记忆"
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
      <div className="mt-3 flex min-h-0 flex-1 flex-col gap-2">
        {props.ruleWall.activeCount > 0 && (
          <details data-memory-rule-wall="" className="rounded-xl border border-border/70 bg-card px-3 py-2">
            <summary className="cursor-pointer text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
              现行铁律 {props.ruleWall.activeCount} 条
              {props.ruleWall.newThisWeek > 0 && (
                <span className="ml-1.5 rounded-full bg-[color:color-mix(in_srgb,var(--sem-memory)_14%,transparent)] px-1.5 py-0.5 text-[10px] leading-none font-medium text-[color:var(--sem-memory-ink)]">
                  本周新增 {props.ruleWall.newThisWeek}
                </span>
              )}
            </summary>
            <ul className="mt-1.5 space-y-1">
              {props.ruleWall.rules
                .filter((rule) => !rule.deprecated)
                .slice(0, 8)
                .map((rule) => (
                  <li
                    key={rule.key}
                    data-memory-rule={rule.key}
                    className="line-clamp-2 text-[11.5px] leading-4 text-[color:var(--ink-soft)]"
                    title={`${rule.path}#L${rule.line}`}
                  >
                    {rule.text}
                  </li>
                ))}
            </ul>
            {props.ruleWall.unreadable.length > 0 && (
              <p className="mt-1.5 text-[10.5px] leading-4 text-[color:var(--ink-faint)]">
                另有 {props.ruleWall.unreadable.length} 份载体正文未就绪，条目未计入
              </p>
            )}
          </details>
        )}
        {props.entries.length === 0 && (
          <p className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
            近两日无新增记忆。拍板确认后会自动沉淀为长期记忆。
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
            className="flex w-full cursor-pointer flex-col gap-1 rounded-xl border border-border/70 bg-card px-3 py-2 text-left shadow-xs hover:border-ring/40 motion-safe:transition-colors"
          >
            <span className="line-clamp-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-strong)]">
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

/**
 * 首页三张递进主卡：待你拍板（琥珀·人的决策）、智能体每日迭代（青蓝·进展）、
 * 项目长期记忆（松石绿·积累）。卡面文字不超过两行，原文一律走「查看依据/展开」。
 */
export const HomeBriefCards: React.FC<{
  pending: BriefPendingDecision[];
  resolved: BriefResolvedEntry[];
  bursts: WorkBurst[];
  iterationWindowLabel: string;
  principleCount: number;
  memoryEntries: BriefMemoryEntry[];
  ruleWall: MemoryRuleWall;
  memoryHint?: string | null;
  decisions: readonly DecisionAssertion[];
  focusId?: string | null;
  onFocusItem?: (id: string) => void;
  pendingOption?: { decisionId: string; option: string } | null;
  onOpenDecision: (decisionId: string) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onOpenDoc: (fileId: string) => void;
}> = (props) => {
  const allQuiet =
    props.pending.length === 0 &&
    props.bursts.length === 0 &&
    props.principleCount === 0 &&
    props.memoryEntries.length === 0;

  if (allQuiet) {
    return (
      <div
        data-brief-cards-quiet=""
        className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl bg-[color:var(--depth-1-bg)] px-4 py-2.5"
      >
        <span className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-soft)]">
          ✓ 决策已全部收口 · 今日暂无智能体迭代 · 尚无长期铁律
        </span>
        <span className="text-[length:var(--text-micro)] leading-none text-[color:var(--ink-faint)]">
          首次拍板或智能体改动后会自动展开此处
        </span>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-[minmax(0,1.62fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-4">
        <PendingDecisionCard
          items={props.pending}
          resolved={props.resolved}
          decisions={props.decisions}
          focusId={props.focusId}
          onFocusItem={props.onFocusItem}
          pendingOption={props.pendingOption}
          onOpenDecision={props.onOpenDecision}
          onQuickResolved={props.onQuickResolved}
        />
        <IterationCard
          bursts={props.bursts}
          windowLabel={props.iterationWindowLabel}
          focusId={props.focusId}
          onFocusItem={props.onFocusItem}
          onOpenDoc={props.onOpenDoc}
        />
      </div>
      <div className="flex min-w-0 flex-col gap-4">
        <MemoryCard
          principleCount={props.principleCount}
          entries={props.memoryEntries}
          ruleWall={props.ruleWall}
          memoryHint={props.memoryHint}
          pendingDecisionId={props.pending[0]?.decisionId ?? null}
          onOpenDecision={props.onOpenDecision}
          onOpenDoc={props.onOpenDoc}
        />
              </div>
    </div>
  );
};

export default HomeBriefCards;

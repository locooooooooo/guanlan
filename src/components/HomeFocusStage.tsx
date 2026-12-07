import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  FileText,
  History,
  LayoutGrid,
  Pause,
  Play,
  PlusCircle,
  Reply,
  RotateCcw,
  Scale,
  Send,
  Sparkles,
  Zap,
} from 'lucide-react';
import type { DecisionAssertion } from '../types/guanlan';
import type { WorkBurst } from '../utils/sessionBursts';
import {
  CHANGE_DECK_AUTOPLAY_MS,
  DECISION_EVIDENCE_AUTOPLAY_MS,
  focusBubblePreview,
  MEMORY_RULE_AUTOPLAY_MS,
  NEXT_BUBBLE_PEEK_DELAY_MS,
  stripCommitPrefix,
  TIMELINE_REPLAY_AUTOPLAY_MS,
  type FocusBubble,
} from '../utils/focusBubbles';
import { cleanDisplayText } from '../utils/displayText';
import { formatLocalStamp } from '../utils/timeFormat';
import QuickResolveForm from './QuickResolveForm';

export interface HomeFocusStageProps {
  bubbles: readonly FocusBubble[];
  activeIndex: number;
  clearedAll: boolean;
  decisions: readonly DecisionAssertion[];
  totalPendingCount: number;
  showMemorySeedHint: boolean;
  pendingOption?: { decisionId: string; option: string; seq?: number } | null;
  onSelectIndex: (index: number) => void;
  onAdvance: () => void;
  onPrev: () => void;
  onResetQueue: () => void;
  onOpenDoc: (fileId: string) => void;
  onOpenDecision: (decisionId: string) => void;
  onOpenDailyReview?: () => void;
  onDismissHandback?: () => void;
  onDispatchDecision?: (decisionId: string) => void;
  onDispatchAfterResolve?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
  }) => void;
  onDispatchBurst?: (burst: WorkBurst) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onToggleOverview?: () => void;
  onInspectDispatch?: (dispatchId: string) => void;
}

const BUBBLE_SHELL =
  'glx-slide-up-in relative overflow-hidden rounded-[26px] border border-border/75 bg-card p-7 shadow-[0_18px_48px_-20px_rgba(17,24,39,0.13)] dark:shadow-[0_22px_56px_-20px_rgba(0,0,0,0.62)] sm:p-9';

const MAX_MEMORY_CAROUSEL_RULES = 8;
const MAX_TIMELINE_REPLAY_ITEMS = 6;
const SINGLE_SLIDE_CRUISE_MS = 7500;

function bubbleToneOf(bubble: FocusBubble): string {
  switch (bubble.kind) {
    case 'decision':
      return 'var(--sem-decision)';
    case 'handback':
    case 'iteration':
      return 'var(--sem-iteration)';
    case 'memory':
      return 'var(--sem-memory)';
    case 'timeline':
      return 'var(--ink-soft)';
  }
}

function bubbleInkOf(bubble: FocusBubble): string {
  switch (bubble.kind) {
    case 'decision':
      return 'var(--sem-decision-ink)';
    case 'handback':
    case 'iteration':
      return 'var(--sem-iteration-ink)';
    case 'memory':
      return 'var(--sem-memory-ink)';
    case 'timeline':
      return 'var(--ink-soft)';
  }
}

function bubbleIconOf(bubble: FocusBubble): React.ReactNode {
  switch (bubble.kind) {
    case 'handback':
      return <Reply className="size-4" />;
    case 'decision':
      return <Scale className="size-4" />;
    case 'iteration':
      return <Zap className="size-4" />;
    case 'memory':
      return <Brain className="size-4" />;
    case 'timeline':
      return <History className="size-4" />;
  }
}

function bubbleStampOf(bubble: FocusBubble): string | null {
  if (bubble.kind === 'iteration') {
    return formatLocalStamp(bubble.burst.endedAt || bubble.burst.startedAt) || null;
  }
  return null;
}

/**
 * 首页单焦气泡舞台：永远只把最重要的一件事浮现在视口正中，内置具体改动速览、核心铁律抽查、
 * 项目脉络回放与多源依据四类自动动态轮播（悬停即停，尊重减少动态偏好），默认收起底层脚本明细。
 */
export const HomeFocusStage: React.FC<HomeFocusStageProps> = ({
  bubbles,
  activeIndex,
  clearedAll,
  decisions,
  totalPendingCount,
  showMemorySeedHint,
  pendingOption,
  onSelectIndex,
  onAdvance,
  onPrev,
  onResetQueue,
  onOpenDoc,
  onOpenDecision,
  onOpenDailyReview,
  onDismissHandback,
  onDispatchDecision,
  onDispatchAfterResolve,
  onDispatchBurst,
  onQuickResolved,
  onToggleOverview,
  onInspectDispatch,
}) => {
  const safeIndex =
    bubbles.length > 0 ? Math.min(Math.max(0, activeIndex), bubbles.length - 1) : 0;
  const activeBubble = !clearedAll && bubbles.length > 0 ? bubbles[safeIndex] : null;
  const nextBubble =
    activeBubble && safeIndex + 1 < bubbles.length ? bubbles[safeIndex + 1] : null;

  const [peekVisible, setPeekVisible] = useState(false);
  const [quickResolveOpen, setQuickResolveOpen] = useState(false);
  const [selectedOpt, setSelectedOpt] = useState<{ option: string; key: string } | null>(null);
  const [justResolvedDispatch, setJustResolvedDispatch] = useState<{
    decisionId: string;
    fileId: string;
    decisionText: string;
  } | null>(null);
  const [filesExpanded, setFilesExpanded] = useState(false);
  const [deckIndex, setDeckIndex] = useState(0);
  const [hoverPaused, setHoverPaused] = useState(false);
  const [autoPlayEnabled, setAutoPlayEnabled] = useState(true);
  const [reducedMotion, setReducedMotion] = useState(false);
  const pickSeqRef = useRef(0);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(mq.matches);
    const onChange = (ev: MediaQueryListEvent) => setReducedMotion(ev.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  useEffect(() => {
    setPeekVisible(false);
    setQuickResolveOpen(false);
    setSelectedOpt(null);
    setFilesExpanded(false);
    setDeckIndex(0);
    if (!activeBubble || !nextBubble) return;
    const timer = window.setTimeout(() => {
      setPeekVisible(true);
    }, NEXT_BUBBLE_PEEK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [activeBubble?.id, nextBubble?.id]);

  const memoryRules =
    activeBubble?.kind === 'memory'
      ? activeBubble.ruleWall.rules
          .filter((rule) => !rule.deprecated)
          .slice(0, MAX_MEMORY_CAROUSEL_RULES)
      : [];
  const timelineEntries =
    activeBubble?.kind === 'timeline'
      ? activeBubble.entries.slice(0, MAX_TIMELINE_REPLAY_ITEMS)
      : [];

  const activeDeckCount = !activeBubble
    ? 0
    : activeBubble.kind === 'memory'
      ? memoryRules.length
      : activeBubble.kind === 'timeline'
        ? timelineEntries.length
        : activeBubble.brief.slides.length;

  const activeDeckIntervalMs = !activeBubble
    ? CHANGE_DECK_AUTOPLAY_MS
    : activeBubble.kind === 'memory'
      ? MEMORY_RULE_AUTOPLAY_MS
      : activeBubble.kind === 'timeline'
        ? TIMELINE_REPLAY_AUTOPLAY_MS
        : activeBubble.kind === 'decision'
          ? DECISION_EVIDENCE_AUTOPLAY_MS
          : CHANGE_DECK_AUTOPLAY_MS;

  useEffect(() => {
    setDeckIndex((prev) => (activeDeckCount > 0 && prev >= activeDeckCount ? 0 : prev));
  }, [activeDeckCount]);

  const isDeckPaused =
    reducedMotion || !autoPlayEnabled || hoverPaused || quickResolveOpen || filesExpanded;
  const canAutoAdvanceBubble = Boolean(
    activeBubble && !activeBubble.brief.requiresDecision && bubbles.length > 1
  );

  useEffect(() => {
    if (!activeBubble || isDeckPaused) return;
    if (activeDeckCount > 1) {
      const timer = window.setTimeout(() => {
        if (deckIndex + 1 < activeDeckCount) {
          setDeckIndex(deckIndex + 1);
        } else if (canAutoAdvanceBubble) {
          onSelectIndex((safeIndex + 1) % bubbles.length);
        } else {
          setDeckIndex(0);
        }
      }, activeDeckIntervalMs);
      return () => window.clearTimeout(timer);
    }
    if (canAutoAdvanceBubble) {
      const timer = window.setTimeout(() => {
        onSelectIndex((safeIndex + 1) % bubbles.length);
      }, SINGLE_SLIDE_CRUISE_MS);
      return () => window.clearTimeout(timer);
    }
    return undefined;
  }, [
    activeBubble,
    activeDeckCount,
    activeDeckIntervalMs,
    bubbles.length,
    canAutoAdvanceBubble,
    deckIndex,
    isDeckPaused,
    onSelectIndex,
    safeIndex,
  ]);

  useEffect(() => {
    if (activeDeckCount <= 1) return;
    const handleArrow = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('[data-esc-layer="open"], [role="dialog"]')) return;
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        setDeckIndex((prev) => (prev + 1) % activeDeckCount);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setDeckIndex((prev) => (prev - 1 + activeDeckCount) % activeDeckCount);
      }
    };
    window.addEventListener('keydown', handleArrow);
    return () => window.removeEventListener('keydown', handleArrow);
  }, [activeDeckCount]);

  useEffect(() => {
    if (!pendingOption || activeBubble?.kind !== 'decision') return;
    if (pendingOption.decisionId !== activeBubble.item.decisionId) return;
    setQuickResolveOpen(true);
    setSelectedOpt({
      option: pendingOption.option,
      key: `k:${pendingOption.seq ?? 0}:${pendingOption.option}`,
    });
  }, [pendingOption, activeBubble]);

  if (bubbles.length === 0) {
    return (
      <div
        data-brief-cards-quiet=""
        className="glx-slide-up-in flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-border/65 bg-card/85 px-5 py-4 shadow-[var(--depth-2-shadow)]"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-strong)]">
            <CheckCircle2 className="size-4 shrink-0 text-[color:var(--sem-memory-ink)]" aria-hidden="true" />
            <span>当前记录中没有需要批阅的事项</span>
          </span>
        </div>
        {onOpenDailyReview && (
          <button
            type="button"
            onClick={onOpenDailyReview}
            className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/70 bg-muted/40 px-3 py-1 text-[11px] leading-none font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
          >
            <span>查看每日脉络</span>
            <ArrowRight className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  if (clearedAll || !activeBubble) {
    return (
      <div data-home-bubble-stage="" className="space-y-4">
        <section
          data-home-bubbles-cleared=""
          className={`${BUBBLE_SHELL} text-center`}
          aria-label="本轮焦点已清零"
        >
          <span
            aria-hidden="true"
            className="mx-auto inline-flex size-11 items-center justify-center rounded-2xl"
            style={{
              backgroundColor: 'color-mix(in srgb, var(--sem-memory) 14%, transparent)',
              color: 'var(--sem-memory-ink)',
            }}
          >
            <Sparkles className="size-5" />
          </span>
          <h2 className="mt-3.5 text-[18px] leading-7 font-semibold tracking-tight text-[color:var(--ink-strong)]">
            本轮 {bubbles.length} 个焦点已全部过目
          </h2>
          <p className="mt-1.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
            此刻可以安心投入下一段工作，或随时回溯完整项目脉络。
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              data-home-bubble-restart=""
              onClick={onResetQueue}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-[color:var(--depth-1-bg-soft)] px-4 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)] hover:bg-accent motion-safe:transition-colors"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>再看一遍焦点气泡</span>
            </button>
            {onOpenDailyReview && (
              <button
                type="button"
                onClick={onOpenDailyReview}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--ink-anchor)] px-4 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-semibold text-[color:var(--paper-on-ink)] hover:opacity-90 motion-safe:transition-opacity"
              >
                <span>打开全景每日脉络</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </button>
            )}
            {onToggleOverview && (
              <button
                type="button"
                data-home-toggle-overview=""
                onClick={onToggleOverview}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]"
              >
                <LayoutGrid className="size-3.5" aria-hidden="true" />
                <span>展开全部概览</span>
              </button>
            )}
          </div>
        </section>
      </div>
    );
  }

  const tone = bubbleToneOf(activeBubble);
  const ink = bubbleInkOf(activeBubble);
  const { brief } = activeBubble;
  const activePreview = focusBubblePreview(activeBubble);
  const nextPreview = nextBubble ? focusBubblePreview(nextBubble) : null;
  const isLast = safeIndex >= bubbles.length - 1;
  const stamp = bubbleStampOf(activeBubble);

  const renderProgressHairline = (durationMs: number, progressKey: string) => {
    if (reducedMotion || !autoPlayEnabled) return null;
    return (
      <div
        aria-hidden="true"
        className="h-[2px] w-full overflow-hidden bg-border/35"
      >
        <div
          key={progressKey}
          data-deck-progress=""
          data-paused={isDeckPaused ? 'true' : undefined}
          className="glx-deck-progress h-full w-full"
          style={
            {
              backgroundColor: tone,
              '--glx-deck-dur': `${durationMs}ms`,
            } as React.CSSProperties
          }
        />
      </div>
    );
  };

  const renderBriefPoints = () => {
    if (brief.points.length === 0) return null;
    return (
      <ol data-bubble-points="" className="space-y-2">
        {brief.points.map((point, idx) => (
          <li
            key={point}
            className="flex items-start gap-2.5 text-[14.5px] leading-[1.65] text-[color:var(--ink-strong)]"
          >
            <span
              className="mt-1 inline-flex size-[18px] shrink-0 items-center justify-center rounded-full font-mono text-[10.5px] font-semibold tabular-nums"
              style={{
                backgroundColor: `color-mix(in srgb, ${tone} 14%, transparent)`,
                color: ink,
              }}
            >
              {idx + 1}
            </span>
            <span className="min-w-0 flex-1">{point}</span>
          </li>
        ))}
      </ol>
    );
  };

  const renderContentPreview = () => {
    const slides = brief.slides;
    if (slides.length === 0 && !brief.preview) return null;

    if (slides.length === 0 && brief.preview) {
      const { sourceLabel, excerpt, fileId, isDiff } = brief.preview;
      return (
        <div
          data-bubble-preview=""
          className="rounded-2xl border border-border/70 bg-[color:var(--depth-1-bg-soft)]/80 px-4 py-3.5"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] leading-none">
            <span className="inline-flex items-center gap-1.5 font-medium text-[color:var(--ink-soft)]">
              <FileText className="size-3.5 shrink-0 text-[color:var(--ink-faint)]" aria-hidden="true" />
              <span>{isDiff ? '本轮改动预览' : '原文内容预览'}</span>
              <span aria-hidden="true" className="opacity-40">
                ·
              </span>
              <span className="text-[color:var(--ink-strong)]">{sourceLabel}</span>
            </span>
            {fileId && (
              <button
                type="button"
                data-bubble-open-primary-doc=""
                onClick={() => onOpenDoc(fileId)}
                className="inline-flex cursor-pointer items-center gap-1 font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:underline"
              >
                <span>打开全文</span>
                <ArrowRight className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>
          <p className="mt-2.5 text-[13.5px] leading-[1.75] text-[color:var(--ink-soft)]">
            {excerpt}
          </p>
        </div>
      );
    }

    const safeSlideIdx = Math.min(Math.max(0, deckIndex), slides.length - 1);
    const activeSlide = slides[safeSlideIdx];
    const hasMultiple = slides.length > 1;

    return (
      <div
        data-bubble-preview=""
        data-bubble-change-deck=""
        data-deck-autoplay={hasMultiple && !isDeckPaused ? 'playing' : 'paused'}
        className="overflow-hidden rounded-2xl border border-border/70 bg-[color:var(--depth-1-bg-soft)]/80"
      >
        {hasMultiple && renderProgressHairline(activeDeckIntervalMs, `${activeBubble.id}:slide:${safeSlideIdx}`)}
        {hasMultiple && (
          <div className="flex items-center justify-between gap-2 border-b border-border/55 bg-card/50 px-3.5 py-2">
            <div
              role="tablist"
              aria-label="本轮具体改动速览"
              className="flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto"
            >
              {slides.map((slide, idx) => {
                const isActive = idx === safeSlideIdx;
                return (
                  <button
                    key={slide.id}
                    type="button"
                    role="tab"
                    data-deck-tab={slide.id}
                    aria-selected={isActive}
                    onClick={() => setDeckIndex(idx)}
                    className={`shrink-0 whitespace-nowrap cursor-pointer rounded-full px-2.5 py-1 text-[11px] leading-none font-medium motion-safe:transition-colors ${
                      isActive
                        ? 'text-[color:var(--ink-strong)] shadow-2xs'
                        : 'text-[color:var(--ink-faint)] hover:bg-accent/70 hover:text-[color:var(--ink-soft)]'
                    }`}
                    style={
                      isActive
                        ? {
                            backgroundColor: `color-mix(in srgb, ${tone} 14%, var(--card))`,
                            color: ink,
                          }
                        : undefined
                    }
                  >
                    {slide.tabLabel}
                  </button>
                );
              })}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                data-deck-prev=""
                aria-label="上一页改动速览"
                onClick={() => setDeckIndex((prev) => (prev - 1 + slides.length) % slides.length)}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
              >
                <ArrowLeft className="size-3" aria-hidden="true" />
              </button>
              <span
                data-deck-counter=""
                className="min-w-[34px] text-center font-mono text-[10.5px] leading-none text-[color:var(--ink-faint)] tabular-nums"
              >
                {safeSlideIdx + 1} / {slides.length}
              </span>
              <button
                type="button"
                data-deck-next=""
                aria-label="下一页改动速览"
                onClick={() => setDeckIndex((prev) => (prev + 1) % slides.length)}
                className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
              >
                <ArrowRight className="size-3" aria-hidden="true" />
              </button>
            </div>
          </div>
        )}

        <div key={activeSlide.id} className="glx-fade-in px-4 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] leading-none">
            <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-[color:var(--ink-soft)]">
              <span
                className="rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                style={{
                  backgroundColor: `color-mix(in srgb, ${tone} 13%, transparent)`,
                  color: ink,
                }}
              >
                {activeSlide.category}
              </span>
              <span className="truncate font-semibold text-[color:var(--ink-strong)]">
                {activeSlide.title}
              </span>
              {activeSlide.isDiff && (
                <span className="hidden sm:inline text-[10.5px] text-[color:var(--ink-faint)]">
                  · 本轮改动预览
                </span>
              )}
            </span>
            {activeSlide.fileId && (
              <button
                type="button"
                data-bubble-open-primary-doc=""
                onClick={() => onOpenDoc(activeSlide.fileId!)}
                className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:underline"
              >
                <span>打开原文</span>
                <ArrowRight className="size-3" aria-hidden="true" />
              </button>
            )}
          </div>

          <p className="mt-2.5 text-[13.5px] leading-[1.75] text-[color:var(--ink-soft)]">
            {activeSlide.excerpt}
          </p>

          {activeSlide.highlights.length > 0 && (
            <ul className="mt-2.5 space-y-1 border-t border-border/45 pt-2.5">
              {activeSlide.highlights.map((line) => (
                <li
                  key={line}
                  className="flex items-start gap-2 text-[12.5px] leading-[1.6] text-[color:var(--ink-strong)]"
                >
                  <span
                    aria-hidden="true"
                    className="mt-2 size-1 shrink-0 rounded-full"
                    style={{ backgroundColor: tone }}
                  />
                  <span className="min-w-0 flex-1">{line}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    );
  };

  const renderConfirmPrompt = () => (
    <p
      data-bubble-confirm=""
      className="flex items-baseline gap-1.5 border-l-2 pl-3 text-[13.5px] leading-[1.6] text-[color:var(--ink-strong)]"
      style={{ borderLeftColor: tone }}
    >
      <span className="shrink-0 font-semibold" style={{ color: ink }}>
        待你确认：
      </span>
      <span>{brief.confirmPrompt}</span>
    </p>
  );

  const renderRawFilesToggle = (totalCount: number) => {
    if (totalCount <= 0) return null;
    return (
      <button
        type="button"
        data-bubble-raw-files-toggle=""
        aria-expanded={filesExpanded}
        onClick={() => setFilesExpanded((prev) => !prev)}
        className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-[11.5px] leading-4 text-[color:var(--ink-faint)] hover:bg-accent hover:text-[color:var(--ink-soft)] motion-safe:transition-colors"
      >
        {filesExpanded ? (
          <ChevronDown className="size-3.5" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5" aria-hidden="true" />
        )}
        <span className="tabular-nums">
          {filesExpanded ? '收起明细' : `底层明细 (${totalCount})`}
        </span>
      </button>
    );
  };

  const renderRawFilesList = (
    items: readonly { fileId: string; label: string; title?: string }[]
  ) => {
    if (!filesExpanded || items.length === 0) return null;
    return (
      <div
        data-bubble-raw-files-list=""
        className="glx-fade-in flex flex-wrap gap-1.5 border-t border-border/50 pt-3.5"
      >
        {items.map((item) => (
          <button
            key={item.fileId}
            type="button"
            onClick={() => onOpenDoc(item.fileId)}
            title={item.title ?? item.label}
            className="max-w-full cursor-pointer truncate rounded-full border border-border/70 bg-[color:var(--depth-1-bg-soft)] px-2.5 py-0.5 text-[11px] leading-4 text-[color:var(--ink-soft)] hover:border-ring/45 hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
          >
            {item.label}
          </button>
        ))}
      </div>
    );
  };

  const renderBubbleContent = () => {
    if (activeBubble.kind === 'handback') {
      const targetDocId = brief.primaryDocFileId ?? activeBubble.files[0]?.file_id;
      const rawItems = activeBubble.files.slice(0, 8).map((f) => ({
        fileId: f.file_id,
        label: f.title,
        title: f.relative_path,
      }));
      return (
        <div data-handback-check-bar="" role="status" className="space-y-4">
          <h2 className="text-[22px] leading-[1.35] sm:text-[24px] font-semibold tracking-[-0.02em] text-[color:var(--ink-strong)]">
            {brief.headline}
          </h2>
          {renderBriefPoints()}
          {renderContentPreview()}
          {renderConfirmPrompt()}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            {activeBubble.dispatch && onInspectDispatch && (
              <button
                type="button"
                data-handback-inspect-dispatch={activeBubble.dispatch.dispatch_id}
                onClick={() => onInspectDispatch(activeBubble.dispatch!.dispatch_id)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--sem-iteration-ink)] px-4.5 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--paper-on-ink)] hover:opacity-90 motion-safe:transition-opacity"
              >
                <span>打开 {activeBubble.dispatch.dispatch_id} 验看台</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </button>
            )}
            {targetDocId && !activeBubble.dispatch && (
              <button
                type="button"
                data-handback-check-open=""
                onClick={() => {
                  onOpenDoc(targetDocId);
                  if (activeBubble.files.length === 1) onDismissHandback?.();
                }}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--sem-iteration-ink)] px-4.5 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--paper-on-ink)] hover:opacity-90 motion-safe:transition-opacity"
              >
                <span>打开完整交付</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              data-handback-check-dismiss=""
              onClick={() => {
                if (onDismissHandback) onDismissHandback();
                else onAdvance();
              }}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full px-3.5 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <span>{isLast ? '验收通过，完成本轮' : '验收通过，下一个'}</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </button>
            {renderRawFilesToggle(activeBubble.files.length)}
          </div>
          {renderRawFilesList(rawItems)}
        </div>
      );
    }

    if (activeBubble.kind === 'decision') {
      const { item, decision } = activeBubble;

      return (
        <article
          data-brief-card="decision"
          data-brief-pending-item={item.decisionId}
          className="space-y-4"
        >
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {item.stallDays !== null && (
                <span
                  data-brief-stall-badge={item.stallDays}
                  title={item.firstObservedDay ? `首次采集于 ${item.firstObservedDay}` : undefined}
                  className={`rounded-full px-2 py-0.5 text-[11px] leading-none font-semibold tabular-nums ${
                    item.stallDays >= 7
                      ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_14%,transparent)] text-[color:var(--stage-ink-exec-text)]'
                      : item.stallDays >= 1
                        ? 'bg-[color:color-mix(in_srgb,var(--sem-decision)_14%,transparent)] text-[color:var(--sem-decision-ink)]'
                        : 'bg-muted/70 text-[color:var(--ink-soft)]'
                  }`}
                >
                  {item.stallDays === 0 ? '今日待决' : `已悬置 ${item.stallDays} 天`}
                </span>
              )}
              <span
                className="rounded-full px-2 py-0.5 text-[11px] leading-none font-medium"
                style={{
                  backgroundColor: 'color-mix(in srgb, var(--sem-decision) 14%, transparent)',
                  color: 'var(--sem-decision-ink)',
                }}
              >
                {item.status}
              </span>
              {totalPendingCount > 1 && (
                <span className="ml-auto text-[11px] leading-none text-[color:var(--ink-faint)] tabular-nums">
                  共 {totalPendingCount} 项待拍板
                </span>
              )}
            </div>
            <h2 className="text-[22px] leading-[1.35] sm:text-[24px] font-semibold tracking-[-0.02em] text-[color:var(--ink-strong)]">
              {brief.headline}
            </h2>
          </div>

          {renderBriefPoints()}
          {renderContentPreview()}

          {item.options.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              {item.options.map((option, idx) =>
                onQuickResolved ? (
                  <button
                    key={option}
                    type="button"
                    data-brief-option-chip={option}
                    onClick={() => {
                      pickSeqRef.current += 1;
                      setQuickResolveOpen(true);
                      setSelectedOpt({
                        option,
                        key: `c:${pickSeqRef.current}:${option}`,
                      });
                    }}
                    className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3.5 py-1.5 text-[12px] leading-none font-medium motion-safe:transition-colors ${
                      quickResolveOpen && selectedOpt?.option === option
                        ? 'border-[color:color-mix(in_srgb,var(--sem-decision)_65%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-decision)_14%,transparent)] text-[color:var(--sem-decision-ink)]'
                        : 'border-border/80 bg-[color:var(--depth-1-bg-soft)] text-[color:var(--ink-strong)] hover:border-[color:color-mix(in_srgb,var(--sem-decision)_50%,transparent)] hover:bg-[color:color-mix(in_srgb,var(--sem-decision)_8%,transparent)]'
                    }`}
                    title={`快捷键 ${idx + 1} · 预选「${option}」并展开原位拍板`}
                  >
                    <span className="font-mono text-[10px] opacity-60 tabular-nums">{idx + 1}</span>
                    <span>{option}</span>
                  </button>
                ) : (
                  <span
                    key={option}
                    className="rounded-full border border-border/75 bg-muted/45 px-3 py-1 text-[12px] leading-none text-[color:var(--ink-strong)]"
                  >
                    {option}
                  </span>
                )
              )}
            </div>
          )}

          {onQuickResolved && quickResolveOpen && (
            <div className="glx-fade-in">
              <QuickResolveForm
                key={`${item.decisionId}:${selectedOpt ? selectedOpt.key : ''}`}
                initialDecision={selectedOpt ? selectedOpt.option : ''}
                decision={
                  decision ??
                  ({
                    decision_id: item.decisionId,
                    options: item.options,
                    recommendation: item.recommendation,
                  } as DecisionAssertion)
                }
                decisions={decisions}
                onDispatchAfterResolve={onDispatchAfterResolve}
                onQuickResolved={(p) => {
                  onQuickResolved(p);
                  setQuickResolveOpen(false);
                  setSelectedOpt(null);
                  setJustResolvedDispatch({
                    decisionId: p.decisionId,
                    fileId: p.fileId,
                    decisionText: p.decisionText,
                  });
                }}
              />
            </div>
          )}

          {renderConfirmPrompt()}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {onQuickResolved && (
              <button
                type="button"
                data-brief-quick-resolve={item.decisionId}
                aria-expanded={quickResolveOpen}
                onClick={() => setQuickResolveOpen((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--sem-decision-ink)] px-4.5 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--paper-on-ink)] shadow-xs hover:opacity-90 motion-safe:transition-opacity"
              >
                <Scale className="size-3.5" aria-hidden="true" />
                <span>{quickResolveOpen ? '收起拍板表单' : '原位拍板'}</span>
              </button>
            )}
            {onDispatchAfterResolve && justResolvedDispatch?.decisionId === item.decisionId && (
              <button
                type="button"
                data-brief-dispatch-after-resolve={item.decisionId}
                onClick={() => {
                  onDispatchAfterResolve(justResolvedDispatch);
                  setJustResolvedDispatch(null);
                }}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:color-mix(in_srgb,var(--sem-memory)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-memory)_12%,transparent)] px-3.5 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--sem-memory-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-memory)_18%,transparent)]"
              >
                <Send className="size-3.5" aria-hidden="true" />
                <span>↗ 就此决策签发任务单</span>
              </button>
            )}
            {onDispatchDecision && (
              <button
                type="button"
                data-brief-dispatch-decision={item.decisionId}
                onClick={() => onDispatchDecision(item.decisionId)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:color-mix(in_srgb,var(--sem-iteration)_40%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_8%,transparent)] px-3.5 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--sem-iteration-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-iteration)_14%,transparent)] motion-safe:transition-colors"
              >
                <Send className="size-3.5" aria-hidden="true" />
                <span>派给智能体先分析</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onOpenDecision(item.decisionId)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full px-3 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:underline"
            >
              <span>查看原文依据</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </button>
            <button
              type="button"
              data-home-bubble-next=""
              onClick={onAdvance}
              className="ml-auto inline-flex cursor-pointer items-center gap-1 rounded-full px-3 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-faint)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <span>{isLast ? '跳过并结束' : '稍后 · 下一个'}</span>
              <ArrowRight className="size-3.5" aria-hidden="true" />
            </button>
          </div>

          {showMemorySeedHint && (
            <div className="border-t border-border/60 pt-3">
              <button
                type="button"
                data-memory-seed-cta=""
                onClick={() => onOpenDecision(item.decisionId)}
                className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] leading-4 font-medium text-[color:var(--sem-memory-ink)] hover:underline"
                title="拍板时勾选「同步写入项目长期记忆」，观澜会在根目录创建 AGENTS.md 并沉淀第一条铁律"
              >
                <PlusCircle className="size-3.5 shrink-0" aria-hidden="true" />
                <span>去拍板，沉淀第一条长期记忆</span>
              </button>
            </div>
          )}
        </article>
      );
    }

    if (activeBubble.kind === 'iteration') {
      const { burst } = activeBubble;
      const rawItems = burst.files.slice(0, 8).map((f) => ({ fileId: f.fileId, label: f.title }));

      return (
        <div
          data-brief-card="iteration"
          data-brief-iteration-row={burst.id}
          className="space-y-4"
        >
          <h2 className="text-[22px] leading-[1.35] sm:text-[24px] font-semibold tracking-[-0.02em] text-[color:var(--ink-strong)]">
            {brief.headline}
          </h2>

          {renderBriefPoints()}
          {renderContentPreview()}
          {renderConfirmPrompt()}

          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              data-home-bubble-next=""
              onClick={onAdvance}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--sem-iteration-ink)] px-4.5 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--paper-on-ink)] shadow-xs hover:opacity-90 motion-safe:transition-opacity"
            >
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
              <span>{isLast ? '确认无误，完成本轮' : '确认无误，下一个'}</span>
            </button>
            {onDispatchBurst && (
              <button
                type="button"
                data-brief-dispatch-burst={burst.id}
                onClick={() => onDispatchBurst(burst)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:color-mix(in_srgb,var(--sem-iteration)_40%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_8%,transparent)] px-3.5 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--sem-iteration-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-iteration)_14%,transparent)] motion-safe:transition-colors"
              >
                <Send className="size-3.5" aria-hidden="true" />
                <span>让智能体继续调整</span>
              </button>
            )}
            {brief.primaryDocFileId && !brief.preview && (
              <button
                type="button"
                data-bubble-open-primary-doc=""
                onClick={() => onOpenDoc(brief.primaryDocFileId!)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:underline"
              >
                <FileText className="size-3.5" aria-hidden="true" />
                <span>查看核心文档</span>
              </button>
            )}
            {renderRawFilesToggle(burst.fileIds.length)}
          </div>

          {renderRawFilesList(rawItems)}
        </div>
      );
    }

    if (activeBubble.kind === 'memory') {
      const leadCarrier = activeBubble.ruleWall.carriers[0] ?? null;
      const safeRuleIdx =
        memoryRules.length > 0 ? Math.min(Math.max(0, deckIndex), memoryRules.length - 1) : 0;
      const activeRule = memoryRules[safeRuleIdx] ?? null;

      return (
        <div data-brief-card="memory" className="space-y-4">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-[22px] leading-[1.35] sm:text-[24px] font-semibold tracking-[-0.02em] text-[color:var(--ink-strong)]">
              {brief.headline}
            </h2>
            <span
              data-brief-memory-count=""
              className="rounded-full px-2.5 py-0.5 text-[11px] leading-none font-semibold tabular-nums"
              style={{
                backgroundColor: 'color-mix(in srgb, var(--sem-memory) 14%, transparent)',
                color: 'var(--sem-memory-ink)',
              }}
            >
              生效原则 {activeBubble.principleCount} 条
            </span>
          </div>

          {renderBriefPoints()}

          {activeRule && (
            <div
              data-memory-rule-wall=""
              data-memory-rule-carousel=""
              data-deck-autoplay={memoryRules.length > 1 && !isDeckPaused ? 'playing' : 'paused'}
              className="overflow-hidden rounded-2xl border border-border/70 bg-[color:var(--depth-1-bg-soft)]/80"
            >
              {memoryRules.length > 1 &&
                renderProgressHairline(MEMORY_RULE_AUTOPLAY_MS, `${activeBubble.id}:rule:${safeRuleIdx}`)}
              <div className="flex items-center justify-between gap-2 border-b border-border/55 bg-card/50 px-4 py-2 text-[11.5px] leading-none">
                <span className="inline-flex items-center gap-1.5 font-medium text-[color:var(--ink-soft)] tabular-nums">
                  <span>置顶铁律轮播</span>
                  <span aria-hidden="true" className="opacity-40">
                    ·
                  </span>
                  <span data-deck-counter="" className="font-mono text-[color:var(--ink-strong)]">
                    {safeRuleIdx + 1} / {memoryRules.length}
                  </span>
                  {activeBubble.ruleWall.newThisWeek > 0 && (
                    <span className="rounded-full bg-[color:color-mix(in_srgb,var(--sem-memory)_14%,transparent)] px-1.5 py-0.5 text-[10px] font-medium text-[color:var(--sem-memory-ink)]">
                      本周 +{activeBubble.ruleWall.newThisWeek}
                    </span>
                  )}
                </span>
                <div className="flex items-center gap-2">
                  {memoryRules.length > 1 && (
                    <div className="flex items-center gap-1">
                      {memoryRules.map((rule, idx) => (
                        <button
                          key={rule.key}
                          type="button"
                          aria-label={`第 ${idx + 1} 条核心铁律`}
                          onClick={() => setDeckIndex(idx)}
                          className={`h-1.5 cursor-pointer rounded-full motion-safe:transition-all ${
                            idx === safeRuleIdx ? 'w-4' : 'w-1.5 opacity-35 hover:opacity-75'
                          }`}
                          style={{ backgroundColor: tone }}
                        />
                      ))}
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenDoc(activeRule.fileId)}
                    className="cursor-pointer font-medium text-[color:var(--sem-memory-ink)] hover:underline"
                  >
                    定位原文 →
                  </button>
                </div>
              </div>
              <div
                key={activeRule.key}
                data-memory-rule={activeRule.key}
                className="glx-fade-in px-5 py-4"
              >
                <div className="flex flex-wrap items-center gap-2 text-[11px] leading-none text-[color:var(--ink-faint)]">
                  {activeRule.section && (
                    <span
                      className="rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                      style={{
                        backgroundColor: 'color-mix(in srgb, var(--sem-memory) 14%, transparent)',
                        color: 'var(--sem-memory-ink)',
                      }}
                    >
                      {activeRule.section}
                    </span>
                  )}
                  <span className="font-mono">
                    {activeRule.path.split('/').pop()} · 第 {activeRule.line} 行
                  </span>
                </div>
                <p className="mt-2.5 text-[15px] leading-[1.75] font-medium text-[color:var(--ink-strong)]">
                  {cleanDisplayText(activeRule.text) || activeRule.text}
                </p>
              </div>
            </div>
          )}

          {renderConfirmPrompt()}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              data-home-bubble-next=""
              onClick={onAdvance}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--sem-memory-ink)] px-4.5 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--paper-on-ink)] shadow-xs hover:opacity-90 motion-safe:transition-opacity"
            >
              <CheckCircle2 className="size-3.5" aria-hidden="true" />
              <span>{isLast ? '规则仍适用，完成本轮' : '规则仍适用，下一个'}</span>
            </button>
            {leadCarrier && (
              <button
                type="button"
                onClick={() => onOpenDoc(leadCarrier.fileId)}
                className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[color:color-mix(in_srgb,var(--sem-memory)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-memory)_10%,transparent)] px-3.5 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--sem-memory-ink)] hover:bg-[color:color-mix(in_srgb,var(--sem-memory)_16%,transparent)] motion-safe:transition-colors"
              >
                <span>去修订规则原文</span>
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
      );
    }

    const safeTlIdx =
      timelineEntries.length > 0 ? Math.min(Math.max(0, deckIndex), timelineEntries.length - 1) : 0;
    const activeEntry = timelineEntries[safeTlIdx] ?? null;

    return (
      <div data-brief-card="timeline" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-[22px] leading-[1.35] sm:text-[24px] font-semibold tracking-[-0.02em] text-[color:var(--ink-strong)]">
            {brief.headline}
          </h2>
          {onOpenDailyReview && (
            <button
              type="button"
              data-brief-open-timeline=""
              onClick={onOpenDailyReview}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/75 bg-[color:var(--depth-1-bg-soft)] px-3 py-1 text-[11px] leading-none font-medium text-[color:var(--ink-strong)] hover:bg-accent motion-safe:transition-colors"
            >
              <span>完整脉络</span>
              <ArrowRight className="size-3" aria-hidden="true" />
            </button>
          )}
        </div>

        {activeEntry && (
          <div
            data-timeline-replay=""
            data-deck-autoplay={timelineEntries.length > 1 && !isDeckPaused ? 'playing' : 'paused'}
            className="overflow-hidden rounded-2xl border border-border/70 bg-[color:var(--depth-1-bg-soft)]/80"
          >
            {timelineEntries.length > 1 &&
              renderProgressHairline(TIMELINE_REPLAY_AUTOPLAY_MS, `${activeBubble.id}:tl:${safeTlIdx}`)}
            <div className="flex items-center justify-between gap-2 border-b border-border/55 bg-card/50 px-4 py-2 text-[11px] leading-none">
              <span className="inline-flex items-center gap-1.5 font-medium text-[color:var(--ink-soft)] tabular-nums">
                <span>脉络回放</span>
                <span aria-hidden="true" className="opacity-40">
                  ·
                </span>
                <span data-deck-counter="" className="font-mono text-[color:var(--ink-strong)]">
                  {safeTlIdx + 1} / {timelineEntries.length}
                </span>
              </span>
              <div className="flex items-center gap-1.5">
                {timelineEntries.map((entry, idx) => {
                  const dotColor =
                    entry.kind === 'decision' ? 'var(--sem-decision)' : 'var(--sem-iteration)';
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      aria-label={`回放第 ${idx + 1} 项：${stripCommitPrefix(entry.title)}`}
                      onClick={() => setDeckIndex(idx)}
                      className={`h-1.5 cursor-pointer rounded-full motion-safe:transition-all ${
                        idx === safeTlIdx ? 'w-5' : 'w-1.5 opacity-35 hover:opacity-75'
                      }`}
                      style={{ backgroundColor: dotColor }}
                    />
                  );
                })}
              </div>
            </div>
            <div
              key={activeEntry.id}
              data-brief-timeline-item={activeEntry.id}
              className="glx-fade-in px-5 py-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] leading-none">
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className="rounded px-1.5 py-0.5 text-[10.5px] font-semibold"
                    style={{
                      backgroundColor:
                        activeEntry.kind === 'decision'
                          ? 'color-mix(in srgb, var(--sem-decision) 14%, transparent)'
                          : 'color-mix(in srgb, var(--sem-iteration) 14%, transparent)',
                      color:
                        activeEntry.kind === 'decision'
                          ? 'var(--sem-decision-ink)'
                          : 'var(--sem-iteration-ink)',
                    }}
                  >
                    {activeEntry.kind === 'decision' ? '人工拍板' : '阶段进展'}
                  </span>
                  <span className="font-mono text-[color:var(--ink-faint)] tabular-nums">
                    {activeEntry.stamp}
                  </span>
                  {activeEntry.meta && (
                    <span className="text-[color:var(--ink-faint)]">· {activeEntry.meta}</span>
                  )}
                </span>
                {(activeEntry.decisionId || activeEntry.fileId) && (
                  <button
                    type="button"
                    onClick={() => {
                      if (activeEntry.decisionId) onOpenDecision(activeEntry.decisionId);
                      else if (activeEntry.fileId) onOpenDoc(activeEntry.fileId);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1 font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:underline"
                  >
                    <span>打开原文</span>
                    <ArrowRight className="size-3" aria-hidden="true" />
                  </button>
                )}
              </div>
              <p className="mt-2.5 text-[16px] leading-[1.6] font-semibold text-[color:var(--ink-strong)]">
                {stripCommitPrefix(activeEntry.title)}
              </p>
            </div>
          </div>
        )}

        {renderConfirmPrompt()}

        <div className="flex items-center justify-end pt-1">
          <button
            type="button"
            data-home-bubble-next=""
            onClick={onAdvance}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--ink-anchor)] px-4.5 py-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-semibold text-[color:var(--paper-on-ink)] hover:opacity-90 motion-safe:transition-opacity"
          >
            <CheckCircle2 className="size-3.5" aria-hidden="true" />
            <span>完成本轮聚焦</span>
          </button>
        </div>
      </div>
    );
  };

  return (
    <div data-home-bubble-stage="" className="space-y-4">
      <section
        key={activeBubble.id}
        data-home-focus-bubble={activeBubble.kind}
        onMouseEnter={() => setHoverPaused(true)}
        onMouseLeave={() => setHoverPaused(false)}
        onFocusCapture={() => setHoverPaused(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setHoverPaused(false);
          }
        }}
        className={BUBBLE_SHELL}
        aria-label={`当前焦点：${activePreview.kindLabel}`}
      >
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-[3px]"
          style={{ backgroundColor: tone }}
        />

        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              aria-hidden="true"
              className="inline-flex size-7 shrink-0 items-center justify-center rounded-xl"
              style={{
                backgroundColor: `color-mix(in srgb, ${tone} 14%, transparent)`,
                color: ink,
              }}
            >
              {bubbleIconOf(activeBubble)}
            </span>
            <span className="text-[12px] leading-none font-semibold text-[color:var(--ink-soft)]">
              {activePreview.kindLabel}
            </span>
            {stamp && (
              <>
                <span aria-hidden="true" className="text-[11px] opacity-35">
                  ·
                </span>
                <span className="font-mono text-[11px] leading-none text-[color:var(--ink-faint)] tabular-nums">
                  {stamp}
                </span>
              </>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {hoverPaused && autoPlayEnabled && (activeDeckCount > 1 || canAutoAdvanceBubble) && (
              <span className="rounded-full bg-muted/65 px-2 py-0.5 text-[10px] leading-none text-[color:var(--ink-faint)]">
                悬停暂停
              </span>
            )}
            <span
              data-home-bubble-counter=""
              className="rounded-full bg-[color:var(--depth-1-bg)] px-2.5 py-1 font-mono text-[11px] leading-none text-[color:var(--ink-soft)] tabular-nums"
            >
              焦点 {safeIndex + 1} / {bubbles.length}
            </span>
          </div>
        </div>

        {renderBubbleContent()}
      </section>

      {peekVisible && nextBubble && nextPreview && (
        <button
          type="button"
          data-home-next-bubble-peek={nextBubble.id}
          onClick={onAdvance}
          className="glx-slide-up-in flex w-full cursor-pointer items-center gap-3 rounded-2xl border border-border/65 bg-card/75 px-4 py-3 text-left shadow-xs backdrop-blur-sm hover:border-ring/45 hover:bg-card motion-safe:transition-colors"
        >
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: nextPreview.tone }}
          />
          <span className="shrink-0 text-[11px] leading-none font-medium text-[color:var(--ink-faint)]">
            下一条 · {nextPreview.kindLabel}
          </span>
          <span className="min-w-0 flex-1 truncate text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
            {nextPreview.title}
          </span>
          <span className="inline-flex shrink-0 items-center gap-1 text-[11px] leading-none font-semibold text-[color:var(--ink-soft)]">
            <span>切入</span>
            <ArrowRight className="size-3" aria-hidden="true" />
          </span>
        </button>
      )}

      <div
        data-home-bubble-dock=""
        className="flex items-center justify-center pt-1"
      >
        <div className="inline-flex items-center gap-1.5 rounded-full border border-border/55 bg-card/75 px-2 py-1 shadow-2xs backdrop-blur-sm">
          <button
            type="button"
            disabled={safeIndex === 0}
            onClick={onPrev}
            aria-label="上一个焦点气泡"
            title="上一个焦点 (k)"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)] disabled:cursor-not-allowed disabled:opacity-30 motion-safe:transition-colors"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
          </button>
          <div className="flex items-center gap-1.5 px-1" role="tablist" aria-label="焦点气泡队列">
            {bubbles.map((bubble, idx) => {
              const p = focusBubblePreview(bubble);
              const active = idx === safeIndex;
              return (
                <button
                  key={bubble.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  aria-label={`第 ${idx + 1} 个焦点：${p.kindLabel} ${p.title}`}
                  title={`${p.kindLabel}：${p.title}`}
                  onClick={() => onSelectIndex(idx)}
                  className={`h-1.5 cursor-pointer rounded-full motion-safe:transition-all ${
                    active ? 'w-5' : 'w-1.5 opacity-35 hover:opacity-75'
                  }`}
                  style={{ backgroundColor: p.tone }}
                />
              );
            })}
          </div>
          <button
            type="button"
            onClick={onAdvance}
            aria-label="下一个焦点气泡"
            title="下一个焦点 (j)"
            className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
          >
            <ArrowRight className="size-3.5" aria-hidden="true" />
          </button>
          <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border/70" />
          <button
            type="button"
            data-home-bubble-autoplay={autoPlayEnabled ? 'on' : 'off'}
            aria-pressed={autoPlayEnabled}
            onClick={() => setAutoPlayEnabled((prev) => !prev)}
            aria-label={autoPlayEnabled ? '暂停自动轮播' : '恢复自动轮播'}
            title={autoPlayEnabled ? '自动轮播已开启（悬停卡片自动暂停）· 点击暂停' : '已暂停自动轮播 · 点击恢复'}
            className={`inline-flex size-6 cursor-pointer items-center justify-center rounded-full motion-safe:transition-colors ${
              autoPlayEnabled
                ? 'text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)]'
                : 'text-[color:var(--ink-faint)] hover:bg-accent hover:text-[color:var(--ink-strong)]'
            }`}
          >
            {autoPlayEnabled ? (
              <Pause className="size-3" aria-hidden="true" />
            ) : (
              <Play className="size-3" aria-hidden="true" />
            )}
          </button>
          {onToggleOverview && (
            <button
              type="button"
              data-home-toggle-overview=""
              onClick={onToggleOverview}
              aria-label="展开全部概览"
              title="展开全部概览"
              className="inline-flex size-6 cursor-pointer items-center justify-center rounded-full text-[color:var(--ink-faint)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <LayoutGrid className="size-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default HomeFocusStage;

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Clock,
  Hourglass,
  Orbit,
  Reply,
  RotateCw,
  Scale,
  X,
} from 'lucide-react';
import type {
  DecisionAssertion,
  EvidencePointer,
  FileRecord,
  RelationEdge,
  TimelineEvent,
} from '../types/guanlan';
import type { DispatchSummaryDto } from '../services/apiTypes';
import { enrichPackagesWithEvents, groupFilesIntoPackages } from '../utils/taskPackages';
import { localDay } from '../utils/timeFormat';
import { buildStageFlowModel } from '../utils/homeInsights';
import { isUnresolvedDecision, unresolvedDecisionCount } from '../utils/stateProjection';
import {
  buildBriefMemoryEntries,
  buildBriefPendingDecisions,
  buildBriefProjectTimeline,
  buildBriefResolvedTimeline,
  buildBurstDispatchPointers,
  buildDecisionDispatchPointers,
  buildMorningBriefLine,
  countEffectivePrinciples,
  decisionStallDays,
  formatElapsedSince,
} from '../utils/homeBrief';
import { buildWorkBursts, type RecentCommit } from '../utils/sessionBursts';
import { handbackChangedFiles, type HandbackRecord } from '../utils/handbackCheck';
import { loadReviewAnchor } from '../utils/reviewAnchor';
import { buildMemoryRuleWall, memoryCarriersOf } from '../utils/memoryRules';
import { buildColdStartPulse, memoryEmptyHint } from '../utils/coldStart';
import { isNoiseFilePath } from '../utils/assetRoles';
import { cleanDisplayText } from '../utils/displayText';
import { stepReviewIndex } from '../utils/morningReview';
import { useMorningReviewKeys } from '../hooks/useMorningReviewKeys';
import { rememberReviewFocus, takeReviewFocus } from '../utils/reviewFocusMemory';
import type { MorningReviewItem } from '../utils/morningReview';
import { getRevisionContent } from '../utils/revisionContentStore';
import { fetchRecentCommits, fetchRevisionContentsBatch } from '../services/workspaceClient';
import type { EventDaysResult } from '../services/apiTypes';
import { computeProjectIterationSummary } from '../utils/projectIteration';
import {
  buildFocusBubbleQueue,
  collectBubblePreviewRevisionIds,
  focusBubblePreviewFileId,
} from '../utils/focusBubbles';
import { Button } from './ui/primitives';
import HomeBriefCards from './HomeBriefCards';
import HomeFocusStage from './HomeFocusStage';
import HomeProjectSidebar from './HomeProjectSidebar';

const MEMORY_CARRIER_PREFETCH_LIMIT = 6;

interface HomeViewProps {
  files: FileRecord[];
  events: TimelineEvent[];
  decisions?: DecisionAssertion[];
  edges?: RelationEdge[];
  workspaceKey?: string;
  projectName?: string | null;
  rootPath?: string | null;
  eventDays?: EventDaysResult | null;
  workspaceEventCount?: number | null;
  indexGeneration?: number;
  onOpenDoc: (fileId: string) => void;
  onOpenPanorama: () => void;
  onOpenDailyReview?: () => void;
  onOpenDailyCalendar?: (date?: string) => void;
  onOpenDecision?: (decisionId: string) => void;
  onDispatchToAgent?: (
    pointers: EvidencePointer[],
    draft?: {
      title?: string;
      decisionId?: string;
      initiativeId?: string;
      goalSummary?: string;
    }
  ) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onPreviewFile?: (fileId: string) => void;
  handbackRecord?: HandbackRecord | null;
  onDismissHandback?: () => void;
  hasInitiatives?: boolean;
  dataSource?: 'loading' | 'real' | 'error';
  dataError?: string | null;
  retryingConnection?: boolean;
  onRetryConnection?: () => void;
  dispatches?: readonly DispatchSummaryDto[];
  onInspectDispatch?: (dispatchId: string) => void;
}

function greetingHeader(): { greeting: string } {
  const hour = new Date().getHours();
  const greeting =
    hour < 5 ? '夜深了' : hour < 11 ? '早上好' : hour < 14 ? '中午好' : hour < 18 ? '下午好' : '晚上好';
  return { greeting };
}

function briefDateLabel(): string {
  const now = new Date();
  return `${now.getMonth() + 1}月${now.getDate()}日`;
}

function yesterdayLocalDay(): string {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

const noopDecision = (): void => {};

const HomeView: React.FC<HomeViewProps> = ({
  files,
  events,
  decisions,
  edges,
  workspaceKey,
  projectName = null,
  rootPath = null,
  eventDays = null,
  workspaceEventCount = null,
  indexGeneration = 0,
  onOpenDoc,
  onOpenPanorama,
  onOpenDailyReview,
  onOpenDailyCalendar,
  onOpenDecision,
  onDispatchToAgent,
  onQuickResolved,
  onPreviewFile,
  handbackRecord = null,
  onDismissHandback,
  hasInitiatives = false,
  dataSource = 'real',
  dataError = null,
  retryingConnection = false,
  onRetryConnection,
  dispatches = [],
  onInspectDispatch,
}) => {
  const { greeting } = greetingHeader();

  const sinceDay = yesterdayLocalDay();

  const nowMs = useMemo(() => Date.now(), [files.length, decisions?.length, events.length]);
  const decisionList = useMemo(() => decisions ?? [], [decisions]);
  const projectIteration = useMemo(
    () =>
      computeProjectIterationSummary({
        projectName,
        rootPath,
        files,
        events,
        eventDays,
        totalEventCount: workspaceEventCount,
        decisions: decisionList,
        nowMs,
      }),
    [projectName, rootPath, files, events, eventDays, workspaceEventCount, decisionList, nowMs]
  );
  const pendingForBubbles = useMemo(
    () => buildBriefPendingDecisions(decisionList, 5, nowMs),
    [decisionList, nowMs]
  );
  const pendingDecisions = useMemo(() => pendingForBubbles.slice(0, 2), [pendingForBubbles]);
  const resolvedTimeline = useMemo(() => buildBriefResolvedTimeline(decisionList), [decisionList]);
  const anchorIso = useMemo(
    () => (workspaceKey ? loadReviewAnchor(workspaceKey) : null),
    [workspaceKey]
  );
  const anchorElapsed = useMemo(
    () => (anchorIso ? formatElapsedSince(anchorIso, nowMs) : null),
    [anchorIso, nowMs]
  );
  const { maxStallDays, blockingDecisionsCount } = useMemo(() => {
    let maxDays: number | null = null;
    let blocking = 0;
    for (const d of decisionList) {
      if (!isUnresolvedDecision(d)) continue;
      if (d.impactBlocked.length > 0 || d.status === '来源不一致') blocking += 1;
      const { stallDays } = decisionStallDays(d, nowMs);
      if (stallDays !== null && (maxDays === null || stallDays > maxDays)) {
        maxDays = stallDays;
      }
    }
    return { maxStallDays: maxDays, blockingDecisionsCount: blocking };
  }, [decisionList, nowMs]);
  const [recentCommits, setRecentCommits] = useState<RecentCommit[]>([]);
  const hasFiles = files.length > 0;
  useEffect(() => {
    if (dataSource !== 'real' || !hasFiles) return;
    let cancelled = false;
    const since = anchorIso ?? new Date(Date.now() - 7 * 86_400_000).toISOString();
    void fetchRecentCommits(since, 30).then((res) => {
      if (cancelled) return;
      if (res.ok && Array.isArray(res.commits)) setRecentCommits(res.commits);
      else setRecentCommits([]);
    });
    return () => {
      cancelled = true;
    };
  }, [dataSource, hasFiles, anchorIso, workspaceKey, indexGeneration]);
  const principleCount = useMemo(() => countEffectivePrinciples(decisionList), [decisionList]);
  const memoryWindowDay = useMemo(() => {
    if (anchorIso) return localDay(anchorIso);
    return sinceDay;
  }, [anchorIso, sinceDay]);
  const reviewStart = anchorIso ?? `${sinceDay}T00:00:00`;
  const [carrierLoadTick, setCarrierLoadTick] = useState(0);
  const allCarriers = useMemo(() => memoryCarriersOf(files), [files]);
  const carriers = useMemo(() => {
    const onlyMemory = allCarriers.filter((c) => c.kind === 'memory');
    return onlyMemory.length > 0 ? onlyMemory : allCarriers;
  }, [allCarriers]);
  useEffect(() => {
    if (dataSource !== 'real' || carriers.length === 0) return;
    const revIds: string[] = [];
    const prioritized = carriers.slice(0, MEMORY_CARRIER_PREFETCH_LIMIT);
    for (const carrier of prioritized) {
      const file = files.find((f) => f.file_id === carrier.fileId);
      const rev =
        file?.revisions.find((r) => r.revision_id === file.current_revision_id) ??
        file?.revisions[file.revisions.length - 1];
      if (!rev) continue;
      if (!getRevisionContent(rev.revision_id)) revIds.push(rev.revision_id);
    }
    if (revIds.length === 0) return;
    let cancelled = false;
    void fetchRevisionContentsBatch(revIds, {}, 4).then(({ contents }) => {
      if (cancelled) return;
      if (Object.keys(contents).length > 0) setCarrierLoadTick((t) => t + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [dataSource, carriers, files]);
  const ruleWall = useMemo(() => {
    void carrierLoadTick;
    const contents = new Map<string, string | null>();
    for (const carrier of carriers) {
      const file = files.find((f) => f.file_id === carrier.fileId);
      const rev = file?.revisions.find((r) => r.revision_id === file.current_revision_id)
        ?? file?.revisions[file.revisions.length - 1];
      const entry = rev ? getRevisionContent(rev.revision_id) : undefined;
      contents.set(carrier.fileId, entry?.state === 'ready' ? entry.text ?? null : null);
    }
    return buildMemoryRuleWall({ carriers, contents, now: new Date() });
  }, [carriers, files, carrierLoadTick]);
  const memoryEntries = useMemo(
    () =>
      buildBriefMemoryEntries({
        decisions: decisionList,
        files,
        events,
        sinceDay: memoryWindowDay,
        limit: 50,
      }),
    [decisionList, files, events, memoryWindowDay]
  );
  const bursts = useMemo(
    () =>
      buildWorkBursts({
        events,
        files,
        decisions: decisionList,
        edges,
        commits: recentCommits,
        anchorIso: reviewStart,
        dayLimit: 3,
        resolveRevisionText: (fileId, revisionId) => {
          const entry = getRevisionContent(revisionId);
          return entry?.state === 'ready' ? entry.text ?? null : null;
        },
      }),
    [events, files, decisionList, edges, recentCommits, reviewStart]
  );
  const timelineBursts = useMemo(() => {
    const shownKeys = new Set(bursts.map((b) => `${b.startedAt}|${b.headline}`));
    const history = anchorIso
      ? buildWorkBursts({
          events,
          files,
          decisions: decisionList,
          edges,
          commits: recentCommits,
          dayLimit: 8,
          resolveRevisionText: (fileId, revisionId) => {
            const entry = getRevisionContent(revisionId);
            return entry?.state === 'ready' ? entry.text ?? null : null;
          },
        })
      : bursts;
    return history.filter((b) => !shownKeys.has(`${b.startedAt}|${b.headline}`));
  }, [anchorIso, bursts, events, files, decisionList, edges, recentCommits]);
  const projectTimeline = useMemo(
    () =>
      buildBriefProjectTimeline({
        decisions: decisionList,
        bursts: timelineBursts,
        limit: 6,
      }),
    [decisionList, timelineBursts]
  );
  const anchorLabel = useMemo(() => {
    if (!anchorIso) return null;
    const d = new Date(anchorIso);
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }, [anchorIso]);
  const handbackChanged = useMemo(
    () => handbackChangedFiles(handbackRecord, files),
    [handbackRecord, files]
  );
  const iterationWindowLabel = anchorLabel ? '自上次批阅' : '昨日至今';
  const resolvedMemoryHint = useMemo(
    () =>
      memoryEmptyHint({
        carrierCount: ruleWall.carriers.length,
        activeRuleCount: ruleWall.activeCount,
      }),
    [ruleWall.carriers.length, ruleWall.activeCount]
  );
  const bubblePreviewRevIds = useMemo(
    () =>
      collectBubblePreviewRevisionIds({
        files,
        events,
        handbackFiles: handbackChanged,
        bursts,
        decisions: decisionList,
        pendingDecisions: pendingForBubbles,
      }),
    [files, events, handbackChanged, bursts, decisionList, pendingForBubbles]
  );
  useEffect(() => {
    if (dataSource !== 'real' || bubblePreviewRevIds.length === 0) return;
    const missing = bubblePreviewRevIds.filter((id) => !getRevisionContent(id));
    if (missing.length === 0) return;
    let cancelled = false;
    void fetchRevisionContentsBatch(missing, {}, 4).then(({ contents }) => {
      if (cancelled) return;
      if (Object.keys(contents).length > 0) setCarrierLoadTick((t) => t + 1);
    });
    return () => {
      cancelled = true;
    };
  }, [dataSource, bubblePreviewRevIds]);

  const focusBubbles = useMemo(() => {
    void carrierLoadTick;
    return buildFocusBubbleQueue({
      files,
      events,
      resolveRevisionText: (revisionId) => {
        const entry = getRevisionContent(revisionId);
        return entry?.state === 'ready' ? entry.text ?? null : null;
      },
      handbackFiles: handbackChanged,
      dispatches,
      pendingDecisions: pendingForBubbles,
      decisions: decisionList,
      bursts,
      principleCount,
      ruleWall,
      memoryEntries: memoryEntries.slice(0, 2),
      memoryHint: resolvedMemoryHint,
      timelineEntries: projectTimeline,
      windowLabel: iterationWindowLabel,
    });
  }, [
    carrierLoadTick,
    files,
    events,
    handbackChanged,
    dispatches,
    pendingForBubbles,
    decisionList,
    bursts,
    principleCount,
    ruleWall,
    memoryEntries,
    resolvedMemoryHint,
    projectTimeline,
    iterationWindowLabel,
  ]);
  const [surfaceMode, setSurfaceMode] = useState<'bubble' | 'overview'>('bubble');
  const [bubbleIndex, setBubbleIndex] = useState(0);
  const [clearedAll, setClearedAll] = useState(false);
  useEffect(() => {
    if (focusBubbles.length === 0) {
      setBubbleIndex(0);
      setClearedAll(false);
      return;
    }
    setBubbleIndex((prev) => (prev >= focusBubbles.length ? focusBubbles.length - 1 : prev));
  }, [focusBubbles.length]);
  const safeBubbleIndex =
    focusBubbles.length > 0 ? Math.min(Math.max(0, bubbleIndex), focusBubbles.length - 1) : 0;

  const reviewItems = useMemo<MorningReviewItem[]>(
    () => [
      ...pendingDecisions.map((item) => ({
        id: item.decisionId,
        kind: 'decision' as const,
        refId: item.decisionId,
        previewFileId: null,
      })),
      ...bursts.map((burst) => ({
        id: burst.id,
        kind: 'burst' as const,
        refId: burst.id,
        previewFileId: burst.files[0]?.fileId ?? null,
      })),
    ],
    [pendingDecisions, bursts]
  );
  const [focusIndex, setFocusIndex] = useState(-1);
  const homeScrollRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const restored = takeReviewFocus();
    if (!restored) return;
    setFocusIndex(
      restored.focusId ? reviewItems.findIndex((item) => item.id === restored.focusId) : -1
    );
    const el = homeScrollRef.current;
    if (el && restored.scrollTop > 0) el.scrollTop = restored.scrollTop;
  }, [reviewItems]);
  const leaveHome = () => {
    if (homeScrollRef.current) {
      rememberReviewFocus(focusId, homeScrollRef.current.scrollTop);
    }
  };
  const focusId = focusIndex >= 0 ? reviewItems[focusIndex]?.id ?? null : null;
  const focusItem = (id: string) => {
    const idx = reviewItems.findIndex((item) => item.id === id);
    if (idx >= 0) setFocusIndex(idx);
  };
  const isBubbleNavActive = surfaceMode === 'bubble' && !clearedAll && focusBubbles.length > 0;
  useMorningReviewKeys({
    enabled:
      dataSource === 'real' &&
      (isBubbleNavActive ? focusBubbles.length > 0 : reviewItems.length > 0),
    itemCount: isBubbleNavActive ? focusBubbles.length : reviewItems.length,
    focusIndex: isBubbleNavActive ? safeBubbleIndex : focusIndex,
    onFocusIndex: (next) => {
      if (isBubbleNavActive) {
        setClearedAll(false);
        setBubbleIndex(
          stepReviewIndex(safeBubbleIndex, focusBubbles.length, next > safeBubbleIndex ? 1 : -1)
        );
        return;
      }
      setFocusIndex(stepReviewIndex(focusIndex, reviewItems.length, next > focusIndex ? 1 : -1));
    },
    onPreview: (index) => {
      if (isBubbleNavActive) {
        const fid = focusBubblePreviewFileId(focusBubbles[index]);
        if (fid) onPreviewFile?.(fid);
        return;
      }
      const item = reviewItems[index];
      if (item?.previewFileId) onPreviewFile?.(item.previewFileId);
    },
    onOpen: (index) => {
      if (isBubbleNavActive) {
        const bubble = focusBubbles[index];
        if (!bubble) return;
        if (bubble.kind === 'handback' && bubble.files[0]) {
          leaveHome();
          onOpenDoc(bubble.files[0].file_id);
          return;
        }
        if (bubble.kind === 'decision') {
          leaveHome();
          onOpenDecision?.(bubble.item.decisionId);
          return;
        }
        if (bubble.kind === 'iteration') {
          const first = bubble.burst.files[0]?.fileId;
          if (first) {
            leaveHome();
            onOpenDoc(first);
          }
          return;
        }
        if (bubble.kind === 'memory') {
          const entry = bubble.entries[0];
          if (entry?.decisionId) {
            leaveHome();
            onOpenDecision?.(entry.decisionId);
            return;
          }
          const fid = entry?.fileId ?? bubble.ruleWall.carriers[0]?.fileId;
          if (fid) {
            leaveHome();
            onOpenDoc(fid);
          }
          return;
        }
        if (bubble.kind === 'timeline') {
          const entry = bubble.entries[0];
          if (entry?.decisionId) {
            leaveHome();
            onOpenDecision?.(entry.decisionId);
            return;
          }
          if (entry?.fileId) {
            leaveHome();
            onOpenDoc(entry.fileId);
            return;
          }
          (onOpenDailyReview ?? onOpenPanorama)();
        }
        return;
      }
      const item = reviewItems[index];
      if (!item) return;
      if (item.kind === 'decision') {
        leaveHome();
        onOpenDecision?.(item.refId);
        return;
      }
      const burst = bursts.find((b) => b.id === item.refId);
      const first = burst?.files[0]?.fileId;
      if (first) {
        leaveHome();
        onOpenDoc(first);
      }
    },
    onOption: (index, optionIndex) => {
      if (isBubbleNavActive) {
        const bubble = focusBubbles[index];
        if (bubble?.kind === 'decision') {
          const option = bubble.decision?.options[optionIndex] ?? bubble.item.options[optionIndex];
          if (option) {
            setPendingOption((prev) => ({
              decisionId: bubble.item.decisionId,
              option: cleanDisplayText(option),
              seq: (prev?.seq ?? 0) + 1,
            }));
          }
        }
        return;
      }
      const item = reviewItems[index];
      if (item?.kind === 'decision') {
        const decision = decisionList.find((d) => d.decision_id === item.refId);
        const option = decision?.options[optionIndex];
        if (option) {
          setPendingOption((prev) => ({
            decisionId: item.refId,
            option: cleanDisplayText(option),
            seq: (prev?.seq ?? 0) + 1,
          }));
        }
      }
    },
    hasOptionsAt: (index) => {
      if (isBubbleNavActive) {
        const bubble = focusBubbles[index];
        return bubble?.kind === 'decision'
          ? Boolean(bubble.decision?.options.length || bubble.item.options.length)
          : false;
      }
      const item = reviewItems[index];
      return item?.kind === 'decision'
        ? Boolean(decisionList.find((d) => d.decision_id === item.refId)?.options.length)
        : false;
    },
    optionCountAt: (index) => {
      if (isBubbleNavActive) {
        const bubble = focusBubbles[index];
        return bubble?.kind === 'decision'
          ? bubble.decision?.options.length ?? bubble.item.options.length
          : 0;
      }
      const item = reviewItems[index];
      return item?.kind === 'decision'
        ? decisionList.find((d) => d.decision_id === item.refId)?.options.length ?? 0
        : 0;
    },
  });
  const [pendingOption, setPendingOption] = useState<{ decisionId: string; option: string; seq: number } | null>(null);
  const coreDocCount = useMemo(
    () => files.filter((f) => f.format === 'md').length,
    [files]
  );
  const coreSourceCount = useMemo(
    () => files.filter((f) => !isNoiseFilePath(f.relative_path) && f.format !== 'md').length,
    [files]
  );
  const coldPulse = useMemo(
    () => buildColdStartPulse({ files, events, anchorIso, burstCount: bursts.length }),
    [files, events, anchorIso, bursts.length]
  );
  const latestActivePulse = coldPulse.line || null;
  const pendingDecisionCount = useMemo(() => unresolvedDecisionCount(decisionList), [decisionList]);
  const briefLine = useMemo(
    () =>
      buildMorningBriefLine({
        dateLabel: briefDateLabel(),
        iterationCount: bursts.length,
        memoryCount: memoryEntries.length,
        pendingCount: pendingDecisionCount,
        anchorLabel,
        fallbackPulse: bursts.length === 0 ? latestActivePulse : null,
      }),
    [bursts.length, memoryEntries.length, pendingDecisionCount, anchorLabel, latestActivePulse]
  );
  const stageFlow = useMemo(() => {
    if (!hasInitiatives) return buildStageFlowModel([]);
    const packages = groupFilesIntoPackages(files);
    return buildStageFlowModel(events.length ? enrichPackagesWithEvents(packages, events) : packages);
  }, [events, files, hasInitiatives]);
  const stagedNodes = stageFlow.nodes.filter((node) => node.stage !== '待分类' && node.docCount > 0);
  const handbackBar =
    surfaceMode === 'overview' && handbackChanged.length > 0 ? (
      <div
        role="status"
        data-handback-check-bar=""
        className="glx-hero-reveal flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-[color:color-mix(in_srgb,var(--sem-iteration)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_9%,transparent)] px-4 py-2.5"
        style={{ '--glx-stagger': 1 } as React.CSSProperties}
      >
        <span
          aria-hidden="true"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-[var(--r-ctl)]"
          style={{
            backgroundColor: 'color-mix(in srgb, var(--sem-iteration) 16%, transparent)',
            color: 'var(--sem-iteration-ink)',
          }}
        >
          <Reply className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
          智能体已回棒：交棒的 {handbackChanged.length} 份目标文件有了新版本，值得核对
        </span>
        <button
          type="button"
          data-handback-check-open=""
          onClick={() => {
            leaveHome();
            onOpenDoc(handbackChanged[0].file_id);
            if (handbackChanged.length === 1) onDismissHandback?.();
          }}
          className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full border border-[color:color-mix(in_srgb,var(--sem-iteration)_50%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_14%,transparent)] px-3 py-1 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-semibold text-[color:var(--sem-iteration-ink)] hover:opacity-90 motion-safe:transition-opacity"
        >
          {handbackChanged.length > 1 ? '去核对第一份' : '去核对'}
          <ArrowRight className="size-3" aria-hidden="true" />
        </button>
        <button
          type="button"
          data-handback-check-dismiss=""
          aria-label="收起回棒核对条"
          title="收起回棒核对条"
          onClick={() => onDismissHandback?.()}
          className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-[color:var(--ink-soft)] hover:bg-accent hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </div>
    ) : null;

  if (dataSource === 'error' && files.length === 0) {
    return (
      <div className="depth-0-surface relative flex-1 min-h-0 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-2xl items-center justify-center px-4 py-10 sm:px-6">
          <div
            role="alert"
            data-home-error-state=""
            className="depth-2-card w-full p-6 space-y-4"
          >
            <div className="flex items-start gap-3">
              <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-[var(--r-ctl)] bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_12%,transparent)] text-[color:var(--stage-ink-exec-text)]">
                <AlertTriangle className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0 flex-1 space-y-1">
                <h1 className="text-[length:var(--text-item-title)] font-semibold text-[color:var(--ink-strong)]">
                  工作区数据暂无法加载
                </h1>
                <p className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)] break-words">
                  {dataError || '无法连接观澜读服务，请检查服务运行状态后重试。'}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onRetryConnection && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={retryingConnection}
                  aria-busy={retryingConnection}
                  onClick={onRetryConnection}
                >
                  <RotateCw className={`size-3.5 ${retryingConnection ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>{retryingConnection ? '重试中…' : '重试加载'}</span>
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={onOpenPanorama}>
                <Orbit className="size-3.5" aria-hidden="true" />
                <span>查看全景</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const stagePulse =
    hasInitiatives && stagedNodes.length > 0 ? (
      <section
        aria-label="文档阶段分布"
        data-home-stage-flow=""
        title="按目录名归类各阶段文档份数；未绑定五阶段专项的仓库不显示这条分布"
        className="glx-hero-reveal"
        style={{ '--glx-stagger': 3 } as React.CSSProperties}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl bg-[color:var(--depth-1-bg)] px-4 py-3 shadow-[var(--depth-2-shadow)]">
          {stageFlow.nodes.map((node) => (
            <div key={node.stage} className="flex min-w-[92px] flex-1 flex-col gap-1">
              <div className="flex items-center justify-between gap-1.5">
                <span className="flex items-center gap-1.5 text-[11.5px] leading-none font-medium text-[color:var(--ink-strong)]">
                  <span
                    aria-hidden="true"
                    className="size-1.5 rounded-full"
                    style={{ backgroundColor: node.accent }}
                  />
                  {node.stage}
                </span>
                <span className="flex items-center gap-1 font-mono text-[10.5px] tabular-nums text-[color:var(--ink-soft)]">
                  {node.docCount}
                  {node.stage === '决策' && pendingDecisionCount > 0 && (
                    <>
                      <span aria-hidden="true" className="font-sans text-[10px] opacity-50">
                        ·
                      </span>
                      <span
                        data-home-stage-pending={pendingDecisionCount}
                        className="font-sans text-[10px] text-[color:var(--stage-ink-decision-text)]"
                        title={`未决决策 ${pendingDecisionCount} 项（来自拍板账本，与文档份数分开计）`}
                      >
                        未决 {pendingDecisionCount}
                      </span>
                    </>
                  )}
                </span>
              </div>
              <span className="h-1 overflow-hidden rounded-full bg-[color:var(--glass-hairline)]">
                <span
                  className="block h-full rounded-full"
                  style={{
                    width: `${node.barWidthPct}%`,
                    backgroundColor: node.docCount > 0 ? node.accent : 'transparent',
                  }}
                />
              </span>
            </div>
          ))}
        </div>
      </section>
    ) : null;

  const handleDispatchDecision = onDispatchToAgent
    ? (decisionId: string) => {
        const target = decisionList.find((d) => d.decision_id === decisionId);
        onDispatchToAgent(
          target ? buildDecisionDispatchPointers(target, files, indexGeneration) : [],
          target
            ? {
                title: `分析待决卡点：${target.question}`,
                decisionId: target.decision_id,
                goalSummary: target.question,
              }
            : undefined
        );
      }
    : undefined;
  const handleDispatchAfterResolve = onDispatchToAgent
    ? (p: { decisionId: string; fileId: string; decisionText: string }) => {
        const target = decisionList.find((d) => d.decision_id === p.decisionId);
        onDispatchToAgent(
          target ? buildDecisionDispatchPointers(target, files, indexGeneration) : [],
          {
            title: `落实已拍板决策：${p.decisionText}`,
            decisionId: p.decisionId,
            goalSummary: p.decisionText,
          }
        );
      }
    : undefined;
  const handleDispatchBurst = onDispatchToAgent
    ? (burst: (typeof bursts)[number]) => {
        onDispatchToAgent(buildBurstDispatchPointers(burst, files, indexGeneration));
      }
    : undefined;
  const handleOpenDecision = (decisionId: string) => {
    leaveHome();
    (onOpenDecision ?? noopDecision)(decisionId);
  };
  const handleOpenDoc = (fileId: string) => {
    leaveHome();
    onOpenDoc(fileId);
  };

  return (
    <div
      ref={homeScrollRef}
      data-home-scroll=""
      data-home-mode={surfaceMode}
      className="depth-0-surface relative flex-1 min-h-0 overflow-y-auto"
    >
      <div
        aria-hidden="true"
        data-home-warm-glow=""
        className="pointer-events-none absolute inset-x-0 top-0 h-[220px] bg-[radial-gradient(ellipse_60%_100%_at_50%_0%,rgba(250,246,238,0.9),transparent)] dark:bg-[radial-gradient(ellipse_60%_100%_at_50%_0%,rgba(38,36,30,0.6),transparent)]"
      />
      <div className="relative flex min-h-full w-full">
        <HomeProjectSidebar
          summary={projectIteration}
          onOpenCalendar={
            onOpenDailyCalendar ??
            (() => (onOpenDailyReview ?? onOpenPanorama)())
          }
          onOpenPanorama={onOpenPanorama}
        />
        <div
          className={`relative mx-auto min-w-0 flex-1 px-4 sm:px-6 ${
            surfaceMode === 'bubble'
              ? 'flex min-h-full max-w-[780px] flex-col justify-center py-6 sm:py-10 lg:pr-[72px]'
              : 'max-w-[1080px] space-y-6 pb-14 pt-6 sm:pt-7'
          }`}
        >
        <div className={surfaceMode === 'bubble' ? 'w-full space-y-5 sm:-mt-6' : 'space-y-6'}>
        <div
          data-home-project-compact=""
          className="flex lg:hidden items-center justify-between gap-2 rounded-xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/80 px-3 py-2 text-[11px] text-[color:var(--ink-soft)]"
        >
          <span className="truncate font-semibold text-[color:var(--ink-strong)]">
            {projectIteration.projectName}
          </span>
          <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
            记录跨度 {projectIteration.durationLabel}
            {projectIteration.startedDay ? ` · 始于 ${projectIteration.startedDay}` : ''}
          </span>
        </div>
        <header className="glx-hero-reveal" style={{ '--glx-stagger': 0 } as React.CSSProperties}>
          {surfaceMode === 'bubble' ? (
            <div className="flex flex-col items-center space-y-2 text-center">
              <div className="flex flex-wrap items-baseline justify-center gap-x-3 gap-y-1">
                <h1 className="font-serif-claude text-[26px] leading-tight sm:text-[28px] font-bold tracking-[-0.025em] text-[color:var(--ink-strong)]">
                  {greeting}。
                </h1>
                <p
                  data-home-brief=""
                  className="inline-flex min-w-0 flex-wrap items-center justify-center gap-x-1.5 text-[13.5px] leading-6 font-normal text-[color:var(--ink-soft)]"
                >
                  <Hourglass
                    className="size-3.5 shrink-0 text-[color:var(--ink-faint)]"
                    aria-hidden="true"
                  />
                  <span data-home-brief-line="">{briefLine}</span>
                </p>
              </div>
              {(anchorElapsed || (maxStallDays !== null && maxStallDays >= 1) || blockingDecisionsCount > 0) && (
                <div
                  data-home-urgency-strip=""
                  className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] leading-none"
                >
                  {anchorElapsed && (
                    <span
                      data-home-anchor-elapsed=""
                      className="inline-flex items-center gap-1 rounded-full bg-muted/55 px-2.5 py-1 font-medium text-[color:var(--ink-soft)] tabular-nums"
                      title={anchorLabel ? `上次批阅于 ${anchorLabel}` : undefined}
                    >
                      <Clock className="size-3 shrink-0 text-[color:var(--ink-faint)]" aria-hidden="true" />
                      <span>距上次批阅 {anchorElapsed}</span>
                    </span>
                  )}
                  {maxStallDays !== null && maxStallDays >= 1 && (
                    <span
                      data-home-max-stall={maxStallDays}
                      className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold tabular-nums ${
                        maxStallDays >= 7
                          ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_14%,transparent)] text-[color:var(--stage-ink-exec-text)]'
                          : 'bg-[color:color-mix(in_srgb,var(--sem-decision)_14%,transparent)] text-[color:var(--sem-decision-ink)]'
                      }`}
                    >
                      <span>最久待决 {maxStallDays} 天</span>
                    </span>
                  )}
                  {blockingDecisionsCount > 0 && (
                    <span
                      data-home-blocking-count={blockingDecisionsCount}
                      className="inline-flex items-center gap-1 rounded-full bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_10%,transparent)] px-2.5 py-1 font-medium text-[color:var(--stage-ink-exec-text)] tabular-nums"
                    >
                      <span>阻塞推进 {blockingDecisionsCount} 项</span>
                    </span>
                  )}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h1 className="font-serif-claude text-[length:var(--text-display)] leading-[var(--lh-display)] font-bold tracking-[-0.025em] text-[color:var(--ink-strong)]">
                  {greeting}。
                </h1>
                {files.length > 0 && (
                  <p
                    data-home-asset-scope=""
                    className="flex flex-wrap items-center gap-x-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-faint)]"
                  >
                    <span className="tabular-nums">核心文档 {coreDocCount} 份</span>
                    <span aria-hidden="true" className="opacity-40">·</span>
                    <span className="tabular-nums">工程源码 {coreSourceCount} 份</span>
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <p
                  data-home-brief=""
                  className="inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-full border border-border/80 bg-card/90 px-3.5 py-1.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-soft)] shadow-xs"
                >
                  <Hourglass
                    className="size-3.5 shrink-0 text-[color:var(--accent-iris-deep)]"
                    aria-hidden="true"
                  />
                  <span data-home-brief-line="">{briefLine}</span>
                </p>
                {pendingDecisionCount > 0 && pendingDecisions[0] && onOpenDecision && (
                  <button
                    type="button"
                    data-home-start-review=""
                    onClick={() => {
                      leaveHome();
                      onOpenDecision(pendingDecisions[0].decisionId);
                    }}
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-[color:var(--sem-decision-ink)] px-3.5 py-1.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--paper-on-ink)] shadow-xs hover:opacity-90 motion-safe:transition-opacity"
                  >
                    <Scale className="size-3.5 shrink-0" aria-hidden="true" />
                    <span className="tabular-nums">开始逐项拍板 ({pendingDecisionCount})</span>
                    <ArrowRight className="size-3.5 shrink-0" aria-hidden="true" />
                  </button>
                )}
                {(anchorElapsed || (maxStallDays !== null && maxStallDays >= 1) || blockingDecisionsCount > 0) && (
                  <div
                    data-home-urgency-strip=""
                    className="flex flex-wrap items-center gap-1.5 text-[11px] leading-none"
                  >
                    {anchorElapsed && (
                      <span
                        data-home-anchor-elapsed=""
                        className="inline-flex items-center gap-1 rounded-full border border-border/70 bg-card/75 px-2.5 py-1 font-medium text-[color:var(--ink-soft)] tabular-nums"
                        title={anchorLabel ? `上次批阅于 ${anchorLabel}` : undefined}
                      >
                        <Clock className="size-3 shrink-0 text-[color:var(--ink-faint)]" aria-hidden="true" />
                        <span>距上次批阅 {anchorElapsed}</span>
                      </span>
                    )}
                    {maxStallDays !== null && maxStallDays >= 1 && (
                      <span
                        data-home-max-stall={maxStallDays}
                        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 font-semibold tabular-nums ${
                          maxStallDays >= 7
                            ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_14%,transparent)] text-[color:var(--stage-ink-exec-text)]'
                            : 'bg-[color:color-mix(in_srgb,var(--sem-decision)_14%,transparent)] text-[color:var(--sem-decision-ink)]'
                        }`}
                      >
                        <span>最久待决 {maxStallDays} 天</span>
                      </span>
                    )}
                    {blockingDecisionsCount > 0 && (
                      <span
                        data-home-blocking-count={blockingDecisionsCount}
                        className="inline-flex items-center gap-1 rounded-full bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_10%,transparent)] px-2.5 py-1 font-medium text-[color:var(--stage-ink-exec-text)] tabular-nums"
                      >
                        <span>阻塞推进 {blockingDecisionsCount} 项</span>
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}
        </header>

        {handbackBar}

        <div className="glx-hero-reveal" style={{ '--glx-stagger': 2 } as React.CSSProperties}>
          {surfaceMode === 'bubble' ? (
            <HomeFocusStage
              bubbles={focusBubbles}
              activeIndex={safeBubbleIndex}
              clearedAll={clearedAll}
              decisions={decisionList}
              totalPendingCount={pendingDecisionCount}
              showMemorySeedHint={
                principleCount === 0 && memoryEntries.length === 0 && ruleWall.activeCount === 0
              }
              pendingOption={pendingOption}
              onSelectIndex={(idx) => {
                setClearedAll(false);
                setBubbleIndex(idx);
              }}
              onAdvance={() => {
                if (safeBubbleIndex + 1 < focusBubbles.length) {
                  setBubbleIndex(safeBubbleIndex + 1);
                } else {
                  setClearedAll(true);
                }
              }}
              onPrev={() => {
                setClearedAll(false);
                setBubbleIndex(Math.max(0, safeBubbleIndex - 1));
              }}
              onResetQueue={() => {
                setClearedAll(false);
                setBubbleIndex(0);
              }}
              onOpenDoc={handleOpenDoc}
              onOpenDecision={handleOpenDecision}
              onOpenDailyReview={onOpenDailyReview ?? onOpenPanorama}
              onDismissHandback={onDismissHandback}
              onDispatchDecision={handleDispatchDecision}
              onDispatchAfterResolve={handleDispatchAfterResolve}
              onDispatchBurst={handleDispatchBurst}
              onQuickResolved={onQuickResolved}
              onInspectDispatch={onInspectDispatch}
              onToggleOverview={() => setSurfaceMode('overview')}
            />
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  data-home-back-to-bubble=""
                  onClick={() => setSurfaceMode('bubble')}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border/80 bg-card/90 px-3 py-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)] shadow-xs hover:bg-accent motion-safe:transition-colors"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  <span>回到单焦气泡</span>
                </button>
                <span className="text-[11px] text-[color:var(--ink-faint)]">全部概览模式</span>
              </div>
              <HomeBriefCards
                pending={pendingDecisions}
                totalPendingCount={pendingDecisionCount}
                resolved={resolvedTimeline}
                bursts={bursts}
                timelineEntries={projectTimeline}
                iterationWindowLabel={iterationWindowLabel}
                principleCount={principleCount}
                memoryEntries={memoryEntries.slice(0, 2)}
                ruleWall={ruleWall}
                focusId={focusId}
                onFocusItem={focusItem}
                pendingOption={pendingOption}
                memoryHint={resolvedMemoryHint}
                decisions={decisionList}
                onOpenDecision={handleOpenDecision}
                onQuickResolved={onQuickResolved}
                onOpenDoc={handleOpenDoc}
                onOpenDailyReview={onOpenDailyReview ?? onOpenPanorama}
                onDispatchDecision={handleDispatchDecision}
                onDispatchBurst={handleDispatchBurst}
              />
            </div>
          )}
        </div>

        {stagePulse}
        </div>
        </div>
      </div>
    </div>
  );
};

export default HomeView;

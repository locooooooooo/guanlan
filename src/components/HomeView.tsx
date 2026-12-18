import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Orbit,
  Reply,
  RotateCw,
  X,
} from 'lucide-react';
import type {
  DecisionAssertion,
  EvidencePointer,
  FileRecord,
  RelationEdge,
  TimelineEvent,
} from '../types/guanlan';
import type { DispatchSummaryDto, EventDaysResult, OrcaStatusResponse } from '../services/apiTypes';
import { fetchRecentCommits, fetchRevisionContentsBatch } from '../services/workspaceClient';
import { isNoiseFilePath } from '../utils/assetRoles';
import { buildDailyReviewStream } from '../utils/dailyReview';
import {
  buildDeskDayPageModel,
  buildWallMonthModel,
  localTodayKey,
  type CalendarViewMode,
  type WallCalendarFilter,
} from '../utils/deskCalendar';
import { handbackChangedFiles, type HandbackRecord } from '../utils/handbackCheck';
import {
  buildBurstDispatchPointers,
  buildDecisionDispatchPointers,
} from '../utils/homeBrief';
import { buildMemoryRuleWall, memoryCarriersOf } from '../utils/memoryRules';
import { getRevisionContent } from '../utils/revisionContentStore';
import { buildWorkBursts, type RecentCommit } from '../utils/sessionBursts';
import { DeskCalendarView } from './DeskCalendarView';
import { WallCalendarView } from './WallCalendarView';
import { Button } from './ui/primitives';

const MEMORY_CARRIER_PREFETCH_LIMIT = 6;
const BURST_PREVIEW_PREFETCH_LIMIT = 12;

export interface HomeViewProps {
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
  onOpenContextDrawer?: () => void;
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
  orcaStatus?: OrcaStatusResponse | null;
  selectedOrcaAgent?: string;
  onSelectOrcaAgent?: (agentId: string) => void;
  evidenceCount?: number;
  onQuickDispatchToOrca?: (
    intentText: string,
    agentOverride?: string | null
  ) => Promise<{ ok: boolean; fallbackCopied?: boolean; dispatchId?: string }>;
  onCopyHandoff?: () => Promise<boolean> | boolean;
  onOpenInOrca?: (dispatchId: string, mode?: 'activate' | 'diff') => Promise<boolean> | void;
  initialCalendarMode?: CalendarViewMode;
  initialSelectedDate?: string;
  calendarFocusRequest?: { date: string; seq: number } | null;
}

const noopDecision = (): void => {};

function parseYearMonth(dateKey: string): { year: number; month: number } {
  const m = /^(\d{4})-(\d{2})/.exec(dateKey);
  if (m) {
    return { year: Number(m[1]), month: Number(m[2]) };
  }
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth() + 1 };
}

function shiftYearMonth(
  cur: { year: number; month: number },
  delta: number
): { year: number; month: number } {
  const total = cur.year * 12 + (cur.month - 1) + delta;
  return {
    year: Math.floor(total / 12),
    month: (total % 12 + 12) % 12 + 1,
  };
}

function fallbackProjectName(rootPath: string | null | undefined): string {
  if (!rootPath) return '当前项目';
  const normalized = rootPath.replace(/[\\/]+$/, '');
  const parts = normalized.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '当前项目';
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: string; isContentEditable?: boolean };
  if (el.isContentEditable) return true;
  const tag = (el.tagName || '').toUpperCase();
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

const HomeView: React.FC<HomeViewProps> = ({
  files,
  events,
  decisions,
  edges,
  workspaceKey,
  projectName = null,
  rootPath = null,
  eventDays = null,
  indexGeneration = 0,
  onOpenDoc,
  onOpenPanorama,
  onOpenDecision,
  onDispatchToAgent,
  onOpenContextDrawer,
  onQuickResolved,
  handbackRecord = null,
  onDismissHandback,
  dataSource = 'real',
  dataError = null,
  retryingConnection = false,
  onRetryConnection,
  dispatches = [],
  onInspectDispatch,
  orcaStatus = null,
  selectedOrcaAgent = '',
  onSelectOrcaAgent,
  evidenceCount = 0,
  onQuickDispatchToOrca,
  onCopyHandoff,
  onOpenInOrca,
  initialCalendarMode = 'day',
  initialSelectedDate,
  calendarFocusRequest = null,
}) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const todayKey = localTodayKey();
  const [viewMode, setViewMode] = useState<CalendarViewMode>(initialCalendarMode);
  const [quickDispatchFocusSeq, setQuickDispatchFocusSeq] = useState(0);
  const [selectedDate, setSelectedDate] = useState<string>(
    initialSelectedDate ?? calendarFocusRequest?.date ?? todayKey
  );
  const [wallYearMonth, setWallYearMonth] = useState<{ year: number; month: number }>(() =>
    parseYearMonth(initialSelectedDate ?? calendarFocusRequest?.date ?? todayKey)
  );
  const [wallFilter, setWallFilter] = useState<WallCalendarFilter>('all');
  const [recentlyResolvedTexts, setRecentlyResolvedTexts] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!calendarFocusRequest?.date) return;
    setSelectedDate(calendarFocusRequest.date);
    setWallYearMonth(parseYearMonth(calendarFocusRequest.date));
    setViewMode('day');
  }, [calendarFocusRequest?.date, calendarFocusRequest?.seq]);

  const decisionList = useMemo(() => decisions ?? [], [decisions]);
  const [recentCommits, setRecentCommits] = useState<RecentCommit[]>([]);
  const hasFiles = files.length > 0;
  useEffect(() => {
    if (dataSource !== 'real' || !hasFiles) return;
    let cancelled = false;
    const since = new Date(Date.now() - 45 * 86_400_000).toISOString();
    void fetchRecentCommits(since, 80).then((res) => {
      if (cancelled) return;
      if (res.ok && Array.isArray(res.commits)) setRecentCommits(res.commits);
      else setRecentCommits([]);
    });
    return () => {
      cancelled = true;
    };
  }, [dataSource, hasFiles, workspaceKey, indexGeneration]);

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

  useEffect(() => {
    if (dataSource !== 'real' || events.length === 0) return;
    const revIds: string[] = [];
    const seen = new Set<string>();
    for (let i = events.length - 1; i >= 0 && revIds.length < BURST_PREVIEW_PREFETCH_LIMIT; i -= 1) {
      const ev = events[i];
      if (!ev.revision_id || seen.has(ev.revision_id)) continue;
      seen.add(ev.revision_id);
      if (!getRevisionContent(ev.revision_id)) revIds.push(ev.revision_id);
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
  }, [dataSource, events]);

  const ruleWall = useMemo(() => {
    void carrierLoadTick;
    const contents = new Map<string, string | null>();
    for (const carrier of carriers) {
      const file = files.find((f) => f.file_id === carrier.fileId);
      const rev =
        file?.revisions.find((r) => r.revision_id === file.current_revision_id) ??
        file?.revisions[file.revisions.length - 1];
      const entry = rev ? getRevisionContent(rev.revision_id) : undefined;
      contents.set(carrier.fileId, entry?.state === 'ready' ? entry.text ?? null : null);
    }
    return buildMemoryRuleWall({ carriers, contents, now: new Date() });
  }, [carriers, files, carrierLoadTick]);

  const bursts = useMemo(() => {
    void carrierLoadTick;
    return buildWorkBursts({
      events,
      files,
      decisions: decisionList,
      edges,
      commits: recentCommits,
      dayLimit: 90,
      resolveRevisionText: (_fileId, revisionId) => {
        const entry = getRevisionContent(revisionId);
        return entry?.state === 'ready' ? entry.text ?? null : null;
      },
    });
  }, [events, files, decisionList, edges, recentCommits, carrierLoadTick]);

  const reviewDays = useMemo(
    () =>
      buildDailyReviewStream({
        events,
        decisions: decisionList,
        files,
        unit: 'day',
        order: 'occurred',
        dayLimit: 365,
      }),
    [events, decisionList, files]
  );

  const nowMs = useMemo(() => Date.now(), [files.length, decisionList.length, events.length]);

  const recentlyResolvedIds = useMemo(
    () => new Set(Object.keys(recentlyResolvedTexts)),
    [recentlyResolvedTexts]
  );

  const dayModel = useMemo(
    () =>
      buildDeskDayPageModel({
        selectedDate,
        todayKey,
        files,
        bursts,
        decisions: decisionList,
        ruleWall,
        reviewDays,
        eventDays,
        dispatches,
        recentlyResolvedIds,
        nowMs,
      }),
    [
      selectedDate,
      todayKey,
      files,
      bursts,
      decisionList,
      ruleWall,
      reviewDays,
      eventDays,
      dispatches,
      recentlyResolvedIds,
      nowMs,
    ]
  );

  const selectedYearMonth = useMemo(() => parseYearMonth(selectedDate), [selectedDate]);
  const activeYearMonth = viewMode === 'month' ? wallYearMonth : selectedYearMonth;

  const wallModel = useMemo(
    () =>
      buildWallMonthModel({
        year: activeYearMonth.year,
        month: activeYearMonth.month,
        selectedDate,
        todayKey,
        bursts,
        decisions: decisionList,
        ruleWall,
        reviewDays,
        eventDays,
      }),
    [
      activeYearMonth.year,
      activeYearMonth.month,
      selectedDate,
      todayKey,
      bursts,
      decisionList,
      ruleWall,
      reviewDays,
      eventDays,
    ]
  );

  const handbackChanged = useMemo(
    () => handbackChangedFiles(handbackRecord, files),
    [handbackRecord, files]
  );

  const resolvedProjectName = projectName?.trim() || fallbackProjectName(rootPath);
  const totalDocsCount = useMemo(
    () => files.filter((f) => !isNoiseFilePath(f.relative_path)).length,
    [files]
  );

  const selectDateAndShowDay = (nextDate: string) => {
    setSelectedDate(nextDate);
    setWallYearMonth(parseYearMonth(nextDate));
    setViewMode('day');
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const jumpToToday = () => {
    const t = localTodayKey();
    selectDateAndShowDay(t);
  };

  const toggleMonthZoom = () => {
    if (viewMode === 'day') {
      setWallYearMonth(parseYearMonth(selectedDate));
      setViewMode('month');
    } else {
      setViewMode('day');
    }
    scrollRef.current?.scrollTo({ top: 0 });
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableTarget(e.target)) return;
      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMonthZoom();
        return;
      }
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        jumpToToday();
        return;
      }
      if (e.key === 'd' || e.key === 'D') {
        e.preventDefault();
        const t = localTodayKey();
        setSelectedDate(t);
        setWallYearMonth(parseYearMonth(t));
        setViewMode('day');
        setQuickDispatchFocusSeq((seq) => seq + 1);
        return;
      }
      if (viewMode === 'day' && e.key === '[' && dayModel.prevActiveDay) {
        e.preventDefault();
        selectDateAndShowDay(dayModel.prevActiveDay.date);
        return;
      }
      if (viewMode === 'day' && e.key === ']' && dayModel.nextActiveDay) {
        e.preventDefault();
        selectDateAndShowDay(dayModel.nextActiveDay.date);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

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
                  <RotateCw
                    className={`size-3.5 ${retryingConnection ? 'animate-spin' : ''}`}
                    aria-hidden="true"
                  />
                  <span>{retryingConnection ? '重试中…' : '重试加载'}</span>
                </Button>
              )}
              <Button variant="secondary" size="sm" onClick={onOpenPanorama}>
                <Orbit className="size-3.5" aria-hidden="true" />
                <span>打开星图</span>
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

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

  const handleOpenHandoff = onOpenContextDrawer
    ? () => onOpenContextDrawer()
    : onDispatchToAgent
      ? () => onDispatchToAgent([])
      : undefined;

  const handleQuickResolved = (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => {
    setRecentlyResolvedTexts((prev) => ({
      ...prev,
      [p.decisionId]: p.decisionText,
    }));
    onQuickResolved?.(p);
  };

  const handbackBar =
    viewMode === 'day' && handbackChanged.length > 0 ? (
      <div className="mx-auto w-full max-w-[920px] px-4 sm:px-6 pt-4">
        <div
          role="status"
          data-handback-check-bar=""
          className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border border-[color:color-mix(in_srgb,var(--sem-iteration)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_9%,transparent)] px-4 py-2.5"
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
      </div>
    ) : null;

  return (
    <div
      ref={scrollRef}
      data-home-scroll=""
      data-home-mode={viewMode === 'day' ? 'calendar' : 'wall'}
      className="flex-1 min-h-0 overflow-y-auto bg-[color:var(--desk-backdrop)]"
    >
      <div className="flex min-h-full flex-col">
        {handbackBar}
        {viewMode === 'day' ? (
          <DeskCalendarView
            model={dayModel}
            ribbonDays={wallModel.ribbonDays}
            monthLabel={wallModel.monthLabel}
            projectName={resolvedProjectName}
            totalDocsCount={totalDocsCount}
            decisions={decisionList}
            ruleWall={ruleWall}
            recentlyResolvedTexts={recentlyResolvedTexts}
            onSelectDate={selectDateAndShowDay}
            onJumpToToday={jumpToToday}
            onZoomToMonth={() => {
              setWallYearMonth(parseYearMonth(selectedDate));
              setViewMode('month');
              scrollRef.current?.scrollTo({ top: 0 });
            }}
            onOpenHandoff={handleOpenHandoff}
            onOpenDoc={onOpenDoc}
            onOpenDecision={onOpenDecision ?? noopDecision}
            onQuickResolved={handleQuickResolved}
            onDispatchAfterResolve={handleDispatchAfterResolve}
            onDispatchBurst={handleDispatchBurst}
            onDispatchDecision={handleDispatchDecision}
            onInspectDispatch={onInspectDispatch}
            orcaStatus={orcaStatus}
            selectedOrcaAgent={selectedOrcaAgent}
            onSelectOrcaAgent={onSelectOrcaAgent}
            evidenceCount={evidenceCount}
            quickDispatchFocusSeq={quickDispatchFocusSeq}
            onQuickDispatchToOrca={onQuickDispatchToOrca}
            onCopyHandoff={onCopyHandoff}
            onOpenInOrca={onOpenInOrca}
            onPrevActiveDay={(day) => selectDateAndShowDay(day.date)}
            onNextActiveDay={(day) => selectDateAndShowDay(day.date)}
          />
        ) : (
          <WallCalendarView
            model={wallModel}
            filter={wallFilter}
            onChangeFilter={setWallFilter}
            onShiftMonth={(delta) => setWallYearMonth((cur) => shiftYearMonth(cur, delta))}
            onSelectDate={selectDateAndShowDay}
            onBackToDeskDay={() => {
              setViewMode('day');
              scrollRef.current?.scrollTo({ top: 0 });
            }}
            onJumpToToday={jumpToToday}
          />
        )}
      </div>
    </div>
  );
};

export default HomeView;

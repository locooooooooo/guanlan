import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowUpRight, BookMarked, Hourglass, Layers, Orbit, RotateCw } from 'lucide-react';
import type { DecisionAssertion, FileRecord, RelationEdge, TimelineEvent } from '../types/guanlan';
import { enrichPackagesWithEvents, groupFilesIntoPackages } from '../utils/taskPackages';
import { localDay } from '../utils/timeFormat';
import { BRAND_SLOGAN, BRAND_SLOGAN_NOTE } from '../utils/brandIdentity';
import { buildStageFlowModel } from '../utils/homeInsights';
import { unresolvedDecisionCount } from '../utils/stateProjection';
import {
  buildBriefMemoryEntries,
  buildBriefPendingDecisions,
  buildBriefResolvedTimeline,
  buildMorningBriefLine,
  countEffectivePrinciples,
} from '../utils/homeBrief';
import { buildWorkBursts, type RecentCommit } from '../utils/sessionBursts';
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
import { fetchRecentCommits } from '../services/workspaceClient';
import { Button } from './ui/primitives';
import HomeBriefCards from './HomeBriefCards';

interface HomeViewProps {
  files: FileRecord[];
  events: TimelineEvent[];
  decisions?: DecisionAssertion[];
  edges?: RelationEdge[];
  workspaceKey?: string;
  onOpenDoc: (fileId: string) => void;
  onOpenPackageBoard: () => void;
  onOpenPanorama: () => void;
  onOpenDecision?: (decisionId: string) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onOpenChronosDigest?: () => void;
  onCopyHandoff?: () => void | Promise<boolean>;
  onPreviewFile?: (fileId: string) => void;
  dataSource?: 'loading' | 'real' | 'error';
  dataError?: string | null;
  retryingConnection?: boolean;
  onRetryConnection?: () => void;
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
  onOpenDoc,
  onOpenPackageBoard,
  onOpenPanorama,
  onOpenDecision,
  onQuickResolved,
  onOpenChronosDigest,
  onCopyHandoff,
  onPreviewFile,
  dataSource = 'real',
  dataError = null,
  retryingConnection = false,
  onRetryConnection,
}) => {
  const { greeting } = greetingHeader();

  const sinceDay = useMemo(yesterdayLocalDay, []);
  const packagesBase = useMemo(() => groupFilesIntoPackages(files), [files]);
  const packages = useMemo(
    () => (events.length > 0 ? enrichPackagesWithEvents(packagesBase, events) : packagesBase),
    [packagesBase, events]
  );
  const fileById = useMemo(() => new Map(files.map((f) => [f.file_id, f])), [files]);

  const decisionList = useMemo(() => decisions ?? [], [decisions]);
  const pendingDecisions = useMemo(() => buildBriefPendingDecisions(decisionList, 2), [decisionList]);
  const resolvedTimeline = useMemo(() => buildBriefResolvedTimeline(decisionList), [decisionList]);
  const anchorIso = useMemo(
    () => (workspaceKey ? loadReviewAnchor(workspaceKey) : null),
    [workspaceKey]
  );
  const [recentCommits, setRecentCommits] = useState<RecentCommit[]>([]);
  useEffect(() => {
    if (dataSource !== 'real' || files.length === 0) return;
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
  }, [dataSource, files.length, anchorIso]);
  const principleCount = useMemo(() => countEffectivePrinciples(decisionList), [decisionList]);
  const memoryWindowDay = useMemo(() => {
    if (anchorIso) return localDay(anchorIso);
    return sinceDay;
  }, [anchorIso, sinceDay]);
  const ruleWall = useMemo(() => {
    const carriers = memoryCarriersOf(files);
    const contents = new Map<string, string | null>();
    for (const carrier of carriers) {
      const file = files.find((f) => f.file_id === carrier.fileId);
      const rev = file?.revisions.find((r) => r.revision_id === file.current_revision_id)
        ?? file?.revisions[file.revisions.length - 1];
      const entry = rev ? getRevisionContent(rev.revision_id) : undefined;
      contents.set(carrier.fileId, entry?.state === 'ready' ? entry.text ?? null : null);
    }
    return buildMemoryRuleWall({ carriers, contents, now: new Date() });
  }, [files]);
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
        anchorIso,
        dayLimit: 3,
        resolveRevisionText: (fileId, revisionId) => {
          const entry = getRevisionContent(revisionId);
          return entry?.state === 'ready' ? entry.text ?? null : null;
        },
      }),
    [events, files, decisionList, edges, recentCommits, anchorIso]
  );
  const anchorLabel = useMemo(() => {
    if (!anchorIso) return null;
    const d = new Date(anchorIso);
    return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }, [anchorIso]);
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
  useMorningReviewKeys({
    enabled: dataSource === 'real' && reviewItems.length > 0,
    itemCount: reviewItems.length,
    focusIndex,
    onFocusIndex: (next) => setFocusIndex(stepReviewIndex(focusIndex, reviewItems.length, next > focusIndex ? 1 : -1)),
    onPreview: (index) => {
      const item = reviewItems[index];
      if (item?.previewFileId) onPreviewFile?.(item.previewFileId);
    },
    onOpen: (index) => {
      const item = reviewItems[index];
      if (!item) return;
      if (item.kind === 'decision') {
        leaveHome();
        onOpenDecision?.(item.refId);
        return;
      }
      else {
        const burst = bursts.find((b) => b.id === item.refId);
        const first = burst?.files[0]?.fileId;
        if (first) {
          leaveHome();
          onOpenDoc(first);
        }
      }
    },
    onOption: (index, optionIndex) => {
      const item = reviewItems[index];
      if (item?.kind === 'decision') {
        const decision = decisionList.find((d) => d.decision_id === item.refId);
        const option = decision?.options[optionIndex];
        if (option) {
          setPendingOption({ decisionId: item.refId, option: cleanDisplayText(option) });
        }
      }
    },
    hasOptionsAt: (index) => {
      const item = reviewItems[index];
      return item?.kind === 'decision'
        ? Boolean(decisionList.find((d) => d.decision_id === item.refId)?.options.length)
        : false;
    },
    optionCountAt: (index) => {
      const item = reviewItems[index];
      return item?.kind === 'decision'
        ? decisionList.find((d) => d.decision_id === item.refId)?.options.length ?? 0
        : 0;
    },
  });
  const [pendingOption, setPendingOption] = useState<{ decisionId: string; option: string } | null>(null);
  const coreAssetCount = useMemo(
    () => files.filter((f) => !isNoiseFilePath(f.relative_path)).length,
    [files]
  );
  const coldPulse = useMemo(
    () => buildColdStartPulse({ files, events, anchorIso, burstCount: bursts.length }),
    [files, events, anchorIso, bursts.length]
  );
  const latestActivePulse = coldPulse.line || null;
  const briefLine = useMemo(
    () =>
      buildMorningBriefLine({
        dateLabel: briefDateLabel(),
        iterationCount: bursts.length,
        memoryCount: memoryEntries.length,
        pendingCount: unresolvedDecisionCount(decisionList),
        anchorLabel,
        fallbackPulse: bursts.length === 0 ? latestActivePulse : null,
      }),
    [bursts.length, memoryEntries.length, decisionList, anchorLabel, latestActivePulse]
  );
  const stageFlow = useMemo(() => buildStageFlowModel(packages), [packages]);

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

  return (
    <div
      ref={homeScrollRef}
      data-home-scroll=""
      className="depth-0-surface relative flex-1 min-h-0 overflow-y-auto"
    >
      <div className="mx-auto w-full max-w-3xl space-y-6 px-4 pb-14 pt-6 sm:px-6 sm:pt-7">
        <header className="glx-hero-reveal" style={{ '--glx-stagger': 0 } as React.CSSProperties}>
          <div>
            <p
              data-home-brief=""
              className="inline-flex max-w-full flex-wrap items-center gap-x-1.5 gap-y-1 rounded-full border border-border/80 bg-card px-3 py-1.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-soft)]"
            >
              <Hourglass
                className="size-3.5 shrink-0 text-[color:var(--accent-iris-deep)]"
                aria-hidden="true"
              />
              <span data-home-brief-line="">{briefLine}</span>
            </p>
            <p
              data-home-asset-scope=""
              className="mt-1.5 flex flex-wrap items-center gap-x-2 text-[11px] leading-4 text-[color:var(--ink-faint)]"
            >
              <span className="tabular-nums">核心资产 {coreAssetCount}</span>
              <span aria-hidden="true" className="opacity-40">·</span>
              <span className="tabular-nums">全部文件 {files.length}</span>
              <span className="text-[color:var(--ink-faint)]">（核心资产不计清单/锁文件等噪音项）</span>
            </p>
            <h1 className="mt-3 font-serif-claude text-[length:var(--text-display)] leading-[var(--lh-display)] font-bold tracking-[-0.025em] text-[color:var(--ink-strong)]">
              {greeting}。
            </h1>
            <p
              data-brand-slogan=""
              className="mt-1.5 inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-[color:var(--ink-strong)]">
                <span
                  aria-hidden="true"
                  className="inline-block size-1.5 shrink-0 rounded-full bg-[#E86E3B]"
                />
                {BRAND_SLOGAN}
              </span>
              <span aria-hidden="true" className="opacity-35">·</span>
              <span>{BRAND_SLOGAN_NOTE}</span>
            </p>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-2">
            {onOpenChronosDigest && (
              <Button
                variant="secondary"
                data-open-chronos-digest=""
                onClick={onOpenChronosDigest}
                title="查看今日 / 近 7 日沉淀手记，一键复制带原文溯源的 Markdown 日报或周报"
              >
                <BookMarked className="h-3.5 w-3.5 text-[color:var(--accent-iris-deep)]" />
                <span>司辰手记</span>
              </Button>
            )}
            <Button
              variant="secondary"
              onClick={onOpenPanorama}
              title="按每日脉络与全局星图回溯迭代、拍板与记忆演进"
            >
              <Orbit className="h-3.5 w-3.5 text-[color:var(--accent-iris-deep)]" />
              <span>全景溯源</span>
            </Button>
            {onCopyHandoff && (
              <Button
                variant="secondary"
                data-home-handoff=""
                onClick={() => void onCopyHandoff()}
                title="按需组装增量任务单：已拍板决定 + 纠偏批注 + 现行记忆/契约路径 + 剩余卡点（⌘/Ctrl+Shift+C）"
              >
                <ArrowUpRight className="h-3.5 w-3.5 text-[color:var(--sem-memory)]" />
                <span>生成下一轮交棒包</span>
              </Button>
            )}
            <Button
              variant="primary"
              onClick={onOpenPackageBoard}
              title="按主题目录查看全部任务包的五阶段进度与待批阅事项"
            >
              <Layers className="h-3.5 w-3.5" />
              <span>任务包看板</span>
            </Button>
          </div>
        </header>

        <div className="glx-hero-reveal" style={{ '--glx-stagger': 1 } as React.CSSProperties}>
          <HomeBriefCards
            pending={pendingDecisions}
            resolved={resolvedTimeline}
            bursts={bursts}
            iterationWindowLabel={anchorLabel ? '自上次批阅' : '昨日至今'}
            principleCount={principleCount}
            memoryEntries={memoryEntries.slice(0, 2)}
            ruleWall={ruleWall}
            focusId={focusId}
            onFocusItem={focusItem}
            pendingOption={pendingOption}
            memoryHint={memoryEmptyHint({
              carrierCount: ruleWall.carriers.length,
              activeRuleCount: ruleWall.activeCount,
            })}
            decisions={decisionList}
            onOpenDecision={onOpenDecision ?? noopDecision}
            onQuickResolved={onQuickResolved}
            onOpenDoc={onOpenDoc}
          />
        </div>

        <section
          aria-label="阶段健康度"
          data-home-stage-flow=""
          className="glx-hero-reveal"
          style={{ '--glx-stagger': 2 } as React.CSSProperties}
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-border/75 bg-card px-4 py-3 shadow-xs">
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
                  <span className="font-mono text-[10.5px] tabular-nums text-[color:var(--ink-soft)]">
                    {node.docCount}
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
      </div>
    </div>
  );
};

export default HomeView;

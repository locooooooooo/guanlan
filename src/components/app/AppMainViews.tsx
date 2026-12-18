
import React, { useMemo, useState } from 'react';
import { BookMarked, CalendarDays, List } from 'lucide-react';
import HomeView from '../HomeView';
import { KnowledgeGraph } from '../KnowledgeGraph';
import DailyReviewStream from '../DailyReviewStream';
import DailyReviewCalendar from '../DailyReviewCalendar';
import { calendarDocumentRevisionId } from '../../utils/dailyCalendar';
import {
  ASSET_ROLE_LABELS,
  ASSET_ROLE_ORDER,
  type AssetSemanticRole,
} from '../../utils/assetRoles';
import {
  buildDailyReviewStream,
  filterEventsBySemanticRole,
  type DailyReviewUnit,
} from '../../utils/dailyReview';
import { CalendarBoardView } from '../CalendarBoardView';
import { CalendarSidePanels } from '../CalendarSidePanels';
import { Button } from '../ui/primitives';
import { Badge, SegmentedControl, SegmentedControlItem, Toolbar } from '../ui';
import {
  countAssetsByDomain,
  filterAssetsByDomain,
  type AssetDomainFilter,
} from '../../utils/formatMeta';
import {
  filterOutMutedFolders,
  filterPanoramaEventDays,
  filterPanoramaEventPage,
} from '../../utils/sidebarTree';
import { INITIAL_CANVAS_THEME, timelineReturnBreadcrumb } from '../../stores/useWorkspaceStore';
import type { WorkspaceStoreCtx } from '../../stores/useWorkspaceStore';

export function AppMainViews({ ctx }: { ctx: WorkspaceStoreCtx }) {
  const {
    activeTab, files, readingStates, mutedFolders, events, workspaceSummary, eventDays, recentItems,
    decisions, decisionsUnresolvedTotal, handleOpenDecisionReference, openDocFromCalendar, openDocResumeReading,
    handleMarkFullyRead, setActiveTab, setLibraryMode, setPanoramaMode, stateOverview,
    systemActions, dataSource, dataError, activeFile, desktopSystemAvailable,
    handleImportIntoFolder, portholeRef, eventTrail, setEventTrail, config,
    handleCanvasThemeChange, panoramaMode, handleOpenFileFromTimelineOrGraph,
    setReaderAnchor, setReturnBreadcrumb, setActiveFileId,
    setPinnedRevisionId, handleAddEvidencePointer, openContextDrawer, activeDate,
    handleSelectCanvasDate, setActiveDate, dayGranularity, handleGranularityChange, handleDrillToBucket,
    handleJumpToDayInTimeline, selectedEventId, setSelectedEventId, renderPanoramaModeSwitch,
    eventPage, eventPageLoading, undatedOnly, eventOrder, toggleEventOrder, loadMoreEvents,
    refreshEvents, toggleUndatedEvents, dateFilter, applyDayFilter, eventKindFilter,
    applyKindFilter, resetEventFilters, handleOpenFileTimeline, openQuickPreview,
    spotlightEnabled, spotlightItems, spotlightDimmedFileIds, spotlightCursor,
    handleSpotlightToggle, handleSpotlightCursor,
    multiProjects,
    retryingConnection, handleRetryConnection,
  } = ctx;

  const [calendarFocusedDate, setCalendarFocusedDate] = useState<string | null>(null);
  const [calendarHoveredDate, setCalendarHoveredDate] = useState<string | null>(null);
  const [calendarFocusRequest, setCalendarFocusRequest] = useState<{ date: string; seq: number } | null>(null);
  const unmutedPanorama = useMemo(
    () => filterOutMutedFolders(files, events, mutedFolders),
    [files, events, mutedFolders]
  );
  const [panoramaDomain, setPanoramaDomain] = useState<AssetDomainFilter>('all');
  const domainCounts = useMemo(
    () => countAssetsByDomain(unmutedPanorama.files),
    [unmutedPanorama.files]
  );
  const domainFiltered = useMemo(
    () => filterAssetsByDomain(unmutedPanorama.files, unmutedPanorama.events, panoramaDomain),
    [unmutedPanorama.files, unmutedPanorama.events, panoramaDomain]
  );
  const domainFilteredRecent = useMemo(() => {
    if (panoramaDomain === 'all' && mutedFolders.length === 0) return recentItems;
    const keptIds = new Set(domainFiltered.files.map((f) => f.file_id));
    return recentItems.filter((item) => keptIds.has(item.file_id));
  }, [panoramaDomain, mutedFolders.length, recentItems, domainFiltered.files]);
  const panoramaEventPage = useMemo(
    () => filterPanoramaEventPage(eventPage, mutedFolders, panoramaDomain),
    [eventPage, mutedFolders, panoramaDomain]
  );
  const panoramaEventDays = useMemo(
    () => filterPanoramaEventDays(eventDays, mutedFolders, panoramaDomain),
    [eventDays, mutedFolders, panoramaDomain]
  );
  const [reviewUnit, setReviewUnit] = useState<DailyReviewUnit>('day');
  const [reviewRole, setReviewRole] = useState<'all' | AssetSemanticRole>('all');
  const [reviewDisplayMode, setReviewDisplayMode] = useState<'stream' | 'calendar'>('stream');
  const activeProjectName =
    multiProjects.projects.find((p) => p.project_id === multiProjects.activeProjectId)?.name ??
    ctx.desktopSession?.workspaceName ??
    null;
  const scopedReviewEvents = useMemo(() => {
    const fileById = new Map(domainFiltered.files.map((f) => [f.file_id, f]));
    return filterEventsBySemanticRole(domainFiltered.events, fileById, reviewRole);
  }, [domainFiltered.files, domainFiltered.events, reviewRole]);
  const reviewDays = useMemo(() => {
    return buildDailyReviewStream({
      events: scopedReviewEvents,
      decisions,
      files: domainFiltered.files,
      unit: reviewUnit,
      order: eventOrder,
    });
  }, [domainFiltered.files, scopedReviewEvents, decisions, reviewUnit, eventOrder]);
  const calendarReviewDays = useMemo(() => {
    if (reviewDisplayMode !== 'calendar') return [];
    return buildDailyReviewStream({
      events: scopedReviewEvents,
      decisions,
      files: domainFiltered.files,
      unit: 'day',
      order: eventOrder,
      dayLimit: 365,
    });
  }, [reviewDisplayMode, domainFiltered.files, scopedReviewEvents, decisions, eventOrder]);

  const renderReviewDisplaySwitch = () => (
    <div
      role="group"
      aria-label="每日脉络呈现模式"
      data-review-display-switch=""
      className="inline-flex items-center rounded-lg border border-border/80 bg-muted/60 p-0.5"
    >
      <button
        type="button"
        aria-pressed={reviewDisplayMode === 'stream'}
        data-review-display="stream"
        onClick={() => setReviewDisplayMode('stream')}
        className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] leading-none font-medium motion-safe:transition-colors ${
          reviewDisplayMode === 'stream'
            ? 'bg-card text-foreground shadow-xs'
            : 'text-muted-foreground hover:text-foreground'
        }`}
      >
        <List className="size-3" aria-hidden="true" />
        <span>脉络流</span>
      </button>
      <button
        type="button"
        aria-pressed={reviewDisplayMode === 'calendar'}
        data-review-display="calendar"
        data-open-panorama-calendar=""
        onClick={() => setReviewDisplayMode('calendar')}
        title="切换为日历模式，按天或按月浏览每日脉络记录"
        className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] leading-none font-medium motion-safe:transition-colors ${
          reviewDisplayMode === 'calendar'
            ? 'bg-card text-foreground shadow-xs'
            : 'text-muted-foreground hover:text-foreground'
        }`}
      >
        <CalendarDays className="size-3" aria-hidden="true" />
        <span>日历</span>
      </button>
    </div>
  );

  const renderReviewRoleFilter = () => {
    const options: { key: 'all' | AssetSemanticRole; label: string }[] = [
      { key: 'all', label: '全部' },
      ...ASSET_ROLE_ORDER.map((role) => ({ key: role, label: ASSET_ROLE_LABELS[role] })),
    ];
    return (
      <div
        role="group"
        aria-label="每日脉络语义筛选"
        data-review-role-filter=""
        className="inline-flex items-center rounded-lg border border-border/80 bg-muted/60 p-0.5"
      >
        {options.map((option) => (
          <button
            key={option.key}
            type="button"
            role="button"
            aria-pressed={reviewRole === option.key}
            data-review-role={option.key}
            onClick={() => setReviewRole(option.key)}
            className={`cursor-pointer whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] leading-none font-medium motion-safe:transition-colors ${
              reviewRole === option.key
                ? 'bg-card text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    );
  };

  const renderReviewUnitSwitch = () => (
    <div
      role="group"
      aria-label="每日脉络粒度"
      data-review-unit-switch=""
      className="inline-flex items-center rounded-lg border border-border/80 bg-muted/60 p-0.5"
    >
      {(['day', 'week'] as const).map((u) => (
        <button
          key={u}
          type="button"
          aria-pressed={reviewUnit === u}
          data-review-unit={u}
          onClick={() => setReviewUnit(u)}
          className={`cursor-pointer whitespace-nowrap rounded-md px-2 py-0.5 text-[11px] leading-none font-medium motion-safe:transition-colors ${
            reviewUnit === u
              ? 'bg-card text-foreground shadow-xs'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          {u === 'day' ? '日' : '周'}
        </button>
      ))}
    </div>
  );

  const renderDomainToolbar = (inCanvasBar = false) => (
    <Toolbar
      aria-label="全景资产域过滤"
      data-panorama-domain-toolbar=""
      className="border-transparent bg-transparent p-0 shadow-none before:hidden"
    >
      <SegmentedControl
        role="group"
        aria-label="资产域切换"
        size="sm"
        className={
          inCanvasBar
            ? 'rounded-full bg-[color:var(--cv-slot)] border border-[color:color-mix(in_srgb,var(--cv-hairline-ink)_10%,transparent)] [&_[data-slot=segmented-control-indicator]]:rounded-full [&_[data-slot=segmented-control-indicator]]:bg-[color:var(--cv-seg-active-bg)] [&_[data-slot=segmented-control-indicator]]:shadow-none'
            : 'bg-[color:var(--depth-1-bg)]'
        }
      >
        {(
          [
            { id: 'all' as const, label: '全部资产', count: domainCounts.all },
            { id: 'business' as const, label: '业务文档', count: domainCounts.business },
            { id: 'code' as const, label: '工程代码', count: domainCounts.code },
          ] as const
        ).map((opt) => {
          const active = panoramaDomain === opt.id;
          return (
            <SegmentedControlItem
              key={opt.id}
              data-domain-option={opt.id}
              aria-pressed={active}
              title={`仅显示${opt.label}（${opt.count} 份）`}
              onClick={() => setPanoramaDomain(opt.id)}
              className={
                inCanvasBar
                  ? 'gap-1 rounded-full px-2 text-[length:var(--text-micro)] whitespace-nowrap text-[color:var(--cv-seg-idle)] hover:text-[color:var(--cv-seg-idle-hover)] aria-[pressed=true]:bg-[color:var(--cv-seg-active-bg)] aria-[pressed=true]:text-[color:var(--cv-seg-active-ink)]'
                  : 'gap-1 px-2 text-[length:var(--text-micro)] whitespace-nowrap'
              }
            >
              <span>{opt.label}</span>
              <span className="font-mono text-[10px] tabular-nums opacity-75">{opt.count}</span>
            </SegmentedControlItem>
          );
        })}
      </SegmentedControl>
    </Toolbar>
  );

  const handleJumpFromCalendarToStarMap = (date: string) => {
    handleSelectCanvasDate(date);
    setPanoramaMode('canvas');
  };

  const readingFromReview = activeTab === 'library' && ctx.navSourceStack.some(
    (source) => source.activeTab === 'panorama' && source.panoramaMode === 'list'
  );
  const openReviewRevision = (fileId: string, revisionId: string) => {
    handleOpenFileFromTimelineOrGraph(fileId, revisionId, 'read');
  };
  const readingFromMatrix = activeTab === 'library' && ctx.navSourceStack.some(
    (source) => source.activeTab === 'panorama' && source.panoramaMode === 'calendar'
  );
  const openMatrixDocument = (fileId: string) => {
    const file = files.find((item) => item.file_id === fileId);
    const revisionId = file && calendarDocumentRevisionId(file);
    if (revisionId) openReviewRevision(fileId, revisionId);
    else handleOpenFileTimeline(fileId);
  };

  return (
    <>
      {activeTab === 'home' && !(dataSource === 'loading' && files.length === 0 && !dataError) && (
        <main key="view-home" className="glx-view-enter flex-1 flex min-h-0 flex-col overflow-hidden">
          <HomeView
            files={files}
            events={events}
            edges={ctx.relations}
            workspaceKey={config.rootKey}
            projectName={activeProjectName}
            rootPath={config.rootPath}
            eventDays={eventDays}
            workspaceEventCount={workspaceSummary?.counts.events ?? null}
            indexGeneration={config.runtimeStatus.indexGeneration}
            dataSource={dataSource}
            dataError={dataError}
            retryingConnection={retryingConnection}
            onRetryConnection={() => void handleRetryConnection()}
            decisions={decisions}
            onOpenDecision={handleOpenDecisionReference}
            onQuickResolved={(p) =>
          ctx.handleDecisionResolved({
            decisionId: p.decisionId,
            statementId: '',
            fileId: p.fileId,
            decisionText: p.decisionText,
            confirmer: p.confirmer,
            effectiveDate: p.effectiveDate,
            blockingCleared: p.blockingCleared,
          })
        }
            onOpenDoc={openDocFromCalendar}
            onOpenPanorama={() => {
              setActiveTab('panorama');
              setPanoramaMode('canvas');
            }}
            onOpenDailyReview={() => {
              setActiveTab('panorama');
              setPanoramaMode('list');
              setReviewDisplayMode('stream');
            }}
            onOpenDailyCalendar={(date) => {
              if (date) {
                setCalendarFocusRequest((prev) => ({ date, seq: (prev?.seq ?? 0) + 1 }));
              } else {
                setCalendarFocusRequest(null);
              }
              setActiveTab('home');
            }}
            onOpenContextDrawer={openContextDrawer}
            calendarFocusRequest={calendarFocusRequest}
            onPreviewFile={openQuickPreview}
            onDispatchToAgent={(pointers, draft) => {
              ctx.setDispatchDraft(draft ?? null);
              if (pointers.length > 0) ctx.handleMountPointers(pointers);
              openContextDrawer();
            }}
            handbackRecord={ctx.handbackRecord}
            onDismissHandback={ctx.handleDismissHandback}
            hasInitiatives={(stateOverview?.initiatives.length ?? 0) > 0}
            dispatches={ctx.dispatches}
            onInspectDispatch={(did) => ctx.setActiveReviewDispatchId(did)}
            orcaStatus={ctx.orcaStatus}
            selectedOrcaAgent={ctx.selectedOrcaAgent}
            onSelectOrcaAgent={ctx.handleSelectOrcaAgent}
            evidenceCount={ctx.contextPointers.length + ctx.activeAnnotationCount}
            onQuickDispatchToOrca={ctx.handleQuickDispatchToOrca}
            onCopyHandoff={ctx.handleCopyHandoff}
            onOpenInOrca={ctx.handleOpenInOrca}
          />
        </main>
      )}

      {activeTab === 'library' && !activeFile && (
        <main className="flex-1 flex items-center justify-center p-8">
          <div className="max-w-md text-center space-y-2">
            <p className="text-sm text-[var(--ink-soft)]">
              {dataSource === 'loading'
                ? '正在读取工作区数据…'
                : '当前工作区暂无可浏览的资料（文件列表为空）。'}
            </p>
            {dataError && (
              <p className="text-xs text-[color:var(--stage-ink-exec-text)] break-all">{dataError}</p>
            )}
            {desktopSystemAvailable && dataSource !== 'loading' && !dataError && (
              <div className="pt-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleImportIntoFolder('')}
                >
                  导入外部文件到工作区…
                </Button>
              </div>
            )}
          </div>
        </main>
      )}

      <main
        className={
          activeTab === 'panorama' && panoramaMode === 'canvas'
            ? 'flex-1 flex min-h-0 overflow-hidden p-3'
            : 'hidden'
        }
      >
        {activeFile || (eventDays && eventDays.groups.length > 0) ? <div
          ref={portholeRef}
          className="dark-porthole relative flex min-h-0 min-w-0 flex-1 overflow-hidden rounded-[20px]"
          data-canvas-theme={INITIAL_CANVAS_THEME}
        >
        <KnowledgeGraph
          trail={eventTrail}
          setTrail={setEventTrail}
          visible={activeTab === 'panorama' && panoramaMode === 'canvas'}
          root={config.rootPath}
          stateOverview={stateOverview}
          systemActions={systemActions}
          topBarSlot={
            domainCounts.code > 0 || mutedFolders.length > 0 ? (
              <div className="flex items-center gap-1.5 min-w-0">
                {domainCounts.code > 0 && renderDomainToolbar(true)}
                {mutedFolders.length > 0 && (
                  <Badge
                    variant="secondary"
                    size="sm"
                    data-panorama-muted-badge={mutedFolders.length}
                    title={`已静默 ${mutedFolders.length} 个目录（隐藏 ${unmutedPanorama.mutedFileCount} 份噪点资产），可在左侧目录树底缘恢复`}
                    className="font-mono text-[10px] whitespace-nowrap border-[color:color-mix(in_srgb,var(--cv-hairline-ink)_14%,transparent)] bg-[color:var(--cv-slot)] text-[color:var(--cv-ink-2)]"
                  >
                    已静默 {mutedFolders.length} 目录
                  </Badge>
                )}
              </div>
            ) : undefined
          }
          onCanvasThemeChange={handleCanvasThemeChange}
          panoramaMode={panoramaMode}
          onPanoramaModeChange={setPanoramaMode}
          onOpenChronosDigest={() => ctx.setIsChronosDigestOpen(true)}
          onReadEvidence={(fileId, revisionId, line) => {
            handleOpenFileFromTimelineOrGraph(fileId, revisionId, 'read');
            setReaderAnchor({ fileId, revisionId, line });
            setReturnBreadcrumb(timelineReturnBreadcrumb('返回刚才的事件链'));
          }}
          files={domainFiltered.files}
          events={domainFiltered.events}
          decisions={decisions}
          relations={ctx.relations}
          readingStates={readingStates}
          selectedFileId={activeFile?.file_id ?? ''}
          onSelectFile={(fileId, revId) => {
            const target = files.find((f) => f.file_id === fileId);
            if (target) {
              setActiveFileId(target.file_id);
              setPinnedRevisionId(revId || target.current_revision_id);
            }
          }}
          onOpenReaderModal={(fileId, revId, mode) => {
            handleOpenFileFromTimelineOrGraph(fileId, revId, mode);
          }}
          onOpenDecisionModal={handleOpenDecisionReference}
          onAddEvidencePointer={(pointer) => {
            handleAddEvidencePointer(pointer);
            openContextDrawer();
          }}
          indexGeneration={config.runtimeStatus.indexGeneration}
          eventDays={panoramaEventDays}
          activeDate={activeDate}
          onSelectDate={handleSelectCanvasDate}
          granularity={dayGranularity}
          onGranularityChange={handleGranularityChange}
          onDrillToBucket={handleDrillToBucket}
          onOpenDayInTimeline={handleJumpToDayInTimeline}
          selectedEventId={selectedEventId}
          onSelectEvent={(eventId) => {
            setSelectedEventId(eventId);
            const day = eventDays?.groups.find((g) =>
              g.samples.some((sample) => sample.event_id === eventId)
            );
            if (day) setActiveDate(day.date);
          }}
          spotlight={{
            enabled: spotlightEnabled,
            items: spotlightItems,
            dimmedFileIds: spotlightDimmedFileIds,
            cursor: spotlightCursor,
            onToggle: handleSpotlightToggle,
            onCursor: handleSpotlightCursor,
          }}
        /> </div> : <p className="m-auto text-sm text-[var(--ink-soft)]">当前工程还没有可浏览的资料。</p>}
      </main>

      {panoramaMode === 'list' && (activeTab === 'panorama' || readingFromReview) && (
        <main key="view-panorama-list" className={readingFromReview ? 'hidden' : 'glx-view-enter flex-1 flex flex-col min-h-0 overflow-hidden'}>
          <div
            data-panorama-topbar="list"
            className="mx-3.5 mt-2.5 px-4 py-1.5 rounded-[14px] depth-2-card flex flex-wrap items-center justify-between gap-2.5 shrink-0"
          >
            <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
              {renderPanoramaModeSwitch()}
              {renderReviewDisplaySwitch()}
              {reviewDisplayMode === 'stream' && renderReviewUnitSwitch()}
              {renderReviewRoleFilter()}
            </div>
            <span className="flex items-center gap-2 font-mono text-[length:var(--text-micro)] tabular-nums text-[color:var(--ink-soft)] shrink-0">
              <span className="whitespace-nowrap">
                {reviewDays.length > 0
                  ? `${reviewDays[0].label === reviewDays[0].key ? reviewDays[0].key : reviewDays[0].label} 回溯至 ${reviewDays[reviewDays.length - 1].key} · ${reviewDays.length} 个${reviewUnit === 'day' ? '日' : '周'}`
                  : `${domainFiltered.events.length} 条事件`}
              </span>
              <button
                type="button"
                data-open-chronos-digest=""
                onClick={() => ctx.setIsChronosDigestOpen(true)}
                title="打开「项目日志」查看今日 / 近 7 日沉淀简报并一键复制 Markdown"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-card/90 px-2.5 py-0.5 font-sans text-[11px] font-medium whitespace-nowrap text-[color:var(--accent-iris-deep)] hover:border-[color:var(--accent-iris)]"
              >
                <BookMarked className="size-3" aria-hidden="true" />
                <span>项目日志</span>
              </button>
            </span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto">
            {reviewDisplayMode === 'calendar' ? (
              <DailyReviewCalendar
                days={calendarReviewDays}
                eventDays={reviewRole === 'all' ? panoramaEventDays : null}
                focusDate={calendarFocusRequest}
                loadingPage={eventPageLoading}
                hasMore={Boolean(panoramaEventPage?.has_more)}
                onLoadMore={loadMoreEvents}
                onOpenFile={openReviewRevision}
                onOpenDecision={handleOpenDecisionReference}
                onJumpToStarMap={handleJumpFromCalendarToStarMap}
                onOpenMatrixView={() => setPanoramaMode('calendar')}
              />
            ) : (
              <DailyReviewStream
                days={reviewDays}
                loadingPage={eventPageLoading}
                hasMore={Boolean(panoramaEventPage?.has_more)}
                onLoadMore={loadMoreEvents}
                onRefresh={refreshEvents}
                unit={reviewUnit}
                onOpenFile={openReviewRevision}
                onOpenDecision={handleOpenDecisionReference}
                onJumpToStarMap={handleJumpFromCalendarToStarMap}
                acceptedDispatches={ctx.dispatches}
                onInspectDispatch={(did) => ctx.setActiveReviewDispatchId(did)}
              />
            )}
          </div>
        </main>
      )}

      {panoramaMode === 'calendar' && (activeTab === 'panorama' || readingFromMatrix) && (
        <main key="view-panorama-calendar" className={readingFromMatrix ? 'hidden' : 'glx-view-enter flex-1 flex flex-col min-h-0 overflow-hidden'}>
          <div
            data-panorama-topbar="calendar"
            className="mx-3.5 mt-2.5 px-4 py-1.5 rounded-[14px] depth-2-card flex flex-wrap items-center justify-between gap-2.5 shrink-0"
          >
            <div className="flex items-center gap-3 min-w-0 flex-wrap">
              {renderPanoramaModeSwitch()}
              {domainCounts.code > 0 && renderDomainToolbar()}
            </div>
            <span className="flex items-center gap-2 font-mono text-[length:var(--text-micro)] tabular-nums text-[color:var(--ink-soft)] shrink-0">
              {mutedFolders.length > 0 && (
                <Badge
                  variant="secondary"
                  size="sm"
                  data-panorama-muted-badge={mutedFolders.length}
                  title={`已静默 ${mutedFolders.length} 个目录（隐藏 ${unmutedPanorama.mutedFileCount} 份噪点资产），可在左侧目录树底缘恢复`}
                  className="font-mono text-[10px]"
                >
                  已静默 {mutedFolders.length} 目录
                </Badge>
              )}
              <span className="whitespace-nowrap">
                {domainFiltered.files.length} 资产 · {domainFiltered.events.length} 事件
              </span>
              <button
                type="button"
                data-open-chronos-digest=""
                onClick={() => ctx.setIsChronosDigestOpen(true)}
                title="打开「项目日志」查看今日 / 近 7 日沉淀简报并一键复制 Markdown"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/80 bg-card/90 px-2.5 py-0.5 font-sans text-[11px] font-medium whitespace-nowrap text-[color:var(--accent-iris-deep)] hover:border-[color:var(--accent-iris)]"
              >
                <BookMarked className="size-3" aria-hidden="true" />
                <span>项目日志</span>
              </button>
            </span>
          </div>
          <div className="flex-1 flex min-h-0 overflow-hidden">
            <CalendarBoardView
              files={domainFiltered.files}
              events={domainFiltered.events}
              onOpenDocument={openMatrixDocument}
              systemActions={systemActions}
              focusedDate={calendarFocusedDate}
              hoveredDate={calendarHoveredDate}
              onFocusDate={setCalendarFocusedDate}
              onHoverDate={setCalendarHoveredDate}
              onJumpToStarMap={handleJumpFromCalendarToStarMap}
            />
            <CalendarSidePanels
              files={domainFiltered.files}
              events={domainFiltered.events}
              recentItems={domainFilteredRecent}
              onOpenDocument={openMatrixDocument}
              systemActions={systemActions}
              focusedDate={calendarFocusedDate}
              hoveredDate={calendarHoveredDate}
              onFocusDate={setCalendarFocusedDate}
              onHoverDate={setCalendarHoveredDate}
              onJumpToStarMap={handleJumpFromCalendarToStarMap}
            />
          </div>
        </main>
      )}
    </>
  );
}

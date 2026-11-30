
import React, { useMemo, useRef, useState } from 'react';
import { LeftSidebar } from '../LeftSidebar';
import type { WorkspaceStoreCtx } from '../../stores/useWorkspaceStore';
import { clampSidebarWidth } from '../../utils/sidebarTree';
import { isUnresolvedDecision } from '../../utils/stateProjection';
import { isNoiseFilePath } from '../../utils/assetRoles';

export function GlobalDirectorySidebar({ ctx }: { ctx: WorkspaceStoreCtx }) {
  const {
    activeTab,
    activeFile,
    files,
    readingStates,
    mutedFolders,
    handleToggleMuteFolder,
    handleUnmuteFolder,
    handleClearMutedFolders,
    filesTotal,
    sidebarFilters,
    setSidebarFilters,
    handleClearSidebarFilters,
    openDocResumeReading,
    setActiveTab,
    setLibraryMode,
    setActiveFileId,
    setPinnedRevisionId,
    openQuickPreview,
    handleOpenFileContextMenu,
    handleImportIntoFolder,
    desktopSystemAvailable,
    dragDropOverlay,
    stateOverviewIndex,
    agentDraftFileIds,
    handleTreeMoveFile,
    isMobileLeftOpen,
    setIsMobileLeftOpen,
    mountedWs,
    setMountPanelOpen,
    dirShell,
    multiProjects,
    sidebarInlineAction,
    dataSource,
    retryingConnection,
    handleRetryConnection,
  } = ctx;

  const pendingFileIds = useMemo(() => {
    const pendingPaths = new Set<string>();
    for (const decision of ctx.decisions) {
      if (!isUnresolvedDecision(decision)) continue;
      for (const evidence of decision.evidences) pendingPaths.add(evidence.relative_path);
    }
    if (pendingPaths.size === 0) return new Set<string>();
    return new Set(
      files.filter((file) => pendingPaths.has(file.relative_path)).map((file) => file.file_id)
    );
  }, [ctx.decisions, files]);

  const todayFocus = useMemo(() => {
    const pending = ctx.decisions
      .filter((d) => isUnresolvedDecision(d))
      .slice(0, 4)
      .map((d) => {
        const ev = d.evidences[0];
        const file = ev ? files.find((f) => f.file_id === ev.file_id) : undefined;
        return {
          decisionId: d.decision_id,
          question: d.question,
          fileId: ev?.file_id ?? '',
          fileTitle: file?.title ?? ev?.relative_path ?? '',
        };
      })
      .filter((item) => item.fileId);

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayMs = todayStart.getTime();
    const todayFiles = files
      .filter((f) => {
        if (isNoiseFilePath(f.relative_path)) return false;
        const rev = f.revisions[f.revisions.length - 1];
        if (!rev?.observed_at) return false;
        return new Date(rev.observed_at).getTime() >= todayMs;
      })
      .slice(0, 4)
      .map((f) => {
        const rev = f.revisions[f.revisions.length - 1];
        const time = rev?.observed_at ? new Date(rev.observed_at) : null;
        return {
          fileId: f.file_id,
          title: f.title,
          timeLabel: time ? `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` : '',
          version: rev ? `v${rev.versionNumber}` : '',
        };
      });

    return { pending, todayFiles };
  }, [ctx.decisions, files]);

  const [resizing, setResizing] = useState(false);
  const dragStartRef = useRef<{ x: number; width: number } | null>(null);

  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    dragStartRef.current = { x: e.clientX, width: dirShell.sidebarWidth };
    setResizing(true);
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    const delta = e.clientX - dragStartRef.current.x;
    dirShell.setSidebarWidth(clampSidebarWidth(dragStartRef.current.width + delta));
  };

  const handleResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragStartRef.current) return;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    dragStartRef.current = null;
    setResizing(false);
  };

  const sidebarElement = (
    <LeftSidebar
      width={dirShell.sidebarWidth}
      pendingFileIds={pendingFileIds}
      todayFocus={todayFocus}
      files={files}
      skippedDirs={ctx.skippedDirs}
      dataSource={dataSource}
      retryingConnection={retryingConnection}
      onRetryConnection={() => void handleRetryConnection()}
      realFolders={dirShell.realFolders}
      readingStates={readingStates}
      totalCount={filesTotal || undefined}
      activeFileId={activeFile?.file_id ?? ''}
      filters={sidebarFilters}
      onUpdateFilters={(partial) => {
        setSidebarFilters((prev) => ({ ...prev, ...partial }));
        if (
          (activeTab === 'home' || activeTab === 'panorama') &&
          ((partial.folder !== undefined && partial.folder !== 'all') ||
            (partial.quickScope !== undefined && partial.quickScope !== 'all'))
        ) {
          setActiveTab('library');
          setLibraryMode('overview');
        }
        setIsMobileLeftOpen(false);
      }}
      onResetFilters={handleClearSidebarFilters}
      onOpenFileToRead={(fileId, sectionId) => {
        openDocResumeReading(fileId, sectionId);
        setIsMobileLeftOpen(false);
      }}
      onMarkReadingBaseline={ctx.handleMarkReadingBaseline}
      onMarkFileRead={ctx.handleMarkFullyRead}
      onMarkFileUnread={ctx.handleMarkUnread}
      onMarkFolderUnread={(folderPath) => ctx.handleMarkFolderUnread('folder', folderPath)}
      mutedFolders={mutedFolders}
      onToggleMuteFolder={handleToggleMuteFolder}
      onUnmuteFolder={handleUnmuteFolder}
      onClearMutedFolders={handleClearMutedFolders}
      onSelectFile={(fileId, revisionId) => {
        if (activeTab !== 'library') {
          openDocResumeReading(fileId);
        } else {
          setActiveFileId(fileId);
          if (revisionId) setPinnedRevisionId(revisionId);
          setLibraryMode('read');
        }
        setIsMobileLeftOpen(false);
      }}
      onQuickPreview={openQuickPreview}
      onOpenFileContextMenu={handleOpenFileContextMenu}
      onImportIntoFolder={(folder) => void handleImportIntoFolder(folder)}
      desktopSystemSupported={desktopSystemAvailable}
      dropHoveredFolder={dragDropOverlay.active ? dragDropOverlay.hoveredFolder : null}
      artifactsByFileId={stateOverviewIndex?.artifactsByFileId ?? null}
      agentDraftFileIds={agentDraftFileIds}
      onMoveFile={handleTreeMoveFile}
      pinnedFileIds={dirShell.pinnedFileIds}
      onTogglePinFile={(fileId) => {
        dirShell.togglePinFile(fileId);
        const f = files.find((item) => item.file_id === fileId);
        if (f && multiProjects.activeProjectId) {
          multiProjects.toggleGlobalPin({
            projectId: multiProjects.activeProjectId,
            projectName: multiProjects.activeProject?.name || '当前项目',
            fileId: f.file_id,
            title: f.title,
            format: f.format,
            relativePath: f.relative_path,
          });
        }
      }}
      onCreateFolder={dirShell.handleCreateFolder}
      onCreateDocument={dirShell.handleCreateDocument}
      onRenameFolder={dirShell.handleRenameFolder}
      onMoveFolder={dirShell.handleMoveFolder}
      onBatchMoveFiles={(fileIds) =>
        dirShell.openDirOpModal({ kind: 'batch-move', fileIds })
      }
      onBatchTrashFiles={(fileIds) => {
        const sampleNames = fileIds
          .slice(0, 5)
          .map((id) => files.find((f) => f.file_id === id)?.relative_path || id);
        dirShell.openDirOpModal({ kind: 'batch-trash', fileIds, sampleNames });
      }}
      mounts={mountedWs.mounts}
      mountedTrees={dirShell.mountedTrees}
      onExpandMount={(mountId) => void dirShell.loadMountedTree(mountId)}
      onOpenMountedFile={(fileId, revisionId) => openQuickPreview(fileId, revisionId)}
      onOpenMountManager={() => setMountPanelOpen(true)}
      inlineActionSignal={sidebarInlineAction}
      projects={multiProjects.projects}
      activeProjectId={multiProjects.activeProjectId}
      globalPins={multiProjects.globalPins}
      onToggleGlobalPin={multiProjects.toggleGlobalPin}
      onOpenGlobalPin={(pin) => {
        void multiProjects.handleActivateProject(pin.projectId, {
          projectId: pin.projectId,
          fileId: pin.fileId,
          openTab: 'library',
          libraryMode: 'read',
        });
        setIsMobileLeftOpen(false);
      }}
      onRenameProject={(projectId, newName) =>
        multiProjects.handleUpdateProject(projectId, { name: newName })
      }
      onToggleProjectReadonly={(projectId, nextReadonly) =>
        multiProjects.handleUpdateProject(projectId, { readonly: nextReadonly })
      }
      onRescanProject={(projectId) => void multiProjects.handleRescanProject(projectId)}
      onRemoveProject={(projectId) => void multiProjects.handleRemoveProject(projectId)}
    />
  );

  const desktopCollapsed =
    activeTab === 'panorama' ? !dirShell.panoramaSidebarOpen : dirShell.sidebarCollapsed;

  return (
    <>
      {!desktopCollapsed && (
        <div className="hidden lg:flex h-full shrink-0 relative z-20">
          {sidebarElement}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="拖动调整目录栏宽度"
            data-sidebar-resize-handle=""
            onPointerDown={handleResizePointerDown}
            onPointerMove={handleResizePointerMove}
            onPointerUp={handleResizePointerUp}
            onPointerCancel={handleResizePointerUp}
            title="拖动调整目录栏宽度（双击恢复默认）"
            onDoubleClick={() => dirShell.setSidebarWidth(264)}
            className={`w-1.5 -ml-0.5 h-full cursor-col-resize shrink-0 relative group/resize transition-colors ${
              resizing ? 'bg-[color:var(--accent-iris)]/35' : 'hover:bg-[color:var(--accent-iris)]/20'
            }`}
          >
            <span
              aria-hidden="true"
              className={`absolute inset-y-0 left-1/2 -translate-x-1/2 w-[1px] transition-colors ${
                resizing
                  ? 'bg-[color:var(--accent-iris-deep)]'
                  : 'bg-transparent group-hover/resize:bg-[color:var(--accent-iris-deep)]/60'
              }`}
            />
          </div>
        </div>
      )}

      {isMobileLeftOpen && (
        <div
          className="lg:hidden fixed inset-0 z-40 flex bg-black/20 backdrop-blur-[1px]"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setIsMobileLeftOpen(false);
          }}
        >
          <div className="h-full shadow-2xl">{sidebarElement}</div>
        </div>
      )}
    </>
  );
}

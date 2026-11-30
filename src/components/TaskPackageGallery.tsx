import React, { useMemo, useState } from 'react';
import { FolderOpen, Package } from 'lucide-react';
import type { FileRecord } from '../types/guanlan';
import type { StateOverviewResponse } from '../services/apiTypes';
import {
  formatPackageMetaLine,
  packageBadgeLine,
  packageVersionNumber,
  STAGE_ACCENT,
  STAGE_SLOT_ORDER,
} from '../utils/taskPackages';
import {
  DOC_STATE_LABEL,
  GALLERY_FILTERS,
  PILL_LAYOUT_BASE,
  docStatePillClass,
  indexStateOverview,
  initiativeStateBadgeLine,
  initiativeStateOfPackage,
  projectInitiativeState,
} from '../utils/stateProjection';
import type { GalleryFilterKey } from '../utils/stateProjection';
export { GALLERY_FILTERS } from '../utils/stateProjection';
export type { GalleryFilterKey } from '../utils/stateProjection';
import type { StageRole, TaskPackage } from '../utils/taskPackages';
import { localDay } from '../utils/timeFormat';
import {
  buildPackageVisualFingerprint,
  SPARKLINE_VIEWBOX_H,
  SPARKLINE_VIEWBOX_W,
  type PackageVisualFingerprint,
} from '../utils/packageFingerprint';
import type { FileContextMenuTarget } from './FileContextMenu';
import ContextCapsuleModal, { type CapsuleTargetPreset } from './ContextCapsuleModal';
import {
  Badge,
  CardFrame,
  Frame,
  FramePanel,
  Group,
  GroupSeparator,
} from './ui';

export { buildPackageVisualFingerprint } from '../utils/packageFingerprint';


const STAGE_BADGE_PILL_CLASS =
  PILL_LAYOUT_BASE +
  'bg-card/95 text-[color:var(--ink-strong)] border border-border/75 shadow-xs';

export interface TaskPackageGalleryProps {
  packages: TaskPackage[];
  fileById: Map<string, FileRecord>;
  svgDataUris?: Record<string, string>;
  onOpenDoc: (fileId: string) => void;
  activeFileId?: string;
  filter?: GalleryFilterKey;
  onFilterChange?: (key: GalleryFilterKey) => void;
  className?: string;
  stateOverview?: StateOverviewResponse | null;
  onOpenFileContextMenu?: (e: React.MouseEvent, target: FileContextMenuTarget) => void;
  nowIso?: string;
}

function matchesFilter(pkg: TaskPackage, key: GalleryFilterKey): boolean {
  if (key === 'all') return true;
  if (key === 'executing') return pkg.stage === '执行';
  if (key === 'awaiting') return pkg.stage === '交付';
  if (key === 'blueprint') return pkg.stage === '蓝图';
  if (key === 'drawings') return pkg.docs.some((d) => d.format === 'svg');
  return true;
}

function coverDataUriOf(
  pkg: TaskPackage,
  svgDataUris?: Record<string, string>
): string | null {
  if (!svgDataUris) return null;
  for (const doc of pkg.readingOrder) {
    if (doc.format === 'svg' && svgDataUris[doc.fileId]) {
      return svgDataUris[doc.fileId];
    }
  }
  for (const doc of pkg.docs) {
    if (doc.format === 'svg' && svgDataUris[doc.fileId]) {
      return svgDataUris[doc.fileId];
    }
  }
  return null;
}

const FiveStageRail: React.FC<{ stage: StageRole }> = ({ stage }) => {
  const reachedRank = STAGE_SLOT_ORDER.indexOf(stage);
  return (
    <span
      data-stage-progress-rail={stage}
      title={`五阶段推进（蓝图 → 计划 → 决策 → 执行 → 交付），当前：${stage}`}
      className="flex items-center gap-1"
    >
      {STAGE_SLOT_ORDER.map((role, i) => (
        <span
          key={role}
          className="h-1 flex-1 rounded-full motion-safe:transition-opacity"
          style={{
            backgroundColor:
              i <= reachedRank ? STAGE_ACCENT[role] : 'var(--glass-hairline)',
          }}
        />
      ))}
    </span>
  );
};

const PackageFingerprintVisual: React.FC<{
  pkgId: string;
  stage: StageRole;
  fingerprint: PackageVisualFingerprint;
  compact?: boolean;
}> = () => {
  return null;
};

const TaskPackageGallery: React.FC<TaskPackageGalleryProps> = ({
  packages,
  fileById,
  svgDataUris,
  onOpenDoc,
  activeFileId,
  filter,
  onFilterChange,
  className,
  stateOverview,
  onOpenFileContextMenu,
  nowIso,
}) => {
  const stateIndex = useMemo(() => indexStateOverview(stateOverview), [stateOverview]);
  const [innerFilter, setInnerFilter] = useState<GalleryFilterKey>('all');
  const [capsulePreset, setCapsulePreset] = useState<CapsuleTargetPreset | null>(null);
  const currentFilter = filter ?? innerFilter;
  const changeFilter = (key: GalleryFilterKey) => {
    setInnerFilter(key);
    onFilterChange?.(key);
  };

  const counts = useMemo(() => {
    const map = {
      all: packages.length,
      executing: 0,
      awaiting: 0,
      blueprint: 0,
      drawings: 0,
    } as Record<GalleryFilterKey, number>;
    for (const pkg of packages) {
      if (matchesFilter(pkg, 'executing')) map.executing += 1;
      if (matchesFilter(pkg, 'awaiting')) map.awaiting += 1;
      if (matchesFilter(pkg, 'blueprint')) map.blueprint += 1;
      if (matchesFilter(pkg, 'drawings')) map.drawings += 1;
    }
    return map;
  }, [packages]);

  const visiblePackages = useMemo(
    () => packages.filter((pkg) => matchesFilter(pkg, currentFilter)),
    [packages, currentFilter]
  );

  const fingerprints = useMemo(() => {
    const map = new Map<string, PackageVisualFingerprint>();
    for (const pkg of visiblePackages) {
      map.set(pkg.id, buildPackageVisualFingerprint(pkg, fileById, nowIso));
    }
    return map;
  }, [visiblePackages, fileById, nowIso]);

  return (
    <section aria-label="专项橱窗" className={className ?? ''}>
      <Frame className="border border-border/75 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2.5 px-4 py-2.5">
          <div className="flex items-baseline gap-2">
            <h2
              title="按主题目录聚合的一组关联文档与近期改动脉搏（原「任务包」）"
              className="text-[14.5px] leading-5 font-semibold tracking-tight text-foreground whitespace-nowrap"
            >
              专项橱窗
            </h2>
            <span className="hidden md:inline text-[11px] text-muted-foreground whitespace-nowrap">
              按主题归组
            </span>
            <Badge variant="outline" size="sm" className="font-mono tabular-nums whitespace-nowrap">
              {packages.length} 项
            </Badge>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Group
              aria-label="事项胶囊工具"
              className="h-7 shrink-0 rounded-lg border border-border bg-card/85 shadow-xs"
            >
              <button
                type="button"
                onClick={() => setCapsulePreset({ mode: 'export', title: '按时间段自定义范围' })}
                className="inline-flex h-full cursor-pointer items-center gap-1 whitespace-nowrap rounded-s-[7px] px-2.5 text-[11px] font-medium text-foreground hover:bg-accent motion-safe:transition-colors"
                title="按时间段打包导出开放资料清单与脱敏检查（离线资料胶囊）"
              >
                <Package className="h-3 w-3 text-[color:var(--accent-iris-deep)] shrink-0" />
                <span>时段胶囊</span>
              </button>
              <GroupSeparator className="h-3.5 self-center" />
              <button
                type="button"
                onClick={() => setCapsulePreset({ mode: 'inspect' })}
                className="inline-flex h-full cursor-pointer items-center gap-1 whitespace-nowrap rounded-e-[7px] px-2.5 text-[11px] font-medium text-foreground hover:bg-accent motion-safe:transition-colors"
                title="打开并校验从其他设备导出的离线资料包（capsule-manifest.json）"
              >
                <FolderOpen className="h-3 w-3 text-muted-foreground shrink-0" />
                <span>打开胶囊</span>
              </button>
            </Group>

            {(() => {
              const visibleFilters = GALLERY_FILTERS.filter(
                (f) => f.key === 'all' || f.key === currentFilter || counts[f.key] > 0
              );
              if (visibleFilters.length <= 1) return null;
              return (
                <div
                  data-gallery-filter-group=""
                  className="flex flex-wrap items-center gap-0.5 rounded-lg border border-border/75 bg-background/70 dark:bg-card/60 p-0.5"
                  role="group"
                  aria-label="专项筛选"
                >
                  {visibleFilters.map((f) => {
                    const active = f.key === currentFilter;
                    return (
                      <button
                        key={f.key}
                        type="button"
                        data-gallery-filter={f.key}
                        aria-pressed={active}
                        onClick={() => changeFilter(f.key)}
                        className={`flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-md px-2.5 py-1 text-[11.5px] leading-4 motion-safe:transition-all ${
                          active
                            ? 'bg-[color:var(--ink-anchor)] font-medium text-[color:var(--paper-on-ink)] shadow-xs'
                            : 'text-foreground/85 hover:bg-accent/80 hover:text-foreground'
                        }`}
                      >
                        <span>{f.label}</span>
                        <span
                          className={`font-mono text-[10px] tabular-nums ${
                            active ? 'opacity-80' : 'text-muted-foreground'
                          }`}
                        >
                          {counts[f.key]}
                        </span>
                      </button>
                    );
                  })}
                </div>
              );
            })()}
          </div>
        </div>

        <FramePanel className="p-3.5">
          <div
            key={currentFilter}
            data-gallery-single-card={visiblePackages.length === 1 ? 'true' : undefined}
            className={`glx-fade-in grid gap-3 ${
              visiblePackages.length === 1
                ? 'grid-cols-1 max-w-[680px]'
                : 'grid-cols-[repeat(auto-fill,minmax(252px,1fr))]'
            }`}
          >
            {visiblePackages.length === 0 && (
              <p className="col-span-full py-8 text-center text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-muted-foreground">
                {packages.length === 0 ? '工作区数据就绪后展示任务包' : '当前筛选下暂无专项'}
              </p>
            )}
            {visiblePackages.map((pkg, idx) => {
              const firstDoc = pkg.readingOrder[0] ?? pkg.docs[0] ?? null;
              const coverUri = coverDataUriOf(pkg, svgDataUris);
              const initiative = initiativeStateOfPackage(stateIndex, pkg);
              const projection = projectInitiativeState(initiative, { stage: pkg.stage });
              const badgeLine =
                projection.source === 'server'
                  ? initiativeStateBadgeLine(projection.state, packageVersionNumber(pkg))
                  : packageBadgeLine(pkg);
              const badgePillClass =
                projection.source === 'server'
                  ? docStatePillClass(projection.state)
                  : STAGE_BADGE_PILL_CLASS;
              const isActive =
                activeFileId !== undefined && pkg.docs.some((d) => d.fileId === activeFileId);
              const leadFile = firstDoc ? fileById.get(firstDoc.fileId) : undefined;
              const fingerprint =
                fingerprints.get(pkg.id) ?? buildPackageVisualFingerprint(pkg, fileById, nowIso);
              const stageAccent = STAGE_ACCENT[pkg.stage];

              return (
                <CardFrame
                  key={pkg.id}
                  data-gallery-card={pkg.id}
                  style={{ '--glx-delay': `${Math.min(idx, 8) * 36}ms` } as React.CSSProperties}
                  onContextMenu={(e) => {
                    if (!onOpenFileContextMenu || !leadFile) return;
                    e.preventDefault();
                    e.stopPropagation();
                    onOpenFileContextMenu(e, {
                      kind: 'file',
                      relativePath: leadFile.relative_path,
                      title: leadFile.title,
                      fileId: leadFile.file_id,
                      revisionId: leadFile.current_revision_id,
                    });
                  }}
                  className={`group glx-card-in relative flex flex-col overflow-hidden rounded-xl border bg-card p-0 text-left shadow-xs hover:border-ring/45 hover:shadow-md motion-safe:transition-all ${
                    isActive
                      ? 'border-[color:var(--accent-iris)] ring-2 ring-[color:var(--accent-iris)]/35'
                      : 'border-border/80'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => firstDoc && onOpenDoc(firstDoc.fileId)}
                    title={`${pkg.name} · ${pkg.stage} · ${pkg.docs.length} 份文档${
                      projection.source === 'server'
                        ? ` · 状态 ${DOC_STATE_LABEL[projection.state]}`
                        : ''
                    }${pkg.lastActivity ? ` · 最近 ${localDay(pkg.lastActivity)}` : ''}`}
                    className="flex min-h-0 flex-1 cursor-pointer flex-col text-left"
                  >
                    <span
                      data-gallery-cover=""
                      className="relative flex h-[132px] w-full shrink-0 flex-col justify-between overflow-hidden border-b border-border/60 p-3"
                      style={{
                        backgroundColor: `color-mix(in srgb, ${stageAccent} 5%, var(--card))`,
                      }}
                    >
                      <span className="relative z-[1] flex items-center justify-between gap-2 min-w-0">
                        {badgeLine ? (
                          <span
                            className={badgePillClass}
                            title={`当前阶段与最新主文档版本号（共 ${pkg.docs.length} 份资料）`}
                          >
                            {badgeLine}
                          </span>
                        ) : (
                          <span className="font-mono text-[10px] leading-none text-muted-foreground whitespace-nowrap">
                            {pkg.stage === '待分类' ? '通用专项' : `${pkg.stage}阶段`}
                          </span>
                        )}
                          <span className="shrink-0 whitespace-nowrap font-mono text-[10px] leading-none tabular-nums text-muted-foreground">
                            {pkg.stage === '待分类' ? '专项' : `${pkg.stage}阶段`}
                          </span>
                      </span>

                      {coverUri ? (
                        <>
                          <span className="relative my-1 flex flex-1 items-center justify-center overflow-hidden rounded-lg border border-border/60 bg-muted/60 p-1">
                            <img
                              src={coverUri}
                              alt=""
                              aria-hidden="true"
                              loading="lazy"
                              className="h-full w-full rounded-[5px] object-contain motion-safe:transition-transform motion-safe:duration-300 group-hover:scale-105 dark:brightness-[0.88] dark:contrast-[1.06]"
                            />
                          </span>
                          <PackageFingerprintVisual
                            pkgId={pkg.id}
                            stage={pkg.stage}
                            fingerprint={fingerprint}
                            compact
                          />
                        </>
                      ) : (
                        <>
                          <PackageFingerprintVisual
                            pkgId={pkg.id}
                            stage={pkg.stage}
                            fingerprint={fingerprint}
                          />
                          <FiveStageRail stage={pkg.stage} />
                        </>
                      )}
                    </span>

                    <span className="flex min-h-0 flex-1 flex-col gap-1 px-3.5 pt-3 pb-2">
                      <span className="flex items-center gap-1.5 min-w-0">
                        <span
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: stageAccent }}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 truncate text-[length:var(--text-item-title)] leading-[var(--lh-item-title)] font-semibold text-foreground group-hover:text-[color:var(--accent-iris-deep)] motion-safe:transition-colors">
                          {pkg.name}
                        </span>
                        {projection.source === 'server' && (
                          <span
                            data-doc-state={projection.state}
                            className={`shrink-0 whitespace-nowrap ${docStatePillClass(projection.state)}`}
                            title={`文档状态：${DOC_STATE_LABEL[projection.state]}`}
                          >
                            {DOC_STATE_LABEL[projection.state]}
                          </span>
                        )}
                      </span>
                      {(() => {
                        const summaryText = pkg.latestConclusion
                          ? pkg.latestConclusion
                          : pkg.docs.length > 0
                            ? `收录 ${pkg.docs
                                .slice(0, 2)
                                .map((d) => d.title)
                                .join('、')}${pkg.docs.length > 2 ? ` 等 ${pkg.docs.length} 份` : ''}`
                            : '暂无文档摘要';
                        return (
                          <span
                            className="line-clamp-1 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-muted-foreground"
                            title={summaryText}
                          >
                            {summaryText}
                          </span>
                        );
                      })()}
                    </span>
                  </button>

                  <div className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/25 px-3.5 py-2 text-[11px] leading-4 font-mono text-muted-foreground tabular-nums">
                    <span
                      data-gallery-meta=""
                      className="flex items-center gap-1.5 min-w-0"
                      title={formatPackageMetaLine(pkg)}
                    >
                      <span className="whitespace-nowrap shrink-0 font-medium text-foreground/85">
                        {fingerprint.docCountLabel}
                      </span>
                      <span aria-hidden="true" className="opacity-35 shrink-0">·</span>
                      <span className="truncate whitespace-nowrap">
                        {fingerprint.updatedRelativeLabel}
                      </span>
                    </span>
                  </div>

                  <span
                    aria-hidden="true"
                    className="glx-t-fade pointer-events-none absolute right-2.5 top-2.5 z-10 rounded-full bg-[color:var(--ink-anchor)] px-2.5 py-0.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium text-[color:var(--paper-on-ink)] opacity-0 shadow-md group-hover:opacity-100"
                  >
                    进入专项 →
                  </span>
                </CardFrame>
              );
            })}
          </div>
        </FramePanel>
      </Frame>

      <ContextCapsuleModal
        isOpen={capsulePreset !== null}
        preset={capsulePreset}
        onClose={() => setCapsulePreset(null)}
        onOpenLocalDoc={onOpenDoc}
      />
    </section>
  );
};

export default TaskPackageGallery;

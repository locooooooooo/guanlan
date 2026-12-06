import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  CalendarDays,
  ChevronLeft,
  ChevronRight,
  FolderGit2,
  Hourglass,
} from 'lucide-react';
import { buildRollingContributionGrid } from '../utils/contributionGraph';
import type { ProjectIterationSummary } from '../utils/projectIteration';
import ContributionHeatmap from './ContributionHeatmap';

export interface HomeProjectSidebarProps {
  summary: ProjectIterationSummary;
  onOpenCalendar?: (date?: string) => void;
  onOpenPanorama?: () => void;
}

function compactPathTail(rawPath: string): string {
  const clean = rawPath.replace(/[\\/]+$/, '');
  if (clean.length <= 28) return clean;
  const parts = clean.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 2) return clean;
  return `…/${parts.slice(-2).join('/')}`;
}

/** 首页左侧项目与迭代周期轻侧栏：低干扰呈现当前项目归属、已迭代跨度、活跃天数与近 12 周贡献热力图。 */
export const HomeProjectSidebar: React.FC<HomeProjectSidebarProps> = ({
  summary,
  onOpenCalendar,
  onOpenPanorama,
}) => {
  const [collapsed, setCollapsed] = useState(false);

  const pulseModel = useMemo(() => {
    const dayMap = new Map(Object.entries(summary.activityByDay));
    return buildRollingContributionGrid({
      dayMap,
      weeks: 12,
      todayStr: summary.todayDay,
      hiddenDaysCount: summary.hiddenDaysCount,
    });
  }, [summary.activityByDay, summary.todayDay, summary.hiddenDaysCount]);

  if (collapsed) {
    return (
      <aside
        aria-label="当前项目与迭代周期"
        data-home-project-sidebar="collapsed"
        className="hidden lg:flex shrink-0 flex-col items-center justify-center pl-3 py-6"
      >
        <button
          type="button"
          data-home-sidebar-toggle=""
          onClick={() => setCollapsed(false)}
          title={`展开项目侧栏（${summary.projectName} · 记录跨度 ${summary.durationLabel}）`}
          className="group flex cursor-pointer flex-col items-center gap-2 rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/80 px-2 py-3 text-[color:var(--ink-soft)] shadow-xs backdrop-blur hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
        >
          <ChevronRight className="size-3.5" aria-hidden="true" />
          <span className="font-mono text-[10.5px] font-medium tabular-nums [writing-mode:vertical-rl]">
            {summary.projectName}
          </span>
          {summary.spanDays > 0 && (
            <span className="rounded-full bg-[color:color-mix(in_srgb,var(--accent-iris)_12%,transparent)] px-1 py-1 font-mono text-[9.5px] tabular-nums text-[color:var(--accent-iris-deep)] [writing-mode:vertical-rl]">
              {summary.durationLabel}
            </span>
          )}
        </button>
      </aside>
    );
  }

  return (
    <aside
      aria-label="当前项目与迭代周期"
      data-home-project-sidebar="expanded"
      className="hidden lg:flex w-[236px] shrink-0 flex-col justify-center pl-4 pr-1 py-6"
    >
      <div className="rounded-2xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)]/72 p-4 shadow-[var(--depth-2-shadow)] backdrop-blur-sm opacity-90 hover:opacity-100 motion-safe:transition-opacity">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 text-[10.5px] font-medium tracking-wide text-[color:var(--ink-faint)]">
              <FolderGit2 className="size-3 shrink-0 text-[color:var(--accent-iris-deep)]" aria-hidden="true" />
              <span>当前项目</span>
            </div>
            <h2
              data-home-sidebar-project=""
              title={summary.projectName}
              className="mt-1 truncate text-[15px] font-semibold tracking-tight text-[color:var(--ink-strong)]"
            >
              {summary.projectName}
            </h2>
            {summary.rootPath && (
              <p
                title={summary.rootPath}
                className="mt-0.5 truncate font-mono text-[10px] text-[color:var(--ink-faint)]"
              >
                {compactPathTail(summary.rootPath)}
              </p>
            )}
          </div>
          <button
            type="button"
            data-home-sidebar-toggle=""
            onClick={() => setCollapsed(true)}
            aria-label="收起项目信息侧栏"
            title="收起侧栏，聚焦主舞台"
            className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[color:var(--ink-faint)] hover:bg-accent/70 hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
          >
            <ChevronLeft className="size-3.5" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-3.5 rounded-xl bg-[color:var(--depth-2-bg)]/90 px-3 py-2.5 border border-[color:var(--glass-hairline)]/80">
          <div className="flex items-center justify-between gap-2 text-[10.5px] text-[color:var(--ink-faint)]">
            <span className="inline-flex items-center gap-1" title="已载入记录从第一天到最近一天的跨度，含首尾两天">
              <Hourglass className="size-3 text-[color:var(--accent-iris-deep)]" aria-hidden="true" />
              记录跨度
            </span>
            {summary.latestDay && (
              <span className="font-mono text-[10px] tabular-nums">
                近更 {summary.latestDay.slice(5)}
              </span>
            )}
          </div>
          <div
            data-home-iteration-duration=""
            className="mt-1 font-serif-claude text-[24px] leading-tight font-bold tracking-tight text-[color:var(--ink-strong)] tabular-nums"
          >
            {summary.durationLabel}
          </div>
          <p
            data-home-iteration-since=""
            className="mt-1 font-mono text-[10.5px] text-[color:var(--ink-soft)] tabular-nums"
          >
            {summary.startedDay
              ? `始于 ${summary.startedDay} · 活跃 ${summary.activeDaysCount} 天`
              : '等待首次迭代沉淀'}
          </p>
        </div>

        <dl className="mt-3 grid grid-cols-2 gap-2">
          <div className="rounded-lg bg-muted/40 px-2.5 py-2">
            <dt className="text-[10px] text-[color:var(--ink-faint)]">累计沉淀</dt>
            <dd className="mt-0.5 font-mono text-[12.5px] font-semibold text-[color:var(--ink-strong)] tabular-nums">
              {summary.totalEvents} <span className="text-[10px] font-normal text-[color:var(--ink-soft)]">条</span>
            </dd>
          </div>
          <div className="rounded-lg bg-muted/40 px-2.5 py-2">
            <dt className="text-[10px] text-[color:var(--ink-faint)]">
              {summary.pendingDecisionCount > 0 ? '待拍板' : '已定案'}
            </dt>
            <dd
              className={`mt-0.5 font-mono text-[12.5px] font-semibold tabular-nums ${
                summary.pendingDecisionCount > 0
                  ? 'text-[color:var(--stage-ink-decision-text)]'
                  : 'text-[color:var(--ink-strong)]'
              }`}
            >
              {summary.pendingDecisionCount > 0
                ? summary.pendingDecisionCount
                : summary.resolvedDecisionCount}{' '}
              <span className="text-[10px] font-normal text-[color:var(--ink-soft)]">项</span>
            </dd>
          </div>
          <div className="rounded-lg bg-muted/40 px-2.5 py-2">
            <dt className="text-[10px] text-[color:var(--ink-faint)]">业务文档</dt>
            <dd className="mt-0.5 font-mono text-[12.5px] font-semibold text-[color:var(--ink-strong)] tabular-nums">
              {summary.docCount} <span className="text-[10px] font-normal text-[color:var(--ink-soft)]">份</span>
            </dd>
          </div>
          <div className="rounded-lg bg-muted/40 px-2.5 py-2">
            <dt className="text-[10px] text-[color:var(--ink-faint)]">工程源码</dt>
            <dd className="mt-0.5 font-mono text-[12.5px] font-semibold text-[color:var(--ink-strong)] tabular-nums">
              {summary.codeCount} <span className="text-[10px] font-normal text-[color:var(--ink-soft)]">份</span>
            </dd>
          </div>
        </dl>

        <div className="mt-3.5 pt-3 border-t border-[color:var(--glass-hairline)]/80">
          <div className="flex items-center justify-between text-[10px] text-[color:var(--ink-faint)] mb-1.5">
            <span>近 12 周活跃</span>
            <span className="font-mono tabular-nums">
              {pulseModel.activeDays > 0 ? `活跃 ${pulseModel.activeDays} 天` : '近期静默'}
            </span>
          </div>
          <div data-home-sidebar-pulse="">
            <ContributionHeatmap
              model={pulseModel}
              variant="compact"
              onSelectDate={onOpenCalendar ? (date) => onOpenCalendar(date) : undefined}
            />
          </div>
          {pulseModel.activeDays === 0 && summary.latestDay && onOpenCalendar && (
            <button
              type="button"
              data-home-sidebar-jump-latest={summary.latestDay}
              onClick={() => onOpenCalendar(summary.latestDay!)}
              className="mt-1.5 inline-flex cursor-pointer items-center gap-1 font-mono text-[10px] text-[color:var(--accent-iris-deep)] hover:underline underline-offset-4 tabular-nums"
            >
              <span>最近活跃 {summary.latestDay}</span>
              <ArrowRight className="size-2.5" aria-hidden="true" />
            </button>
          )}
        </div>

        {(onOpenCalendar || onOpenPanorama) && (
          <div className="mt-3.5 pt-2.5 border-t border-[color:var(--glass-hairline)]/80 flex items-center justify-between gap-2">
            {onOpenCalendar && (
              <button
                type="button"
                data-home-sidebar-open-calendar=""
                onClick={() => onOpenCalendar()}
                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-[color:var(--accent-iris-deep)] hover:underline underline-offset-4"
              >
                <CalendarDays className="size-3" aria-hidden="true" />
                <span>日历记录</span>
                <ArrowRight className="size-2.5" aria-hidden="true" />
              </button>
            )}
            {onOpenPanorama && (
              <button
                type="button"
                onClick={onOpenPanorama}
                className="cursor-pointer text-[11px] text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
              >
                星图
              </button>
            )}
          </div>
        )}
      </div>
    </aside>
  );
};

export default HomeProjectSidebar;

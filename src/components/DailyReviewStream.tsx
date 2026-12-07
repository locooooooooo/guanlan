import React, { useEffect, useRef, useState } from 'react';
import { Brain, ChevronDown, Scale, Zap } from 'lucide-react';
import type { DispatchSummaryDto } from '../services/apiTypes';
import type { DailyReviewDay, DailyReviewUnit } from '../utils/dailyReview';
import {
  DAILY_REVIEW_GAP_THRESHOLD_DAYS,
  dailyTrackCountsLine,
  dayGapBetween,
} from '../utils/dailyReview';
import { groupAcceptedDispatchesByLocalDay } from '../utils/dispatchReview';
import { STAGE_ACCENT } from '../utils/taskPackages';
import { Button } from './ui/primitives';

interface DailyReviewStreamProps {
  days: DailyReviewDay[];
  defaultExpandedKeys?: string[];
  loadingPage?: boolean;
  hasMore?: boolean;
  onLoadMore?: () => void;
  onRefresh?: () => void;
  unit: DailyReviewUnit;
  onOpenFile: (fileId: string, revisionId: string) => void;
  onOpenDecision: (decisionId: string) => void;
  onJumpToStarMap?: (day: string) => void;
  acceptedDispatches?: readonly DispatchSummaryDto[];
  onInspectDispatch?: (dispatchId: string) => void;
}

function TrackCountChip(props: {
  icon: React.ReactNode;
  tone: string;
  count: number;
  label: string;
}) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full bg-muted/40 px-1.5 py-0.5 text-[10.5px] leading-none tabular-nums text-[color:var(--ink-soft)]">
      <span aria-hidden="true" style={{ color: props.tone, display: 'inline-flex' }}>
        {props.icon}
      </span>
      {props.label} <span className="font-mono">{props.count}</span>
    </span>
  );
}

/**
 * 每日脉络（L2 叙事层）：收起态每天一条横向摘要条（日期 · 当日主题词 ·
 * 迭代/拍板/记忆三计数），展开后按「迭代包 / 人类决策 / 记忆演进」
 * 三类语义卡纵向铺开，卡面不超过两行；证据一律走「查看证据」滑出原文。
 * defaultExpandedKeys 供 SSR 锚定与深链指定初始展开日；未指定时默认展开
 * 最近活跃日（days[0]，按修订时间降序），其余日仍收起。
 */
export const DailyReviewStream: React.FC<DailyReviewStreamProps> = ({
  days,
  defaultExpandedKeys,
  loadingPage = false,
  hasMore = false,
  onLoadMore,
  onRefresh,
  unit,
  onOpenFile,
  onOpenDecision,
  onJumpToStarMap,
  acceptedDispatches = [],
  onInspectDispatch,
}) => {
  const acceptedByDay = groupAcceptedDispatchesByLocalDay(acceptedDispatches);
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(
    () => new Set(defaultExpandedKeys ?? (days[0] ? [days[0].key] : []))
  );
  const autoExpandedRef = useRef(false);
  useEffect(() => {
    if (autoExpandedRef.current || days.length === 0) return;
    autoExpandedRef.current = true;
    if (defaultExpandedKeys && defaultExpandedKeys.length > 0) return;
    setExpandedKeys((prev) => (prev.size > 0 ? prev : new Set([days[0].key])));
  }, [days, defaultExpandedKeys]);
  const toggleDay = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (days.length === 0) {
    return (
      <div className="flex flex-1 items-center justify-center p-8">
        <div className="max-w-md text-center space-y-2">
          <p className="text-sm text-[color:var(--ink-soft)]">
            {loadingPage ? '正在读取事件流…' : '当前窗口内暂无可复盘的事件。'}
          </p>
          {onRefresh && !loadingPage && (
            <Button variant="secondary" size="sm" onClick={onRefresh}>
              刷新事件流
            </Button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl space-y-2.5 px-4 pb-16 pt-5 sm:px-6">
      {days.map((day, dayIdx) => {
        const expanded = expandedKeys.has(day.key);
        const gapDays =
          dayIdx > 0 && unit === 'day'
            ? dayGapBetween(days[dayIdx - 1].key, day.key)
            : null;
        return (
          <React.Fragment key={day.key}>
            {gapDays !== null && gapDays > DAILY_REVIEW_GAP_THRESHOLD_DAYS && (
              <div
                role="separator"
                aria-label={`两个活跃日之间空缺 ${gapDays} 天`}
                data-review-gap={gapDays}
                className="flex items-center gap-3 py-1"
              >
                <span aria-hidden="true" className="h-px flex-1 bg-[color:var(--glass-hairline)]" />
                <span className="whitespace-nowrap text-[10.5px] leading-none text-[color:var(--ink-faint)]">
                  空缺 {gapDays} 天
                </span>
                <span aria-hidden="true" className="h-px flex-1 bg-[color:var(--glass-hairline)]" />
              </div>
            )}
          <section
            data-review-day={day.key}
            className="overflow-hidden rounded-xl bg-card shadow-[var(--depth-2-shadow)]"
          >
            <button
              type="button"
              data-review-day-bar=""
              aria-expanded={expanded}
              onClick={() => toggleDay(day.key)}
              className="flex w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5 text-left hover:bg-muted/30 motion-safe:transition-colors"
            >
              <span className="w-[76px] shrink-0 font-mono text-[11.5px] tabular-nums font-semibold text-[color:var(--ink-strong)]">
                {unit === 'week' ? day.label : day.label.slice(5)}
              </span>
              <span className="min-w-0 flex-1 truncate text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-strong)]">
                {day.theme}
              </span>
              <span className="flex shrink-0 items-center gap-1">
                <TrackCountChip
                  icon={<Zap className="size-3" />}
                  tone="var(--sem-iteration)"
                  count={day.iterationEventCount}
                  label="迭代"
                />
                <TrackCountChip
                  icon={<Scale className="size-3" />}
                  tone="var(--sem-decision)"
                  count={day.decisionEventCount}
                  label="拍板"
                />
                <TrackCountChip
                  icon={<Brain className="size-3" />}
                  tone="var(--sem-memory)"
                  count={day.memoryEventCount}
                  label="记忆"
                />
              </span>
              {onJumpToStarMap && (
                <span
                  role="button"
                  tabIndex={0}
                  data-review-day-starmap={day.key}
                  onClick={(e) => {
                    e.stopPropagation();
                    onJumpToStarMap(day.key);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      onJumpToStarMap(day.key);
                    }
                  }}
                  title="在全局星图中定位这一天"
                  className="hidden shrink-0 cursor-pointer rounded-full border border-border/70 px-2 py-0.5 text-[10.5px] leading-none text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)] sm:inline-block"
                >
                  星图
                </span>
              )}
              <ChevronDown
                className={`size-3.5 shrink-0 text-[color:var(--ink-faint)] motion-safe:transition-transform ${expanded ? 'rotate-180' : ''}`}
                aria-hidden="true"
              />
            </button>

            {expanded && (
              <div
                data-review-day-detail=""
                className="space-y-3 bg-[color:var(--depth-1-bg)]/35 px-4 py-3"
              >
                {day.iterations.length === 0 &&
                  day.decisions.length === 0 &&
                  day.memory.length === 0 &&
                  (acceptedByDay[day.key]?.length ?? 0) === 0 && (
                    <p className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]">
                      当日仅有静默目录或噪音文件的变动，无复盘条目。
                    </p>
                  )}

                {(day.iterations.length > 0 || (acceptedByDay[day.key]?.length ?? 0) > 0) && (
                  <div className="space-y-1.5 border-l-[3px] border-l-[color:var(--sem-iteration)] pl-2.5">
                    <p className="flex items-center gap-1.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.14em] text-[color:var(--sem-iteration-ink)]">
                      <Zap className="size-3" aria-hidden="true" />
                      迭代包
                    </p>
                    {(acceptedByDay[day.key] ?? []).map((disp) => (
                      <div
                        key={`day-disp-${disp.dispatch_id}`}
                        data-review-dispatch-item={disp.dispatch_id}
                        className="rounded-xl bg-[color:var(--depth-1-bg)] px-3 py-2 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] font-semibold text-[color:var(--accent-iris-deep)]">
                              {disp.dispatch_id}
                            </span>
                            <span className="text-[length:var(--text-ui-body)] font-semibold text-[color:var(--ink-strong)] truncate">
                              {disp.title}
                            </span>
                          </div>
                          <p className="text-[11px] text-[color:var(--ink-soft)]">
                            {disp.delivery_summary || `已验收合入（涉及 ${disp.changed_paths.length} 项改动）`}
                          </p>
                        </div>
                        {onInspectDispatch && (
                          <button
                            type="button"
                            onClick={() => onInspectDispatch(disp.dispatch_id)}
                            className="cursor-pointer shrink-0 rounded-full border border-border/70 px-2.5 py-0.5 text-[11px] text-[color:var(--ink-strong)] hover:border-[color:var(--btn-secondary-border-hover)]"
                          >
                            回看验看台
                          </button>
                        )}
                      </div>
                    ))}
                    {day.iterations.map((pkg) => (
                      <div
                        key={pkg.packageId}
                        data-review-iteration={pkg.packageId}
                        className="rounded-xl bg-[color:var(--depth-1-bg)] px-3 py-2"
                      >
                        <div className="flex items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full"
                            style={{ backgroundColor: STAGE_ACCENT[pkg.stage] }}
                          />
                          <span className="min-w-0 flex-1 truncate text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-semibold text-[color:var(--ink-strong)]">
                            {pkg.name}
                          </span>
                          <span className="shrink-0 whitespace-nowrap rounded-full bg-muted px-2 py-0.5 text-[10.5px] leading-none text-[color:var(--ink-soft)]">
                            涉及 {pkg.fileCount} 份文件
                          </span>
                        </div>
                        {pkg.headline && (
                          <p className="mt-1 line-clamp-2 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)]">
                            {pkg.headline}
                          </p>
                        )}
                        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                          {pkg.files.map((file) => (
                            <button
                              key={file.fileId}
                              type="button"
                              data-review-evidence-file={file.fileId}
                              disabled={!file.revisionId}
                              onClick={() => file.revisionId && onOpenFile(file.fileId, file.revisionId)}
                              title={file.revisionId ? `查看记录版本 · ${file.title}` : `${file.title} · 未记录版本`}
                              className="max-w-[240px] cursor-pointer truncate rounded-full border border-border/60 bg-muted/35 px-2 py-0.5 text-[10.5px] leading-none text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:border-[color:var(--btn-secondary-border-hover)] disabled:cursor-default"
                            >
                              {file.title}
                              {!file.revisionId && ' · 未记录版本'}
                            </button>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {day.decisions.length > 0 && (
                  <div className="space-y-1.5 border-l-[3px] border-l-[color:var(--sem-decision)] pl-2.5">
                    <p className="flex items-center gap-1.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.14em] text-[color:var(--sem-decision-ink)]">
                      <Scale className="size-3" aria-hidden="true" />
                      人类决策
                    </p>
                    {day.decisions.map((d) => (
                      <div
                        key={d.decisionId}
                        data-review-decision={d.decisionId}
                        className="flex flex-wrap items-center gap-2 rounded-xl bg-[color:var(--depth-1-bg)] px-3 py-2"
                      >
                        {d.code && (
                          <span className="shrink-0 rounded bg-[color:color-mix(in_srgb,var(--sem-decision)_14%,transparent)] px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-semibold text-[color:var(--sem-decision-ink)]">
                            {d.code}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 truncate text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-strong)]">
                          {d.question}
                        </span>
                        {d.status && (
                          <span className="shrink-0 text-[10.5px] leading-none text-[color:var(--ink-soft)]">
                            {d.status}
                          </span>
                        )}
                        <button
                          type="button"
                          data-review-evidence-decision={d.decisionId}
                          onClick={() => onOpenDecision(d.decisionId)}
                          className="shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] leading-none font-medium text-[color:var(--sem-decision-ink)] hover:underline"
                        >
                          查看证据
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {day.memory.length > 0 && (
                  <div className="space-y-1.5 border-l-[3px] border-l-[color:var(--sem-memory)] pl-2.5">
                    <p className="flex items-center gap-1.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.14em] text-[color:var(--sem-memory-ink)]">
                      <Brain className="size-3" aria-hidden="true" />
                      记忆演进
                    </p>
                    {day.memory.map((m) => (
                      <div
                        key={m.fileId}
                        data-review-memory={m.fileId}
                        className="flex flex-wrap items-center gap-2 rounded-xl bg-[color:var(--depth-1-bg)] px-3 py-2"
                      >
                        <span className="min-w-0 flex-1 truncate text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-strong)]">
                          {m.title} 更新
                        </span>
                        <span className="shrink-0 text-[10.5px] leading-none text-[color:var(--ink-faint)]">
                          记忆载体
                        </span>
                        <button
                          type="button"
                          data-review-evidence-memory={m.fileId}
                          disabled={!m.revisionId}
                          onClick={() => m.revisionId && onOpenFile(m.fileId, m.revisionId)}
                          className="shrink-0 cursor-pointer rounded-full px-2 py-0.5 text-[10.5px] leading-none font-medium text-[color:var(--sem-memory-ink)] enabled:hover:underline disabled:cursor-default"
                        >
                          {m.revisionId ? '查看记录版本' : '未记录版本'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>
          </React.Fragment>
        );
      })}

      {hasMore && onLoadMore && (
        <div className="flex justify-center pt-2">
          <Button variant="secondary" size="sm" disabled={loadingPage} onClick={onLoadMore}>
            {loadingPage ? '加载中…' : '加载更早'}
          </Button>
        </div>
      )}
      <p className="pt-1 text-center text-[11px] leading-none text-[color:var(--ink-faint)]">
        {dailyTrackCountsLine({
          iterationEventCount: days.reduce((s, d) => s + d.iterationEventCount, 0),
          decisionEventCount: days.reduce((s, d) => s + d.decisionEventCount, 0),
          memoryEventCount: days.reduce((s, d) => s + d.memoryEventCount, 0),
        })}{' '}
        · 窗口内合计
      </p>
    </div>
  );
};

export default DailyReviewStream;

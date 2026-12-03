import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ClipboardList, Scale } from 'lucide-react';
import type { DecisionAssertion, DecisionSourceEvidence } from '../types/guanlan';
import { formatOfficeAnchorLabel, pickPrimaryOfficeEvidence } from '../utils/officeAnchor';
import { formatPdfAnchorLabel, pickPrimaryPdfEvidence } from '../utils/pdfAnchor';
import {
  DECISION_STATUS_CONFIRMED,
  DECISION_STATUS_CONFLICT,
  DECISION_STATUS_PENDING,
  DECISION_STATUS_REJECTED,
  DECISION_STATUS_SHELVED,
  DECISION_STATUS_SUPERSEDED,
  unresolvedDecisionCount,
} from '../utils/stateProjection';
import { cleanDisplayText } from '../utils/displayText';
import { formatLocalDateTime } from '../utils/timeFormat';
import { buildDecisionRadarView, compareBlockedImpact, decisionSourceVersionLabel, type RadarViewMode } from '../utils/decisionLists';
import QuickResolveForm from './QuickResolveForm';

function sourceLocation(source: DecisionSourceEvidence): string {
  const anchor = source.officeAnchor ? formatOfficeAnchorLabel(source.officeAnchor)
    : source.pdfAnchor ? formatPdfAnchorLabel(source.pdfAnchor)
    : source.lineStart > 0 ? `第 ${source.lineStart} 行` : '';
  return [decisionSourceVersionLabel(source), anchor].filter(Boolean).join(' · ');
}

interface DecisionRadarProps {
  decisions: DecisionAssertion[];
  unresolvedTotal?: number | null;
  onOpenDecision: (decisionId: string, targetEvidence?: DecisionSourceEvidence) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  openSignal?: number;
  onOpenReviewBoard?: () => void;
  reviewBoardAttentionCount?: number;
}

const RADAR_VIEW_OPTIONS: readonly { id: RadarViewMode; label: string; hint: string }[] = [
  { id: 'priority', label: '按优先级', hint: '先核对来源冲突，再看阻塞项数。影响相同时先看等待更久的决定。' },
  { id: 'doc', label: '按文档', hint: '同一份证据原文里的决策归到一组' },
  { id: 'review', label: '批阅', hint: '只看未决项，逐条拍板' },
];

const STATUS_TEXT_COLORS: Record<string, string> = {
  [DECISION_STATUS_PENDING]: 'text-[color:var(--stage-ink-decision-text)]',
  [DECISION_STATUS_CONFLICT]: 'text-[color:var(--stage-ink-anomaly-text)]',
  [DECISION_STATUS_CONFIRMED]: 'text-[color:var(--stage-ink-deliver-text)]',
  [DECISION_STATUS_REJECTED]: 'text-[color:var(--ink-soft)]',
  [DECISION_STATUS_SHELVED]: 'text-[color:var(--ink-soft)]',
  [DECISION_STATUS_SUPERSEDED]: 'text-[color:var(--ink-soft)]',
  '未知': 'text-[color:var(--ink-soft)]',
};

const Disclosure: React.FC<{
  title: string;
  items: DecisionAssertion[];
  emptyText: string;
  renderRow: (decision: DecisionAssertion) => React.ReactNode;
}> = ({ title, items, emptyText, renderRow }) => {
  const [open, setOpen] = useState(false);
  const sorted = useMemo(() => open ? [...items].sort(compareBlockedImpact) : [], [open, items]);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="w-full flex items-center justify-between px-1 py-1 rounded text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] transition-colors"
      >
        <span className="flex items-center gap-1">
          <ChevronDown
            className={`w-3 h-3 shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}
          />
          <span>{title}</span>
        </span>
        <span className="font-mono text-[length:var(--text-micro)] tabular-nums text-[color:var(--ink-soft)]">{items.length}</span>
      </button>
      {open && (
        <div className="mt-1 space-y-1">
          {sorted.length > 0 ? sorted.map((decision) => renderRow(decision)) : (
            <p className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">{emptyText}</p>
          )}
        </div>
      )}
    </div>
  );
};

export const DecisionRadar: React.FC<DecisionRadarProps> = ({
  decisions,
  unresolvedTotal,
  onOpenDecision,
  onQuickResolved,
  openSignal,
  onOpenReviewBoard,
  reviewBoardAttentionCount = 0,
}) => {
  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<RadarViewMode>('priority');
  const [quickResolveLine, setQuickResolveLine] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (openSignal !== undefined && openSignal > 0) setOpen(true);
  }, [openSignal]);

  useEffect(() => {
    if (!open) return;
    const handleDocMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleDocMouseDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleDocMouseDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const loadedUnresolvedCount = useMemo(() => unresolvedDecisionCount(decisions), [decisions]);
  const view = useMemo(
    () => open ? buildDecisionRadarView(decisions, viewMode) : null,
    [open, decisions, viewMode]
  );
  const countIsLowerBound =
    typeof unresolvedTotal === 'number' && unresolvedTotal > loadedUnresolvedCount;
  const unresolvedCountLabel = countIsLowerBound
    ? `${loadedUnresolvedCount}+`
    : `${loadedUnresolvedCount}`;
  const renderRow = (dec: DecisionAssertion, groupPath?: string) => {
    const sources = groupPath === undefined ? dec.evidences : dec.evidences.filter((source) => source.relative_path === groupPath);
    const readable = sources.filter((source) => source.file_id && source.revision_id);
    const firstEvidence = readable[0];
    const officeEvidence = pickPrimaryOfficeEvidence({ evidences: readable });
    const pdfEvidence = pickPrimaryPdfEvidence({ evidences: readable });
    const hasEvidence = Boolean(firstEvidence);
    const canResolve = onQuickResolved && firstEvidence && firstEvidence === dec.evidences[0] &&
      (dec.status === DECISION_STATUS_PENDING || dec.status === DECISION_STATUS_CONFLICT);
    const target = firstEvidence ? `${firstEvidence.relative_path} · ${sourceLocation(firstEvidence)}` : '';
    const officeLabel = officeEvidence?.officeAnchor
      ? formatOfficeAnchorLabel(officeEvidence.officeAnchor)
      : '';
    const pdfLabel = pdfEvidence?.pdfAnchor
      ? formatPdfAnchorLabel(pdfEvidence.pdfAnchor)
      : '';
    const leftAccent =
      dec.status === DECISION_STATUS_CONFLICT
        ? 'border-l-[color:var(--stage-ink-anomaly)]'
        : dec.status === DECISION_STATUS_PENDING
          ? 'border-l-[color:var(--stage-ink-decision)]'
          : dec.status === DECISION_STATUS_CONFIRMED
            ? 'border-l-[color:var(--stage-ink-deliver)]'
            : 'border-l-[color:var(--ink-faint)]';
    return (
      <div
        key={dec.decision_id}
        className={`relative rounded-[10px] border border-l-[3px] ${leftAccent} motion-safe:transition-all ${
          hasEvidence
            ? 'bg-card border-[color:var(--glass-hairline)] shadow-[0_1px_3px_rgba(38,36,61,0.04)] hover:border-[color:var(--btn-secondary-border-hover)] hover:shadow-[0_6px_16px_-4px_rgba(74,62,148,0.12)] hover:[transform:translateY(-1px)]'
            : 'bg-card/60 border-[color:var(--glass-hairline)] opacity-60'
        }`}
      >
        <button
          type="button"
          disabled={!hasEvidence}
          title={
            hasEvidence
              ? `跳到首条证据原文：${target}`
              : '无证据可跳转（该决策尚未解析到可定位的来源行）'
          }
          onClick={() => {
            if (!hasEvidence) return;
            onOpenDecision(dec.decision_id, firstEvidence);
            setOpen(false);
          }}
          className={`w-full text-left px-3 py-2.5 ${canResolve ? 'pr-16' : ''} ${hasEvidence ? 'cursor-pointer' : 'cursor-not-allowed'}`}
        >
          <div className="flex items-start gap-2">
            <span
              className={`shrink-0 mt-0.5 rounded px-1.5 py-0.5 font-mono text-[10.5px] leading-none font-semibold ${
                dec.code === 'P0'
                  ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-anomaly)_14%,transparent)] text-[color:var(--stage-ink-anomaly-text)]'
                  : dec.code === 'P1'
                    ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_14%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                    : 'bg-[color:color-mix(in_srgb,var(--accent-iris)_12%,transparent)] text-[color:var(--accent-iris-ink)]'
              }`}
            >
              {dec.code}
            </span>
            <span className="flex-1 min-w-0 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] font-medium text-[color:var(--ink-strong)] line-clamp-2">
              {cleanDisplayText(dec.question) || dec.question}
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[length:var(--text-micro)] text-[color:var(--ink-soft)] tabular-nums">
            <span className={`font-medium ${STATUS_TEXT_COLORS[dec.status] ?? 'text-[color:var(--ink-soft)]'}`}>
              {dec.status}
            </span>
            <span aria-hidden="true" className="opacity-35">·</span>
            <span>证据 {sources.length}</span>
            {groupPath !== undefined && sources.length === 1 && firstEvidence && (
              <span className="break-all">· {sourceLocation(firstEvidence)}
                {firstEvidence.claimedStatus !== dec.status && ` · 原文记为${firstEvidence.claimedStatus}`}
              </span>
            )}
            {dec.impactBlocked.length > 0 && <span>· 阻塞 {dec.impactBlocked.length} 项</span>}
            {!hasEvidence && <span className="text-[color:var(--ink-soft)]">· 无证据可跳转</span>}
          </div>
        </button>
        {canResolve && (
          <button
            type="button"
            data-quick-resolve-toggle={dec.decision_id}
            aria-expanded={quickResolveLine === dec.decision_id}
            onClick={() => setQuickResolveLine((prev) => prev === dec.decision_id ? null : dec.decision_id)}
            className="absolute right-3 top-2.5 cursor-pointer rounded-full border border-[color:var(--btn-secondary-border)] bg-card px-2 py-1 text-[11px] leading-none font-medium text-[color:var(--sem-decision-ink)] hover:border-[color:var(--btn-secondary-border-hover)]"
          >拍板</button>
        )}
        {sources.length > 1 && (
          <details className="mx-3 mb-2 border-t border-border/65 pt-1.5 text-xs">
            <summary className="cursor-pointer py-0.5 font-medium text-[color:var(--accent-iris-deep)]">逐条核对来源（{sources.length}）</summary>
            <ul className="mt-1 space-y-1">
              {sources.map((source) => (
                  <li key={source.source_id}>
                    <button
                      type="button"
                      disabled={!source.file_id || !source.revision_id}
                      onClick={() => { onOpenDecision(dec.decision_id, source); setOpen(false); }}
                      className="w-full rounded-md px-2 py-1.5 text-left hover:bg-muted/65 disabled:text-muted-foreground"
                    >
                      <span className="block break-all">{groupPath === undefined && `${source.relative_path || '来源路径未知'} · `}{sourceLocation(source)}</span>
                      <span className="block text-[11px] text-muted-foreground">{source.claimedStatus}{source.observed_at && ` · 采集于 ${formatLocalDateTime(source.observed_at)}`}</span>
                    </button>
                  </li>
              ))}
            </ul>
          </details>
        )}
        {officeEvidence && officeLabel && (
          <div className="px-3 pb-2 -mt-1 flex items-center">
            <button
              type="button"
              onClick={() => {
                onOpenDecision(dec.decision_id, officeEvidence);
                setOpen(false);
              }}
              title={`一键直达 Office 证据：${officeEvidence.relative_path}#${officeLabel}`}
              className="inline-flex items-center gap-1 rounded-full bg-[color:color-mix(in_srgb,var(--accent-iris)_11%,transparent)] hover:bg-[color:color-mix(in_srgb,var(--accent-iris)_19%,transparent)] px-2 py-0.5 font-mono text-[10.5px] text-[color:var(--accent-iris-ink)] cursor-pointer transition-colors"
            >
              <span>直达表/段：{officeLabel}</span>
            </button>
          </div>
        )}
        {pdfEvidence && pdfLabel && (
          <div className="px-3 pb-2 -mt-1 flex items-center">
            <button
              type="button"
              onClick={() => {
                onOpenDecision(dec.decision_id, pdfEvidence);
                setOpen(false);
              }}
              title={`一键直达 PDF 页码证据：${pdfEvidence.relative_path}#page=${pdfEvidence.pdfAnchor?.page}`}
              className="inline-flex items-center gap-1 rounded-full bg-[color:color-mix(in_srgb,var(--accent-iris)_11%,transparent)] hover:bg-[color:color-mix(in_srgb,var(--accent-iris)_19%,transparent)] px-2 py-0.5 font-mono text-[10.5px] text-[color:var(--accent-iris-ink)] cursor-pointer transition-colors"
            >
              <span>直达页：{pdfLabel}</span>
            </button>
          </div>
        )}
        {canResolve && quickResolveLine === dec.decision_id && (
          <QuickResolveForm
            decision={dec}
            decisions={decisions}
            onQuickResolved={(p) => {
              onQuickResolved(p);
              setQuickResolveLine(null);
              setOpen(false);
            }}
          />
        )}
      </div>
    );
  };

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-label={`未决决策 ${unresolvedCountLabel}`}
        title={
          loadedUnresolvedCount > 0
            ? `有 ${unresolvedCountLabel} 项待拍板决策 · 点击查看证据原文${
                reviewBoardAttentionCount > 0 ? `（批阅看板另有 ${reviewBoardAttentionCount} 项待关注）` : ''
              }`
            : '未决决策（当前 0 项）· 点击查看已定案决策'
        }
        className={`glx-pill-tactile h-[var(--ctl-h-sm)] px-2.5 rounded-[var(--r-pill)] border flex items-center gap-1.5 whitespace-nowrap cursor-pointer ${
          loadedUnresolvedCount > 0
            ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_14%,var(--card))] border-[color:color-mix(in_srgb,var(--stage-ink-decision)_45%,transparent)] text-[color:var(--stage-ink-decision-text)] hover:border-[color:color-mix(in_srgb,var(--stage-ink-decision)_70%,transparent)] shadow-[0_2px_8px_-2px_rgba(168,118,43,0.22)]'
            : 'bg-transparent border-transparent text-[color:var(--ink-faint)] hover:text-[color:var(--ink-strong)] hover:bg-accent'
        }`}
      >
        {loadedUnresolvedCount > 0 ? (
          <span
            aria-hidden="true"
            className="glx-live-dot size-1.5 shrink-0 rounded-full bg-[color:var(--stage-ink-decision)] text-[color:var(--stage-ink-decision)]"
          />
        ) : (
          <Scale className="w-3 h-3 shrink-0 opacity-75" />
        )}
        <span className="hidden lg:inline text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium">
          {loadedUnresolvedCount > 0 ? '待拍板' : '决策'}
        </span>
        <span className="font-mono text-[length:var(--text-micro)] font-semibold tabular-nums">
          {unresolvedCountLabel}
        </span>
        <ChevronDown
          className={`w-3 h-3 shrink-0 motion-safe:transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {view && (
        <div
          role="region"
          aria-label="未决决策面板"
          data-esc-layer="open"
          className="glass-pop glx-popover-in absolute right-0 top-full mt-2 w-[392px] max-h-[70vh] overflow-y-auto rounded-[16px] z-50 p-3.5 space-y-2.5"
        >
          <div className="flex items-baseline justify-between gap-2 px-1 pb-1.5">
            <span className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-semibold text-[color:var(--ink-strong)]">
              未决决策 {unresolvedCountLabel}
            </span>
            <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
              {view.mode === 'doc' ? '点事项查看该文档原文' : '点事项查看证据原文'}
            </span>
          </div>

          <div
            role="tablist"
            aria-label="决策清单视图"
            data-radar-view={viewMode}
            className="flex items-center gap-0.5 rounded-full border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)] p-0.5"
          >
            {RADAR_VIEW_OPTIONS.map((option) => (
              <button
                key={option.id}
                type="button"
                role="tab"
                aria-selected={viewMode === option.id}
                title={option.hint}
                onClick={() => setViewMode(option.id)}
                className={`flex-1 cursor-pointer whitespace-nowrap rounded-full px-2 py-1 text-[11px] leading-none font-medium motion-safe:transition-colors ${
                  viewMode === option.id
                    ? 'bg-card text-[color:var(--ink-strong)] shadow-[0_1px_3px_rgba(38,36,61,0.10)]'
                    : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                }`}
              >
                {option.label}
                {option.id === 'review' && loadedUnresolvedCount > 0 && (
                  <span className="ml-1 font-mono tabular-nums text-[10px] text-[color:var(--stage-ink-decision-text)]">
                    {loadedUnresolvedCount}
                  </span>
                )}
              </button>
            ))}
          </div>

          {viewMode !== 'doc' && loadedUnresolvedCount === 0 && (
            <p className="px-1 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
              当前没有未决决策。
            </p>
          )}

          {view.mode === 'priority' && (
            <>
              {view.conflicts.length > 0 && (
                <div className="space-y-2">
                  <div className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.16em] text-[color:var(--stage-ink-anomaly-text)]">
                    {`冲突 · ${DECISION_STATUS_CONFLICT}`}
                  </div>
                  {view.conflicts.map((decision) => renderRow(decision))}
                </div>
              )}
              {view.pending.length > 0 && (
                <div className="space-y-2">
                  <div className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.16em] text-[color:var(--stage-ink-decision-text)]">
                    {DECISION_STATUS_PENDING}
                  </div>
                  {view.pending.map((decision) => renderRow(decision))}
                </div>
              )}

              <div className="pt-1.5 space-y-1">
                <Disclosure
                  title="已定案（已确认/已否决/已搁置/已取代）"
                  items={view.decided}
                  emptyText="暂无已定案决策。"
                  renderRow={renderRow}
                />
                <Disclosure
                  title="状态未知（待核对）"
                  items={view.unknown}
                  emptyText="暂无待核对决策。"
                  renderRow={renderRow}
                />
              </div>
            </>
          )}

          {view.mode === 'doc' && (
            <>
              {view.groups.length === 0 && (
                <p className="px-1 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
                  当前没有可归组的决策。
                </p>
              )}
              {view.groups.map(([groupPath, items]) => {
                const groupName = groupPath || '无证据锚点';
                return (
                  <div key={groupPath || '(no-evidence)'} className="space-y-2">
                    <div
                      className="break-all px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold text-[color:var(--ink-soft)]"
                      title={groupPath || '这些决策尚未解析到可定位的证据文件'}
                    >
                      {`${groupName} · ${items.length}`}
                    </div>
                    {items.map((decision) => renderRow(decision, groupPath))}
                  </div>
                );
              })}
            </>
          )}

          {view.mode === 'review' && (
            <>
              {loadedUnresolvedCount > 0 && (
                <p className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
                  来源冲突优先，再看阻塞项数和等待时间。
                </p>
              )}
              {view.items.map((decision) => renderRow(decision))}
            </>
          )}

          {onOpenReviewBoard && (
            <button
              type="button"
              data-review-board-entry=""
              onClick={() => {
                setOpen(false);
                onOpenReviewBoard();
              }}
              title="打开批阅看板（人工拍板与智能体回执分流）"
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[10px] border border-[color:var(--glass-hairline)] px-2.5 py-1.5 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)] hover:bg-accent/70 hover:text-[color:var(--ink-strong)] motion-safe:transition-colors"
            >
              <span className="flex items-center gap-1.5">
                <ClipboardList className="w-3.5 h-3.5 shrink-0 text-[color:var(--stage-ink-decision)]" />
                <span>批阅看板</span>
              </span>
              <span className="font-mono text-[length:var(--text-micro)] tabular-nums">
                {reviewBoardAttentionCount > 0 ? `${reviewBoardAttentionCount} 项待关注 →` : '暂无待关注 →'}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
};

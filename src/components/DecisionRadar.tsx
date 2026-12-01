import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ClipboardList, Scale } from 'lucide-react';
import type { DecisionAssertion, DecisionSourceEvidence } from '../types/guanlan';
import { formatOfficeAnchorLabel, pickPrimaryOfficeEvidence } from '../utils/officeAnchor';
import { formatPdfAnchorLabel, pickPrimaryPdfEvidence } from '../utils/pdfAnchor';
import {
  DECIDED_DECISION_STATUSES,
  DECISION_STATUS_CONFIRMED,
  DECISION_STATUS_CONFLICT,
  DECISION_STATUS_PENDING,
  DECISION_STATUS_REJECTED,
  DECISION_STATUS_SHELVED,
  DECISION_STATUS_SUPERSEDED,
  unresolvedDecisionCount,
} from '../utils/stateProjection';
import { cleanDisplayText } from '../utils/displayText';
import QuickResolveForm from './QuickResolveForm';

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

type RadarViewMode = 'priority' | 'doc' | 'review';

const RADAR_VIEW_OPTIONS: readonly { id: RadarViewMode; label: string; hint: string }[] = [
  { id: 'priority', label: '按优先级', hint: '冲突与未决在前，阻塞面大的排上面' },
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

const byBlocked = (a: DecisionAssertion, b: DecisionAssertion) =>
  b.impactBlocked.length - a.impactBlocked.length ||
  a.code.localeCompare(b.code, 'zh-Hans-CN');

const Disclosure: React.FC<{ title: string; count: number; children: React.ReactNode }> = ({
  title,
  count,
  children,
}) => {
  const [open, setOpen] = useState(false);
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
        <span className="font-mono text-[length:var(--text-micro)] tabular-nums text-[color:var(--ink-soft)]">{count}</span>
      </button>
      {open && <div className="mt-1 space-y-1">{children}</div>}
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

  const considered = useMemo(
    () => decisions.filter((d) => !d.isCandidateOnly),
    [decisions]
  );
  const conflicts = useMemo(
    () => considered.filter((d) => d.status === DECISION_STATUS_CONFLICT).sort(byBlocked),
    [considered]
  );
  const pending = useMemo(
    () => considered.filter((d) => d.status === DECISION_STATUS_PENDING).sort(byBlocked),
    [considered]
  );
  const decided = useMemo(
    () => considered.filter((d) => DECIDED_DECISION_STATUSES.includes(d.status)).sort(byBlocked),
    [considered]
  );
  const unknown = useMemo(
    () =>
      considered
        .filter(
          (d) =>
            !DECIDED_DECISION_STATUSES.includes(d.status) &&
            d.status !== DECISION_STATUS_PENDING &&
            d.status !== DECISION_STATUS_CONFLICT
        )
        .sort(byBlocked),
    [considered]
  );
  const loadedUnresolvedCount = unresolvedDecisionCount(considered);
  const countIsLowerBound =
    typeof unresolvedTotal === 'number' && unresolvedTotal > loadedUnresolvedCount;
  const unresolvedCountLabel = countIsLowerBound
    ? `${loadedUnresolvedCount}+`
    : `${loadedUnresolvedCount}`;
  const reviewQueue = useMemo(() => [...conflicts, ...pending], [conflicts, pending]);
  const docGroups = useMemo(() => {
    const groups = new Map<string, DecisionAssertion[]>();
    for (const dec of considered) {
      const key = dec.evidences[0]?.relative_path ?? '';
      const bucket = groups.get(key);
      if (bucket) bucket.push(dec);
      else groups.set(key, [dec]);
    }
    for (const bucket of groups.values()) bucket.sort(byBlocked);
    return [...groups.entries()].sort((a, b) => {
      if (a[0] === '' !== (b[0] === '')) return a[0] === '' ? 1 : -1;
      return a[0].localeCompare(b[0], 'zh-Hans-CN');
    });
  }, [considered]);

  const renderRow = (dec: DecisionAssertion) => {
    const firstEvidence = dec.evidences[0];
    const officeEvidence = pickPrimaryOfficeEvidence(dec);
    const pdfEvidence = pickPrimaryPdfEvidence(dec);
    const hasEvidence = Boolean(firstEvidence || officeEvidence || pdfEvidence);
    const target = firstEvidence
      ? `${firstEvidence.relative_path}:${firstEvidence.lineStart}`
      : '';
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
            onOpenDecision(dec.decision_id);
            setOpen(false);
          }}
          className={`w-full text-left px-3 py-2.5 ${hasEvidence ? 'cursor-pointer' : 'cursor-not-allowed'}`}
        >
          {onQuickResolved &&
            (dec.status === DECISION_STATUS_PENDING ||
              dec.status === DECISION_STATUS_CONFLICT) && (
              <span
                role="button"
                tabIndex={0}
                data-quick-resolve-toggle={dec.decision_id}
                onClick={(e) => {
                  e.stopPropagation();
                  setQuickResolveLine((prev) =>
                    prev === dec.decision_id ? null : dec.decision_id
                  );
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    setQuickResolveLine((prev) =>
                      prev === dec.decision_id ? null : dec.decision_id
                    );
                  }
                }}
                className="absolute right-3 top-2.5 z-10 cursor-pointer rounded-full border border-[color:var(--btn-secondary-border)] bg-card px-2 py-0.5 text-[10.5px] leading-none font-medium text-[color:var(--sem-decision-ink)] hover:border-[color:var(--btn-secondary-border-hover)]"
              >
                拍板
              </span>
            )}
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
            <span>证据 {dec.evidences.length}</span>
            <span aria-hidden="true" className="opacity-35">·</span>
            <span>阻塞 {dec.impactBlocked.length}</span>
            {!hasEvidence && <span className="text-[color:var(--ink-soft)]">· 无证据可跳转</span>}
          </div>
        </button>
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
        {onQuickResolved && quickResolveLine === dec.decision_id && (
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
            : 'bg-card/65 border-border text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)] hover:bg-card hover:border-[color:var(--btn-secondary-border-hover)]'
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

      {open && (
        <div
          role="region"
          aria-label="未决决策面板"
          data-esc-layer="open"
          className="glass-pop glx-popover-in absolute right-0 top-full mt-2 w-[392px] max-h-[70vh] overflow-y-auto rounded-[16px] z-50 p-3.5 space-y-2.5"
        >
          <div className="flex items-baseline justify-between gap-2 px-1 pb-1.5 border-b border-[#26243D]/10">
            <span className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-semibold text-[color:var(--ink-strong)]">
              未决决策 {unresolvedCountLabel}
            </span>
            <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
              只读 · 点一行跳到首条证据原文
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
                {option.id === 'review' && reviewQueue.length > 0 && (
                  <span className="ml-1 font-mono tabular-nums text-[10px] text-[color:var(--stage-ink-decision-text)]">
                    {reviewQueue.length}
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

          {viewMode === 'priority' && (
            <>
              {conflicts.length > 0 && (
                <div className="space-y-2">
                  <div className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.16em] text-[color:var(--stage-ink-anomaly-text)]">
                    {`冲突 · ${DECISION_STATUS_CONFLICT}`}
                  </div>
                  {conflicts.map(renderRow)}
                </div>
              )}
              {pending.length > 0 && (
                <div className="space-y-2">
                  <div className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.16em] text-[color:var(--stage-ink-decision-text)]">
                    {DECISION_STATUS_PENDING}
                  </div>
                  {pending.map(renderRow)}
                </div>
              )}

              <div className="pt-1 border-t border-[#26243D]/10 space-y-1">
                <Disclosure title="已定案（已确认/已否决/已搁置/已取代）" count={decided.length}>
                  {decided.length === 0 ? (
                    <p className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">暂无已定案决策。</p>
                  ) : (
                    decided.map(renderRow)
                  )}
                </Disclosure>
                <Disclosure title="状态未知（待核对）" count={unknown.length}>
                  {unknown.length === 0 ? (
                    <p className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">暂无待核对决策。</p>
                  ) : (
                    unknown.map(renderRow)
                  )}
                </Disclosure>
              </div>
            </>
          )}

          {viewMode === 'doc' && (
            <>
              {docGroups.length === 0 && (
                <p className="px-1 py-2 text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
                  当前没有可归组的决策。
                </p>
              )}
              {docGroups.map(([groupPath, items]) => {
                const groupName = groupPath
                  ? groupPath.split(/[\\/]/).pop() || groupPath
                  : '无证据锚点';
                return (
                  <div key={groupPath || '(no-evidence)'} className="space-y-2">
                    <div
                      className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-semibold tracking-[0.16em] text-[color:var(--ink-soft)]"
                      title={groupPath || '这些决策尚未解析到可定位的证据文件'}
                    >
                      {`${groupName} · ${items.length}`}
                    </div>
                    {items.map(renderRow)}
                  </div>
                );
              })}
            </>
          )}

          {viewMode === 'review' && (
            <>
              {reviewQueue.length > 0 && (
                <p className="px-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
                  按阻塞面排序 · 行内「拍板」可原位定案
                </p>
              )}
              {reviewQueue.map(renderRow)}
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

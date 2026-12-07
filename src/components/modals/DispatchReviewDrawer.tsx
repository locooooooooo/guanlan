import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ClipboardCopy,
  FileDiff,
  FolderInput,
  GitBranch,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { DecisionAssertion, FileRecord } from '../../types/guanlan';
import type {
  DispatchDetailResponse,
  DispatchSummaryDto,
  ReviewBoardDraftBrief,
  RevisionProposalRecord,
} from '../../services/apiTypes';
import {
  fetchDispatchDetail,
  fetchRevisionProposals,
  postMoveFile,
  postRevisionProposalAdopt,
  postTransitionDispatch,
  postTrashFile,
} from '../../services/workspaceClient';
import { copyTextWithDesktopFallback } from '../../services/desktopBridge';
import { buildDispatchShortCommand } from '../../utils/dispatchBrief';
import {
  classifyDispatchDrift,
  detectStrayArtifactsForDispatch,
  DISPATCH_STRAY_IGNORED_STORAGE_KEY,
  extractAiRecommendation,
  groupDispatchChanges,
} from '../../utils/dispatchReview';
import { QuickResolveForm } from '../QuickResolveForm';
import { Button, IconButton } from '../ui/primitives';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle, ScrollArea } from '../ui';

export interface DispatchReviewDrawerProps {
  dispatchId: string | null;
  isOpen: boolean;
  onClose: () => void;
  files?: readonly FileRecord[];
  decisions?: readonly DecisionAssertion[];
  initialDetail?: DispatchDetailResponse | null;
  initialProposals?: readonly RevisionProposalRecord[];
  onOpenFileRevision?: (fileId: string, revisionId: string) => void;
  onInspectDraft?: (draft: ReviewBoardDraftBrief) => void;
  onQuickResolved?: (p: {
    decisionId: string;
    fileId: string;
    decisionText: string;
    confirmer: string;
    effectiveDate?: string;
    blockingCleared?: boolean;
  }) => void;
  onReopenWithBasket?: (dispatch: DispatchSummaryDto) => void;
  onDispatchesChanged?: () => void;
  onWorkspaceMutated?: () => void;
}

type StrayChoiceAction = 'move' | 'trash' | 'ignore';

interface StrayChoiceState {
  action: StrayChoiceAction;
  targetDir: string;
}

const STATUS_LABEL: Record<string, string> = {
  issued: '待领取',
  in_progress: '执行中',
  suspended_hitl: '待人类拍板（挂起）',
  ready_for_review: '待验收交付',
  accepted: '已验收结案',
  cancelled: '已取消',
};

function loadIgnoredStrays(): Set<string> {
  if (typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(DISPATCH_STRAY_IGNORED_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((s): s is string => typeof s === 'string'))
      : new Set();
  } catch {
    return new Set();
  }
}

function saveIgnoredStrays(next: Set<string>): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      DISPATCH_STRAY_IGNORED_STORAGE_KEY,
      JSON.stringify(Array.from(next))
    );
  } catch {
  }
}

/** `DISP-xxx` 四段式跨目录语义验看台与散落文件顺手归位抽屉（MA-08 + MA-09）。 */
export const DispatchReviewDrawer: React.FC<DispatchReviewDrawerProps> = ({
  dispatchId,
  isOpen,
  onClose,
  files = [],
  decisions = [],
  initialDetail = null,
  initialProposals,
  onOpenFileRevision,
  onInspectDraft,
  onQuickResolved,
  onReopenWithBasket,
  onDispatchesChanged,
  onWorkspaceMutated,
}) => {
  const [detail, setDetail] = useState<DispatchDetailResponse | null>(initialDetail);
  const [proposals, setProposals] = useState<RevisionProposalRecord[]>(
    () => (initialProposals ? [...initialProposals] : [])
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string } | null>(null);
  const [selectedCandidate, setSelectedCandidate] = useState<string>('');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [ignoredStrays, setIgnoredStrays] = useState<Set<string>>(() => loadIgnoredStrays());
  const [strayChoices, setStrayChoices] = useState<Record<string, StrayChoiceState>>({});
  const [confirmTrashOpen, setConfirmTrashOpen] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    if (initialDetail) {
      setDetail(initialDetail);
    }
    if (initialProposals) {
      setProposals([...initialProposals]);
    }
  }, [isOpen, initialDetail, initialProposals]);

  useEffect(() => {
    if (!isOpen || !dispatchId) return;
    if (initialDetail && initialDetail.dispatch.dispatch_id === dispatchId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNotice(null);
    setConfirmTrashOpen(false);
    void (async () => {
      const [detRes, propRes] = await Promise.all([
        fetchDispatchDetail(dispatchId),
        fetchRevisionProposals({ status: 'proposed', limit: 100 }),
      ]);
      if (cancelled) return;
      setLoading(false);
      if (detRes.ok) {
        setDetail(detRes.data);
      } else {
        setError(detRes.error || `未找到任务单 ${dispatchId}`);
      }
      if (propRes.ok) {
        setProposals(propRes.data.items);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen, dispatchId, initialDetail]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  const dispatch = detail?.dispatch ?? null;

  const drift = useMemo(
    () => classifyDispatchDrift(dispatch?.context_drift ?? []),
    [dispatch?.context_drift]
  );

  const aiRec = useMemo(
    () => extractAiRecommendation(dispatch?.ai_recommendation ?? null),
    [dispatch?.ai_recommendation]
  );

  const grouped = useMemo(() => {
    if (!dispatch) return { groups: [], noiseItems: [], totalCount: 0 };
    return groupDispatchChanges({ dispatch, proposals });
  }, [dispatch, proposals]);

  const straySuggestions = useMemo(() => {
    if (!dispatch) return [];
    const raw = detectStrayArtifactsForDispatch(
      dispatch.changed_paths,
      files.map((f) => f.relative_path),
      dispatch.directory_rules
    );
    return raw.filter((s) => !ignoredStrays.has(s.relPath));
  }, [dispatch, files, ignoredStrays]);

  useEffect(() => {
    if (straySuggestions.length === 0) return;
    setStrayChoices((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const s of straySuggestions) {
        if (!next[s.relPath]) {
          next[s.relPath] = {
            action: s.recommendedAction,
            targetDir: s.recommendedDir ?? 'docs',
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [straySuggestions]);

  if (!isOpen || !dispatchId) return null;

  const fileIdByRelPath = new Map<string, string>(
    files.map((f) => [f.relative_path.replace(/\\/g, '/'), f.file_id])
  );

  const actionableStrays = straySuggestions.filter((s) => {
    const choice = strayChoices[s.relPath];
    return choice && choice.action !== 'ignore';
  });
  const pendingTrashCount = actionableStrays.filter(
    (s) => strayChoices[s.relPath]?.action === 'trash'
  ).length;

  const handleApplyStrayCleanup = async (confirmedTrash: boolean) => {
    if (pendingTrashCount > 0 && !confirmedTrash) {
      setConfirmTrashOpen(true);
      return;
    }
    setConfirmTrashOpen(false);
    setBusy(true);
    setNotice(null);
    const errors: string[] = [];
    let movedCount = 0;
    let trashedCount = 0;
    const nextIgnored = new Set(ignoredStrays);

    for (const s of straySuggestions) {
      const choice = strayChoices[s.relPath] ?? {
        action: s.recommendedAction,
        targetDir: s.recommendedDir ?? 'docs',
      };
      if (choice.action === 'ignore') {
        nextIgnored.add(s.relPath);
        continue;
      }
      const fileId = fileIdByRelPath.get(s.relPath);
      if (!fileId) {
        errors.push(`${s.relPath}：未在主索引库匹配到 file_id`);
        continue;
      }
      if (choice.action === 'move') {
        const res = await postMoveFile(fileId, choice.targetDir.trim() || 'docs');
        if (res.ok) {
          movedCount += 1;
        } else {
          errors.push(`${s.relPath}：${res.error || '移动失败（可尝试重命名或修改目录）'}`);
        }
      } else if (choice.action === 'trash') {
        const res = await postTrashFile(fileId, true);
        if (res.ok) {
          trashedCount += 1;
        } else {
          errors.push(`${s.relPath}：${res.error || '移入回收站失败'}`);
        }
      }
    }

    if (nextIgnored.size !== ignoredStrays.size) {
      setIgnoredStrays(nextIgnored);
      saveIgnoredStrays(nextIgnored);
    }

    setBusy(false);
    onWorkspaceMutated?.();
    onDispatchesChanged?.();

    if (errors.length > 0) {
      setNotice({
        ok: false,
        message: `整理部分完成（移动 ${movedCount}，回收站 ${trashedCount}）；冲突/错误：${errors.join('；')}`,
      });
    } else {
      setNotice({
        ok: true,
        message: `已整理完成：归位 ${movedCount} 份文件，移入系统回收站 ${trashedCount} 份。`,
      });
    }
  };

  const handleTransition = async (nextStatus: 'accepted' | 'in_progress' | 'cancelled') => {
    if (!dispatch) return;
    setBusy(true);
    setNotice(null);
    const res = await postTransitionDispatch(dispatch.dispatch_id, {
      status: nextStatus,
    });
    setBusy(false);
    if (!res.ok) {
      setNotice({ ok: false, message: res.error || '状态推进失败' });
      return;
    }
    setDetail((prev) => (prev ? { ...prev, dispatch: res.data.dispatch } : prev));
    onDispatchesChanged?.();

    if (nextStatus === 'in_progress') {
      const reworkCmd =
        buildDispatchShortCommand({
          dispatchId: dispatch.dispatch_id,
          title: `[打回补充] ${dispatch.title}`,
          directoryRules: dispatch.directory_rules,
        }) + '\n补充要求：请按本次验看意见补充缺失改动与验证后再提交 ready_for_review。';
      await copyTextWithDesktopFallback(reworkCmd);
      onReopenWithBasket?.(res.data.dispatch);
      setNotice({ ok: true, message: `已打回 ${dispatch.dispatch_id} 并复制返工短令` });
    } else if (nextStatus === 'accepted') {
      setNotice({ ok: true, message: `${dispatch.dispatch_id} 已验收结案` });
    } else {
      setNotice({ ok: true, message: `${dispatch.dispatch_id} 已取消` });
    }
  };

  const handleAdoptInlineDraft = async (draftId: string) => {
    setBusy(true);
    setNotice(null);
    const res = await postRevisionProposalAdopt(draftId);
    setBusy(false);
    if (res.ok) {
      setProposals((prev) => prev.filter((p) => p.draft_id !== draftId));
      onWorkspaceMutated?.();
      setNotice({ ok: true, message: `已入队采纳草案 ${draftId}（将经 CAS 护栏写入工作区）` });
    } else {
      setNotice({ ok: false, message: res.error || '采纳草案失败' });
    }
  };

  const hitlDecisionTarget: DecisionAssertion | null =
    dispatch && dispatch.status === 'suspended_hitl'
      ? (decisions.find((d) => dispatch.decision_ids.includes(d.decision_id)) ?? {
          decision_id: dispatch.decision_ids[0] ?? dispatch.dispatch_id,
          code: 'P0',
          namespace: '',
          question: dispatch.delivery_summary || dispatch.title,
          status: '待确认',
          isCandidateOnly: false,
          options: aiRec.candidates,
          recommendation: aiRec.preferred ?? '',
          impactBlocked: [],
          impactAllowed: [],
          topic: '',
          evidences: [],
        })
      : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`任务单验看台 ${dispatchId}`}
      data-esc-layer="open"
      data-dispatch-review-drawer={dispatchId}
      className="glx-backdrop-in fixed inset-0 z-50 bg-[color:var(--ink-anchor)]/38 dark:bg-black/62 backdrop-blur-sm flex justify-end p-2 sm:p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-sheet-variant="inset"
        className="glx-drawer-in bg-popover/95 dark:bg-popover/95 backdrop-blur-2xl w-full max-w-2xl h-full flex flex-col overflow-hidden rounded-2xl border border-border/85 text-foreground"
        style={{ boxShadow: 'var(--glass-shadow-pop)' }}
      >
        <div
          data-dispatch-review-header={dispatchId}
          className="px-6 py-4 bg-card/85 backdrop-blur-md border-b border-border/80 flex items-start justify-between gap-3"
        >
          <div className="min-w-0 space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono text-[12px] font-semibold text-[color:var(--accent-iris-deep)]">
                {dispatchId}
              </span>
              {dispatch && (
                <span className="rounded-full bg-muted/75 px-2.5 py-0.5 text-[11px] font-medium text-[color:var(--ink-strong)]">
                  {STATUS_LABEL[dispatch.status] ?? dispatch.status}
                </span>
              )}
              {dispatch?.target_platform && (
                <span className="rounded-full border border-border/75 px-2 py-0.5 font-mono text-[10.5px] text-[color:var(--ink-soft)]">
                  {dispatch.target_platform}
                </span>
              )}
              {dispatch?.branch && (
                <span className="inline-flex items-center gap-1 rounded-full border border-border/75 px-2 py-0.5 font-mono text-[10.5px] text-[color:var(--ink-soft)]">
                  <GitBranch className="size-3" aria-hidden="true" />
                  {dispatch.branch}
                </span>
              )}
            </div>
            <h2 className="font-serif-claude text-[17px] leading-[1.35] font-semibold tracking-[-0.01em] text-foreground truncate">
              {dispatch?.title || '加载任务单详情…'}
            </h2>
            {dispatch?.delivery_summary && (
              <p className="text-[12px] leading-relaxed text-[color:var(--ink-soft)]">
                {dispatch.delivery_summary}
              </p>
            )}
          </div>
          <IconButton label="关闭验看台" onClick={onClose} className="cursor-pointer shrink-0">
            <X />
          </IconButton>
        </div>

        <ScrollArea scrollFade className="flex-1 min-h-0">
          <div className="p-6 space-y-4">
            {notice && (
              <div
                role="status"
                data-dispatch-review-notice=""
                className={`rounded-xl border px-3.5 py-2 text-[12px] leading-4 ${
                  notice.ok
                    ? 'border-[color:var(--stage-ink-deliver)] bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_10%,transparent)] text-[color:var(--stage-ink-deliver-text)]'
                    : 'border-[color:var(--stage-ink-decision)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                }`}
              >
                {notice.message}
              </div>
            )}

            {error && (
              <div
                role="alert"
                className="rounded-xl border border-[color:var(--stage-ink-anomaly)] bg-[color:color-mix(in_srgb,var(--stage-ink-anomaly)_10%,var(--card))] px-3.5 py-2.5 text-[12px] text-[color:var(--stage-ink-anomaly-text)]"
              >
                加载失败：{error}
              </div>
            )}

            {loading && !dispatch && (
              <p className="text-xs text-[color:var(--ink-soft)]">正在加载任务单因果血缘与改动列表…</p>
            )}

            {dispatch && (
              <>
                <div
                  data-dispatch-drift-banner={drift.level}
                  className={`rounded-xl border px-3.5 py-2.5 text-[12px] space-y-1 ${
                    drift.level === 'stale'
                      ? 'border-[color:color-mix(in_srgb,var(--stage-ink-decision)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_12%,var(--card))] text-[color:var(--stage-ink-decision-text)]'
                      : drift.level === 'concurrent'
                        ? 'border-[color:color-mix(in_srgb,var(--sem-iteration)_40%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-iteration)_10%,var(--card))] text-[color:var(--sem-iteration-ink)]'
                        : 'border-[color:color-mix(in_srgb,var(--sem-memory)_35%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-memory)_10%,var(--card))] text-[color:var(--sem-memory-ink)]'
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    {drift.level === 'stale' ? (
                      <>
                        <AlertTriangle className="size-3.5 shrink-0" />
                        <span>高危预警：Agent 读取了签发前的过期旧版上下文（stale_read）</span>
                      </>
                    ) : drift.level === 'concurrent' ? (
                      <>
                        <AlertTriangle className="size-3.5 shrink-0" />
                        <span>并发演进提示：任务执行期间主库相关文档又推进了新版本（concurrent_update）</span>
                      </>
                    ) : (
                      <>
                        <ShieldCheck className="size-3.5 shrink-0" />
                        <span>依据快照已核验 · 上下文基线与主库现行记忆一致</span>
                      </>
                    )}
                  </div>
                  {(drift.staleItems.length > 0 || drift.concurrentItems.length > 0) && (
                    <div className="font-mono text-[11px] opacity-90">
                      {[...drift.staleItems, ...drift.concurrentItems]
                        .map((item) => `${item.rel_path} (${item.drift_type})`)
                        .join('、')}
                    </div>
                  )}
                </div>

                {detail && detail.decisions.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5" data-dispatch-bound-decisions="">
                    <span className="text-[11px] text-[color:var(--ink-soft)]">因果依据：</span>
                    {detail.decisions.map((dec, i) => (
                      <span
                        key={dec.decision_id ?? dec.statement_id ?? i}
                        className="rounded-full border border-border/75 bg-muted/65 px-2.5 py-0.5 text-[11px] text-[color:var(--ink-strong)]"
                      >
                        [{dec.code}] {dec.question} · {dec.status}
                      </span>
                    ))}
                  </div>
                )}

                {dispatch.status === 'suspended_hitl' && (
                  <div
                    data-dispatch-hitl-card=""
                    className="rounded-xl border border-[color:color-mix(in_srgb,var(--sem-decision)_40%,transparent)] bg-[color:color-mix(in_srgb,var(--sem-decision)_8%,var(--card))] p-3.5 space-y-2.5"
                  >
                    <div className="text-[12px] font-semibold text-[color:var(--sem-decision-ink)]">
                      挂起等待人类拍板 · 解除阻塞后即可继续执行
                    </div>
                    {aiRec.summary && (
                      <p className="text-[12px] text-[color:var(--ink-strong)]">{aiRec.summary}</p>
                    )}
                    {aiRec.candidates.length > 0 && (
                      <div className="space-y-1">
                        <span className="text-[11px] font-medium text-[color:var(--ink-soft)]">
                          🤖 预审建议（仅供参考 · 点击预填下方拍板表单）
                        </span>
                        <div className="flex flex-wrap gap-1.5">
                          {aiRec.candidates.map((cand, idx) => (
                            <button
                              key={cand}
                              type="button"
                              data-ai-rec-chip={idx}
                              onClick={() => setSelectedCandidate(cand)}
                              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                                selectedCandidate === cand
                                  ? 'border-[color:var(--sem-decision-ink)] bg-[color:color-mix(in_srgb,var(--sem-decision)_18%,transparent)] text-[color:var(--sem-decision-ink)] font-medium'
                                  : 'border-border/80 bg-card text-[color:var(--ink-strong)] hover:border-[color:var(--sem-decision)]'
                              }`}
                            >
                              {cand}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                    {hitlDecisionTarget && (
                      <QuickResolveForm
                        key={selectedCandidate || 'default'}
                        decision={hitlDecisionTarget}
                        initialDecision={selectedCandidate}
                        decisions={decisions}
                        onQuickResolved={(p) => {
                          onQuickResolved?.(p);
                          setNotice({ ok: true, message: '已提交拍板并核销阻塞卡点' });
                          onDispatchesChanged?.();
                        }}
                      />
                    )}
                  </div>
                )}

                {straySuggestions.length > 0 && (
                  <div
                    data-dispatch-stray-bar=""
                    className="rounded-xl border border-[color:color-mix(in_srgb,var(--accent-iris)_35%,transparent)] bg-card/85 p-3.5 space-y-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-[12px] font-semibold text-[color:var(--ink-strong)]">
                        <FolderInput className="size-4 text-[color:var(--accent-iris-deep)]" />
                        <span>检测到 {straySuggestions.length} 份散落新建文件 · 顺手整理（未点确认前零写盘）</span>
                      </span>
                    </div>
                    <div className="space-y-2">
                      {straySuggestions.map((s) => {
                        const choice = strayChoices[s.relPath] ?? {
                          action: s.recommendedAction,
                          targetDir: s.recommendedDir ?? 'docs',
                        };
                        return (
                          <div
                            key={s.relPath}
                            data-stray-item={s.relPath}
                            className="rounded-lg border border-border/75 bg-muted/45 p-2.5 space-y-1.5"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="font-mono text-[11.5px] font-medium text-[color:var(--ink-strong)]">
                                {s.relPath}
                              </span>
                              <span className="text-[11px] text-[color:var(--ink-soft)]">{s.reason}</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <select
                                aria-label={`整理动作 ${s.relPath}`}
                                value={choice.action}
                                onChange={(e) => {
                                  const action = e.target.value as StrayChoiceAction;
                                  setStrayChoices((prev) => ({
                                    ...prev,
                                    [s.relPath]: { ...choice, action },
                                  }));
                                }}
                                className="rounded-md border border-border/80 bg-card px-2 py-1 text-[11px] text-[color:var(--ink-strong)]"
                              >
                                <option value="move">移入推荐目录</option>
                                <option value="trash">移入系统回收站</option>
                                <option value="ignore">保留在原位（忽略）</option>
                              </select>
                              {choice.action === 'move' && (
                                <input
                                  type="text"
                                  aria-label={`目标目录 ${s.relPath}`}
                                  value={choice.targetDir}
                                  onChange={(e) =>
                                    setStrayChoices((prev) => ({
                                      ...prev,
                                      [s.relPath]: { ...choice, targetDir: e.target.value },
                                    }))
                                  }
                                  placeholder="docs/specs"
                                  className="min-w-[140px] flex-1 rounded-md border border-border/80 bg-card px-2 py-1 font-mono text-[11px] text-[color:var(--ink-strong)]"
                                />
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                    {confirmTrashOpen ? (
                      <div
                        data-stray-trash-confirm=""
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[color:var(--stage-ink-decision)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,var(--card))] px-3 py-2 text-[11.5px]"
                      >
                        <span className="text-[color:var(--stage-ink-decision-text)]">
                          确认将所选的 {pendingTrashCount} 份临时文件移入系统回收站（可从系统回收站恢复）？
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={busy}
                            onClick={() => void handleApplyStrayCleanup(true)}
                            className="cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>确认移入回收站并执行</span>
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setConfirmTrashOpen(false)}
                            className="cursor-pointer"
                          >
                            取消
                          </Button>
                        </div>
                      </div>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={busy}
                        data-stray-execute-btn=""
                        onClick={() => void handleApplyStrayCleanup(false)}
                        className="cursor-pointer"
                      >
                        <Check className="w-3.5 h-3.5" />
                        <span>确认整理所选文件 ({actionableStrays.length})</span>
                      </Button>
                    )}
                  </div>
                )}

                <div className="space-y-3" data-dispatch-changes-groups="">
                  <div className="flex items-center justify-between text-[12px] font-semibold text-[color:var(--ink-strong)]">
                    <span>跨目录改动清单（按五大语义角色聚拢）</span>
                    <span className="font-mono text-[11px] font-normal text-[color:var(--ink-soft)] tabular-nums">
                      共 {grouped.totalCount} 项
                    </span>
                  </div>

                  {grouped.totalCount === 0 && (
                    <Empty className="rounded-xl border border-dashed border-border/80 bg-card/65 py-6">
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <FileDiff className="size-4" />
                        </EmptyMedia>
                        <EmptyTitle>暂未收到改动文件上报</EmptyTitle>
                        <EmptyDescription>
                          Agent 完成阶段工作并调用 report_dispatch_result 或 submit propose 后将在此聚拢展示
                        </EmptyDescription>
                      </EmptyHeader>
                    </Empty>
                  )}

                  {grouped.groups.map((group) => (
                    <div
                      key={group.role}
                      data-dispatch-role-group={group.role}
                      className="space-y-1.5 rounded-xl border border-border/75 bg-card/75 p-3"
                    >
                      <div className="flex items-center justify-between text-[11.5px] font-semibold text-[color:var(--ink-strong)]">
                        <span>{group.label}</span>
                        <span className="font-mono text-[10.5px] text-[color:var(--ink-soft)]">
                          {group.items.length} 项
                        </span>
                      </div>
                      <div className="space-y-1.5">
                        {group.items.map((row) => {
                          const fileId = fileIdByRelPath.get(row.relPath);
                          return (
                            <div
                              key={row.relPath}
                              data-dispatch-change-row={row.relPath}
                              data-change-render-state={row.renderState}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/65 bg-background/60 px-2.5 py-1.5"
                            >
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-mono text-[11.5px] text-[color:var(--ink-strong)] break-all">
                                    {row.relPath}
                                  </span>
                                  <span
                                    data-honest-badge={row.renderState}
                                    className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                                      row.renderState === 'unmerged_worktree'
                                        ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_14%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                                        : row.renderState === 'draft'
                                          ? 'bg-[color:color-mix(in_srgb,var(--accent-iris)_14%,transparent)] text-[color:var(--accent-iris-deep)]'
                                          : 'bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_12%,transparent)] text-[color:var(--stage-ink-deliver-text)]'
                                    }`}
                                  >
                                    {row.honestBadge}
                                  </span>
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                                {row.renderState === 'draft' && row.draftId && (
                                  <>
                                    {onInspectDraft && (
                                      <Button
                                        variant="secondary"
                                        size="sm"
                                        onClick={() =>
                                          onInspectDraft({
                                            draft_id: row.draftId!,
                                            file_id: fileId ?? '',
                                            path: row.relPath,
                                            draft_version_label: row.draftVersionLabel ?? 'draft',
                                            conflict: row.draftConflict,
                                            receipt_summary: null,
                                            created_at: '',
                                          })
                                        }
                                        className="cursor-pointer"
                                      >
                                        查看草案 Diff
                                      </Button>
                                    )}
                                    <Button
                                      variant="primary"
                                      size="sm"
                                      disabled={busy}
                                      onClick={() => void handleAdoptInlineDraft(row.draftId!)}
                                      className="cursor-pointer"
                                    >
                                      采纳草案落盘
                                    </Button>
                                  </>
                                )}
                                {row.renderState === 'unmerged_worktree' && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => {
                                      void copyTextWithDesktopFallback(row.relPath).then((r) => {
                                        if (!r.ok) return;
                                        setCopiedPath(row.relPath);
                                        setTimeout(() => setCopiedPath(null), 1500);
                                      });
                                    }}
                                    className="cursor-pointer"
                                  >
                                    {copiedPath === row.relPath ? (
                                      <>
                                        <Check className="w-3 h-3" />
                                        <span>已复制路径</span>
                                      </>
                                    ) : (
                                      <>
                                        <ClipboardCopy className="w-3 h-3" />
                                        <span>复制路径</span>
                                      </>
                                    )}
                                  </Button>
                                )}
                                {row.renderState === 'in_main_worktree' &&
                                  row.canOpenMainDiff &&
                                  fileId &&
                                  row.targetRevisionId &&
                                  onOpenFileRevision && (
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      onClick={() => onOpenFileRevision(fileId, row.targetRevisionId!)}
                                      className="cursor-pointer"
                                    >
                                      打开主库版本
                                    </Button>
                                  )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}

                  {grouped.noiseItems.length > 0 && (
                    <details
                      data-dispatch-noise-group=""
                      className="rounded-xl border border-border/65 bg-muted/45 px-3.5 py-2.5 text-[11.5px]"
                    >
                      <summary className="cursor-pointer select-none font-medium text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]">
                        已折叠底噪与工程锁文件改动（{grouped.noiseItems.length} 项）
                      </summary>
                      <div className="mt-2 space-y-1 font-mono text-[11px] text-[color:var(--ink-soft)]">
                        {grouped.noiseItems.map((n) => (
                          <div key={n.relPath} className="flex items-center justify-between gap-2">
                            <span>{n.relPath}</span>
                            <span>{n.honestBadge}</span>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              </>
            )}
          </div>
        </ScrollArea>

        {dispatch && (
          <div
            data-dispatch-review-footer=""
            className="p-4 border-t border-border/80 bg-card/85 backdrop-blur-xl flex flex-wrap items-center gap-2"
          >
            {dispatch.status !== 'accepted' && dispatch.status !== 'cancelled' && (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={busy}
                  data-dispatch-accept-btn=""
                  onClick={() => void handleTransition('accepted')}
                  className="cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  <span>✓ 验收通过并结案</span>
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={busy}
                  data-dispatch-rework-btn=""
                  onClick={() => void handleTransition('in_progress')}
                  className="cursor-pointer"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>打回补充（复制返工短令）</span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  data-dispatch-cancel-btn=""
                  onClick={() => void handleTransition('cancelled')}
                  className="ml-auto cursor-pointer text-[color:var(--ink-soft)]"
                >
                  取消任务单
                </Button>
              </>
            )}
            {(dispatch.status === 'accepted' || dispatch.status === 'cancelled') && (
              <span className="text-[12px] text-[color:var(--ink-soft)]">
                该任务单处于「{STATUS_LABEL[dispatch.status] ?? dispatch.status}」终态。
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default DispatchReviewDrawer;

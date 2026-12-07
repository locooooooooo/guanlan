import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ClipboardCopy,
  GitBranch,
  Play,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  EvidencePointer,
} from "../../types/guanlan";
import {
  fetchDispatchAdapters,
  fetchRevisionContentsBatch,
  fetchWorkspaceConstitution,
  fetchWorkspaceStatus,
  getActiveLoopbackEndpoint,
  postContext,
  postCreateDispatch,
  postInstallSkill,
  postLaunchDispatch,
  postMcpHostConfig,
  postTransitionDispatch,
} from "../../services/workspaceClient";
import type {
  ContextGranularity,
  ContextResponse,
  DispatchAdapterInfoDto,
  DispatchSummaryDto,
  McpHostTarget,
} from "../../services/apiTypes";
import {
  buildDispatchShortCommand,
  CUSTOM_DISPATCH_TEMPLATE_STORAGE_KEY,
  extractDirectoryRulesFromConstitution,
  parseCustomLaunchTemplateJson,
  readAutoWakeBridgeEnabled,
  writeAutoWakeBridgeEnabled,
} from "../../utils/dispatchBrief";
import { copyTextWithDesktopFallback } from "../../services/desktopBridge";
import { basenameOf } from "../../utils/documentIdentity";
import { cleanDisplayText } from "../../utils/displayText";
import { taskPackageOf } from "../../utils/taskPackages";
import type { AgentContextIntent } from "../../utils/agentContextPresets";
import {
  buildGuanlanContextMarkdown,
  buildHostMcpJsonConfig,
  buildMcpJsonConfig,
  buildMcpPayload,
  MCP_HOST_TARGETS,
  type GuanlanContextBlockerLine,
  type GuanlanContextDecisionLine,
} from "../../utils/agentContextExport";
import {
  computeTokenBudget,
  estimateItemChars,
  estimateItemTokens,
  formatBudgetLine,
} from "../../utils/contextBudget";
import DecisionChangeNoteCard from "../DecisionChangeNoteCard";
import type { DecisionChangeNote } from "../../utils/decisionChangeNote";
import { Button, Chip, IconButton } from "../ui/primitives";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  ScrollArea,
} from "../ui";

const EVIDENCE_KIND_LABEL: Record<EvidencePointer['evidence_kind'], string> = {
  explicit_source: '阅读器/画布',
  decision_record: '决策卡',
  svg_label: 'SVG 文字层',
  metadata_only: '检视器',
};

const formatLocatorLabel = (locator: EvidencePointer['locator']): string => {
  switch (locator.kind) {
    case 'lines':
      return `行段 L${locator.start}–L${locator.end}`;
    case 'pdf_page':
      return `PDF 第 ${locator.page} 页`;
    case 'svg_text':
      return `SVG 文字「${locator.fragment}」`;
    case 'file':
    default:
      return '整文件';
  }
};

export interface AgentContextDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  pointers: EvidencePointer[];
  onRemovePointer: (index: number) => void;
  onClearPointers: () => void;
  currentRevisionByFileId?: Record<string, string>;
  workspaceRoot: string;
  focusFileId?: string | null;
  initiative?: { id: string; name: string; stage: string } | null;
  sessionCheckpointId?: string | null;
  referenceMetaOf?: (pointer: EvidencePointer) => {
    versionLabel?: string | null;
    stateLabel?: string | null;
  };
  intent: AgentContextIntent;
  intentTemplate: string;
  presetPointers: EvidencePointer[];
  recommendedMounts: Array<{ pointer: EvidencePointer; reason: string }>;
  onMountPointers: (items: EvidencePointer[]) => void;
  onUpdatePointerGranularity: (
    index: number,
    granularity: ContextGranularity
  ) => void;
  confirmedDecisions: GuanlanContextDecisionLine[];
  pendingBlockers: GuanlanContextBlockerLine[];
  decisionChangeNote?: DecisionChangeNote | null;
  initialServerContext?: ContextResponse | null;
  onCopyHandoff?: () => void;
  onApplyPreset?: (kind: 'todo' | 'doc' | 'memory') => number;
  initialDispatchDraft?: {
    title?: string;
    decisionId?: string;
    initiativeId?: string;
    goalSummary?: string;
  } | null;
  activeDispatches?: DispatchSummaryDto[];
  onDispatchesChanged?: () => void;
  onSelectDispatch?: (dispatchId: string) => void;
}

const GRANULARITY_CHIPS: ReadonlyArray<{
  key: ContextGranularity;
  label: string;
}> = [
  { key: 'full', label: '全文' },
  { key: 'summary', label: '仅大纲与结论' },
  { key: 'diff_only', label: '仅变更 Diff' },
  { key: 'metadata_only', label: '仅元数据路径' },
];

const granularityLabelOf = (p: EvidencePointer): string => {
  const g = p.granularity ?? 'full';
  if (g === 'decisions_only') return '仅决策与契约';
  return GRANULARITY_CHIPS.find((c) => c.key === g)?.label ?? '全文';
};

const pointerKeyOf = (p: EvidencePointer): string =>
  `${p.file_id}::${p.revision_id}::${p.locator.kind}`;

export const AgentContextDrawer: React.FC<AgentContextDrawerProps> = ({
  isOpen,
  onClose,
  pointers,
  onRemovePointer,
  onClearPointers,
  currentRevisionByFileId,
  workspaceRoot,
  focusFileId,
  initiative,
  sessionCheckpointId,
  referenceMetaOf,
  intent,
  intentTemplate,
  presetPointers,
  recommendedMounts,
  onMountPointers,
  onUpdatePointerGranularity,
  confirmedDecisions,
  pendingBlockers,
  decisionChangeNote,
  initialServerContext = null,
  onCopyHandoff,
  onApplyPreset,
  initialDispatchDraft = null,
  activeDispatches = [],
  onDispatchesChanged,
  onSelectDispatch,
}) => {
  const [copied, setCopied] = useState(false);
  const [mcpJsonCopied, setMcpJsonCopied] = useState(false);
  const [viewFormat, setViewFormat] = useState<'markdown' | 'json'>('markdown');
  const [selectedHost, setSelectedHost] = useState<McpHostTarget>('orca');
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
  const [hostConfigBusy, setHostConfigBusy] = useState(false);
  const [skillInstallBusy, setSkillInstallBusy] = useState(false);
  const [includeHooksOnConfig, setIncludeHooksOnConfig] = useState(false);
  const [autoWakeOrca, setAutoWakeOrca] = useState<boolean>(() => readAutoWakeBridgeEnabled());
  const [hostConfigNotice, setHostConfigNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [drawerTab, setDrawerTab] = useState<'new' | 'active'>('new');
  const [dispatchTitle, setDispatchTitle] = useState('');
  const [directoryRulesText, setDirectoryRulesText] = useState('');
  const [constitutionRules, setConstitutionRules] = useState<string[]>([]);
  const [adapters, setAdapters] = useState<DispatchAdapterInfoDto[]>([]);
  const [dispatchBusy, setDispatchBusy] = useState(false);
  const [dispatchNotice, setDispatchNotice] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [copiedDispatchId, setCopiedDispatchId] = useState<string | null>(null);
  const [serverContext, setServerContext] = useState<ContextResponse | null>(
    initialServerContext
  );
  const [serverSyncing, setServerSyncing] = useState(false);
  const [mcpStatus, setMcpStatus] = useState<'checking' | 'ok' | 'down'>('checking');
  const [mcpPanelOpen, setMcpPanelOpen] = useState(false);
  const mcpPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen || !mcpPanelOpen) return;
    const handleDocMouseDown = (e: MouseEvent) => {
      if (mcpPanelRef.current && !mcpPanelRef.current.contains(e.target as Node)) {
        setMcpPanelOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setMcpPanelOpen(false);
      }
    };
    document.addEventListener('mousedown', handleDocMouseDown);
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', handleDocMouseDown);
      document.removeEventListener('keydown', handleKeyDown, true);
    };
  }, [isOpen, mcpPanelOpen]);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setMcpStatus('checking');
    void (async () => {
      const [status, constitutionRes, adaptersRes] = await Promise.all([
        fetchWorkspaceStatus(),
        fetchWorkspaceConstitution(),
        fetchDispatchAdapters(),
      ]);
      if (cancelled) return;
      setMcpStatus(status.ok ? 'ok' : 'down');
      if (constitutionRes.ok) {
        const extracted = extractDirectoryRulesFromConstitution(
          constitutionRes.data.markdown
        );
        const mergedRules = extracted.length > 0 ? extracted : constitutionRes.data.rules.slice(0, 3);
        setConstitutionRules(mergedRules);
        setDirectoryRulesText((prev) => prev || mergedRules.join('；'));
      }
      if (adaptersRes.ok) {
        setAdapters(adaptersRes.data.adapters);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setDispatchNotice(null);
      return;
    }
    if (initialDispatchDraft?.title) {
      setDispatchTitle(initialDispatchDraft.title);
      setDrawerTab('new');
      return;
    }
    setDispatchTitle((prev) => {
      if (prev.trim()) return prev;
      if (pointers.length > 0) {
        return `围绕 ${basenameOf(pointers[0].relative_path)} 推进实施`;
      }
      if (initiative?.name) {
        return `推进专项「${initiative.name}」`;
      }
      return '';
    });
  }, [isOpen, initialDispatchDraft, pointers, initiative?.name]);

  const serverRequestKey = JSON.stringify({
    intent,
    focusFileId: focusFileId ?? null,
    initiativeId: initiative?.id ?? null,
    items: pointers.map((p) => ({
      file_id: p.file_id,
      revision_id: p.revision_id || undefined,
      granularity: p.granularity ?? 'full',
    })),
  });

  useEffect(() => {
    if (!isOpen) return;
    if (initialServerContext) {
      setServerContext(initialServerContext);
      return;
    }
    let cancelled = false;
    setServerSyncing(true);
    const timer = setTimeout(() => {
      void (async () => {
        const res = await postContext({
          intent,
          focus_file_id: focusFileId || undefined,
          initiative_id: initiative?.id || undefined,
          items: pointers.map((p) => ({
            file_id: p.file_id,
            revision_id: p.revision_id || undefined,
            granularity: (p.granularity ?? 'full') as ContextGranularity,
          })),
          mode: 'both',
        });
        if (cancelled) return;
        setServerSyncing(false);
        if (res.ok) {
          setServerContext(res.data);
        } else {
          setServerContext(null);
        }
      })();
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [isOpen, serverRequestKey, initialServerContext]);

  const autoMountedRef = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      autoMountedRef.current = false;
      return;
    }
    if (autoMountedRef.current) return;
    if (presetPointers.length === 0) return;
    autoMountedRef.current = true;
    onMountPointers(presetPointers);
  }, [isOpen, presetPointers, onMountPointers]);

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

  if (!isOpen) return null;

  const effectiveServerContext = initialServerContext ?? serverContext;
  const serverItemById = new Map(
    (effectiveServerContext?.preset?.items ?? []).map((it) => [it.file_id, it])
  );
  const upstreamSnippets = effectiveServerContext?.upstream_snippets ?? [];
  const redactedSecretsCount = effectiveServerContext?.redacted_secrets_count ?? 0;

  const mountedPresetCount = presetPointers.filter((p) => {
    const key = pointerKeyOf(p);
    return pointers.some((q) => pointerKeyOf(q) === key);
  }).length;

  const granularityOf = (p: EvidencePointer): ContextGranularity => p.granularity ?? 'full';

  const localBudgetView = computeTokenBudget(
    pointers.map((p) => ({
      fileId: p.file_id,
      granularity: granularityOf(p),
      sizeBytes: p.sizeBytes ?? null,
    }))
  );
  const serverBudget = effectiveServerContext?.token_budget;
  const budgetView = serverBudget
    ? {
        selected: serverBudget.selected,
        estChars: serverBudget.est_chars ?? localBudgetView.estChars ?? 0,
        estTokens: serverBudget.est_tokens,
        threshold: serverBudget.threshold,
        overThreshold: serverBudget.over_threshold,
        downgradeSuggestions: serverBudget.downgrade_suggestions ?? [],
      }
    : localBudgetView;

  const granularityLabelForOffline = (
    g: ContextGranularity
  ): '全文' | '摘要' | '引用' | '仅大纲与结论' | '仅变更 Diff' | '仅元数据路径' => {
    if (g === 'full') return '全文';
    if (g === 'summary') return '摘要';
    if (g === 'diff_only') return '仅变更 Diff';
    if (g === 'metadata_only') return '仅元数据路径';
    return '引用';
  };
  const offlineMarkdown = buildGuanlanContextMarkdown({
    workspaceRoot,
    initiative: initiative ? { name: initiative.name, stage: initiative.stage } : null,
    confirmedDecisions,
    pendingBlockers,
    referenceFiles: pointers.map((p) => {
      const meta = referenceMetaOf?.(p);
      return {
        path: p.relative_path,
        granularityLabel: granularityLabelForOffline(granularityOf(p)),
        versionLabel: meta?.versionLabel ?? null,
        stateLabel: meta?.stateLabel ?? null,
      };
    }),
  });
  const offlineMcpPayload = buildMcpPayload({
    workspaceRoot,
    initiative: initiative ?? null,
    sessionCheckpointId: sessionCheckpointId ?? null,
    contextBundle: pointers.map((p) => {
      const meta = referenceMetaOf?.(p);
      return {
        path: p.relative_path,
        granularity: granularityOf(p),
        versionLabel: meta?.versionLabel ?? null,
        contentHash: p.content_sha256 || null,
      };
    }),
  });
  const modeAMarkdown = effectiveServerContext?.markdown ?? offlineMarkdown;
  const mcpPayload = effectiveServerContext?.payload ?? offlineMcpPayload;
  const isServerAuthoritative = Boolean(
    effectiveServerContext &&
      (viewFormat === 'markdown'
        ? effectiveServerContext.markdown !== null
        : effectiveServerContext.payload !== null)
  );
  const unifiedExportText =
    viewFormat === 'markdown' ? modeAMarkdown : JSON.stringify(mcpPayload, null, 2);

  const formattedText = unifiedExportText;

  const copyWithFeedback = async (
    text: string,
    setFlag: React.Dispatch<React.SetStateAction<boolean>>
  ) => {
    const res = await copyTextWithDesktopFallback(text);
    if (res.ok) {
      setFlag(true);
      setTimeout(() => setFlag(false), 2000);
    } else {
      setFlag(false);
    }
  };

  const activeLoopbackEndpoint = getActiveLoopbackEndpoint();
  const selectedHostMeta =
    MCP_HOST_TARGETS.find((h) => h.id === selectedHost) ?? MCP_HOST_TARGETS[0];

  const handleCopy = () => void copyWithFeedback(unifiedExportText, setCopied);

  const applyScenePreset = (kind: 'todo' | 'doc' | 'memory') => {
    if (!onApplyPreset) {
      setPresetNotice('预设暂不可用');
      return;
    }
    const count = onApplyPreset(kind);
    setPresetNotice(count > 0 ? `已载入 ${count} 项` : '当前工作区没有匹配该预设的条目');
  };

  const handleCopyMcpJson = () => {
    const configText =
      selectedHost === 'zcode' && activeLoopbackEndpoint === 'http://127.0.0.1:39120'
        ? buildMcpJsonConfig(activeLoopbackEndpoint)
        : buildHostMcpJsonConfig(selectedHost, activeLoopbackEndpoint);
    void copyWithFeedback(configText, setMcpJsonCopied);
  };
  const handleWriteHostMcpConfig = async () => {
    setHostConfigBusy(true);
    setHostConfigNotice(null);
    const res = await postMcpHostConfig({
      host: selectedHost,
      endpoint: activeLoopbackEndpoint,
      dry_run: false,
      confirm: true,
      include_hooks: includeHooksOnConfig,
    });
    setHostConfigBusy(false);
    if (res.ok) {
      const hookSuffix = res.data.hooks_written && res.data.hooks_target_relative_path
        ? ` + Hook（${res.data.hooks_target_relative_path}）`
        : '';
      setHostConfigNotice({
        ok: true,
        message: `${selectedHostMeta.label} 已${res.data.merged_existing ? '无损合并更新' : '写入'} ${res.data.target_relative_path}${hookSuffix}（端点 ${res.data.endpoint}）`,
      });
    } else {
      setHostConfigNotice({
        ok: false,
        message: res.error || '本地服务未就绪，请先点击左侧复制按钮手动粘贴配置',
      });
    }
  };

  const handleUninstallHooks = async () => {
    setHostConfigBusy(true);
    setHostConfigNotice(null);
    const res = await postMcpHostConfig({
      host: selectedHost,
      endpoint: activeLoopbackEndpoint,
      dry_run: false,
      confirm: true,
      uninstall_hooks: true,
    });
    setHostConfigBusy(false);
    if (res.ok) {
      setHostConfigNotice({
        ok: true,
        message: res.data.hooks_removed && res.data.hooks_target_relative_path
          ? `已从 ${res.data.hooks_target_relative_path} 精准卸载观澜 Hook（其他自定义 Hook 已完整保留）`
          : '当前宿主配置中未检测到观澜 Hook 条目',
      });
    } else {
      setHostConfigNotice({
        ok: false,
        message: res.error || '卸载 Hook 失败',
      });
    }
  };

  const handleInstallSkill = async () => {
    setSkillInstallBusy(true);
    setHostConfigNotice(null);
    const [claudeRes, agentsRes] = await Promise.all([
      postInstallSkill({ target: 'claude', confirm: true }),
      postInstallSkill({ target: 'agents', confirm: true }),
    ]);
    setSkillInstallBusy(false);
    if (claudeRes.ok && agentsRes.ok) {
      setHostConfigNotice({
        ok: true,
        message: `已安装观澜协作 SKILL.md（${claudeRes.data.target_relative_path} 与 ${agentsRes.data.target_relative_path}）`,
      });
    } else {
      const errMsg = (!claudeRes.ok && claudeRes.error) || (!agentsRes.ok && agentsRes.error) || '安装失败';
      setHostConfigNotice({ ok: false, message: errMsg });
    }
  };

  const customLaunchTemplate = (() => {
    if (typeof window === 'undefined') return null;
    try {
      const raw = window.localStorage.getItem(CUSTOM_DISPATCH_TEMPLATE_STORAGE_KEY);
      if (!raw) return null;
      const parsed = parseCustomLaunchTemplateJson(raw);
      return parsed.ok ? parsed.args : null;
    } catch {
      return null;
    }
  })();

  const effectiveRules = directoryRulesText
    .split(/[；;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const createTrackedDispatch = async (platformHint?: string) => {
    const cleanTitle =
      dispatchTitle.trim() ||
      initialDispatchDraft?.title?.trim() ||
      (pointers[0] ? `围绕 ${basenameOf(pointers[0].relative_path)} 推进` : '协同任务单');
    const created = await postCreateDispatch({
      title: cleanTitle,
      goal_summary: initialDispatchDraft?.goalSummary?.trim() || intentTemplate,
      initiative_id: initialDispatchDraft?.initiativeId ?? initiative?.id ?? null,
      target_platform: platformHint ?? null,
      decision_ids: initialDispatchDraft?.decisionId ? [initialDispatchDraft.decisionId] : [],
      file_ids: pointers.map((p) => p.file_id).filter(Boolean),
      file_paths: pointers.map((p) => p.relative_path).filter(Boolean),
      directory_rules: effectiveRules.length > 0 ? effectiveRules : constitutionRules,
    });
    return created;
  };

  const handleIssueAndCopyShortCommand = async () => {
    setDispatchBusy(true);
    setDispatchNotice(null);
    const res = await createTrackedDispatch();
    setDispatchBusy(false);
    if (!res.ok) {
      setDispatchNotice({ ok: false, message: res.error || '签发任务单失败' });
      return;
    }
    const created = res.data.dispatch;
    const shortCmd = buildDispatchShortCommand({
      dispatchId: created.dispatch_id,
      title: created.title,
      directoryRules: created.directory_rules,
    });
    await copyTextWithDesktopFallback(shortCmd);
    onDispatchesChanged?.();
    setDispatchNotice({
      ok: true,
      message: `${created.dispatch_id} 已签发 · 3 行短令已复制到剪贴板`,
    });
  };

  const handleLaunchWithAdapter = async (
    adapter: 'orca' | 'claude' | 'codex' | 'custom',
    customCommand?: string[]
  ) => {
    setDispatchBusy(true);
    setDispatchNotice(null);
    const createdRes = await createTrackedDispatch(adapter);
    if (!createdRes.ok) {
      setDispatchBusy(false);
      setDispatchNotice({ ok: false, message: createdRes.error || '创建任务单失败' });
      return;
    }
    const dispatch = createdRes.data.dispatch;
    const shortCmd = buildDispatchShortCommand({
      dispatchId: dispatch.dispatch_id,
      title: dispatch.title,
      directoryRules: dispatch.directory_rules,
    });
    const launchedRes = await postLaunchDispatch(dispatch.dispatch_id, {
      adapter,
      custom_command: customCommand,
      prompt_override: shortCmd,
    });
    setDispatchBusy(false);
    onDispatchesChanged?.();
    if (launchedRes.ok && launchedRes.data.launched) {
      setDispatchNotice({
        ok: true,
        message: `${dispatch.dispatch_id} 已直达派给 ${adapter}（分支 ${launchedRes.data.branch_slug ?? '主干'}）`,
      });
    } else {
      const fallbackText = launchedRes.ok ? launchedRes.data.fallback_command : shortCmd;
      await copyTextWithDesktopFallback(fallbackText);
      const reason = launchedRes.ok
        ? launchedRes.data.message || '适配器未返回成功'
        : launchedRes.error || '调用失败';
      setDispatchNotice({
        ok: false,
        message: `${dispatch.dispatch_id} 已保留为待领取，直达拉起未成功（${reason}），已自动复制 3 行短令作降级`,
      });
    }
  };

  const handleCancelActiveDispatch = async (dispatchId: string) => {
    setDispatchBusy(true);
    const res = await postTransitionDispatch(dispatchId, { status: 'cancelled' });
    setDispatchBusy(false);
    if (res.ok) {
      onDispatchesChanged?.();
      setDispatchNotice({ ok: true, message: `任务单 ${dispatchId} 已取消` });
    } else {
      setDispatchNotice({ ok: false, message: res.error || `取消 ${dispatchId} 失败` });
    }
  };

  const trackedActiveDispatches = activeDispatches.filter((d) =>
    ['issued', 'in_progress', 'suspended_hitl', 'ready_for_review'].includes(d.status)
  );
  const availableAdapters = adapters.filter((a) => a.available);

  const tokenRatio = Math.min(
    100,
    Math.max(0, Math.round((budgetView.estTokens / Math.max(1, budgetView.threshold)) * 100))
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="证据篮（智能体上下文清单）"
      data-esc-layer="open"
      className="glx-backdrop-in fixed inset-0 z-50 bg-[color:var(--ink-anchor)]/38 dark:bg-black/62 backdrop-blur-sm flex justify-end p-2 sm:p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-sheet-variant="inset"
        className="glx-drawer-in bg-popover/95 dark:bg-popover/95 backdrop-blur-2xl w-full max-w-xl h-full flex flex-col overflow-hidden rounded-2xl border border-border/85 text-foreground"
        style={{ boxShadow: 'var(--glass-shadow-pop)' }}
      >
        <div className="relative px-6 py-4 bg-card/85 backdrop-blur-md border-b border-border/80 flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-1.5">
            <div>
              <h2 className="font-serif-claude text-[17px] leading-[1.35] font-semibold tracking-[-0.01em] text-foreground">
                派发任务单中心
              </h2>
              <p className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-muted-foreground mt-0.5">
                冻结基线签发任务单，跨 Worktree 回收草案与回执，或一键直连 MCP。
              </p>
            </div>
            <div
              className="inline-flex items-center gap-1 rounded-full bg-muted/65 p-0.5"
              data-dispatch-drawer-tabs=""
            >
              <button
                type="button"
                data-dispatch-tab="new"
                onClick={() => setDrawerTab('new')}
                className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] leading-none font-medium transition-colors ${
                  drawerTab === 'new'
                    ? 'bg-card text-[color:var(--ink-strong)] shadow-xs'
                    : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                }`}
              >
                派发新任务
              </button>
              <button
                type="button"
                data-dispatch-tab="active"
                onClick={() => setDrawerTab('active')}
                className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] leading-none font-medium tabular-nums transition-colors ${
                  drawerTab === 'active'
                    ? 'bg-card text-[color:var(--ink-strong)] shadow-xs'
                    : 'text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                }`}
              >
                活跃任务单 ({trackedActiveDispatches.length})
              </button>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-mcp-status-dot=""
              aria-expanded={mcpPanelOpen}
              aria-label={`MCP 直连状态：${
                mcpStatus === 'ok'
                  ? '本地服务已就绪'
                  : mcpStatus === 'checking'
                    ? '正在探测'
                    : '本地服务未就绪'
              } · 点击展开 MCP 配置`}
              title={
                mcpStatus === 'ok'
                  ? '本地服务已就绪 · MCP 可直连回写（点击展开配置）'
                  : mcpStatus === 'checking'
                    ? '正在探测本地服务…'
                    : '本地服务未就绪——复制/阅读照常，MCP 回写待启动（点击展开配置）'
              }
              onClick={() => setMcpPanelOpen((v) => !v)}
              className="relative inline-flex size-7 cursor-pointer items-center justify-center rounded-full border border-border/70 hover:bg-accent/60 motion-safe:transition-colors"
            >
              <span
                aria-hidden="true"
                className={`size-2 rounded-full ${
                  mcpStatus === 'ok'
                    ? 'bg-[color:var(--stage-ink-deliver)] shadow-[0_0_6px_color-mix(in_srgb,var(--stage-ink-deliver)_60%,transparent)]'
                    : mcpStatus === 'checking'
                      ? 'bg-[color:var(--ink-soft)] animate-pulse'
                      : 'bg-[color:var(--stage-ink-decision)]'
                }`}
              />
            </button>
            <IconButton label="关闭上下文抽屉" onClick={onClose} className="cursor-pointer">
              <X />
            </IconButton>
          </div>
          {mcpPanelOpen && (
            <div
              ref={mcpPanelRef}
              role="region"
              aria-label="MCP 直连配置"
              data-mcp-status-panel=""
              className="glass-pop glx-popover-in absolute right-4 top-[calc(100%-6px)] z-20 w-[min(30rem,calc(100%-32px))] rounded-[16px] border border-border/80 bg-popover p-3.5 space-y-2 shadow-[var(--glass-shadow-pop)]"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)]">
                  <span
                    aria-hidden="true"
                    className={`w-1.5 h-1.5 rounded-full ${
                      mcpStatus === 'ok'
                        ? 'bg-[color:var(--stage-ink-deliver)]'
                        : mcpStatus === 'checking'
                          ? 'bg-[color:var(--ink-soft)] animate-pulse'
                          : 'bg-[color:var(--stage-ink-decision)]'
                    }`}
                  />
                  {mcpStatus === 'ok' ? (
                    <span className="text-[color:var(--stage-ink-deliver-text)]">本地服务已就绪</span>
                  ) : mcpStatus === 'checking' ? (
                    <span className="text-[color:var(--ink-soft)]">正在探测本地服务…</span>
                  ) : (
                    <span className="text-[color:var(--stage-ink-decision-text)]">
                      本地服务未就绪——复制/阅读照常，MCP 回写待启动
                    </span>
                  )}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button variant="secondary" size="sm" onClick={handleCopyMcpJson} className="cursor-pointer">
                    {mcpJsonCopied ? (
                      <>
                        <Check className="w-3.5 h-3.5" />
                        <span>mcp.json 已复制</span>
                      </>
                    ) : (
                      <>
                        <ClipboardCopy className="w-3.5 h-3.5" />
                        <span>一键复制 mcp.json 配置</span>
                      </>
                    )}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={hostConfigBusy}
                    onClick={() => void handleWriteHostMcpConfig()}
                    data-mcp-host-write={selectedHost}
                    className="cursor-pointer"
                    title={`无损合并写入 ${selectedHostMeta.targetPath}（仅含本地回环配置，绝不写入本机密钥）`}
                  >
                    <span>
                      {hostConfigBusy
                        ? '配置中…'
                        : `自动配置 ${selectedHostMeta.label}`}
                    </span>
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={skillInstallBusy}
                    onClick={() => void handleInstallSkill()}
                    data-mcp-install-skill=""
                    className="cursor-pointer"
                    title="写入官方观澜协作 SKILL.md 到工作区 .claude/skills 与 .agents/skills"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>{skillInstallBusy ? '安装中…' : '一键安装观澜协作 Skill'}</span>
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5" data-mcp-host-selector="">
                <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
                  目标宿主
                </span>
                {MCP_HOST_TARGETS.map((host) => (
                  <button
                    key={host.id}
                    type="button"
                    aria-pressed={selectedHost === host.id}
                    data-mcp-host-option={host.id}
                    onClick={() => {
                      setSelectedHost(host.id);
                      setHostConfigNotice(null);
                    }}
                    className={`cursor-pointer rounded-full border px-2 py-px text-[length:var(--text-micro)] leading-[var(--lh-micro)] transition-colors ${
                      selectedHost === host.id
                        ? 'border-[color:var(--accent-iris)] text-[color:var(--accent-iris-deep)] bg-[color:color-mix(in_srgb,var(--accent-iris)_10%,transparent)]'
                        : 'border-[color:var(--glass-hairline)] text-[color:var(--ink-soft)] hover:text-[color:var(--ink-strong)]'
                    }`}
                    title={host.description}
                  >
                    {host.label} ({host.targetPath})
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/50">
                <label className="flex items-center gap-1.5 text-[length:var(--text-micro)] text-[color:var(--ink-soft)] cursor-pointer select-none">
                  <input
                    type="checkbox"
                    data-mcp-include-hooks=""
                    checked={includeHooksOnConfig}
                    onChange={(e) => setIncludeHooksOnConfig(e.target.checked)}
                    className="cursor-pointer"
                  />
                  <span>同步配置生命周期自动记忆 Hook（SessionStart / Notification / Stop）</span>
                </label>
                <button
                  type="button"
                  disabled={hostConfigBusy}
                  onClick={() => void handleUninstallHooks()}
                  data-mcp-uninstall-hooks=""
                  className="cursor-pointer text-[length:var(--text-micro)] text-[color:var(--ink-soft)] underline decoration-dotted underline-offset-2 hover:text-[color:var(--ink-strong)]"
                >
                  卸载 Hook
                </button>
              </div>
              {hostConfigNotice && (
                <div
                  data-mcp-host-notice=""
                  className={`text-[length:var(--text-micro)] leading-[var(--lh-micro)] rounded-[8px] px-2.5 py-1.5 ${
                    hostConfigNotice.ok
                      ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_10%,transparent)] text-[color:var(--stage-ink-deliver-text)]'
                      : 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                  }`}
                >
                  {hostConfigNotice.message}
                </div>
              )}
            </div>
          )}
        </div>

        <ScrollArea scrollFade className="flex-1 min-h-0">
        <div className="p-6 space-y-4">
          {drawerTab === 'active' ? (
            <div className="space-y-2.5" data-dispatch-active-list="">
              {trackedActiveDispatches.length === 0 ? (
                <Empty className="rounded-2xl border border-dashed border-border/80 bg-card/65 py-8">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Send className="size-4" />
                    </EmptyMedia>
                    <EmptyTitle>当前没有进行中的协同任务单</EmptyTitle>
                    <EmptyDescription>
                      切换到「派发新任务」页签，可立即签发带冻结基线的 DISP-xxx 任务单
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                trackedActiveDispatches.map((d) => {
                  const statusLabel =
                    d.status === 'ready_for_review'
                      ? '待验看'
                      : d.status === 'suspended_hitl'
                        ? '卡点等待拍板'
                        : d.status === 'in_progress'
                          ? '执行中'
                          : '待领取';
                  const shortCmd = buildDispatchShortCommand({
                    dispatchId: d.dispatch_id,
                    title: d.title,
                    directoryRules: d.directory_rules,
                  });
                  return (
                    <div
                      key={d.dispatch_id}
                      data-dispatch-card={d.dispatch_id}
                      className="rounded-xl border border-border/80 bg-card/85 p-3.5 space-y-2"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-mono text-[11px] font-semibold text-[color:var(--accent-iris-deep)]">
                              {d.dispatch_id}
                            </span>
                            <span className="rounded-full bg-muted/80 px-2 py-0.5 text-[10.5px] font-medium text-[color:var(--ink-strong)]">
                              {statusLabel}
                            </span>
                            {d.is_stalled && (
                              <span className="rounded-full bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_14%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[color:var(--stage-ink-decision-text)]">
                                疑似失联停滞
                              </span>
                            )}
                          </div>
                          <p className="text-[13px] font-medium text-[color:var(--ink-strong)]">
                            {d.title}
                          </p>
                          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[color:var(--ink-soft)]">
                            <span>平台：{d.target_platform || '通用 MCP'}</span>
                            {d.branch && (
                              <span className="inline-flex items-center gap-1">
                                <GitBranch className="size-3" />
                                {d.branch}
                              </span>
                            )}
                            <span>改动：{d.changed_paths.length} 项</span>
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5 pt-1">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => {
                            void copyTextWithDesktopFallback(shortCmd).then((r) => {
                              if (!r.ok) return;
                              setCopiedDispatchId(d.dispatch_id);
                              setTimeout(() => setCopiedDispatchId(null), 1800);
                            });
                          }}
                          className="cursor-pointer"
                        >
                          {copiedDispatchId === d.dispatch_id ? (
                            <>
                              <Check className="w-3.5 h-3.5" />
                              <span>已复制短令</span>
                            </>
                          ) : (
                            <>
                              <ClipboardCopy className="w-3.5 h-3.5" />
                              <span>复制 3 行短令</span>
                            </>
                          )}
                        </Button>
                        {onSelectDispatch && (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => onSelectDispatch(d.dispatch_id)}
                            className="cursor-pointer"
                          >
                            查看回执详情
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={dispatchBusy}
                          onClick={() => void handleCancelActiveDispatch(d.dispatch_id)}
                          className="ml-auto cursor-pointer text-[color:var(--ink-soft)]"
                        >
                          取消任务单
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          ) : (
          <>
          <div className="rounded-[var(--r-block)] border border-border/80 bg-card/80 px-3.5 py-3 space-y-2">
            <label className="block space-y-1">
              <span className="text-[11px] font-medium text-[color:var(--ink-soft)]">
                任务单标题
              </span>
              <input
                type="text"
                data-dispatch-title-input=""
                value={dispatchTitle}
                onChange={(e) => setDispatchTitle(e.target.value)}
                placeholder="输入本次派发给智能体的明确目标（例如：实现认证模块并补齐单测）"
                className="w-full rounded-lg border border-border/80 bg-background/80 px-2.5 py-1.5 text-[12.5px] text-[color:var(--ink-strong)] outline-none focus:border-[color:var(--accent-iris)]"
              />
            </label>
            <details className="text-[11px] text-[color:var(--ink-soft)]">
              <summary className="cursor-pointer select-none hover:text-[color:var(--ink-strong)]">
                目录落点规矩（{effectiveRules.length} 条生效 · 自动同步主库记忆）
              </summary>
              <input
                type="text"
                data-dispatch-dir-rules-input=""
                value={directoryRulesText}
                onChange={(e) => setDirectoryRulesText(e.target.value)}
                placeholder="用分号分隔目录规矩，如：新建文档必须放 docs/；禁止写临时文件到根目录"
                className="mt-1.5 w-full rounded-lg border border-border/75 bg-background/80 px-2.5 py-1 font-mono text-[11px] text-[color:var(--ink-strong)] outline-none focus:border-[color:var(--accent-iris)]"
              />
            </details>
          </div>

          {decisionChangeNote && <DecisionChangeNoteCard note={decisionChangeNote} />}

          {redactedSecretsCount > 0 && (
            <div
              data-context-redacted-notice=""
              className="rounded-[var(--r-block)] border border-[color:color-mix(in_srgb,var(--stage-ink-deliver)_32%,transparent)] bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_10%,var(--card))] px-3 py-2 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--stage-ink-deliver-text)]"
            >
              安全脱敏护栏已拦截并隐藏 {redactedSecretsCount} 处疑似密钥/敏感凭证（替换为 [REDACTED_SECRET]），未混入任何本机环境变量。
            </div>
          )}

          <div className="rounded-[var(--r-block)] border border-[color:var(--glass-hairline)] bg-muted/65 px-3 py-2.5 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium px-1.5 py-0.5 rounded-[var(--r-pill)] bg-[color:color-mix(in_srgb,var(--accent-iris)_10%,transparent)] text-[color:var(--accent-iris-ink)]">
                {intent === 'document' ? '文档正文页' : intent === 'initiative' ? '专项详情' : '首页总览'}
              </span>
              <span className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)] truncate">
                {intentTemplate}
              </span>
            </div>
            {presetPointers.length > 0 &&
              (mountedPresetCount === presetPointers.length ? (
                <p
                  data-preset-auto-mounted=""
                  className="flex items-center gap-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--stage-ink-deliver-text)]"
                >
                  <Check className="w-3.5 h-3.5 shrink-0" />
                  <span>默认上下文已自动带入（{presetPointers.length} 项已选）</span>
                </p>
              ) : (
                <Button
                  variant={mountedPresetCount === 0 ? 'primary' : 'secondary'}
                  size="sm"
                  fullWidth
                  onClick={() => onMountPointers(presetPointers)}
                  className="cursor-pointer"
                >
                  <Check className="w-3.5 h-3.5" />
                  <span>
                    {mountedPresetCount === 0
                      ? `带入默认上下文 (${presetPointers.length} 项已选)`
                      : `补齐默认上下文 (${presetPointers.length - mountedPresetCount} 项)`}
                  </span>
                </Button>
              ))}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-faint)]">
              场景
            </span>
            {(
              [
                { key: 'todo' as const, icon: '⚡', label: '本轮待办与新拍板' },
                { key: 'doc' as const, icon: '📄', label: '当前文档 + 引用' },
                { key: 'memory' as const, icon: '🧠', label: '仅长期记忆' },
              ]
            ).map((preset) => (
              <button
                key={preset.key}
                type="button"
                data-context-preset={preset.key}
                onClick={() => applyScenePreset(preset.key)}
                className="cursor-pointer rounded-full border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)] px-2 py-0.5 text-[11px] leading-none text-[color:var(--ink-soft)] transition-colors hover:border-[color:color-mix(in_srgb,var(--sem-memory)_45%,transparent)] hover:text-[color:var(--ink-strong)]"
              >
                <span aria-hidden="true">{preset.icon}</span> {preset.label}
              </button>
            ))}
            {presetNotice && (
              <span
                data-context-preset-notice=""
                className="text-[10.5px] leading-none text-[color:var(--ink-faint)]"
              >
                {presetNotice}
              </span>
            )}
          </div>

          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="inline-flex items-center gap-1 rounded-[10px] bg-[color:var(--depth-1-bg)] p-0.5">
              <Chip
                active={viewFormat === 'markdown'}
                onClick={() => setViewFormat('markdown')}
                className="cursor-pointer"
              >
                Markdown 提示词清单
              </Chip>
              <Chip
                active={viewFormat === 'json'}
                onClick={() => setViewFormat('json')}
                className="cursor-pointer"
              >
                MCP 载荷 (JSON)
              </Chip>
            </div>

            {pointers.length > 0 && (
              <Button
                variant="danger"
                size="sm"
                onClick={onClearPointers}
                className="cursor-pointer"
                title="移除证据篮里的全部本轮片段（不影响工作区文件）"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>清空本轮已交棒片段</span>
              </Button>
            )}
          </div>

          <div className="space-y-2.5">
            {pointers.length === 0 && (
              <Empty className="rounded-2xl border border-dashed border-border/80 bg-card/65 py-6">
                <EmptyHeader>
                  <EmptyMedia variant="icon">
                    <ClipboardCopy className="size-4" />
                  </EmptyMedia>
                  <EmptyTitle>证据篮暂未装入条目</EmptyTitle>
                  <EmptyDescription>
                    可在阅读器、Ctrl+K 检索或轻预览中按 Tab 一键收集文档与决策引用，或点上方按钮带入当前路由默认上下文
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
            {pointers.map((p, idx) => (
              <div
                key={`${p.file_id}-${p.revision_id}-${idx}`}
                className="depth-2-card depth-2-card-hover p-3.5 space-y-1.5"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium px-2 py-0.5 rounded-[var(--r-pill)] bg-[color:color-mix(in_srgb,var(--accent-iris)_10%,transparent)] text-[color:var(--accent-iris-ink)] shrink-0">
                        {EVIDENCE_KIND_LABEL[p.evidence_kind]}
                      </span>
                      {(() => {
                        const currentRev = currentRevisionByFileId?.[p.file_id];
                        const drifted =
                          Boolean(currentRev) &&
                          Boolean(p.revision_id) &&
                          currentRev !== p.revision_id;
                        if (!drifted) return null;
                        return (
                          <span
                            data-pointer-drifted=""
                            className="shrink-0 rounded-full border border-[color:color-mix(in_srgb,var(--stage-ink-decision)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] px-2 py-0.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium text-[color:var(--stage-ink-decision-text)]"
                            title="篮内片段指向旧版本：该文件在入篮后出现了新版本，交棒前建议重收或改为元数据粒度"
                          >
                            基线已漂移
                          </span>
                        );
                      })()}
                      <span
                        className="shrink-0 rounded-[var(--r-ctl)] bg-[color:var(--depth-1-bg)] px-1.5 py-0.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-medium text-[color:var(--ink-soft)]"
                        title={`任务包：${taskPackageOf(p.relative_path).name}`}
                      >
                        {taskPackageOf(p.relative_path).name}
                      </span>
                      <span
                        className="font-mono text-[color:var(--accent-iris-deep)] text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium truncate"
                        title={p.relative_path}
                      >
                        {basenameOf(p.relative_path)}
                      </span>
                    </div>
                    <div className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] tabular-nums">
                      {formatLocatorLabel(p.locator)}
                    </div>
                    <p className="text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-soft)] line-clamp-2">
                      {cleanDisplayText(p.excerpt) || p.excerpt}
                    </p>
                    <div className="flex flex-wrap items-center gap-1 pt-0.5">
                      <label className="mr-0.5 flex items-center gap-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
                        <span>注入粒度</span>
                        <select
                          value={granularityOf(p)}
                          aria-label={`第 ${idx + 1} 条证据的注入粒度`}
                          data-context-granularity-active={`${idx}:${granularityOf(p)}`}
                          onChange={(e) =>
                            onUpdatePointerGranularity(idx, e.target.value as ContextGranularity)
                          }
                          className="cursor-pointer rounded-[var(--r-ctl)] border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg)] px-1.5 py-0.5 text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-strong)]"
                        >
                          {GRANULARITY_CHIPS.map((chip) => (
                            <option
                              key={chip.key}
                              value={chip.key}
                              data-context-granularity={`${idx}:${chip.key}`}
                            >
                              {chip.label}
                            </option>
                          ))}
                          {granularityOf(p) === 'decisions_only' && (
                            <option
                              value="decisions_only"
                              data-context-granularity={`${idx}:decisions_only`}
                            >
                              {granularityLabelOf(p)}
                            </option>
                          )}
                        </select>
                      </label>
                      {(() => {
                        const serverItem = serverItemById.get(p.file_id);
                        const itemTokens = serverItem
                          ? serverItem.est_tokens
                          : Math.ceil(
                              estimateItemTokens({
                                fileId: p.file_id,
                                granularity: granularityOf(p),
                                sizeBytes: p.sizeBytes ?? null,
                              })
                            );
                        const itemChars = serverItem?.est_chars ?? estimateItemChars({
                          fileId: p.file_id,
                          granularity: granularityOf(p),
                          sizeBytes: p.sizeBytes ?? null,
                        });
                        return (
                          <span
                            className="ml-1 text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-mono text-[color:var(--ink-soft)] tabular-nums"
                            title={
                              serverItem
                                ? '服务端按真实快照实算'
                                : p.sizeBytes
                                  ? '按当前版体量上界估算'
                                  : '体量未知（按 0 估算）'
                            }
                          >
                            约 {itemChars} 字 · {itemTokens} tok
                          </span>
                        );
                      })()}
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                    <span className="font-mono text-[length:var(--text-micro)] leading-[var(--lh-micro)] tabular-nums text-[color:var(--ink-soft)]">[{idx + 1}]</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => onRemovePointer(idx)}
                      aria-label={`移除第 ${idx + 1} 条证据`}
                      className="cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </Button>
                  </div>
                </div>
              </div>
            ))}
          </div>

          <div
            className={`space-y-2 rounded-[12px] border px-3.5 py-2.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] tabular-nums ${
              budgetView.overThreshold
                ? 'border-[color:var(--stage-ink-decision)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] text-[color:var(--stage-ink-decision-text)]'
                : 'border-[color:var(--glass-hairline)] bg-card/85 text-[color:var(--ink-soft)]'
            }`}
            data-context-budget-bar=""
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-[color:var(--ink-strong)]">
                {formatBudgetLine(budgetView)}
              </span>
              <span className="font-mono text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)]">
                约 {(budgetView.estChars ?? 0).toLocaleString()} 字符
              </span>
            </div>
            {budgetView.overThreshold && (
              <div className="text-[length:var(--text-micro)] leading-[var(--lh-micro)]">
                超出推荐阈值，建议降级：
                {budgetView.downgradeSuggestions.length === 0 ? (
                  <span>无可降级条目</span>
                ) : (
                  budgetView.downgradeSuggestions.map((fileId) => {
                    const idx = pointers.findIndex((p) => p.file_id === fileId);
                    if (idx < 0) return null;
                    return (
                      <button
                        key={fileId}
                        type="button"
                        data-context-downgrade={fileId}
                        onClick={() => onUpdatePointerGranularity(idx, 'summary')}
                        className="mx-1 underline underline-offset-2 cursor-pointer"
                        title="将该文档注入粒度降为仅大纲与结论"
                      >
                        {basenameOf(pointers[idx].relative_path)} → 仅大纲与结论
                      </button>
                    );
                  })
                )}
              </div>
            )}
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[color:var(--depth-1-bg)]">
              <div
                className="h-full rounded-full transition-all duration-300"
                style={{
                  width: `${Math.max(tokenRatio, budgetView.estTokens > 0 ? 4 : 0)}%`,
                  background: budgetView.overThreshold
                    ? 'var(--stage-ink-decision)'
                    : 'linear-gradient(90deg, var(--accent-iris) 0%, var(--stage-ink-deliver) 100%)',
                }}
              />
            </div>
          </div>

          {recommendedMounts.length > 0 && (
            <details className="rounded-[var(--r-block)] border border-[color:var(--glass-hairline)] bg-muted/65 px-3 py-2">
              <summary className="cursor-pointer text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-soft)]">
                推荐挂载（基于星图血缘与代码引用） · {recommendedMounts.length}
              </summary>
              <div className="mt-2 space-y-1.5">
                {recommendedMounts.map(({ pointer, reason }) => (
                  <div
                    key={`rec-${pointer.file_id}`}
                    className="flex items-center justify-between gap-2 rounded-[var(--r-ctl)] border border-[color:var(--glass-hairline)] bg-card/80 px-2.5 py-1.5"
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="shrink-0 rounded-[var(--r-pill)] px-1.5 py-px text-[length:var(--text-micro)] leading-[var(--lh-micro)] bg-[color:color-mix(in_srgb,var(--accent-iris)_10%,transparent)] text-[color:var(--accent-iris-ink)]"
                        title={`推荐依据：${reason}`}
                      >
                        {reason}
                      </span>
                      <span className="font-mono text-[length:var(--text-ui)] leading-[var(--lh-ui)] text-[color:var(--ink-strong)] truncate" title={pointer.relative_path}>
                        {basenameOf(pointer.relative_path)}
                      </span>
                    </span>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onMountPointers([pointer])}
                      className="cursor-pointer shrink-0"
                    >
                      一键挂载
                    </Button>
                  </div>
                ))}
              </div>
            </details>
          )}

          {upstreamSnippets.length > 0 && (
            <details
              open
              data-context-upstream-snippets=""
              className="rounded-[var(--r-block)] border border-[color:var(--glass-hairline)] bg-muted/65 px-3 py-2"
            >
              <summary className="cursor-pointer text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-medium text-[color:var(--ink-strong)]">
                上游规范引用片段（已自动随包带入） · {upstreamSnippets.length}
              </summary>
              <div className="mt-2 space-y-2">
                {upstreamSnippets.map((up) => (
                  <div
                    key={`up-${up.file_id}`}
                    className="rounded-[var(--r-ctl)] border border-[color:var(--glass-hairline)] bg-card/80 px-2.5 py-2 space-y-1"
                  >
                    <div className="flex items-center justify-between gap-2 text-[length:var(--text-micro)] leading-[var(--lh-micro)]">
                      <span className="font-mono font-medium text-[color:var(--accent-iris-deep)] truncate" title={up.path}>
                        {up.path}
                        {up.version_label ? ` (${up.version_label})` : ''}
                      </span>
                      <span className="shrink-0 font-mono text-[color:var(--ink-soft)] tabular-nums">
                        {up.est_chars} 字 · {up.est_tokens} tok
                      </span>
                    </div>
                    <pre className="text-[11px] leading-[1.45] font-mono text-[color:var(--ink-soft)] whitespace-pre-wrap break-all max-h-24 overflow-y-auto">
                      {up.snippet}
                    </pre>
                  </div>
                ))}
              </div>
            </details>
          )}

          <details className="group space-y-1.5">
            <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
              <span className="flex items-center gap-1.5 text-[length:var(--text-ui)] leading-[var(--lh-ui)] font-semibold text-[color:var(--ink-soft)]">
                <span className="font-mono text-[length:var(--text-micro)] font-normal tabular-nums text-[color:var(--ink-faint)]">
                  预计 ~{budgetView.estTokens} Tokens
                </span>
                <span aria-hidden="true" className="text-[color:var(--ink-faint)]">
                  ·
                </span>
                <span>展开预览生成文本</span>
                <span
                  aria-hidden="true"
                  className="text-[10px] text-[color:var(--ink-faint)] transition-transform group-open:rotate-180"
                >
                  ▾
                </span>
              </span>
              <span className="flex items-center gap-1.5 font-mono text-[10.5px] text-[color:var(--ink-faint)] tabular-nums shrink-0">
                <span
                  data-context-source-parity={isServerAuthoritative ? 'server' : 'offline'}
                  className={
                    isServerAuthoritative
                      ? 'text-[color:var(--stage-ink-deliver-text)]'
                      : 'text-[color:var(--ink-soft)]'
                  }
                >
                  {serverSyncing
                    ? '同步中…'
                    : isServerAuthoritative
                      ? '服务端同源 · 与 MCP 逐字节一致'
                      : '离线降级预览'}
                </span>
                <span>·</span>
                <span>
                  {viewFormat === 'json' ? 'JSON' : 'MARKDOWN'} · {formattedText.length} 字符
                </span>
              </span>
            </summary>
            <pre
              data-context-export-preview=""
              className="p-3.5 rounded-[12px] border border-[color:var(--glass-hairline)] bg-[color:var(--depth-1-bg-soft)] text-[11.5px] leading-[1.55] font-mono text-[color:var(--ink-strong)] whitespace-pre-wrap break-all max-h-64 overflow-y-auto shadow-[inset_0_1px_3px_rgba(38,36,61,0.04)]"
            >
              {formattedText}
            </pre>
          </details>
          </>
          )}
        </div>
        </ScrollArea>

        <div className="p-4 border-t border-border/80 bg-card/85 backdrop-blur-xl flex flex-col items-stretch gap-2">
          {dispatchNotice && (
            <div
              data-dispatch-notice=""
              role="status"
              className={`rounded-lg px-3 py-1.5 text-[11.5px] leading-4 ${
                dispatchNotice.ok
                  ? 'bg-[color:color-mix(in_srgb,var(--stage-ink-deliver)_12%,transparent)] text-[color:var(--stage-ink-deliver-text)]'
                  : 'bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_12%,transparent)] text-[color:var(--stage-ink-decision-text)]'
              }`}
            >
              {dispatchNotice.message}
            </div>
          )}
          <Button
            variant="primary"
            fullWidth
            disabled={dispatchBusy}
            onClick={() => void handleIssueAndCopyShortCommand()}
            data-dispatch-submit-primary=""
            className="cursor-pointer transition-all duration-200 active:scale-[0.99]"
          >
            <Send className="w-4 h-4" />
            <span>{dispatchBusy ? '正在签发…' : '签发任务单并复制 3 行短令'}</span>
          </Button>
          {(availableAdapters.length > 0 || customLaunchTemplate) && (
            <div className="flex flex-wrap items-center gap-1.5" data-dispatch-tier2-bar="">
              {availableAdapters.map((ad) => (
                <Button
                  key={ad.id}
                  variant="secondary"
                  size="sm"
                  disabled={dispatchBusy}
                  onClick={() =>
                    void handleLaunchWithAdapter(ad.id as 'orca' | 'claude' | 'codex')
                  }
                  data-dispatch-adapter-btn={ad.id}
                  title={ad.hint}
                  className="cursor-pointer"
                >
                  <Play className="w-3 h-3" />
                  <span>{ad.id === 'orca' ? '派给 Orca（隔离 Worktree）' : `派给 ${ad.label}`}</span>
                </Button>
              ))}
              {customLaunchTemplate && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={dispatchBusy}
                  onClick={() => void handleLaunchWithAdapter('custom', customLaunchTemplate)}
                  data-dispatch-adapter-btn="custom"
                  className="cursor-pointer"
                >
                  <Play className="w-3 h-3" />
                  <span>用自定义命令派发</span>
                </Button>
              )}
            </div>
          )}
          <label className="flex items-center gap-2 text-[11px] text-[color:var(--ink-soft)] cursor-pointer select-none">
            <input
              type="checkbox"
              data-dispatch-auto-wake-toggle=""
              checked={autoWakeOrca}
              onChange={(e) => {
                const next = e.target.checked;
                setAutoWakeOrca(next);
                writeAutoWakeBridgeEnabled(next);
              }}
              className="cursor-pointer"
            />
            <span>拍板解锁后自动唤醒 Orca 挂起终端（默认关闭）</span>
          </label>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-0.5">
            <button
              type="button"
              onClick={handleCopy}
              data-context-copy-state={copied ? 'copied' : 'idle'}
              aria-live="polite"
              className="cursor-pointer text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] underline decoration-dotted underline-offset-2 hover:text-[color:var(--ink-strong)]"
            >
              {copied
                ? `已复制 · 约 ${budgetView.estTokens} Tokens`
                : `一键复制上下文清单 (${pointers.length} 项已选)`}
            </button>
            {onCopyHandoff && (
              <button
                type="button"
                onClick={onCopyHandoff}
                className="cursor-pointer text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--ink-soft)] underline decoration-dotted underline-offset-2 hover:text-[color:var(--ink-strong)]"
              >
                或只复制本轮增量任务单
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};


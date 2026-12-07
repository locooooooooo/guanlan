import type {
  DispatchChangedPathDto,
  DispatchContextDriftDto,
  DispatchSummaryDto,
  ReviewBoardBucket,
  RevisionProposalRecord,
} from '../services/apiTypes';
import {
  ASSET_ROLE_LABELS,
  ASSET_ROLE_ORDER,
  isNoiseFilePath,
  semanticRoleOfPath,
  type AssetSemanticRole,
} from './assetRoles';
import { localDay } from './timeFormat';

export const DISPATCH_STRAY_IGNORED_STORAGE_KEY = 'guanlan.dispatch.strayIgnored.v1';

export const DISPATCH_ROLE_ORDER: readonly AssetSemanticRole[] = ASSET_ROLE_ORDER;

export const DISPATCH_ROLE_TITLES: Record<AssetSemanticRole, string> = {
  memory: `① ${ASSET_ROLE_LABELS.memory}`,
  decision: `② ${ASSET_ROLE_LABELS.decision}`,
  contract: `③ ${ASSET_ROLE_LABELS.contract}`,
  business: `④ ${ASSET_ROLE_LABELS.business}`,
  engineering: `⑤ ${ASSET_ROLE_LABELS.engineering}`,
};

export interface ClassifiedDispatchDrift {
  level: 'verified' | 'concurrent' | 'stale';
  staleItems: DispatchContextDriftDto[];
  concurrentItems: DispatchContextDriftDto[];
}

export interface ParsedAiRecommendation {
  summary: string | null;
  preferred: string | null;
  candidates: string[];
}

export type DispatchChangeRenderState = 'draft' | 'unmerged_worktree' | 'in_main_worktree';

export interface GroupedDispatchChangeItem {
  relPath: string;
  changeKind: string;
  role: AssetSemanticRole;
  isNoise: boolean;
  inMainWorktree: boolean;
  renderState: DispatchChangeRenderState;
  honestBadge: string;
  canOpenMainDiff: boolean;
  baselineRevisionId: string | null;
  targetRevisionId: string | null;
  baselineSeq: number | null;
  draftId: string | null;
  draftVersionLabel: string | null;
  draftConflict: boolean;
  canAdoptDraft: boolean;
}

export interface GroupedDispatchChanges {
  groups: Array<{
    role: AssetSemanticRole;
    label: string;
    items: GroupedDispatchChangeItem[];
  }>;
  noiseItems: GroupedDispatchChangeItem[];
  totalCount: number;
}

export interface StrayArtifactSuggestionDto {
  relPath: string;
  reason: string;
  recommendedAction: 'move' | 'trash';
  recommendedDir: string | null;
}

const STRAY_WHITELIST_NAMES = new Set([
  'readme.md',
  'agents.md',
  'claude.md',
  'license',
  'license.md',
  'changelog.md',
  'contributing.md',
  'cargo.toml',
  'package.json',
  'tsconfig.json',
  'vite.config.ts',
  'vite.config.js',
]);

const STRAY_TEMP_TOKENS = new Set(['tmp', 'temp', 'scratch', 'debug']);
const STRAY_DOC_TOKENS = new Set(['tmp', 'temp', 'scratch', 'debug', 'notes', 'draft', 'summary', 'plan']);
const ARCHIVE_DOC_PREFIXES = ['docs/', 'specs/', 'archive/', 'notes/'];

/** 把任务单状态映射到批阅看板 6 条既有泳道（失联优先级最高 → unknown；cancelled 返回 null）。 */
export function mapDispatchToReviewLane(d: DispatchSummaryDto): ReviewBoardBucket | null {
  if (d.status === 'cancelled') return null;
  if (d.is_stalled) return 'unknown';
  switch (d.status) {
    case 'suspended_hitl':
      return 'pending_decision';
    case 'ready_for_review':
      return 'awaiting_receipt';
    case 'issued':
      return 'dispatchable';
    case 'in_progress':
      return 'agent_running';
    case 'accepted':
      return 'completed';
    default:
      return 'unknown';
  }
}

/** 区分上下文哈希漂移性质（旧版跑偏高危 stale_read vs 并发演进 concurrent_update vs 已核验 verified）。 */
export function classifyDispatchDrift(
  drifts: readonly DispatchContextDriftDto[]
): ClassifiedDispatchDrift {
  const staleItems: DispatchContextDriftDto[] = [];
  const concurrentItems: DispatchContextDriftDto[] = [];
  for (const item of drifts) {
    if (item.drift_type === 'stale_read') {
      staleItems.push(item);
    } else if (item.drift_type === 'concurrent_update') {
      concurrentItems.push(item);
    }
  }
  const level =
    staleItems.length > 0 ? 'stale' : concurrentItems.length > 0 ? 'concurrent' : 'verified';
  return { level, staleItems, concurrentItems };
}

/** 安全提取 ai_recommendation（仅供 UI 原位预填，绝不越权拍板）。 */
export function extractAiRecommendation(aiRec: unknown): ParsedAiRecommendation {
  if (!aiRec) return { summary: null, preferred: null, candidates: [] };
  if (typeof aiRec === 'string') {
    const trimmed = aiRec.trim();
    return { summary: trimmed || null, preferred: trimmed || null, candidates: trimmed ? [trimmed] : [] };
  }
  if (Array.isArray(aiRec)) {
    const cands = aiRec
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim())
      .filter(Boolean);
    return { summary: null, preferred: cands[0] ?? null, candidates: cands };
  }
  if (typeof aiRec === 'object') {
    const rec = aiRec as Record<string, unknown>;
    const summary = typeof rec.summary === 'string' && rec.summary.trim() ? rec.summary.trim() : null;
    const preferred =
      typeof rec.preferred === 'string' && rec.preferred.trim()
        ? rec.preferred.trim()
        : typeof rec.decision === 'string' && rec.decision.trim()
          ? rec.decision.trim()
          : null;
    const rawList = Array.isArray(rec.candidates)
      ? rec.candidates
      : Array.isArray(rec.options)
        ? rec.options
        : [];
    const candidates = rawList
      .filter((x): x is string => typeof x === 'string')
      .map((s) => s.trim())
      .filter(Boolean);
    if (preferred) {
      const idx = candidates.indexOf(preferred);
      if (idx > 0) candidates.splice(idx, 1);
      if (idx !== 0) candidates.unshift(preferred);
    }
    return { summary, preferred: preferred ?? candidates[0] ?? null, candidates };
  }
  return { summary: null, preferred: null, candidates: [] };
}

/** 按五大语义角色跨目录聚拢改动，并严格落实合并前/后双态诚实渲染（未入主树绝不伪造版本）。 */
export function groupDispatchChanges(input: {
  dispatch: DispatchSummaryDto;
  proposals?: readonly RevisionProposalRecord[];
}): GroupedDispatchChanges {
  const { dispatch, proposals = [] } = input;
  const baseByPath = new Map(
    dispatch.baseline_revisions.map((b) => [b.rel_path.replace(/\\/g, '/'), b])
  );
  const proposalByPath = new Map<string, RevisionProposalRecord>();
  for (const p of proposals) {
    if (p.status !== 'proposed') continue;
    const norm = p.path.replace(/\\/g, '/');
    if (!proposalByPath.has(norm)) proposalByPath.set(norm, p);
  }

  const buckets: Record<AssetSemanticRole, GroupedDispatchChangeItem[]> = {
    memory: [],
    decision: [],
    contract: [],
    business: [],
    engineering: [],
  };
  const noiseItems: GroupedDispatchChangeItem[] = [];

  for (const ch of dispatch.changed_paths) {
    const relPath = ch.rel_path.replace(/\\/g, '/');
    const role = semanticRoleOfPath(relPath);
    const isNoise = isNoiseFilePath(relPath);
    const baseline = baseByPath.get(relPath) ?? null;
    const draft = proposalByPath.get(relPath) ?? null;

    let renderState: DispatchChangeRenderState;
    let honestBadge: string;
    let canOpenMainDiff = false;
    let targetRevisionId: string | null = null;
    let baselineRevisionId: string | null = baseline?.revision_id ?? null;

    if (draft) {
      renderState = 'draft';
      honestBadge = `修订草案 ${draft.draft_version_label || 'draft'}`;
      canOpenMainDiff = Boolean(ch.in_main_worktree && ch.indexed_revision_id && baselineRevisionId);
      targetRevisionId = ch.in_main_worktree ? ch.indexed_revision_id ?? null : null;
    } else if (!ch.in_main_worktree) {
      renderState = 'unmerged_worktree';
      honestBadge = '未合入主工作树（Agent 上报变更）';
      canOpenMainDiff = false;
      baselineRevisionId = null;
      targetRevisionId = null;
    } else {
      renderState = 'in_main_worktree';
      targetRevisionId = ch.indexed_revision_id ?? null;
      canOpenMainDiff = Boolean(targetRevisionId);
      honestBadge = baseline
        ? `已入主库 (v${baseline.seq || 1} → 最新)`
        : ch.change_kind === 'added'
          ? '已入主库（新增）'
          : '已入主库';
    }

    const row: GroupedDispatchChangeItem = {
      relPath,
      changeKind: ch.change_kind,
      role,
      isNoise,
      inMainWorktree: ch.in_main_worktree,
      renderState,
      honestBadge,
      canOpenMainDiff,
      baselineRevisionId,
      targetRevisionId,
      baselineSeq: baseline?.seq ?? null,
      draftId: draft?.draft_id ?? null,
      draftVersionLabel: draft?.draft_version_label ?? null,
      draftConflict: Boolean(draft?.conflict),
      canAdoptDraft: Boolean(draft),
    };

    if (isNoise) {
      noiseItems.push(row);
    } else {
      buckets[role].push(row);
    }
  }

  const groups = DISPATCH_ROLE_ORDER.map((role) => ({
    role,
    label: DISPATCH_ROLE_TITLES[role],
    items: buckets[role],
  })).filter((g) => g.items.length > 0);

  return {
    groups,
    noiseItems,
    totalCount: dispatch.changed_paths.length,
  };
}

function splitFilenameTokens(lowerBase: string): string[] {
  const dotIdx = lowerBase.lastIndexOf('.');
  const stem = dotIdx > 0 ? lowerBase.slice(0, dotIdx) : lowerBase;
  return stem.split(/[_\-.]+/).filter(Boolean);
}

function extractRuleDirs(directoryRules: readonly string[]): string[] {
  const dirs: string[] = [];
  for (const rule of directoryRules) {
    for (const token of rule.split(/[\s`'""（）(),，;；:：。]+/)) {
      const trimmed = token.replace(/^\/+|\/+$/g, '');
      if (!trimmed || !token.includes('/') || trimmed.includes('.')) continue;
      const norm = trimmed.replace(/\\/g, '/');
      if (!dirs.includes(norm)) dirs.push(norm);
    }
  }
  return dirs;
}

/** 镜像 Rust `candidate_weaver::detect_stray_artifacts`：仅扫描已入主树的 added 文件。 */
export function detectStrayArtifactsForDispatch(
  changedPaths: readonly DispatchChangedPathDto[],
  existingPaths: readonly string[],
  directoryRules: readonly string[]
): StrayArtifactSuggestionDto[] {
  const out: StrayArtifactSuggestionDto[] = [];
  const ruleDirs = extractRuleDirs(directoryRules);

  for (const item of changedPaths) {
    if (item.change_kind !== 'added' || !item.in_main_worktree) continue;
    const rel = item.rel_path.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel) continue;
    const base = rel.split('/').pop() ?? rel;
    const lowerBase = base.toLowerCase();
    if (STRAY_WHITELIST_NAMES.has(lowerBase)) continue;

    const isRootFile = !rel.includes('/');
    const isDocExt = lowerBase.endsWith('.md') || lowerBase.endsWith('.txt');
    const isScriptExt =
      lowerBase.endsWith('.mjs') ||
      lowerBase.endsWith('.sh') ||
      lowerBase.endsWith('.ps1') ||
      lowerBase.endsWith('.py');
    const lowerRel = rel.toLowerCase();
    const inArchiveDir = ARCHIVE_DOC_PREFIXES.some((p) => lowerRel.startsWith(p));
    const tokens = splitFilenameTokens(lowerBase);
    const hasTempToken = tokens.some((t) => STRAY_TEMP_TOKENS.has(t));
    const hasStrayDocToken = tokens.some((t) => STRAY_DOC_TOKENS.has(t));

    const violatedRule =
      isRootFile && isDocExt
        ? ruleDirs.find((d) => d.startsWith('docs') || d.startsWith('specs')) ?? null
        : isRootFile && isScriptExt
          ? ruleDirs.find((d) => d.startsWith('scripts')) ?? null
          : null;

    let reason: string | null = null;
    if (isRootFile && isDocExt) {
      reason = '工作区根目录新建文档，建议归档至规范目录';
    } else if (hasStrayDocToken && !inArchiveDir) {
      reason = hasTempToken
        ? '命中临时/调试产物命名，建议移入系统回收站或归档'
        : '过程记录/方案草稿位于非文档归档区';
    } else if (violatedRule) {
      reason = `偏离任务单目录规矩（期望归于 ${violatedRule}）`;
    }
    if (!reason) continue;

    if (hasTempToken) {
      out.push({
        relPath: rel,
        reason,
        recommendedAction: 'trash',
        recommendedDir: null,
      });
      continue;
    }

    const ext = lowerBase.includes('.') ? lowerBase.split('.').pop() ?? 'md' : 'md';
    let recDir =
      violatedRule ??
      (isScriptExt
        ? ruleDirs.find((d) => d.startsWith('scripts'))
        : ruleDirs.find((d) => d.startsWith('docs') || d.startsWith('specs'))) ??
      null;
    if (!recDir) {
      const counts = new Map<string, number>();
      const suffix = `.${ext}`;
      for (const p of existingPaths) {
        const norm = p.replace(/\\/g, '/');
        if (!norm.toLowerCase().endsWith(suffix)) continue;
        const slash = norm.lastIndexOf('/');
        if (slash <= 0) continue;
        const dir = norm.slice(0, slash);
        counts.set(dir, (counts.get(dir) ?? 0) + 1);
      }
      let bestDir: string | null = null;
      let bestCount = 0;
      for (const [d, c] of counts.entries()) {
        if (c > bestCount || (c === bestCount && bestDir !== null && d < bestDir)) {
          bestDir = d;
          bestCount = c;
        }
      }
      recDir = bestDir ?? (isScriptExt ? 'scripts' : 'docs');
    }

    out.push({
      relPath: rel,
      reason,
      recommendedAction: 'move',
      recommendedDir: recDir,
    });
  }

  return out;
}

/** 将已结案（accepted）任务单按本地自然日归组，供每日脉络（DailyReviewStream）织入迭代包。 */
export function groupAcceptedDispatchesByLocalDay(
  dispatches: readonly DispatchSummaryDto[]
): Record<string, DispatchSummaryDto[]> {
  const byDay: Record<string, DispatchSummaryDto[]> = {};
  for (const d of dispatches) {
    if (d.status !== 'accepted') continue;
    const iso = new Date(d.updated_at_ms).toISOString();
    const day = localDay(iso);
    if (!day) continue;
    if (!byDay[day]) byDay[day] = [];
    byDay[day].push(d);
  }
  return byDay;
}

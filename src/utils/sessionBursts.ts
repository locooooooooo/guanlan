import type {
  DecisionAssertion,
  FileRecord,
  RelationEdge,
  TimelineEvent,
} from '../types/guanlan';
import { isNoiseFilePath } from './assetRoles';
import { cleanDisplayText } from './displayText';
import { localDay } from './timeFormat';

const ITERATION_EVENT_KINDS = new Set([
  'appeared',
  'discovered',
  'workspace_baseline',
  'modified',
  'moved_or_copied',
  'file_renamed',
  'file_moved',
  'read_recovered',
]);

const DECISION_EVENT_KINDS = new Set(['decision_raised', 'decision_changed']);

/** 相邻事件间隔超过该值即切开新回合（智能体干活天然呈脉冲分布）。 */
export const BURST_GAP_MS = 180_000;

/** 引用血缘合并窗口：两回合间隔不超过该值且有引用连线时并成一个工作回合。 */
export const BURST_LINEAGE_MERGE_WINDOW_MS = 30 * 60_000;

/** 提交信息与回合的匹配窗口（提交时刻落在回合前后该范围内视为同一批工作）。 */
export const COMMIT_MATCH_WINDOW_MS = 10 * 60_000;

/** 符号提取的差异行取样上限（防超大快照拖垮纯函数）。 */
export const SYMBOL_EXTRACT_MAX_LINES = 400;

/** 高频通用结构词：单独出现时无主语，必须拼上父级语义再展示。 */
export const GENERIC_SECTION_TITLES: readonly string[] = [
  '变更说明',
  '变更记录',
  '修改记录',
  '更新说明',
  '更新记录',
  '修订历史',
  '概述',
  '简介',
  '背景',
  '结论',
  '小结',
  '总结',
  '目录结构',
  '快速开始',
  '快速上手',
  '待确认事项',
  '附录',
  '说明',
  '前言',
];

/** 有效字数下限：低于它的标题（含折叠占位符后的「……」）视同泛化。 */
export const MIN_SPECIFIC_TITLE_CHARS = 4;

/** 工作区根配置：这些文件单独成回合时统一叫「工程依赖与配置维护」。 */
export const ROOT_CONFIG_BASENAMES: readonly string[] = [
  'cargo.toml',
  'package.json',
  'tsconfig.json',
  'jsconfig.json',
  'tauri.conf.json',
  'vite.config.ts',
  'vite.config.js',
  'makefile',
  'dockerfile',
  'rust-toolchain.toml',
];

/** 泛化判定：词表命中，或去掉标点与占位符后有效字符 < 下限。 */
export function isGenericSectionTitle(title: string): boolean {
  const trimmed = cleanDisplayText(title).trim();
  if (!trimmed) return true;
  if (GENERIC_SECTION_TITLES.includes(trimmed)) return true;
  const effective = trimmed.replace(/[\s·、，,。.．:：\-—_/|()（）[\]【】"'“”]/g, '');
  return Array.from(effective).length < MIN_SPECIFIC_TITLE_CHARS;
}

/**
 * 泛化标题补主语：泛化或过短时拼上父级语义（优先文档 H1，退化到文件名词干）。
 * 已经有主语（含「 · 」）或本身具体时原样返回。
 */
export function qualifySectionTitle(
  title: string,
  ctx: { docHeading?: string | null; fileStem?: string | null }
): string {
  const trimmed = cleanDisplayText(title).trim();
  if (!trimmed) {
    return cleanDisplayText(ctx.docHeading ?? ctx.fileStem ?? '') || '本轮改动';
  }
  if (!isGenericSectionTitle(trimmed) || trimmed.includes(' · ')) return trimmed;
  const prefix = cleanDisplayText(ctx.docHeading ?? '') || cleanDisplayText(ctx.fileStem ?? '');
  if (!prefix || prefix === trimmed) return trimmed;
  return `${prefix} · ${trimmed}`;
}

/** 文件基名（去扩展名，连字符转空格便于阅读）；无扩展名时返回原名。 */
export function fileStemOf(path: string): string {
  const base = path.replace(/\\/g, '/').split('/').pop() ?? '';
  const stem = base.replace(/\.[a-z0-9]{1,12}$/i, '');
  return (stem || base).replace(/[_-]+/g, ' ').trim();
}

export function isRootConfigPath(path: string): boolean {
  const base = (path.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase();
  return ROOT_CONFIG_BASENAMES.includes(base);
}

/** 是否全部为工作区根配置（无业务文档参与）；清单配置是真实工作，进回合但不计业务文档。 */
export function isRootConfigOnly(paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  return paths.every((path) => {
    const base = (path.replace(/\\/g, '/').split('/').pop() ?? '').toLowerCase();
    return ROOT_CONFIG_BASENAMES.includes(base);
  });
}


function firstHeadingOf(
  file: FileRecord | undefined,
  resolve: (fileId: string, revisionId: string) => string | null
): string | null {
  if (!file) return null;
  const rev =
    file.revisions.find((r) => r.revision_id === file.current_revision_id) ??
    file.revisions[file.revisions.length - 1];
  if (!rev) return null;
  const text = resolve(file.file_id, rev.revision_id);
  if (!text) return null;
  const match = /^#\s+(.+)$/m.exec(text);
  return match ? cleanDisplayText(match[1]) : null;
}

const SYMBOL_LINE_RE =
  /(?:^|\s)(?:pub\s+)?(?:fn|struct|enum|trait|impl|class|def|function|interface|type)\s+([A-Za-z_][A-Za-z0-9_]*)/;

const GENERIC_SECTION_LABELS = new Set([
  '源码内容变化',
  '文本内容变化',
  '文档内容变化',
  '二进制内容变化',
  'SVG 源文本变化',
  '首次捕获正文',
  '本轮快照不可读，未计算差异',
]);

export type BurstHeadlineSource = 'sections' | 'decision' | 'commit' | 'symbols' | 'config' | 'generic';

export interface RecentCommit {
  sha: string;
  date: string;
  subject: string;
}

export interface WorkBurstFile {
  fileId: string;
  title: string;
}

export interface WorkBurst {
  id: string;
  day: string;
  startedAt: string;
  endedAt: string;
  eventIds: string[];
  fileIds: string[];
  files: WorkBurstFile[];
  changedSectionTitles: string[];
  decisionId: string | null;
  headline: string;
  headlineSource: BurstHeadlineSource;
  commitSubject: string | null;
  dominantStage: string;
}

export interface BuildWorkBurstsInput {
  events: readonly TimelineEvent[];
  files: readonly FileRecord[];
  decisions?: readonly DecisionAssertion[];
  edges?: readonly RelationEdge[];
  commits?: readonly RecentCommit[];
  resolveRevisionText?: (fileId: string, revisionId: string) => string | null;
  anchorIso?: string | null;
  dayLimit?: number;
}

interface WorkingBurst {
  startedAtMs: number;
  endedAtMs: number;
  eventIds: string[];
  fileIds: string[];
  changedSectionTitles: string[];
  sectionHits: { title: string; fileId: string }[];
  decisionId: string | null;
}

function observedMsOf(ev: TimelineEvent): number {
  const ms = Date.parse(ev.observed_at);
  return Number.isFinite(ms) ? ms : 0;
}

function stageRoleOfPath(relativePath: string): string {
  const base = normalizePathTail(relativePath);
  if (/决策|待确认|回执|评审|拍板/.test(base)) return '决策';
  if (/交付|验收|清单|汇报/.test(base)) return '交付';
  if (/方案|计划|路线图/.test(base)) return '计划';
  if (/需求|总览|蓝图|概要/.test(base)) return '蓝图';
  if (/执行|变更|修改|run-/.test(base)) return '执行';
  return '待分类';
}

function normalizePathTail(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? '';
}

const STAGE_RANK: Record<string, number> = {
  交付: 0,
  执行: 1,
  决策: 2,
  计划: 3,
  蓝图: 4,
  待分类: 5,
};

function dominantStageOf(paths: readonly string[]): string {
  let best = '待分类';
  for (const p of paths) {
    const role = stageRoleOfPath(p);
    if (STAGE_RANK[role] < STAGE_RANK[best]) best = role;
  }
  return best;
}

function extractSymbols(prevText: string, newText: string): string[] {
  const symbols: string[] = [];
  const seen = new Set<string>();
  const prevLines = new Set(prevText.split('\n'));
  const changedLines = [
    ...newText.split('\n').filter((line) => !prevLines.has(line) && line.trim().length > 0),
    ...prevText.split('\n').filter((line) => line.trim().length > 0),
  ].slice(0, SYMBOL_EXTRACT_MAX_LINES);
  for (const line of changedLines) {
    const m = SYMBOL_LINE_RE.exec(line);
    if (m && !seen.has(m[1])) {
      seen.add(m[1]);
      symbols.push(m[1]);
    }
    if (symbols.length >= 3) break;
  }
  return symbols;
}

function mergeBurstPair(a: WorkingBurst, b: WorkingBurst): WorkingBurst {
  return {
    startedAtMs: Math.min(a.startedAtMs, b.startedAtMs),
    endedAtMs: Math.max(a.endedAtMs, b.endedAtMs),
    eventIds: [...a.eventIds, ...b.eventIds],
    fileIds: [...new Set([...a.fileIds, ...b.fileIds])],
    changedSectionTitles: [...new Set([...a.changedSectionTitles, ...b.changedSectionTitles])],
    sectionHits: [...a.sectionHits, ...b.sectionHits],
    decisionId: a.decisionId ?? b.decisionId,
  };
}

function mergeByLineage(
  bursts: WorkingBurst[],
  lineageNeighbors: Map<string, Set<string>>
): WorkingBurst[] {
  let working = [...bursts];
  let merged = true;
  while (merged && working.length > 1) {
    merged = false;
    working.sort((x, y) => x.startedAtMs - y.startedAtMs);
    outer: for (let i = 0; i < working.length - 1; i += 1) {
      for (let j = i + 1; j < working.length; j += 1) {
        const a = working[i];
        const b = working[j];
        if (b.startedAtMs - a.endedAtMs > BURST_LINEAGE_MERGE_WINDOW_MS) break;
        const hasLineage = a.fileIds.some((f) =>
          b.fileIds.some((g) => (lineageNeighbors.get(f) ?? new Set()).has(g))
        );
        if (hasLineage) {
          working = [
            ...working.slice(0, i),
            mergeBurstPair(a, b),
            ...working.slice(i + 1, j),
            ...working.slice(j + 1),
          ];
          merged = true;
          break outer;
        }
      }
    }
  }
  return working;
}

/**
 * 把事件流聚合成「工作回合」：时间脉冲（间隔 ≤ BURST_GAP_MS，跨自然日切开）
 * 为先，引用血缘（edges 连通的文件）跨目录合并，彻底替代物理目录兜底归组。
 * 标题四级取材：同批 Markdown 变更章节标题 → 拍板事项名 → Git 提交首行
 * （调用方传入 commits 时按时间窗匹配）→ 代码快照差异符号（需双快照文本可
 * 解析）→ 诚实短语「N 份文件演进」。判定不出的绝不编意图；工具噪音与文件
 * 记录缺失的事件不进回合；anchorIso 之后的增量才参与聚合（自上次批阅以来）。
 */
export function buildWorkBursts(input: BuildWorkBurstsInput): WorkBurst[] {
  const { events, files, decisions, edges, commits, resolveRevisionText, anchorIso } = input;
  const dayLimit = input.dayLimit ?? 8;

  const fileById = new Map(files.map((f) => [f.file_id, f]));
  const lineageNeighbors = new Map<string, Set<string>>();
  for (const edge of edges ?? []) {
    if (!lineageNeighbors.has(edge.source_id)) lineageNeighbors.set(edge.source_id, new Set());
    if (!lineageNeighbors.has(edge.target_id)) lineageNeighbors.set(edge.target_id, new Set());
    lineageNeighbors.get(edge.source_id)!.add(edge.target_id);
    lineageNeighbors.get(edge.target_id)!.add(edge.source_id);
  }
  const decisionById = new Map((decisions ?? []).map((d) => [d.decision_id, d]));

  const anchorMs = anchorIso ? Date.parse(anchorIso) : Number.NaN;
  const activeEvents = events
    .filter((ev) => {
      if (!ITERATION_EVENT_KINDS.has(ev.kind) && !DECISION_EVENT_KINDS.has(ev.kind)) return false;
      const file = fileById.get(ev.file_id);
      if (!file) return false;
      if (isNoiseFilePath(file.relative_path) && !isRootConfigPath(file.relative_path)) {
        return false;
      }
      if (Number.isFinite(anchorMs) && observedMsOf(ev) < anchorMs) return false;
      return true;
    })
    .sort((a, b) => observedMsOf(a) - observedMsOf(b));

  if (activeEvents.length === 0) return [];

  let bursts: WorkingBurst[] = [];
  let current: WorkingBurst | null = null;
  let currentDay = '';
  let prevMs = Number.NaN;
  for (const ev of activeEvents) {
    const ms = observedMsOf(ev);
    const day = localDay(ev.observed_at);
    const startsNewBurst =
      current === null ||
      Number.isNaN(prevMs) ||
      ms - prevMs > BURST_GAP_MS ||
      day !== currentDay;
    if (startsNewBurst || current === null) {
      current = {
        startedAtMs: ms,
        endedAtMs: ms,
        eventIds: [ev.event_id],
        fileIds: [],
        changedSectionTitles: [],
        sectionHits: [],
        decisionId: null,
      };
      bursts.push(current);
      currentDay = day;
    } else {
      current.endedAtMs = Math.max(current.endedAtMs, ms);
      current.eventIds.push(ev.event_id);
    }
    prevMs = ms;
    if (!DECISION_EVENT_KINDS.has(ev.kind) && !current.fileIds.includes(ev.file_id)) {
      current.fileIds.push(ev.file_id);
    }
    if (DECISION_EVENT_KINDS.has(ev.kind) && ev.decision_id && !current.decisionId) {
      current.decisionId = ev.decision_id;
    }
    if (ev.changedSections) {
      for (const title of ev.changedSections) {
        const cleaned = cleanDisplayText(title.replace(/（已移除）$/, ''));
        if (cleaned && !GENERIC_SECTION_LABELS.has(cleaned) && !current.changedSectionTitles.includes(cleaned)) {
          current.changedSectionTitles.push(cleaned);
          current.sectionHits.push({ title: cleaned, fileId: ev.file_id });
        }
      }
    }
  }

  bursts = mergeByLineage(bursts, lineageNeighbors);
  bursts.sort((a, b) => b.startedAtMs - a.startedAtMs);
  const limited = bursts.slice(0, dayLimit);

  return limited.map((burst, index) => {
    const paths = burst.fileIds
      .map((id) => fileById.get(id)?.relative_path ?? '')
      .filter(Boolean);

    let headlineSource: BurstHeadlineSource = 'generic';
    let headline =
      burst.fileIds.length > 0
        ? `${burst.fileIds.length} 份文件演进`
        : '拍板与决策推进';
    if (burst.sectionHits.length > 0) {
      headlineSource = 'sections';
      const specific = burst.sectionHits.filter((hit) => !isGenericSectionTitle(hit.title));
      const chosenHits = (specific.length > 0 ? specific : burst.sectionHits).slice(0, 3);
      headline = chosenHits
        .map((hit) => {
          const file = fileById.get(hit.fileId);
          const headingText = resolveRevisionText
            ? firstHeadingOf(
                file,
                (fileId, revisionId) => resolveRevisionText(fileId, revisionId)
              )
            : null;
          return qualifySectionTitle(hit.title, {
            docHeading: headingText,
            fileStem: file ? fileStemOf(file.relative_path) : null,
          });
        })
        .filter((text, index, arr) => arr.indexOf(text) === index)
        .join('、');
    } else if (burst.decisionId) {
      const d = decisionById.get(burst.decisionId);
      const question = cleanDisplayText(d?.question ?? '');
      if (question) {
        headlineSource = 'decision';
        headline = question;
      }
    }

    if (headlineSource === 'generic' && isRootConfigOnly(paths)) {
      headline = `工程依赖与配置维护（${burst.fileIds.length} 份文件）`;
      headlineSource = 'config';
    }

    let commitSubject: string | null = null;
    if (headlineSource === 'generic') {
      const matched = (commits ?? []).find((c) => {
        const ms = Date.parse(c.date);
        return (
          Number.isFinite(ms) &&
          ms >= burst.startedAtMs - COMMIT_MATCH_WINDOW_MS &&
          ms <= burst.endedAtMs + COMMIT_MATCH_WINDOW_MS
        );
      });
      if (matched) {
        commitSubject = matched.subject;
        headlineSource = 'commit';
        headline = cleanDisplayText(matched.subject) || matched.subject;
      }
    }

    if (headlineSource === 'generic' && resolveRevisionText) {
      const symbols: string[] = [];
      for (const id of burst.fileIds) {
        const f = fileById.get(id);
        if (!f || f.revisions.length < 2 || !isCodeFormat(f.format)) continue;
        const currentRev =
          f.revisions.find((r) => r.revision_id === f.current_revision_id) ??
          f.revisions[f.revisions.length - 1];
        const prevRev = f.revisions[f.revisions.length - 2];
        if (!currentRev || !prevRev) continue;
        const newText = resolveRevisionText(id, currentRev.revision_id);
        const prevText = resolveRevisionText(id, prevRev.revision_id);
        if (!newText || !prevText) continue;
        symbols.push(...extractSymbols(prevText, newText));
        if (symbols.length >= 3) break;
      }
      if (symbols.length > 0) {
        headlineSource = 'symbols';
        headline = `调整 ${symbols.join('、')}（${burst.fileIds.length} 份文件）`;
      }
    }

    return {
      id: `burst_${burst.startedAtMs}_${index}`,
      day: localDay(new Date(burst.startedAtMs).toISOString()),
      startedAt: new Date(burst.startedAtMs).toISOString(),
      endedAt: new Date(burst.endedAtMs).toISOString(),
      eventIds: burst.eventIds,
      fileIds: burst.fileIds,
      files: burst.fileIds.slice(0, 8).map((id) => ({
        fileId: id,
        title: fileById.get(id)?.title || id,
      })),
      changedSectionTitles: burst.changedSectionTitles.slice(0, 3),
      decisionId: burst.decisionId,
      headline,
      headlineSource,
      commitSubject,
      dominantStage: dominantStageOf(paths),
    };
  });
}

const CODE_FORMATS = new Set([
  'rs', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'py', 'go', 'java', 'c', 'h', 'cpp', 'hpp', 'rb',
]);

function isCodeFormat(format: string | null | undefined): boolean {
  return CODE_FORMATS.has((format ?? '').toLowerCase());
}

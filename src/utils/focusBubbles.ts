import type { DispatchSummaryDto } from '../services/apiTypes';
import type { DecisionAssertion, FileRecord, TimelineEvent } from '../types/guanlan';
import { semanticRoleOfPath, type AssetSemanticRole } from './assetRoles';
import { cleanDisplayText } from './displayText';
import type {
  BriefMemoryEntry,
  BriefPendingDecision,
  BriefTimelineEntry,
} from './homeBrief';
import type { MemoryRuleWall } from './memoryRules';
import type { WorkBurst } from './sessionBursts';

/** 当前气泡呈现后，下一条气泡提示胶囊柔和浮现的延迟（毫秒）。 */
export const NEXT_BUBBLE_PEEK_DELAY_MS = 3500;

/** 气泡内具体改动速览轮播的自动翻页间隔（毫秒）。 */
export const CHANGE_DECK_AUTOPLAY_MS = 4800;

/** 规则抽查气泡内核心铁律自动轮播间隔（毫秒）。 */
export const MEMORY_RULE_AUTOPLAY_MS = 5200;

/** 阶段脉络气泡内时光回放自动轮播间隔（毫秒）。 */
export const TIMELINE_REPLAY_AUTOPLAY_MS = 4500;

/** 待拍板气泡多源依据自动轮播间隔（毫秒）。 */
export const DECISION_EVIDENCE_AUTOPLAY_MS = 5000;

const COMMIT_PREFIX_RE =
  /^(?:docs?|feat|fix|scripts?|refactor|chore|test|style|perf|ci|build|ui|ux|wip|revert|release)(?:\([^)]+\))?\s*[:：]\s*/i;

const DOC_ROLE_PRIORITY: readonly AssetSemanticRole[] = [
  'decision',
  'memory',
  'contract',
  'business',
];

const MAX_PREVIEW_CHARS = 210;
const MAX_CHANGE_SLIDES = 5;

export type ChangeSlideCategory = '文档' | '界面' | '逻辑' | '接口' | '引擎' | '验证' | '代码';

export interface FocusBubbleChangeSlide {
  id: string;
  category: ChangeSlideCategory;
  tabLabel: string;
  title: string;
  sourceLabel: string;
  excerpt: string;
  highlights: string[];
  fileId?: string;
  isDiff?: boolean;
}

export interface FocusBubblePreviewSnippet {
  sourceLabel: string;
  excerpt: string;
  fileId?: string;
  isDiff?: boolean;
}

export interface FocusBubbleBrief {
  badgeLabel: string;
  headline: string;
  points: string[];
  preview: FocusBubblePreviewSnippet | null;
  slides: FocusBubbleChangeSlide[];
  confirmPrompt: string;
  requiresDecision: boolean;
  primaryDocFileId: string | null;
  primaryDocLabel: string | null;
}

export type FocusBubble =
  | {
      id: string;
      kind: 'handback';
      files: FileRecord[];
      dispatch?: DispatchSummaryDto;
      brief: FocusBubbleBrief;
    }
  | {
      id: string;
      kind: 'decision';
      item: BriefPendingDecision;
      decision: DecisionAssertion | null;
      brief: FocusBubbleBrief;
    }
  | {
      id: string;
      kind: 'iteration';
      burst: WorkBurst;
      brief: FocusBubbleBrief;
    }
  | {
      id: string;
      kind: 'memory';
      principleCount: number;
      ruleWall: MemoryRuleWall;
      entries: BriefMemoryEntry[];
      memoryHint: string | null;
      pendingDecisionId: string | null;
      windowLabel: string;
      brief: FocusBubbleBrief;
    }
  | {
      id: string;
      kind: 'timeline';
      entries: BriefTimelineEntry[];
      brief: FocusBubbleBrief;
    };

export interface BuildFocusBubbleQueueInput {
  files?: readonly FileRecord[];
  events?: readonly TimelineEvent[];
  resolveRevisionText?: (revisionId: string) => string | null;
  handbackFiles: readonly FileRecord[];
  dispatches?: readonly DispatchSummaryDto[];
  pendingDecisions: readonly BriefPendingDecision[];
  decisions: readonly DecisionAssertion[];
  bursts: readonly WorkBurst[];
  principleCount: number;
  ruleWall: MemoryRuleWall;
  memoryEntries: readonly BriefMemoryEntry[];
  memoryHint: string | null;
  timelineEntries: readonly BriefTimelineEntry[];
  windowLabel: string;
  maxDecisions?: number;
  maxBursts?: number;
}

export interface MarkdownChangePreview {
  docTitle: string | null;
  sectionTitle: string | null;
  changedSections: string[];
  excerpt: string | null;
  isDiff: boolean;
}

interface SemanticFileImpact {
  counts: Record<AssetSemanticRole, number>;
  docCount: number;
  engineeringCount: number;
  totalCount: number;
  primaryDoc: FileRecord | null;
}

/** 剥离 git 提交惯例前缀（如 docs: / scripts: / feat(ui):），保留干净可读的人话主题。 */
export function stripCommitPrefix(raw: string): string {
  const cleaned = cleanDisplayText(raw).trim();
  if (!cleaned) return '';
  const stripped = cleaned.replace(COMMIT_PREFIX_RE, '').trim();
  return stripped || cleaned;
}

function truncateExcerpt(text: string, maxChars = MAX_PREVIEW_CHARS): string {
  const cleaned = cleanDisplayText(text).trim();
  if (!cleaned) return '';
  const chars = Array.from(cleaned);
  if (chars.length <= maxChars) return cleaned;
  const slice = chars.slice(0, maxChars).join('');
  const lastStop = Math.max(slice.lastIndexOf('。'), slice.lastIndexOf('；'), slice.lastIndexOf('，'));
  if (lastStop >= Math.floor(maxChars * 0.55)) {
    return `${slice.slice(0, lastStop + 1)}…`;
  }
  return `${slice.trimEnd()}…`;
}

function stripFrontmatter(raw: string): string[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  if (lines[0]?.trim() !== '---') return lines;
  for (let i = 1; i < Math.min(lines.length, 40); i += 1) {
    if (lines[i].trim() === '---') {
      return lines.slice(i + 1);
    }
  }
  return lines;
}

function isSubstantiveBodyLine(trimmed: string): boolean {
  if (!trimmed) return false;
  if (/^#{1,6}\s/.test(trimmed)) return false;
  if (/^```/.test(trimmed)) return false;
  if (/^[-*_]{3,}$/.test(trimmed)) return false;
  if (/^\|[\s:|-]+\|$/.test(trimmed)) return false;
  if (/^<!--/.test(trimmed)) return false;
  const cleaned = cleanDisplayText(trimmed.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, ''));
  return Array.from(cleaned).length >= 6;
}

function cleanBodyLine(trimmed: string): string {
  return cleanDisplayText(
    trimmed
      .replace(/^>\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/^\d+\.\s+/, '')
  );
}

/**
 * 从 Markdown 文档当前版（及可选上一版）中抽取真实 H1 标题、实际改动所在章节与改动段落预览。
 * 有上一版快照时优先定位真实新增/改写内容；仅有当前版时定位提示章节或正文首段，绝不编造。
 */
export function extractMarkdownChangePreview(input: {
  currentText: string | null | undefined;
  prevText?: string | null;
  hintSections?: readonly string[];
}): MarkdownChangePreview {
  if (!input.currentText) {
    return {
      docTitle: null,
      sectionTitle: null,
      changedSections: [],
      excerpt: null,
      isDiff: false,
    };
  }

  const lines = stripFrontmatter(input.currentText);
  let docTitle: string | null = null;
  let currentSection: string | null = null;
  let inFence = false;

  interface AnnotatedLine {
    text: string;
    trimmed: string;
    section: string | null;
    isBody: boolean;
  }

  const annotated: AnnotatedLine[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h1 = /^#\s+(.+)$/.exec(trimmed);
    if (h1) {
      if (!docTitle) docTitle = cleanDisplayText(h1[1]);
      continue;
    }
    const hSub = /^#{2,4}\s+(.+)$/.exec(trimmed);
    if (hSub) {
      currentSection = cleanDisplayText(hSub[1]);
      continue;
    }
    annotated.push({
      text: line,
      trimmed,
      section: currentSection,
      isBody: isSubstantiveBodyLine(trimmed),
    });
  }

  if (input.prevText) {
    const prevLines = new Set(
      stripFrontmatter(input.prevText)
        .map((l) => l.trim())
        .filter(Boolean)
    );
    const changedBodyIndices: number[] = [];
    const changedSections: string[] = [];
    for (let i = 0; i < annotated.length; i += 1) {
      const item = annotated[i];
      if (!item.isBody) continue;
      if (!prevLines.has(item.trimmed)) {
        changedBodyIndices.push(i);
        if (item.section && !changedSections.includes(item.section)) {
          changedSections.push(item.section);
        }
      }
    }
    if (changedBodyIndices.length > 0) {
      const leadIdx = changedBodyIndices[0];
      const leadSection = annotated[leadIdx].section;
      const snippetParts: string[] = [];
      let totalChars = 0;
      for (const idx of changedBodyIndices) {
        if (leadSection && annotated[idx].section !== leadSection && snippetParts.length > 0) break;
        const cleaned = cleanBodyLine(annotated[idx].trimmed);
        if (!cleaned) continue;
        snippetParts.push(cleaned);
        totalChars += Array.from(cleaned).length;
        if (totalChars >= MAX_PREVIEW_CHARS || snippetParts.length >= 2) break;
      }
      const excerpt = truncateExcerpt(snippetParts.join(' '));
      return {
        docTitle,
        sectionTitle: leadSection,
        changedSections: changedSections.slice(0, 3),
        excerpt: excerpt || null,
        isDiff: true,
      };
    }
  }

  const hintSet = new Set(
    (input.hintSections ?? []).map((s) => cleanDisplayText(s)).filter(Boolean)
  );
  let targetIndices: number[] = [];
  let chosenSection: string | null = null;
  if (hintSet.size > 0) {
    for (let i = 0; i < annotated.length; i += 1) {
      const item = annotated[i];
      if (!item.isBody || !item.section) continue;
      if (hintSet.has(item.section)) {
        if (!chosenSection) chosenSection = item.section;
        if (item.section === chosenSection) targetIndices.push(i);
        if (targetIndices.length >= 2) break;
      }
    }
  }
  if (targetIndices.length === 0) {
    for (let i = 0; i < annotated.length; i += 1) {
      if (!annotated[i].isBody) continue;
      if (targetIndices.length === 0) chosenSection = annotated[i].section;
      else if (annotated[i].section !== chosenSection) break;
      targetIndices.push(i);
      if (targetIndices.length >= 2) break;
    }
  }

  const excerpt = truncateExcerpt(
    targetIndices
      .map((i) => cleanBodyLine(annotated[i].trimmed))
      .filter(Boolean)
      .join(' ')
  );

  return {
    docTitle,
    sectionTitle: chosenSection,
    changedSections: chosenSection ? [chosenSection] : [],
    excerpt: excerpt || null,
    isDiff: false,
  };
}

function classifyCodeSlideCategory(relativePath: string): ChangeSlideCategory {
  const norm = relativePath.replace(/\\/g, '/').toLowerCase();
  if (norm.endsWith('.md')) return '文档';
  if (norm.startsWith('test/') || norm.includes('.test.') || norm.includes('_test.')) return '验证';
  if (norm.includes('/components/') || norm.endsWith('.tsx') || norm.endsWith('.css')) return '界面';
  if (norm.includes('/services/')) return '接口';
  if (norm.startsWith('native/') || norm.endsWith('.rs')) return '引擎';
  if (norm.includes('/utils/') || norm.includes('/hooks/') || norm.includes('/stores/')) return '逻辑';
  return '代码';
}

function slidePriorityOf(file: FileRecord): number {
  const cat = classifyCodeSlideCategory(file.relative_path);
  switch (cat) {
    case '文档':
      return 0;
    case '界面':
      return 1;
    case '逻辑':
      return 2;
    case '接口':
      return 3;
    case '引擎':
      return 4;
    case '验证':
      return 5;
    case '代码':
      return 6;
  }
}

function stemLabelOf(relativePath: string): string {
  const base = relativePath.replace(/\\/g, '/').split('/').pop() ?? relativePath;
  return base.replace(/\.[a-z0-9]{1,8}$/i, '');
}

const CJK_RE = /[\u4e00-\u9fff]/;
const JSDOC_BLOCK_RE = /\/\*\*([\s\S]*?)\*\//g;
const TEST_CASE_RE = /\b(?:test|it)\s*\(\s*['"`]([^'"`\n]{4,90})['"`]/;
const EXPORT_SYMBOL_RE =
  /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(?:function|const|class|interface|type)|pub\s+(?:async\s+)?(?:fn|struct|enum))\s+([A-Za-z_][A-Za-z0-9_]*)/;
const QUOTED_CJK_RE = /['"`]([^'"`\n{}<>]{2,36})['"`]/g;
const JSX_TEXT_CJK_RE = />\s*([^<>{}\n]{2,42})\s*</g;

function extractChineseJsdoc(text: string): { lead: string; full: string } | null {
  JSDOC_BLOCK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let best: { lead: string; full: string } | null = null;
  while ((m = JSDOC_BLOCK_RE.exec(text)) !== null) {
    const cleaned = cleanDisplayText(
      m[1]
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, '').trim())
        .filter((line) => line && !line.startsWith('@'))
        .join(' ')
    );
    if (!cleaned || !CJK_RE.test(cleaned)) continue;
    const colonIdx = cleaned.search(/[：:。；;]/);
    const leadCandidate = colonIdx >= 3 && colonIdx <= 22 ? cleaned.slice(0, colonIdx).trim() : '';
    const lead = leadCandidate || truncateExcerpt(cleaned, 18);
    if (!best || cleaned.length > best.full.length) {
      best = { lead, full: truncateExcerpt(cleaned, 130) };
    }
  }
  return best;
}

function isReadableUiPhrase(raw: string): boolean {
  const s = cleanDisplayText(raw).trim();
  if (!s || !CJK_RE.test(s)) return false;
  if (Array.from(s).length < 2 || Array.from(s).length > 26) return false;
  if (/^[a-zA-Z0-9_-]+$/.test(s)) return false;
  if (s.includes('${') || s.includes('var(--') || s.includes('http://')) return false;
  if (/^[\d\s·.,:/+-]+$/.test(s)) return false;
  return true;
}

function collectUiCopyFromLines(lines: readonly string[], prevLines?: ReadonlySet<string>): string[] {
  const prevCopy = new Set<string>();
  if (prevLines) {
    for (const line of prevLines) {
      QUOTED_CJK_RE.lastIndex = 0;
      let qm: RegExpExecArray | null;
      while ((qm = QUOTED_CJK_RE.exec(line)) !== null) {
        if (isReadableUiPhrase(qm[1])) prevCopy.add(cleanDisplayText(qm[1]));
      }
      JSX_TEXT_CJK_RE.lastIndex = 0;
      let jm: RegExpExecArray | null;
      while ((jm = JSX_TEXT_CJK_RE.exec(line)) !== null) {
        if (isReadableUiPhrase(jm[1])) prevCopy.add(cleanDisplayText(jm[1]));
      }
    }
  }

  const hits: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('import ') || trimmed.startsWith('//') || trimmed.startsWith('*')) {
      continue;
    }
    JSX_TEXT_CJK_RE.lastIndex = 0;
    let jm: RegExpExecArray | null;
    while ((jm = JSX_TEXT_CJK_RE.exec(line)) !== null) {
      const phrase = cleanDisplayText(jm[1]);
      if (isReadableUiPhrase(phrase) && !seen.has(phrase) && !prevCopy.has(phrase)) {
        seen.add(phrase);
        hits.push(phrase);
      }
    }
    QUOTED_CJK_RE.lastIndex = 0;
    let qm: RegExpExecArray | null;
    while ((qm = QUOTED_CJK_RE.exec(line)) !== null) {
      const phrase = cleanDisplayText(qm[1]);
      if (isReadableUiPhrase(phrase) && !seen.has(phrase) && !prevCopy.has(phrase)) {
        seen.add(phrase);
        hits.push(phrase);
      }
    }
    if (hits.length >= 6) break;
  }
  return hits;
}

/**
 * 从代码/界面/测试文件的当前版与上一版快照中，提炼面向非代码阅读者的「变更速览页」：
 * 抽取真实职责说明（JSDoc）、新增/改写的中文界面文案、涉及能力或验证用例标题，绝不编造。
 */
export function extractCodeChangeSlide(input: {
  file: FileRecord;
  currentText: string | null | undefined;
  prevText?: string | null;
  addedLines?: number;
  removedLines?: number;
}): FocusBubbleChangeSlide {
  const { file, currentText, prevText, addedLines, removedLines } = input;
  const category = classifyCodeSlideCategory(file.relative_path);
  const stem = stemLabelOf(file.relative_path);

  const curLines = currentText ? currentText.replace(/\r\n?/g, '\n').split('\n') : [];
  const prevLineSet = prevText
    ? new Set(prevText.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean))
    : undefined;
  const changedLines = prevLineSet
    ? curLines.filter((l) => l.trim().length > 0 && !prevLineSet.has(l.trim()))
    : curLines;
  const isDiff = Boolean(prevText && changedLines.length > 0);

  const jsdoc = currentText ? extractChineseJsdoc(currentText) : null;
  const highlights: string[] = [];

  if (category === '验证') {
    const testTitles: string[] = [];
    const probe = changedLines.length > 0 ? changedLines : curLines;
    for (const line of probe) {
      const tm = TEST_CASE_RE.exec(line);
      if (tm) {
        const cleaned = cleanDisplayText(tm[1]);
        if (cleaned && !testTitles.includes(cleaned)) testTitles.push(cleaned);
      }
      if (testTitles.length >= 3) break;
    }
    if (testTitles.length === 0 && curLines.length > 0) {
      for (const line of curLines) {
        const tm = TEST_CASE_RE.exec(line);
        if (tm) {
          const cleaned = cleanDisplayText(tm[1]);
          if (cleaned && !testTitles.includes(cleaned)) testTitles.push(cleaned);
        }
        if (testTitles.length >= 2) break;
      }
    }
    for (const t of testTitles.slice(0, 2)) {
      highlights.push(`校验用例：「${truncateExcerpt(t, 44)}」`);
    }
    if (typeof addedLines === 'number' || typeof removedLines === 'number') {
      const a = addedLines ?? 0;
      const r = removedLines ?? 0;
      if (a > 0 || r > 0) highlights.push(`本轮变动：+${a} / -${r} 行`);
    }
    const title = testTitles[0]
      ? `验证：${truncateExcerpt(testTitles[0], 24)}`
      : `自动化验证更新`;
    const excerpt =
      testTitles.length > 0
        ? `本轮同步补充/更新了 ${testTitles.length} 项自动化回归用例，守住新交互与核心约束不回退。`
        : '本轮同步更新了自动化回归测试，保障相关功能行为稳定。';
    return {
      id: `slide_${file.file_id}`,
      category,
      tabLabel: '自动化验证',
      title,
      sourceLabel: `自动化验证 · ${stem}`,
      excerpt,
      highlights: highlights.slice(0, 3),
      fileId: file.file_id,
      isDiff,
    };
  }

  const uiPhrases = collectUiCopyFromLines(changedLines, prevLineSet);
  const fallbackUiPhrases = uiPhrases.length === 0 ? collectUiCopyFromLines(curLines) : [];
  const touchedSymbols: string[] = [];
  for (const line of changedLines) {
    const sm = EXPORT_SYMBOL_RE.exec(line);
    if (sm && !touchedSymbols.includes(sm[1])) {
      touchedSymbols.push(sm[1]);
      if (touchedSymbols.length >= 3) break;
    }
  }
  if (touchedSymbols.length === 0) {
    for (const line of curLines) {
      const sm = EXPORT_SYMBOL_RE.exec(line);
      if (sm && !touchedSymbols.includes(sm[1])) {
        touchedSymbols.push(sm[1]);
        if (touchedSymbols.length >= 3) break;
      }
    }
  }

  if (uiPhrases.length > 0) {
    highlights.push(
      `${isDiff ? '新增/更新界面表达' : '核心界面表达'}：${uiPhrases
        .slice(0, 4)
        .map((p) => `「${p}」`)
        .join('')}`
    );
  } else if (fallbackUiPhrases.length > 0) {
    highlights.push(
      `覆盖界面表达：${fallbackUiPhrases
        .slice(0, 4)
        .map((p) => `「${p}」`)
        .join('')}`
    );
  }
  if (touchedSymbols.length > 0 && (category !== '界面' || uiPhrases.length === 0)) {
    highlights.push(`涉及能力：${touchedSymbols.join('、')}`);
  }
  if (typeof addedLines === 'number' || typeof removedLines === 'number') {
    const a = addedLines ?? 0;
    const r = removedLines ?? 0;
    if (a > 0 || r > 0) highlights.push(`本轮改动量：+${a} / -${r} 行`);
  } else if (isDiff) {
    highlights.push(`本轮共改写 ${changedLines.length} 处代码行`);
  } else if (!prevText && curLines.length > 0) {
    highlights.push(`新增模块（共 ${curLines.length} 行）`);
  }

  const cleanLead = jsdoc?.lead
    ? jsdoc.lead.replace(/^组装首页[「「]?/, '').replace(/[」」]$/, '').trim()
    : '';
  const title = cleanLead || stem;
  const tabLabel = cleanLead ? truncateExcerpt(cleanLead, 8) : stem;
  const excerpt =
    jsdoc?.full ||
    (uiPhrases.length > 0
      ? `本轮调整了「${stem}」相关${category}呈现与交互文案，直接改变用户在页面上看到的表达与节奏。`
      : fallbackUiPhrases.length > 0
        ? `本轮更新了「${stem}」的${category}结构与交互衔接（涵盖${fallbackUiPhrases
            .slice(0, 2)
            .map((p) => `「${p}」`)
            .join('、')}等区域）。`
        : `本轮调整了「${stem}」的${category}实现逻辑，配合完成本回合功能迭代。`);

  return {
    id: `slide_${file.file_id}`,
    category,
    tabLabel,
    title,
    sourceLabel: `${category} · ${stem}`,
    excerpt,
    highlights: highlights.slice(0, 3),
    fileId: file.file_id,
    isDiff,
  };
}

function analyzeFileImpact(records: readonly FileRecord[], fallbackTotal = 0): SemanticFileImpact {
  const counts: Record<AssetSemanticRole, number> = {
    memory: 0,
    decision: 0,
    contract: 0,
    business: 0,
    engineering: 0,
  };
  for (const file of records) {
    const role = semanticRoleOfPath(file.relative_path, file.format);
    counts[role] += 1;
  }
  const docCount = counts.decision + counts.memory + counts.contract + counts.business;
  const engineeringCount = counts.engineering;
  const totalCount = Math.max(records.length, fallbackTotal);

  let primaryDoc: FileRecord | null = null;
  for (const role of DOC_ROLE_PRIORITY) {
    const hit = records.find((f) => semanticRoleOfPath(f.relative_path, f.format) === role);
    if (hit) {
      primaryDoc = hit;
      break;
    }
  }

  return {
    counts,
    docCount,
    engineeringCount,
    totalCount,
    primaryDoc,
  };
}

function findPrevRevisionId(
  file: FileRecord,
  currentRevId: string,
  events: readonly TimelineEvent[]
): string | null {
  const direct = events.find(
    (ev) => ev.file_id === file.file_id && ev.revision_id === currentRevId && ev.prev_revision_id
  );
  if (direct?.prev_revision_id && direct.prev_revision_id !== currentRevId) {
    return direct.prev_revision_id;
  }
  const fileRevs = file.revisions;
  const curIdx = fileRevs.findIndex((r) => r.revision_id === currentRevId);
  if (curIdx > 0) {
    return fileRevs[curIdx - 1].revision_id;
  }
  let best: { revId: string; ms: number } | null = null;
  for (const ev of events) {
    if (ev.file_id !== file.file_id || !ev.revision_id || ev.revision_id === currentRevId) continue;
    const ms = Date.parse(ev.observed_at);
    const score = Number.isFinite(ms) ? ms : 0;
    if (!best || score > best.ms) {
      best = { revId: ev.revision_id, ms: score };
    }
  }
  return best?.revId ?? null;
}

function fileLineDeltaInBurst(
  fileId: string,
  burst: WorkBurst,
  eventsById: ReadonlyMap<string, TimelineEvent>
): { added?: number; removed?: number } {
  let added = 0;
  let removed = 0;
  let found = false;
  for (const eid of burst.eventIds) {
    const ev = eventsById.get(eid);
    if (!ev || ev.file_id !== fileId) continue;
    if (typeof ev.addedLines === 'number' || typeof ev.removedLines === 'number') {
      added += ev.addedLines ?? 0;
      removed += ev.removedLines ?? 0;
      found = true;
    }
  }
  return found ? { added, removed } : {};
}

function summarizeBurstLineDelta(
  burst: WorkBurst,
  eventsById: ReadonlyMap<string, TimelineEvent>
): string | null {
  let added = 0;
  let removed = 0;
  let hasStats = false;
  for (const eid of burst.eventIds) {
    const ev = eventsById.get(eid);
    if (!ev) continue;
    if (typeof ev.addedLines === 'number' || typeof ev.removedLines === 'number') {
      added += ev.addedLines ?? 0;
      removed += ev.removedLines ?? 0;
      hasStats = true;
    }
  }
  if (!hasStats || (added === 0 && removed === 0)) return null;
  return `+${added} / -${removed} 行`;
}

function pickPrioritizedSlideFiles(records: readonly FileRecord[], limit = MAX_CHANGE_SLIDES): FileRecord[] {
  return [...records]
    .sort((a, b) => slidePriorityOf(a) - slidePriorityOf(b))
    .slice(0, limit);
}

/** 收集当前单焦气泡队列需要预取正文快照的 revision_id 列表（含核心文档与前几项界面/逻辑/测试模块）。 */
export function collectBubblePreviewRevisionIds(input: {
  files: readonly FileRecord[];
  events: readonly TimelineEvent[];
  handbackFiles: readonly FileRecord[];
  bursts: readonly WorkBurst[];
  decisions: readonly DecisionAssertion[];
  pendingDecisions: readonly BriefPendingDecision[];
  limit?: number;
}): string[] {
  const limit = input.limit ?? 18;
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | null | undefined) => {
    if (!id || seen.has(id) || ids.length >= limit) return;
    seen.add(id);
    ids.push(id);
  };

  const fileById = new Map(input.files.map((f) => [f.file_id, f]));
  const decisionById = new Map(input.decisions.map((d) => [d.decision_id, d]));

  for (const file of pickPrioritizedSlideFiles(input.handbackFiles, 3)) {
    push(file.current_revision_id);
    push(findPrevRevisionId(file, file.current_revision_id, input.events));
  }

  for (const item of input.pendingDecisions.slice(0, 3)) {
    const dec = decisionById.get(item.decisionId);
    for (const ev of (dec?.evidences ?? []).slice(0, 3)) {
      if (!ev.exactQuote?.trim()) {
        push(ev.revision_id);
      }
    }
  }

  for (const [burstIdx, burst] of input.bursts.slice(0, 3).entries()) {
    const records = burst.fileIds
      .map((id) => fileById.get(id))
      .filter((f): f is FileRecord => Boolean(f));
    const perBurstLimit = burstIdx === 0 ? MAX_CHANGE_SLIDES : 2;
    for (const file of pickPrioritizedSlideFiles(records, perBurstLimit)) {
      push(file.current_revision_id);
      push(findPrevRevisionId(file, file.current_revision_id, input.events));
    }
  }

  return ids;
}

function buildSlidesForFiles(input: {
  files: readonly FileRecord[];
  events: readonly TimelineEvent[];
  burst?: WorkBurst;
  eventsById?: ReadonlyMap<string, TimelineEvent>;
  resolveRevisionText?: (revisionId: string) => string | null;
}): { slides: FocusBubbleChangeSlide[]; primaryMdPreview: MarkdownChangePreview | null } {
  const { files, events, burst, eventsById, resolveRevisionText } = input;
  const picked = pickPrioritizedSlideFiles(files, MAX_CHANGE_SLIDES);
  const slides: FocusBubbleChangeSlide[] = [];
  let primaryMdPreview: MarkdownChangePreview | null = null;

  for (const file of picked) {
    const curText = resolveRevisionText ? resolveRevisionText(file.current_revision_id) : null;
    const prevId = findPrevRevisionId(file, file.current_revision_id, events);
    const prevText = prevId && resolveRevisionText ? resolveRevisionText(prevId) : null;

    if (file.format === 'md') {
      const md = extractMarkdownChangePreview({
        currentText: curText,
        prevText,
        hintSections: burst?.changedSectionTitles,
      });
      if (!primaryMdPreview) primaryMdPreview = md;
      if (md.excerpt) {
        const docName = md.docTitle || file.title;
        const sec = md.sectionTitle;
        const delta =
          burst && eventsById ? fileLineDeltaInBurst(file.file_id, burst, eventsById) : {};
        const highlights: string[] = [];
        if (md.changedSections.length > 1) {
          highlights.push(`涉及章节：${md.changedSections.join('、')}`);
        }
        if (typeof delta.added === 'number' || typeof delta.removed === 'number') {
          const a = delta.added ?? 0;
          const r = delta.removed ?? 0;
          if (a > 0 || r > 0) highlights.push(`文档变动：+${a} / -${r} 行`);
        }
        slides.push({
          id: `slide_${file.file_id}`,
          category: '文档',
          tabLabel: sec ? truncateExcerpt(sec, 8) : truncateExcerpt(docName, 8),
          title: sec ? `《${docName}》› ${sec}` : `《${docName}》`,
          sourceLabel: sec ? `${docName} › ${sec}` : docName,
          excerpt: md.excerpt,
          highlights,
          fileId: file.file_id,
          isDiff: md.isDiff,
        });
      }
      continue;
    }

    if (curText) {
      const delta =
        burst && eventsById ? fileLineDeltaInBurst(file.file_id, burst, eventsById) : {};
      slides.push(
        extractCodeChangeSlide({
          file,
          currentText: curText,
          prevText,
          addedLines: delta.added,
          removedLines: delta.removed,
        })
      );
    }
  }

  return { slides, primaryMdPreview };
}

function buildHandbackBrief(
  files: readonly FileRecord[],
  events: readonly TimelineEvent[],
  resolveRevisionText?: (revisionId: string) => string | null
): FocusBubbleBrief {
  const impact = analyzeFileImpact(files, files.length);
  const doc = impact.primaryDoc ?? files[0] ?? null;
  const { slides, primaryMdPreview } = buildSlidesForFiles({
    files,
    events,
    resolveRevisionText,
  });

  const docName = primaryMdPreview?.docTitle || doc?.title || '交棒目标文档';
  const sectionLabel = primaryMdPreview?.sectionTitle;
  const headline = sectionLabel
    ? `交棒产物《${docName}》·「${sectionLabel}」已产出新版本`
    : `交棒产物《${docName}》已产出新版本`;

  const points: string[] = [];
  if (sectionLabel) {
    points.push(`交付文档《${docName}》更新了「${sectionLabel}」章节`);
  } else {
    points.push(`你交棒给智能体的 ${files.length} 份目标产物已有新版本`);
  }
  if (impact.engineeringCount > 0) {
    points.push(`同步包含 ${impact.engineeringCount} 项配套代码改动，可在下方逐页速览`);
  }

  const firstSlide = slides[0] ?? null;
  const preview: FocusBubblePreviewSnippet | null = firstSlide
    ? {
        sourceLabel: firstSlide.sourceLabel,
        excerpt: firstSlide.excerpt,
        fileId: firstSlide.fileId,
        isDiff: firstSlide.isDiff,
      }
    : null;

  return {
    badgeLabel: '交付验收',
    headline,
    points,
    preview,
    slides,
    confirmPrompt: sectionLabel
      ? `请核对《${docName}》「${sectionLabel}」的交付内容是否达到你交棒时的预期。`
      : `请抽查本次交棒产物是否达到预期——通过即可放行，偏离则打回返工。`,
    requiresDecision: true,
    primaryDocFileId: doc?.file_id ?? null,
    primaryDocLabel: docName,
  };
}

function buildDecisionBrief(
  item: BriefPendingDecision,
  decision: DecisionAssertion | null,
  fileById: ReadonlyMap<string, FileRecord>,
  resolveRevisionText?: (revisionId: string) => string | null
): FocusBubbleBrief {
  const points: string[] = [];
  if (item.conflictNote) {
    points.push(`口径分歧：${item.conflictNote}`);
  }
  if (decision && decision.impactBlocked.length > 0) {
    points.push(`当前阻塞：${decision.impactBlocked.slice(0, 3).map(cleanDisplayText).join('、')}`);
  } else if (item.impactCount > 0) {
    points.push(`当前正阻塞 ${item.impactCount} 项后续推进`);
  }
  if (item.stallDays !== null && item.stallDays >= 1) {
    points.push(`已悬置 ${item.stallDays} 天仍未定案`);
  }
  if (item.recommendation) {
    points.push(`参考建议：${item.recommendation}`);
  }
  if (points.length === 0) {
    points.push(
      item.options.length > 0
        ? `共有 ${item.options.length} 个候选方案等待定夺`
        : '尚未明确最终结论，需要你拍板定下方向'
    );
  }

  const rawEvidences = decision?.evidences ?? [];
  const slides: FocusBubbleChangeSlide[] = [];
  for (const [idx, ev] of rawEvidences.slice(0, 4).entries()) {
    const evFile = fileById.get(ev.file_id) ?? null;
    let excerpt = cleanDisplayText(ev.exactQuote ?? '');
    if (!excerpt && resolveRevisionText) {
      const revText = resolveRevisionText(ev.revision_id);
      if (revText) {
        const lines = revText.replace(/\r\n?/g, '\n').split('\n');
        const start = Math.max(0, (ev.lineStart || 1) - 1);
        const end = Math.min(lines.length, Math.max(ev.lineEnd || start + 1, start + 3));
        const slice = lines
          .slice(start, end)
          .map((l) => cleanBodyLine(l.trim()))
          .filter(Boolean)
          .join(' ');
        excerpt = truncateExcerpt(slice, 180);
      }
    }
    if (!excerpt) continue;
    const baseName = evFile?.title || ev.relative_path.split('/').pop() || `依据 ${idx + 1}`;
    const sourceLabel = ev.lineStart ? `${baseName} · 第 ${ev.lineStart} 行` : baseName;
    const highlights: string[] = [];
    if (ev.claimedStatus) highlights.push(`该文档口径：${ev.claimedStatus}`);
    if (ev.note) highlights.push(cleanDisplayText(ev.note));
    slides.push({
      id: `slide_dec_${item.decisionId}_${idx}`,
      category: '文档',
      tabLabel: rawEvidences.length > 1 ? `依据 ${idx + 1} · ${truncateExcerpt(baseName, 6)}` : '原文依据',
      title: sourceLabel,
      sourceLabel,
      excerpt,
      highlights,
      fileId: ev.file_id,
      isDiff: false,
    });
  }

  const firstEv = rawEvidences[0];
  const firstEvFile = firstEv ? fileById.get(firstEv.file_id) ?? null : null;
  const firstSlide = slides[0] ?? null;
  const preview: FocusBubblePreviewSnippet | null = firstSlide
    ? {
        sourceLabel: firstSlide.sourceLabel,
        excerpt: firstSlide.excerpt,
        fileId: firstSlide.fileId,
        isDiff: false,
      }
    : null;

  return {
    badgeLabel: '待你拍板',
    headline: item.question,
    points: points.slice(0, 3),
    preview,
    slides,
    confirmPrompt:
      item.options.length > 0
        ? `请在下方 ${item.options.length} 个候选方案中拍板一个方向，或先派给智能体补充对比分析。`
        : '点击「原位拍板」写下你的最终决定，或先派给智能体整理备选方案。',
    requiresDecision: true,
    primaryDocFileId: firstEvFile?.file_id ?? firstEv?.file_id ?? null,
    primaryDocLabel: firstEvFile?.title ?? null,
  };
}

function buildIterationBrief(
  burst: WorkBurst,
  fileById: ReadonlyMap<string, FileRecord>,
  events: readonly TimelineEvent[],
  eventsById: ReadonlyMap<string, TimelineEvent>,
  decisionById: ReadonlyMap<string, DecisionAssertion>,
  resolveRevisionText?: (revisionId: string) => string | null
): FocusBubbleBrief {
  const resolvedRecords = burst.fileIds
    .map((id) => fileById.get(id))
    .filter((f): f is FileRecord => Boolean(f));
  const impact = analyzeFileImpact(resolvedRecords, burst.fileIds.length);
  const doc = impact.primaryDoc;

  const { slides, primaryMdPreview } = buildSlidesForFiles({
    files: resolvedRecords,
    events,
    burst,
    eventsById,
    resolveRevisionText,
  });

  const docName = primaryMdPreview?.docTitle || doc?.title || null;
  const changedSec = primaryMdPreview?.sectionTitle || burst.changedSectionTitles[0] || null;
  const cleanedRaw = stripCommitPrefix(burst.headline);

  let headline: string;
  if (burst.headlineSource === 'commit' && cleanedRaw) {
    headline = cleanedRaw;
  } else if (burst.headlineSource === 'decision' && cleanedRaw) {
    headline = cleanedRaw;
  } else if (burst.headlineSource === 'config') {
    headline = '项目依赖与工程配置调整';
  } else if (docName && changedSec) {
    headline = `《${docName}》·「${changedSec}」已更新`;
  } else if (docName) {
    headline = `《${docName}》内容已更新`;
  } else if (burst.headlineSource === 'sections' && cleanedRaw) {
    headline = cleanedRaw;
  } else if (slides[0]) {
    headline = `${slides[0].title} 已更新`;
  } else {
    headline = '完成一轮工程代码实现调整';
  }

  const lineDelta = summarizeBurstLineDelta(burst, eventsById);
  const points: string[] = [];

  if (docName) {
    const roleLabel =
      impact.counts.memory > 0
        ? '项目规则记忆'
        : impact.counts.decision > 0
          ? '决策文档'
          : impact.counts.contract > 0
            ? '架构设计'
            : '核心文档';
    if (changedSec) {
      points.push(
        `${primaryMdPreview?.isDiff ? '改写了' : '更新了'}${roleLabel}《${docName}》的「${changedSec}」章节`
      );
    } else {
      points.push(`${primaryMdPreview?.isDiff ? '改写了' : '更新了'}${roleLabel}《${docName}》内容`);
    }
    if (impact.docCount > 1) {
      points.push(`同批共涉及 ${impact.docCount} 份文档同步更新`);
    }
  } else if (burst.headlineSource === 'commit' && cleanedRaw) {
    points.push(`提交记录：${cleanedRaw}`);
  }

  if (impact.engineeringCount > 0) {
    const codeSlideCount = slides.filter((s) => s.category !== '文档').length;
    const suffix = codeSlideCount > 0 ? '（下方可逐页翻阅具体改动）' : '';
    points.push(
      lineDelta
        ? `配套调整 ${impact.engineeringCount} 项界面与功能代码（${lineDelta}）${suffix}`
        : `配套调整 ${impact.engineeringCount} 项界面与功能代码${suffix}`
    );
  } else if (!docName && lineDelta) {
    points.push(`本轮变动规模：${lineDelta}`);
  }

  if (burst.decisionId) {
    const linked = decisionById.get(burst.decisionId);
    if (linked?.question) {
      points.push(`关联待决事项：${cleanDisplayText(linked.question)}`);
    }
  }

  if (points.length === 0) {
    points.push(`本轮涉及 ${burst.fileIds.length} 项内容变更`);
  }

  const firstSlide = slides[0] ?? null;
  const preview: FocusBubblePreviewSnippet | null = firstSlide
    ? {
        sourceLabel: firstSlide.sourceLabel,
        excerpt: firstSlide.excerpt,
        fileId: firstSlide.fileId,
        isDiff: firstSlide.isDiff,
      }
    : null;

  let confirmPrompt: string;
  if (docName && changedSec) {
    confirmPrompt = `请确认上述《${docName}》「${changedSec}」的新表述及配套改动是否符合你的预期。`;
  } else if (docName) {
    confirmPrompt = `请确认上述《${docName}》的最新内容及配套改动是否符合你的预期。`;
  } else if (burst.headlineSource === 'commit' && cleanedRaw) {
    confirmPrompt = `确认「${cleanedRaw}」这轮具体改动符合预期即可放行，若需调整可一键派给智能体。`;
  } else {
    confirmPrompt = '可在上方速览区翻阅本轮具体改动，确认大方向无误即可放行。';
  }

  return {
    badgeLabel: '进展汇报',
    headline,
    points: points.slice(0, 3),
    preview,
    slides,
    confirmPrompt,
    requiresDecision: false,
    primaryDocFileId: doc?.file_id ?? firstSlide?.fileId ?? null,
    primaryDocLabel: docName,
  };
}

function buildMemoryBrief(
  principleCount: number,
  ruleWall: MemoryRuleWall,
  entries: readonly BriefMemoryEntry[]
): FocusBubbleBrief {
  const totalRules = ruleWall.activeCount || principleCount;
  const leadCarrier = ruleWall.carriers[0] ?? null;
  const carrierName = leadCarrier ? leadCarrier.path.split('/').pop() ?? null : null;
  const headline =
    totalRules > 0
      ? `项目核心铁律抽查（共 ${totalRules} 条生效）`
      : entries[0]?.headline
        ? stripCommitPrefix(entries[0].headline)
        : '项目长期记忆与核心规则';

  const points: string[] = [];
  if (ruleWall.newThisWeek > 0) {
    points.push(`本周新增 ${ruleWall.newThisWeek} 条规则，所有智能体在后续任务前都会按此执行`);
  } else if (entries.length > 0) {
    points.push(`最近更新：${stripCommitPrefix(entries[0].headline)}`);
  }

  return {
    badgeLabel: '规则抽查',
    headline,
    points,
    preview: null,
    slides: [],
    confirmPrompt: '核对以上置顶约束是否仍贴合当前阶段——无须修订即可放行。',
    requiresDecision: false,
    primaryDocFileId: entries[0]?.fileId ?? leadCarrier?.fileId ?? null,
    primaryDocLabel: carrierName,
  };
}

function buildTimelineBrief(entries: readonly BriefTimelineEntry[]): FocusBubbleBrief {
  return {
    badgeLabel: '阶段脉络',
    headline: `近期已落地 ${entries.length} 项决策与阶段进展`,
    points: [],
    preview: null,
    slides: [],
    confirmPrompt: '快速核对近期推进节奏是否符合预期，确认后即可完成本轮聚焦。',
    requiresDecision: false,
    primaryDocFileId: entries[0]?.fileId ?? null,
    primaryDocLabel: null,
  };
}

/**
 * 组装首页「单焦气泡队列」：严格按紧迫度排定次序，每次只让用户面对一个焦点——
 * 1) 智能体回棒核对 → 2) 待你拍板卡点（逐条）→ 3) 最近工作回合（逐条）→
 * 4) 项目长期记忆 → 5) 历史脉络 Timeline。每个气泡自带分点要点、多页改动速览与具体确认项，无事实不造空泡。
 */
export function buildFocusBubbleQueue(input: BuildFocusBubbleQueueInput): FocusBubble[] {
  const bubbles: FocusBubble[] = [];
  const maxDecisions = input.maxDecisions ?? 5;
  const maxBursts = input.maxBursts ?? 4;
  const fileById = new Map((input.files ?? []).map((f) => [f.file_id, f]));
  const events = input.events ?? [];
  const eventsById = new Map(events.map((ev) => [ev.event_id, ev]));
  const decisionById = new Map(input.decisions.map((d) => [d.decision_id, d]));

  const reviewableDispatches = (input.dispatches ?? []).filter(
    (d) => d.status === 'ready_for_review' || d.status === 'suspended_hitl'
  );
  for (const d of reviewableDispatches.slice(0, 3)) {
    const matchedFiles = d.changed_paths
      .map((cp) => (input.files ?? []).find((f) => f.relative_path === cp.rel_path))
      .filter((f): f is FileRecord => Boolean(f));
    const slides: FocusBubbleChangeSlide[] = d.changed_paths.slice(0, MAX_CHANGE_SLIDES).map((cp, idx) => {
      const cat = classifyCodeSlideCategory(cp.rel_path);
      const base = cp.rel_path.replace(/\\/g, '/').split('/').pop() ?? cp.rel_path;
      return {
        id: `disp-${d.dispatch_id}-${idx}`,
        category: cat,
        tabLabel: `${cat} · ${base}`,
        title: cp.rel_path,
        sourceLabel: cp.in_main_worktree ? '已入主库' : '隔离 Worktree 上报',
        excerpt: cp.in_main_worktree
          ? `${cp.change_kind} · 主工作树已索引`
          : `${cp.change_kind} · 未合入主工作树（Agent 上报变更）`,
        highlights: [cp.rel_path],
      };
    });
    const isHitl = d.status === 'suspended_hitl';
    bubbles.push({
      id: `bubble_dispatch_${d.dispatch_id}`,
      kind: 'handback',
      files: matchedFiles,
      dispatch: d,
      brief: {
        badgeLabel: isHitl ? `${d.dispatch_id} · 卡点待拍板` : `${d.dispatch_id} · 交卷待验`,
        headline: d.title,
        points: [
          `执行平台：${d.target_platform || '通用 MCP'}${d.branch ? ` · 分支 ${d.branch}` : ''}`,
          d.delivery_summary?.trim() || `本次共上报 ${d.changed_paths.length} 项跨目录变更。`,
        ],
        preview: null,
        slides,
        confirmPrompt: isHitl
          ? '智能体在执行中遇到分歧挂起，请打开验看台拍板解除阻塞。'
          : '请打开验看台核对上下文跑偏、草案或主库改动及散落新建文件。',
        requiresDecision: true,
        primaryDocFileId: matchedFiles[0]?.file_id ?? null,
        primaryDocLabel: matchedFiles[0]?.title ?? null,
      },
    });
  }

  if (input.handbackFiles.length > 0) {
    const filesCopy = [...input.handbackFiles];
    bubbles.push({
      id: `bubble_handback_${filesCopy[0].file_id}`,
      kind: 'handback',
      files: filesCopy,
      brief: buildHandbackBrief(filesCopy, events, input.resolveRevisionText),
    });
  }

  for (const item of input.pendingDecisions.slice(0, maxDecisions)) {
    const decision = decisionById.get(item.decisionId) ?? null;
    bubbles.push({
      id: `bubble_decision_${item.decisionId}`,
      kind: 'decision',
      item,
      decision,
      brief: buildDecisionBrief(item, decision, fileById, input.resolveRevisionText),
    });
  }

  for (const burst of input.bursts.slice(0, maxBursts)) {
    bubbles.push({
      id: `bubble_iteration_${burst.id}`,
      kind: 'iteration',
      burst,
      brief: buildIterationBrief(
        burst,
        fileById,
        events,
        eventsById,
        decisionById,
        input.resolveRevisionText
      ),
    });
  }

  const hasMemorySignal =
    input.ruleWall.activeCount > 0 ||
    input.memoryEntries.length > 0 ||
    input.principleCount > 0;
  if (hasMemorySignal) {
    const entriesCopy = [...input.memoryEntries];
    bubbles.push({
      id: 'bubble_memory',
      kind: 'memory',
      principleCount: input.principleCount,
      ruleWall: input.ruleWall,
      entries: entriesCopy,
      memoryHint: input.memoryHint,
      pendingDecisionId: input.pendingDecisions[0]?.decisionId ?? null,
      windowLabel: input.windowLabel,
      brief: buildMemoryBrief(input.principleCount, input.ruleWall, entriesCopy),
    });
  }

  if (input.timelineEntries.length > 0) {
    const entriesCopy = [...input.timelineEntries];
    bubbles.push({
      id: 'bubble_timeline',
      kind: 'timeline',
      entries: entriesCopy,
      brief: buildTimelineBrief(entriesCopy),
    });
  }

  return bubbles;
}

export interface FocusBubblePreview {
  kindLabel: string;
  title: string;
  tone: string;
}

/** 供「下一条气泡提示胶囊」与底部进度点使用的简短语义摘要（已清洗 git 前缀与底层细节）。 */
export function focusBubblePreview(bubble: FocusBubble): FocusBubblePreview {
  const tone =
    bubble.kind === 'decision'
      ? 'var(--sem-decision)'
      : bubble.kind === 'memory'
        ? 'var(--sem-memory)'
        : bubble.kind === 'timeline'
          ? 'var(--ink-soft)'
          : 'var(--sem-iteration)';

  return {
    kindLabel: bubble.brief.badgeLabel,
    title: bubble.brief.headline,
    tone,
  };
}

/** 获取当前气泡可用 Space 键快速预览的首份文件 ID（优先业务/设计文档，无则 null）。 */
export function focusBubblePreviewFileId(bubble: FocusBubble | null | undefined): string | null {
  if (!bubble) return null;
  if (bubble.brief.primaryDocFileId) return bubble.brief.primaryDocFileId;
  if (bubble.kind === 'handback') return bubble.files[0]?.file_id ?? null;
  if (bubble.kind === 'iteration') return bubble.burst.files[0]?.fileId ?? null;
  if (bubble.kind === 'decision') return bubble.decision?.evidences[0]?.file_id ?? null;
  if (bubble.kind === 'memory') {
    return bubble.entries[0]?.fileId ?? bubble.ruleWall.carriers[0]?.fileId ?? null;
  }
  if (bubble.kind === 'timeline') return bubble.entries[0]?.fileId ?? null;
  return null;
}

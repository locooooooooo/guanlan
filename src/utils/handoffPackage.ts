import type { DecisionAssertion, TimelineEvent } from '../types/guanlan';
import { cleanDisplayText } from './displayText';
import { sanitizeContextText } from './contextSanitizer';
import { WRITEBACK_PROTOCOL_TEXT } from './agentContextExport';
import type { ReaderAnnotation } from './readerAnnotations';

export interface HandoffMemoryRef {
  path: string;
  line?: number | null;
  text?: string | null;
}

export interface HandoffBlocker {
  code: string;
  text: string;
  fileRef?: string | null;
  excerpt?: string | null;
}

export interface HandoffInput {
  workspaceRoot: string;
  anchorLabel?: string | null;
  confirmedDecisions: readonly DecisionAssertion[];
  corrections: readonly ReaderAnnotation[];
  memoryRefs: readonly HandoffMemoryRef[];
  blockers: readonly HandoffBlocker[];
  iterationHeadlines?: readonly string[];
  generatedAt: string;
}

export const HANDOFF_BLOCKER_CAP = 12;
export const HANDOFF_DECISION_CAP = 12;
export const HANDOFF_CORRECTION_CAP = 8;
export const HANDOFF_MEMORY_CAP = 8;
export const HANDOFF_EXCERPT_MAX = 200;

/**
 * 「交棒给智能体」增量任务单（确定性组装，零大模型摘编）：四段增量——
 * ① 上次批阅后已拍板的决定 ② 阅读时留下的纠偏批注 ③ 现行记忆与冻结契约路径
 * （只给路径 + 一行说明）④ 剩余阻塞卡点（给原文片段）。另附本轮工作回合标题
 * 供智能体了解上下文。全部走 sanitizeContextText 脱敏，超上限明确截断并标注。
 */
export function buildHandoffMarkdown(input: HandoffInput): string {
  const anchor = input.anchorLabel ? `自上次批阅（${input.anchorLabel}）以来` : '本轮';
  const decisions = input.confirmedDecisions.slice(0, HANDOFF_DECISION_CAP);
  const corrections = input.corrections.slice(0, HANDOFF_CORRECTION_CAP);
  const memoryRefs = input.memoryRefs.slice(0, HANDOFF_MEMORY_CAP);
  const blockers = input.blockers.slice(0, HANDOFF_BLOCKER_CAP);

  const lines: string[] = [];
  lines.push('# 观澜 · 交棒给智能体的增量任务单');
  lines.push('');
  lines.push(`> ${anchor}的增量：已拍板 ${decisions.length} 项 · 纠偏批注 ${corrections.length} 条 · 现行记忆与契约 ${memoryRefs.length} 份 · 剩余阻塞 ${blockers.length} 项`);
  lines.push(`> 工作区：\`${input.workspaceRoot}\` · 生成于 ${input.generatedAt}`);
  lines.push('');

  lines.push('## 一、已拍板决定（必须按此执行）');
  if (decisions.length === 0) {
    lines.push('（本轮无新拍板）');
  } else {
    for (const d of decisions) {
      const date = d.confirmationBasis?.confirmedAt?.slice(0, 10) ?? '';
      const body =
        cleanDisplayText(d.confirmationBasis?.recordText ?? '') ||
        cleanDisplayText(d.question) ||
        d.question;
      const confirmer = d.confirmationBasis?.confirmer ?? '';
      const src = d.confirmationBasis
        ? `${d.confirmationBasis.file_id}#L${d.confirmationBasis.lineRange[0]}`
        : '';
      lines.push(
        `- **${d.code}** ${body}${date ? `（${date}` : '（'}${confirmer ? `· ${confirmer}` : ''}${src ? `· ${src}` : ''}）`
      );
    }
  }
  lines.push('');

  lines.push('## 二、人工纠偏批注（阅读时留下，需一并修正）');
  if (corrections.length === 0) {
    lines.push('（无纠偏批注）');
  } else {
    for (const note of corrections) {
      const where =
        note.locator.kind === 'md'
          ? `L${note.locator.startLine}`
          : note.locator.kind === 'pdf'
            ? `第 ${note.locator.page} 页`
            : 'SVG 区域';
      lines.push(`- ${cleanDisplayText(note.note)}（${where}）`);
    }
  }
  lines.push('');

  lines.push('## 三、现行记忆与冻结契约（先读这些再动手）');
  if (memoryRefs.length === 0) {
    lines.push('（未识别到记忆载体或契约文档）');
  } else {
    for (const ref of memoryRefs) {
      const at = ref.line ? `#L${ref.line}` : '';
      const hint = ref.text ? ` — ${truncateExcerpt(cleanDisplayText(ref.text))}` : '';
      lines.push(`- \`${ref.path}${at}\`${hint}`);
    }
  }
  lines.push('');

  lines.push(`## 四、剩余阻塞卡点（${blockers.length} 项）`);
  if (blockers.length === 0) {
    lines.push('（无阻塞卡点）');
  } else {
    for (const blocker of blockers) {
      const src = blocker.fileRef ? `（${blocker.fileRef}）` : '';
      lines.push(`- **[${blocker.code}]** ${cleanDisplayText(blocker.text)}${src}`);
      if (blocker.excerpt) {
        lines.push(`  > ${truncateExcerpt(cleanDisplayText(blocker.excerpt))}`);
      }
    }
  }
  lines.push('');

  if (input.iterationHeadlines && input.iterationHeadlines.length > 0) {
    lines.push('## 附：本轮工作回合');
    for (const headline of input.iterationHeadlines.slice(0, 5)) {
      lines.push(`- ${truncateExcerpt(cleanDisplayText(headline))}`);
    }
    lines.push('');
  }

  lines.push('## 回写协议');
  lines.push(WRITEBACK_PROTOCOL_TEXT);
  lines.push('');

  return sanitizeContextText(lines.join('\n')).text;
}

function truncateExcerpt(text: string): string {
  const chars = Array.from(text);
  if (chars.length <= HANDOFF_EXCERPT_MAX) return text;
  return `${chars.slice(0, HANDOFF_EXCERPT_MAX - 1).join('')}…`;
}

/** 阻塞卡点的决策选取（与 handoffBlockersFrom 同一排序与上限，先取决策本体）。 */
export function handoffBlockerDecisions(
  decisions: readonly DecisionAssertion[]
): DecisionAssertion[] {
  return decisions
    .filter((d) => !d.isCandidateOnly && (d.status === '待确认' || d.status === '来源不一致'))
    .slice()
    .sort(
      (a, b) =>
        b.impactBlocked.length - a.impactBlocked.length ||
        a.code.localeCompare(b.code, 'zh-Hans-CN')
    )
    .slice(0, HANDOFF_BLOCKER_CAP);
}

/**
 * 从事件与账本确定性挑出阻塞卡点：未决决策按阻塞面降序，带证据路径与
 * 首条证据所在行（供智能体定位原文），压到上限。
 */
export function handoffBlockersFrom(
  decisions: readonly DecisionAssertion[]
): HandoffBlocker[] {
  return handoffBlockerDecisions(decisions).map((d) => ({
    code: d.code,
    text: d.question,
    fileRef: d.evidences[0]
      ? `${d.evidences[0].relative_path}#L${d.evidences[0].lineStart}`
      : null,
    excerpt: d.evidences[0]?.exactQuote ?? d.conflictExplanation ?? null,
  }));
}

/** 上次批阅锚点之后确认的决策（锚点缺失时取全部已确认）。 */
export function handoffConfirmedSince(
  decisions: readonly DecisionAssertion[],
  anchorIso: string | null
): DecisionAssertion[] {
  const anchorMs = anchorIso ? Date.parse(anchorIso) : Number.NaN;
  return decisions
    .filter((d) => d.status === '已确认' && !d.isCandidateOnly)
    .filter((d) => {
      if (!Number.isFinite(anchorMs)) return true;
      const at = d.confirmationBasis?.confirmedAt;
      if (!at) return true;
      const ms = Date.parse(at);
      return !Number.isFinite(ms) || ms >= anchorMs;
    })
    .sort((a, b) =>
      (b.confirmationBasis?.confirmedAt ?? '').localeCompare(
        a.confirmationBasis?.confirmedAt ?? ''
      )
    );
}

/** 工作回合标题（交棒包的上下文段）。 */
export function iterationHeadlinesOf(events: readonly TimelineEvent[], limit = 5): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ev of events) {
    const headline = cleanDisplayText(ev.headline);
    if (!headline || seen.has(headline)) continue;
    seen.add(headline);
    out.push(headline);
    if (out.length >= limit) break;
  }
  return out;
}

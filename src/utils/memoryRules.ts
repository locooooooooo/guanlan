import type { FileRecord } from '../types/guanlan';
import { semanticRoleOfPath } from './assetRoles';

export interface MemoryRule {
  key: string;
  text: string;
  fileId: string;
  path: string;
  line: number;
  section: string;
  kind: 'memory' | 'contract';
  date: string | null;
  deprecated: boolean;
}

export interface MemoryRuleWall {
  rules: MemoryRule[];
  activeCount: number;
  newThisWeek: number;
  carriers: { fileId: string; path: string; kind: 'memory' | 'contract' }[];
  unreadable: string[];
}

const BULLET_RE = /^\s*[-*+]\s+(?:\[[ xX]\]\s+)?(.+)$/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})\s*[·:：]?\s*/;
const DEPRECATED_RE = /已废止|~~已废止/;

/** 一周的起点（本地时区周一 00:00）的日期串 YYYY-MM-DD。 */
export function mondayOfWeek(now: Date): string {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekday = d.getDay() === 0 ? 7 : d.getDay();
  d.setDate(d.getDate() - (weekday - 1));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(
    d.getDate()
  ).padStart(2, '0')}`;
}

/**
 * 解析一份记忆载体 / 冻结契约的正文为规则条目：小节标题下的列表项即为一条
 * 铁律；带「已废止」标记的条目标为 deprecated（仍展示，但不算现行）。
 * 只做确定性文本解析——不总结、不合并、不推断语义。
 */
export function parseMemoryRules(input: {
  fileId: string;
  path: string;
  content: string;
  kind: 'memory' | 'contract';
}): MemoryRule[] {
  const rules: MemoryRule[] = [];
  let section = '';
  const lines = input.content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = HEADING_RE.exec(line);
    if (heading) {
      section = heading[2].trim();
      continue;
    }
    const bullet = BULLET_RE.exec(line);
    if (!bullet) continue;
    const raw = bullet[1].trim();
    if (raw.length < 4) continue;
    const dateMatch = DATE_PREFIX_RE.exec(raw);
    const text = dateMatch ? raw.slice(dateMatch[0].length).trim() : raw;
    rules.push({
      key: `${input.fileId}#${i + 1}`,
      text,
      fileId: input.fileId,
      path: input.path,
      line: i + 1,
      section,
      kind: input.kind,
      date: dateMatch ? dateMatch[1] : null,
      deprecated: DEPRECATED_RE.test(raw),
    });
  }
  return rules;
}

/**
 * 记忆载体与冻结契约的识别：复用五大语义角色（memory / contract），
 * 载体取根级优先。读不到正文的载体进 unreadable 而不是当作零规则。
 */
export function memoryCarriersOf(files: readonly FileRecord[]): {
  fileId: string;
  path: string;
  kind: 'memory' | 'contract';
}[] {
  const carriers: { fileId: string; path: string; kind: 'memory' | 'contract' }[] = [];
  for (const file of files) {
    const role = semanticRoleOfPath(file.relative_path, file.format);
    if (role !== 'memory' && role !== 'contract') continue;
    if (!/\.(md|markdown)$/i.test(file.relative_path)) continue;
    carriers.push({
      fileId: file.file_id,
      path: file.relative_path,
      kind: role === 'memory' ? 'memory' : 'contract',
    });
  }
  carriers.sort((a, b) => {
    const rank = (p: string) => (p.includes('/') ? 1 : 0);
    return rank(a.path) - rank(b.path) || a.path.localeCompare(b.path, 'zh-Hans-CN');
  });
  return carriers;
}

/**
 * 《项目现行铁律卡片墙》：聚合全部载体规则，标出总数、本周新增与无法读取的
 * 载体。正文由调用方从版本快照取（读不到就进 unreadable，绝不伪造条目）。
 */
export function buildMemoryRuleWall(input: {
  carriers: readonly { fileId: string; path: string; kind: 'memory' | 'contract' }[];
  contents: ReadonlyMap<string, string | null>;
  now: Date;
}): MemoryRuleWall {
  const monday = mondayOfWeek(input.now);
  const rules: MemoryRule[] = [];
  const unreadable: string[] = [];
  for (const carrier of input.carriers) {
    const content = input.contents.get(carrier.fileId);
    if (content == null) {
      unreadable.push(carrier.path);
      continue;
    }
    rules.push(
      ...parseMemoryRules({
        fileId: carrier.fileId,
        path: carrier.path,
        content,
        kind: carrier.kind,
      })
    );
  }
  const active = rules.filter((r) => !r.deprecated);
  return {
    rules,
    activeCount: active.length,
    newThisWeek: active.filter((r) => r.date != null && r.date >= monday).length,
    carriers: [...input.carriers],
    unreadable,
  };
}

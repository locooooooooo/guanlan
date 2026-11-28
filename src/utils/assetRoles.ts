import { basenameOf, normalizePath } from './documentIdentity';
import { classifyAssetDomain } from './formatMeta';

/**
 * 资产五大语义角色，回答「这份资产是什么」，与既有的 ContentRole（正文关键词）
 * 和 StageRole（项目推进阶段）是三条互不替代的轴。供筛选面板、首页计数与
 * 资产墙默认降噪消费；完整判定规则与向量见 docs/subsystems/frontend-rules.md。
 */
export type AssetSemanticRole =
  | 'memory'
  | 'decision'
  | 'contract'
  | 'business'
  | 'engineering';

export const ASSET_ROLE_LABELS: Readonly<Record<AssetSemanticRole, string>> = {
  memory: '智能体记忆',
  decision: '人类决策',
  contract: '架构与契约',
  business: '业务文档',
  engineering: '工程源码',
};

export const ASSET_ROLE_ORDER: readonly AssetSemanticRole[] = [
  'memory',
  'decision',
  'contract',
  'business',
  'engineering',
];

/**
 * 角色胶囊点色：记忆/决策取三原色语义令牌，契约/业务/工程为中性灰阶——
 * 高辨识度色彩只留给「人的决策、智能体迭代、记忆沉淀」三件事。
 */
export const ASSET_ROLE_CHIP_COLOR: Readonly<Record<AssetSemanticRole, string>> = {
  memory: 'var(--sem-memory)',
  decision: 'var(--sem-decision)',
  contract: 'var(--accent-slate-ink)',
  business: 'var(--ink-faint)',
  engineering: 'var(--ink-soft)',
};

const MEMORY_BASENAME_STEMS: ReadonlySet<string> = new Set([
  'agents',
  'claude',
  'gemini',
  'cursorrules',
  'copilot-instructions',
]);

const MEMORY_BASENAME_KEYWORDS: readonly string[] = ['记忆', '教训', 'lessons'];

const MEMORY_DIR_NAMES: ReadonlySet<string> = new Set(['memory', '记忆']);

const DECISION_NAME_KEYWORDS: readonly string[] = ['决策', '待确认', '回执', '评审', '拍板'];

const DECISION_DIR_NAMES: ReadonlySet<string> = new Set(['decisions', '决策']);

const CONTRACT_CJK_KEYWORDS: readonly string[] = ['架构', '契约', '协议', '接口', '约定'];

const CONTRACT_LATIN_TOKENS: readonly string[] = [
  'schema',
  'contract',
  'architecture',
  'protocol',
  'spec',
  'design',
  'api',
];

const CONTRACT_LATIN_RES: readonly RegExp[] = CONTRACT_LATIN_TOKENS.map(
  (token) => new RegExp(`(?:^|[\\s._\\-/])${token}(?:[\\s._\\-/]|$)`, 'i')
);

const NOISE_BASENAMES: ReadonlySet<string> = new Set([
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'cargo.toml',
  'rust-toolchain.toml',
  'rust-toolchain',
  'go.mod',
  'go.sum',
  'composer.lock',
  'poetry.lock',
  'gemfile',
  'gemfile.lock',
  'requirements.txt',
  'pyproject.toml',
  'tsconfig.json',
  'tsconfig.node.json',
  'tsconfig.app.json',
  'tsconfig.web.json',
  'tsconfig.spec.json',
  'jsconfig.json',
  'vite.config.ts',
  'vite.config.js',
  'vitest.config.ts',
  'vitest.config.js',
  'jest.config.js',
  'webpack.config.js',
  'rollup.config.js',
  'tailwind.config.js',
  'tailwind.config.ts',
  'postcss.config.js',
  'postcss.config.mjs',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.ts',
  'makefile',
  'dockerfile',
  'docker-compose.yml',
]);

const NOISE_SUFFIXES: readonly string[] = [
  '.lock',
  '.min.js',
  '.min.css',
  '.map',
  '.pyc',
  '.class',
  '.o',
  '.obj',
  '.dll',
  '.exe',
  '.so',
  '.dylib',
  '.wasm',
];

function pathExtension(normalizedPath: string): string {
  const base = normalizedPath.split('/').pop() || '';
  const match = /\.([a-z0-9]{1,12})$/i.exec(base);
  return match ? match[1].toLowerCase() : '';
}

function matchesContractKeyword(normalizedLowerPath: string): boolean {
  for (const kw of CONTRACT_CJK_KEYWORDS) {
    if (normalizedLowerPath.includes(kw)) return true;
  }
  for (const re of CONTRACT_LATIN_RES) {
    if (re.test(normalizedLowerPath)) return true;
  }
  return false;
}

/**
 * 五大语义角色判定。顺序即优先级：记忆（basename 词干/关键词、目录段）→
 * 人类决策（basename 强信号，沿用任务包口径并追加「拍板」；目录段）→
 * 工程源码（格式可判且属 code 域）→ 架构与契约（路径关键词，拉丁词按
 * 词边界）→ 业务文档（兜底）。无扩展名且未传格式时按文档处理，不用
 * 「未知二进制」冒充工程源码。判定只吃路径与格式，不猜内容。
 */
export function semanticRoleOfPath(
  relativePath: string,
  format?: string | null
): AssetSemanticRole {
  const normalized = normalizePath(relativePath);
  const segments = normalized.split('/').filter((seg) => seg.length > 0);
  const dirSegments = segments.slice(0, -1);
  const displayName = basenameOf(relativePath);
  const stem = displayName.toLowerCase();

  if (MEMORY_BASENAME_STEMS.has(stem)) return 'memory';
  if (MEMORY_BASENAME_KEYWORDS.some((kw) => stem.includes(kw))) return 'memory';
  if (dirSegments.some((seg) => MEMORY_DIR_NAMES.has(seg.toLowerCase()))) return 'memory';

  if (DECISION_NAME_KEYWORDS.some((kw) => displayName.includes(kw))) return 'decision';
  if (dirSegments.some((seg) => DECISION_DIR_NAMES.has(seg.toLowerCase()))) return 'decision';

  const ext = pathExtension(normalized);
  const formatToken = format ?? (ext || undefined);
  if (formatToken !== undefined && classifyAssetDomain(formatToken) === 'code') {
    return 'engineering';
  }

  if (matchesContractKeyword(normalized.toLowerCase())) return 'contract';

  return 'business';
}

/**
 * 噪音文件判定：点开头文件、锁文件通配、清单与构建配置的精确 basename、
 * 编译产物后缀。只回答「要不要默认出现在动态流/计数/预览列表里」，不改写
 * 目录树、搜索与服务端数据。AGENTS.md 一类记忆载体有意不在名单里——它们
 * 是首屏要展示的核心资产；黑名单扩展一律加在这里与对应测试向量，不要在
 * 调用方各自加判定。
 */
export function isNoiseFilePath(relativePath: string): boolean {
  const normalized = normalizePath(relativePath);
  const base = normalized.split('/').pop() || '';
  const lower = base.toLowerCase();
  if (lower.startsWith('.')) return true;
  if (NOISE_BASENAMES.has(lower)) return true;
  for (const suffix of NOISE_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  return false;
}

export function countAssetsBySemanticRole<T extends { relative_path: string; format?: string | null }>(
  files: readonly T[]
): Record<AssetSemanticRole, number> {
  const counts: Record<AssetSemanticRole, number> = {
    memory: 0,
    decision: 0,
    contract: 0,
    business: 0,
    engineering: 0,
  };
  for (const f of files) {
    counts[semanticRoleOfPath(f.relative_path, f.format)] += 1;
  }
  return counts;
}

export function filterAssetsBySemanticRole<
  T extends { relative_path: string; format?: string | null }
>(files: readonly T[], role: AssetSemanticRole): T[] {
  return files.filter((f) => semanticRoleOfPath(f.relative_path, f.format) === role);
}

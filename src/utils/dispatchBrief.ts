/** 派发任务单纯函数工具（与 Rust dispatch_adapters 保持双边同源语义；零 React / .css 导入）。 */

export const CUSTOM_DISPATCH_TEMPLATE_STORAGE_KEY = 'guanlan.dispatch.customTemplate.v1';

const SHELL_EXECUTABLES = new Set(['sh', 'bash', 'zsh', 'cmd', 'cmd.exe', 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']);

/** 清洗并截断分支名后缀：仅保留 ASCII 字母与数字，折合为单个 `-`，上限 48 字符，彻底阻断命令注入。 */
export function sanitizeBranchSlug(dispatchId: string, title: string): string {
  const idClean = dispatchId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'disp-001';
  const titleAscii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefix = `guanlan/${idClean}-`;
  const maxTotal = 48;
  const maxSlugLen = Math.max(4, maxTotal - prefix.length);
  const tail = (titleAscii || 'task').slice(0, maxSlugLen).replace(/-+$/g, '') || 'task';
  return `${prefix}${tail}`.slice(0, maxTotal).replace(/-+$/g, '');
}

/** 构造 3-4 行极简跨平台短令（Tier-1 全平台通用）。 */
export function buildDispatchShortCommand(input: {
  dispatchId: string;
  title: string;
  directoryRules?: string[];
}): string {
  const id = input.dispatchId.trim();
  const title = input.title.trim() || '按任务单推进当前事项';
  const rules = (input.directoryRules ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 2);
  const lines = [
    `请先通过观澜 MCP \`get_dispatch_brief(dispatch_id="${id}")\`（或 CLI \`guanlan agent context --dispatch ${id} --json\`）读取任务单目标、基准版本与主库现行铁律。`,
    rules.length > 0
      ? `任务目标：${title}。目录落点规矩：${rules.join('；')}。`
      : `任务目标：${title}。`,
    `执行中如遇未决卡点，请调用 \`report_dispatch_result(dispatch_id="${id}", status="suspended_hitl")\` 暂停等待拍板；完成后通过 \`report_dispatch_result(dispatch_id="${id}", status="ready_for_review")\` 上报改动路径与摘要。`,
  ];
  return lines.join('\n');
}

/** 从主库现行长期记忆 Markdown 中提取最多 3 条与目录/文件路径落点相关的生效规则（跳过 ~~已废止~~ 删除线）。 */
export function extractDirectoryRulesFromConstitution(markdown: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const keywords = ['目录', '路径', '落点', '放在', '归档', 'docs/', 'src/', 'native/', 'scripts/', 'tests/'];

  for (const rawLine of markdown.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/~~.+~~/.test(trimmed)) continue;
    const stripped = trimmed.replace(/^[-*+]\s+/, '').replace(/^\d+\.\s+/, '').trim();
    if (!stripped) continue;
    if (!keywords.some((kw) => stripped.toLowerCase().includes(kw.toLowerCase()))) continue;
    if (seen.has(stripped)) continue;
    seen.add(stripped);
    out.push(stripped);
    if (out.length >= 3) break;
  }
  return out;
}

/** 校验用户配置的 Tier-3 自定义派发命令模板（必须为非空 JSON 字符串数组，禁止壳包装可执行体）。 */
export function parseCustomLaunchTemplateJson(
  raw: string
): { ok: true; args: string[] } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '模板不能为空（请输入 JSON 字符串数组）' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, error: 'JSON 解析失败：格式必须为 ["命令", "参数1", ...]' };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, error: '模板必须是非空数组' };
  }
  const args: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string' || !item.trim()) {
      return { ok: false, error: '数组每项都必须是非空字符串' };
    }
    args.push(item.trim());
  }
  const exe = args[0].split(/[\\/]/).pop()?.toLowerCase() ?? '';
  if (SHELL_EXECUTABLES.has(exe)) {
    return { ok: false, error: `禁止直接调用壳解释器「${args[0]}」，请填写直达可执行文件及参数` };
  }
  return { ok: true, args };
}

/** 仅按参数数组展开占位符并返回独立展示预览（不拼接进 shell 字符串）。 */
export function expandCustomLaunchTemplate(
  template: string[],
  vars: {
    dispatchId: string;
    root: string;
    branchSlug: string;
    briefFile: string;
  }
): string[] {
  return template.map((token) =>
    token
      .replaceAll('{{dispatch_id}}', vars.dispatchId)
      .replaceAll('{{root}}', vars.root)
      .replaceAll('{{branch_slug}}', vars.branchSlug)
      .replaceAll('{{brief_file}}', vars.briefFile)
  );
}

/** 拍板解锁后自动唤醒 Orca 挂起终端开关键（严格默认关闭，用户显式勾选后生效）。 */
export const AUTO_WAKE_BRIDGE_STORAGE_KEY = 'guanlan.autoWakeOrcaBridge.v1';

/** 读取用户是否开启了 Orca 自动唤醒桥（默认 false）。 */
export function readAutoWakeBridgeEnabled(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(AUTO_WAKE_BRIDGE_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

/** 持久化用户的 Orca 自动唤醒桥开关设置。 */
export function writeAutoWakeBridgeEnabled(enabled: boolean): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(AUTO_WAKE_BRIDGE_STORAGE_KEY, enabled ? 'true' : 'false');
    return true;
  } catch {
    return false;
  }
}

/** 构造拍板清零阻塞后的恢复短令（供自动唤醒失败时诚实回退复制）。 */
export function buildDispatchRecoveryPrompt(dispatchId: string): string {
  const clean = dispatchId.trim();
  return `观澜人工拍板阻塞项已清零解锁。请调用 \`guanlan.get_dispatch_brief(dispatch_id="${clean}")\`（或 \`guanlan agent resume --dispatch ${clean} --json\`）获取最新裁决结论与入宪铁律后继续执行。`;
}

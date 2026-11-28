import { safeStorageGet } from './safeStorage';

const KEY_PREFIX = 'guanlan.reviewAnchor.v1.';

function storageKey(workspaceId: string): string {
  return `${KEY_PREFIX}${workspaceId}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * 「上次批阅」锚点（每工作区持久化）：晨报与首页迭代窗口从自然日切割改为
 * 「自上次批阅以来」的事实来源。锚点取最近一次批阅动作的时刻——拍板确认
 * （以账本确认时间为准，不捏造动作时刻）或人工「标记已读」；两者都取更晚者。
 * 无记录 → null，调用方回退自然日窗口或 workspace_baseline 脉搏。
 * 写入路径必须容错（隐私模式 localStorage 抛异常不能冒泡出白屏）。
 */
export function loadReviewAnchor(workspaceId: string): string | null {
  const raw = safeStorageGet(storageKey(workspaceId));
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * 记录一次批阅动作（拍板确认传账本 confirmedAt；标记已读传当前时刻），
 * 只进不退（取更晚者）。写入容错：隐私模式 / 配额满时锚点缺失只影响
 * 晨报窗口措辞，异常不冒泡出白屏。
 */
export function rememberReviewActivity(workspaceId: string, iso: string | null | undefined): void {
  const candidate = iso && Number.isFinite(Date.parse(iso)) ? new Date(Date.parse(iso)).toISOString() : nowIso();
  const prev = loadReviewAnchor(workspaceId);
  if (prev && prev >= candidate) return;
  try {
    window.localStorage.setItem(storageKey(workspaceId), candidate);
  } catch {
  }
}

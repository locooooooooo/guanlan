import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';

export interface GuanlanStatusBadge {
  text: string;
  tone: 'blocked' | 'active' | 'ready' | 'offline';
  pendingCount: number;
  activeDispatchId: string | null;
}

export interface GuanlanMiniPopover {
  lines: string[];
  actionLabel: string;
  deepLinkUrl: string | null;
}

export interface GuanlanOrcaSnapshot {
  connected: boolean;
  rootKey: string | null;
  branch: string | null;
  p0Count: number;
  p1Count: number;
  activeDispatch: {
    dispatch_id: string;
    title: string;
    status: string;
    branch?: string | null;
  } | null;
}

interface RuntimeRegistryEntry {
  endpoint: string;
  workspaces?: Array<{ root_key: string; root_path: string }>;
}

/** 根据系统环境变量定位观澜运行时目录，仅以只读方式查找 runtime.json。 */
export function resolveGuanlanRuntimeJsonPath(): string {
  const override = process.env.GUANLAN_DATA_DIR?.trim();
  if (override) return join(override, 'runtime.json');
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA?.trim() || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'Guanlan', 'runtime.json');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Guanlan', 'runtime.json');
  }
  const xdg = process.env.XDG_RUNTIME_DIR?.trim();
  if (xdg) return join(xdg, 'guanlan', 'runtime.json');
  return join(homedir(), '.local', 'share', 'guanlan', 'runtime.json');
}

/** 溯源 Git Worktree 主仓库目录（与 GuanLan 权威 rootKey 规则一致，Submodule 不误合并）。 */
export function resolveMainRepoRootForWorktree(workDir: string): string {
  let cursor = resolve(workDir);
  for (;;) {
    const dotGit = join(cursor, '.git');
    if (existsSync(dotGit)) {
      try {
        const content = readFileSync(dotGit, 'utf8');
        const line = content.split(/\r?\n/)[0]?.trim() ?? '';
        if (line.toLowerCase().startsWith('gitdir:')) {
          const rawGitDir = line.slice(7).trim();
          const gitDirAbs = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(cursor, rawGitDir);
          const commondirFile = join(gitDirAbs, 'commondir');
          if (existsSync(commondirFile)) {
            const relCommon = readFileSync(commondirFile, 'utf8').trim();
            const commonAbs = isAbsolute(relCommon)
              ? resolve(relCommon)
              : resolve(gitDirAbs, relCommon);
            const mainRoot = dirname(commonAbs);
            if (existsSync(mainRoot)) return mainRoot;
          }
          return cursor;
        }
        return cursor;
      } catch {
        return cursor;
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) return resolve(workDir);
    cursor = parent;
  }
}

/** 按观澜权威契约对 win32.resolve(repoRoot) 求 SHA-256 前 16 位十六进制 rootKey。 */
export function computeRootKey(repoRoot: string): string {
  const resolved = /^[A-Za-z]:/.test(repoRoot) ? win32.resolve(repoRoot) : resolve(repoRoot);
  return createHash('sha256').update(resolved, 'utf8').digest('hex').slice(0, 16);
}

/** 构造经严格安全校验的 `guanlan://open?...` 深链，拒绝 `..` 路径穿越与非法参数。 */
export function buildSafeDeepLink(params: {
  rootKey?: string | null;
  dispatchId?: string | null;
  path?: string | null;
  line?: number | null;
}): string | null {
  const qs = new URLSearchParams();
  if (params.rootKey) {
    const rk = params.rootKey.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(rk)) return null;
    qs.set('root_key', rk);
  }
  if (params.dispatchId) {
    const did = params.dispatchId.trim();
    if (!/^[A-Za-z0-9._:-]+$/.test(did) || did.includes('..')) return null;
    qs.set('dispatch', did);
  }
  if (params.path) {
    const rel = params.path.trim();
    if (!rel || rel.startsWith('/') || rel.startsWith('\\') || /^[A-Za-z]:/.test(rel)) return null;
    if (rel.split(/[\\/]/).some((s) => !s || s === '.' || s === '..')) return null;
    qs.set('path', rel);
  }
  if (typeof params.line === 'number' && Number.isInteger(params.line) && params.line > 0) {
    qs.set('line', String(params.line));
  }
  const encoded = qs.toString();
  return encoded ? `guanlan://open?${encoded}` : null;
}

/** 计算 Orca 状态栏极简胶囊角标文本与状态色。 */
export function computeStatusBadge(snapshot: GuanlanOrcaSnapshot): GuanlanStatusBadge {
  if (!snapshot.connected) {
    return { text: '观澜未连接', tone: 'offline', pendingCount: 0, activeDispatchId: null };
  }
  const pendingCount = Math.max(0, snapshot.p0Count + snapshot.p1Count);
  if (pendingCount > 0) {
    return {
      text: `待拍板 ${pendingCount}`,
      tone: 'blocked',
      pendingCount,
      activeDispatchId: snapshot.activeDispatch?.dispatch_id ?? null,
    };
  }
  if (snapshot.activeDispatch) {
    return {
      text: `${snapshot.activeDispatch.dispatch_id} · 进行中`,
      tone: 'active',
      pendingCount: 0,
      activeDispatchId: snapshot.activeDispatch.dispatch_id,
    };
  }
  return { text: '观澜已连接', tone: 'ready', pendingCount: 0, activeDispatchId: null };
}

/** 构造点击角标后浮出的 ≤5 行极简只读概览卡与唯一深链按钮。 */
export function buildMiniPopover(snapshot: GuanlanOrcaSnapshot): GuanlanMiniPopover {
  const pendingTotal = Math.max(0, snapshot.p0Count + snapshot.p1Count);
  const lines: string[] = [];
  if (!snapshot.connected) {
    lines.push('观澜本地服务未运行（纯只读状态监听）');
  } else if (snapshot.activeDispatch) {
    lines.push(`${snapshot.activeDispatch.dispatch_id} · ${snapshot.activeDispatch.title}`);
    lines.push(`当前分支：${snapshot.branch || snapshot.activeDispatch.branch || '主工作区'}`);
    lines.push(`未决阻塞：P0=${snapshot.p0Count} / P1=${snapshot.p1Count}`);
  } else {
    lines.push('观澜工作台已连接（暂无活跃任务单）');
    lines.push(`未决阻塞：P0=${snapshot.p0Count} / P1=${snapshot.p1Count}（共 ${pendingTotal} 项）`);
  }
  const deepLinkUrl = buildSafeDeepLink({
    rootKey: snapshot.rootKey,
    dispatchId: snapshot.activeDispatch?.dispatch_id ?? null,
  });
  return {
    lines: lines.slice(0, 5),
    actionLabel: '↗ 回到观澜核对原文与拍板',
    deepLinkUrl,
  };
}

/** 纯只读发现匹配主仓的存活观澜服务端点并拉取一次状态快照（绝不发起任何写请求）。 */
export async function fetchGuanlanReadonlySnapshot(
  worktreeDir: string,
  branch?: string | null
): Promise<GuanlanOrcaSnapshot> {
  const mainRoot = resolveMainRepoRootForWorktree(worktreeDir);
  const expectedKey = computeRootKey(mainRoot);
  const offline: GuanlanOrcaSnapshot = {
    connected: false,
    rootKey: expectedKey,
    branch: branch ?? null,
    p0Count: 0,
    p1Count: 0,
    activeDispatch: null,
  };

  let endpoint: string | null = null;
  try {
    const raw = readFileSync(resolveGuanlanRuntimeJsonPath(), 'utf8');
    const reg = JSON.parse(raw) as { instances?: RuntimeRegistryEntry[] };
    for (const inst of reg.instances ?? []) {
      const hit = (inst.workspaces ?? []).some(
        (w) =>
          w.root_key.toLowerCase() === expectedKey ||
          w.root_path.replace(/\\/g, '/').toLowerCase() === mainRoot.replace(/\\/g, '/').toLowerCase()
      );
      if (hit && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(inst.endpoint)) {
        endpoint = inst.endpoint;
        break;
      }
    }
  } catch {
    return offline;
  }
  if (!endpoint) return offline;

  try {
    const headers = { 'X-Guanlan-Root-Key': expectedKey };
    const [pendingRes, dispatchesRes] = await Promise.all([
      fetch(`${endpoint}/api/v1/workspace/pending-decisions?filter=P0_P1`, {
        method: 'GET',
        headers,
      }),
      fetch(`${endpoint}/api/v1/dispatches?limit=20`, { method: 'GET', headers }),
    ]);
    if (!pendingRes.ok || !dispatchesRes.ok) return offline;
    const pendingJson = (await pendingRes.json()) as { p0_count?: number; p1_count?: number };
    const dispatchesJson = (await dispatchesRes.json()) as {
      items?: Array<{ dispatch_id: string; title: string; status: string; branch?: string | null }>;
    };
    const items = dispatchesJson.items ?? [];
    const activeDispatch =
      items.find(
        (d) =>
          (d.status === 'suspended_hitl' || d.status === 'in_progress') &&
          (!branch || d.branch === branch)
      ) ??
      items.find((d) => d.status === 'suspended_hitl' || d.status === 'in_progress') ??
      null;
    return {
      connected: true,
      rootKey: expectedKey,
      branch: branch ?? null,
      p0Count: pendingJson.p0_count ?? 0,
      p1Count: pendingJson.p1_count ?? 0,
      activeDispatch,
    };
  } catch {
    return offline;
  }
}

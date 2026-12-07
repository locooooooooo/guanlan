export interface GuanlanDeepLink {
  action: 'open';
  root_key?: string | null;
  dispatch?: string | null;
  path?: string | null;
  line?: number | null;
  decision?: string | null;
}

const ALLOWED_PARAMS = new Set(['root_key', 'dispatch', 'path', 'line', 'decision']);
const SENSITIVE_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.git-credentials',
  'id_rsa',
  'id_ed25519',
]);

/** 校验深链中的相对工作区路径：拦截空串、绝对路径、盘符、`..`/`.` 段与常见凭据文件。 */
export function validateDeepLinkRelPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return null;
  if (/^[A-Za-z]:/.test(trimmed)) return null;

  const segments = trimmed.split(/[\\/]/);
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') return null;
  }
  const norm = segments.join('/');
  const lower = norm.toLowerCase();
  const base = segments[segments.length - 1]?.toLowerCase() ?? '';
  if (
    SENSITIVE_BASENAMES.has(base) ||
    base.startsWith('.env.') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.endsWith('.p12')
  ) {
    return null;
  }
  return norm;
}

/** 解析并白名单校验 `guanlan://open?...` 深链；任何越界、写操作或未知参数返回 null。 */
export function parseGuanlanDeepLink(raw: string): GuanlanDeepLink | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x20\x7f#]/.test(trimmed)) return null;
  const schemeIdx = trimmed.indexOf('://');
  if (schemeIdx < 0) return null;
  if (trimmed.slice(0, schemeIdx).toLowerCase() !== 'guanlan') return null;

  const rest = trimmed.slice(schemeIdx + 3);
  const qIdx = rest.indexOf('?');
  const hostPart = (qIdx >= 0 ? rest.slice(0, qIdx) : rest).replace(/\/+$/, '');
  if (hostPart !== 'open') return null;

  const result: GuanlanDeepLink = { action: 'open' };
  const query = qIdx >= 0 ? rest.slice(qIdx + 1) : '';
  if (query) {
    for (const pair of query.split('&')) {
      if (!pair) continue;
      const eqIdx = pair.indexOf('=');
      if (eqIdx <= 0) return null;
      const key = pair.slice(0, eqIdx).trim();
      if (!ALLOWED_PARAMS.has(key)) return null;
      let val = '';
      try {
        val = decodeURIComponent(pair.slice(eqIdx + 1));
      } catch {
        return null;
      }
      if (key === 'root_key') {
        const rk = val.trim().toLowerCase();
        if (!/^[0-9a-f]{16}$/.test(rk)) return null;
        result.root_key = rk;
      } else if (key === 'dispatch' || key === 'decision') {
        const clean = val.trim();
        if (!clean || clean.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(clean)) return null;
        if (clean.includes('..')) return null;
        result[key] = clean;
      } else if (key === 'path') {
        const cleanPath = validateDeepLinkRelPath(val);
        if (!cleanPath) return null;
        result.path = cleanPath;
      } else if (key === 'line') {
        if (!/^\d+$/.test(val.trim())) return null;
        const num = Number(val.trim());
        if (!Number.isInteger(num) || num < 1 || num > 1_000_000) return null;
        result.line = num;
      }
    }
  }

  if (!result.root_key && !result.dispatch && !result.path && !result.decision) {
    return null;
  }
  return result;
}

/** 构造经过白名单转义的只读 `guanlan://open?...` 深链（参数不安全时返回 null）。 */
export function buildGuanlanDeepLinkUrl(link: Partial<GuanlanDeepLink>): string | null {
  const params = new URLSearchParams();
  if (link.root_key) {
    const rk = link.root_key.trim().toLowerCase();
    if (!/^[0-9a-f]{16}$/.test(rk)) return null;
    params.set('root_key', rk);
  }
  if (link.dispatch) {
    const d = link.dispatch.trim();
    if (!/^[A-Za-z0-9._:-]+$/.test(d) || d.includes('..')) return null;
    params.set('dispatch', d);
  }
  if (link.path) {
    const p = validateDeepLinkRelPath(link.path);
    if (!p) return null;
    params.set('path', p);
  }
  if (typeof link.line === 'number') {
    if (!Number.isInteger(link.line) || link.line < 1 || link.line > 1_000_000) return null;
    params.set('line', String(link.line));
  }
  if (link.decision) {
    const dec = link.decision.trim();
    if (!/^[A-Za-z0-9._:-]+$/.test(dec) || dec.includes('..')) return null;
    params.set('decision', dec);
  }
  const qs = params.toString();
  return qs ? `guanlan://open?${qs}` : null;
}

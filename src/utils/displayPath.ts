/**
 * 把本机用户主目录折叠成 `~`，只用于界面展示。
 * 复制、导出与写盘一律继续使用完整路径；空串与非用户目录原样返回。
 */
export function compactHomePath(path: string): string {
  const value = path.trim();
  if (!value) return value;
  const win = /^[A-Za-z]:[\\/]Users[\\/][^\\/]+/i.exec(value);
  if (win) return `~${value.slice(win[0].length)}`;
  const posix = /^\/(?:home|Users)\/[^/]+/i.exec(value);
  if (posix) return `~${value.slice(posix[0].length)}`;
  return value;
}

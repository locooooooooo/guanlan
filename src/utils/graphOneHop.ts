import type { RelationEdge } from '../types/guanlan';

/**
 * 悬停 1-Hop 聚焦的直连集合：焦点文件自身 + 与它有直接关系边（含推断）
 * 的文件 id。集合为空只说明该文件没有边，仍含焦点自身；调用方以
 * `has(...)` 判定是否压暗。返回 null 表示当前没有焦点，画布不压暗。
 */
export function oneHopConnectedFileIds(
  relations: readonly RelationEdge[],
  focusFileId: string
): Set<string> | null {
  if (!focusFileId) return null;
  const connected = new Set<string>([focusFileId]);
  for (const edge of relations) {
    if (edge.source_id === focusFileId) connected.add(edge.target_id);
    else if (edge.target_id === focusFileId) connected.add(edge.source_id);
  }
  return connected;
}

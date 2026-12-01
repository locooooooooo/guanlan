import type { DecisionAssertion, FileRecord } from '../types/guanlan';

/** 交棒时刻的目标文件版本快照（回棒核对条的事实源）。 */
export interface HandbackRecord {
  handedAtMs: number;
  targetFileRevisions: Record<string, string>;
  blockerIds: string[];
}

/**
 * 交棒目标文件集合：已拍板决定与阻塞卡点的全部证据文件，加上带纠偏
 * 批注的文件。与 buildHandoffMarkdown 的取数同一批来源，确保「交给
 * 智能体的东西」和「等它回棒的文件」是同一份清单。
 */
export function collectHandbackTargetIds(
  confirmed: readonly DecisionAssertion[],
  blockerDecisions: readonly DecisionAssertion[],
  correctionFileIds: readonly string[]
): string[] {
  const ids = new Set<string>();
  for (const d of confirmed) {
    for (const e of d.evidences) ids.add(e.file_id);
  }
  for (const d of blockerDecisions) {
    for (const e of d.evidences) ids.add(e.file_id);
  }
  for (const id of correctionFileIds) {
    if (id) ids.add(id);
  }
  return [...ids];
}

/** 交棒时刻各目标文件的当前版本快照；无版本的文件不进快照。 */
export function handbackTargetRevisions(
  files: readonly FileRecord[],
  targetIds: readonly string[]
): Record<string, string> {
  const byId = new Map(files.map((f) => [f.file_id, f]));
  const revisions: Record<string, string> = {};
  for (const id of targetIds) {
    const rev = byId.get(id)?.current_revision_id;
    if (rev) revisions[id] = rev;
  }
  return revisions;
}

/**
 * 回棒核对：交棒后被改动的目标文件（当前版本 ≠ 交棒时快照），
 * 按文件名稳定排序。版本没动的目标文件不算回棒。
 */
export function handbackChangedFiles(
  record: HandbackRecord | null | undefined,
  files: readonly FileRecord[]
): FileRecord[] {
  if (!record) return [];
  const changed: FileRecord[] = [];
  for (const file of files) {
    const handed = record.targetFileRevisions[file.file_id];
    if (!handed) continue;
    if (file.current_revision_id && file.current_revision_id !== handed) changed.push(file);
  }
  return changed.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
}

import type { FileRecord, TimelineEvent } from '../types/guanlan';
import { isNoiseFilePath } from './assetRoles';
import { localDay } from './timeFormat';

export type ColdStartKind = 'baseline' | 'recent' | 'silent';

export interface ColdStartPulse {
  kind: ColdStartKind;
  line: string;
  ingestedCount: number | null;
  latestDay: string | null;
  latestDayCount: number | null;
}

export interface ColdStartInput {
  files: readonly FileRecord[];
  events: readonly TimelineEvent[];
  anchorIso?: string | null;
  burstCount?: number;
}

function coreFiles(files: readonly FileRecord[]): FileRecord[] {
  return files.filter((f) => !isNoiseFilePath(f.relative_path));
}

/**
 * Day-0 冷启动脉搏（纯确定性，零解析新格式）：按「首次纳入基线」→
 * 「最近活跃日」→「静默」三级回退，让陌生仓库导入后第一屏也有可读的事实。
 * 从不编造活动：没有事件就如实说「尚未捕获到变更」。
 * 输入口径：anchorIso 是上次批阅锚点（无锚点按全量）；burstCount > 0 表示
 * 窗口内已有工作回合，此时不给回退句（首屏不冷场）。
 */
export function buildColdStartPulse(input: ColdStartInput): ColdStartPulse {
  const files = coreFiles(input.files);
  const anchorMs = input.anchorIso ? Date.parse(input.anchorIso) : Number.NaN;

  const baselineEvent = input.events.find((ev) => ev.kind === 'workspace_baseline');
  const dayCounts = new Map<string, number>();
  for (const ev of input.events) {
    if (ev.kind === 'workspace_baseline') continue;
    const ms = Date.parse(ev.observed_at);
    if (Number.isFinite(anchorMs) && Number.isFinite(ms) && ms < anchorMs) continue;
    const day = localDay(ev.observed_at);
    dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1);
  }
  const days = [...dayCounts.keys()].sort();
  const latestDay = days.length > 0 ? days[days.length - 1] : null;
  const latestDayCount = latestDay ? dayCounts.get(latestDay) ?? 0 : null;

  if ((input.burstCount ?? 0) > 0) {
    return {
      kind: 'recent',
      line: '',
      ingestedCount: null,
      latestDay,
      latestDayCount,
    };
  }

  if (baselineEvent) {
    const md = files.filter((f) => f.format === 'md').length;
    const code = files.length - md;
    return {
      kind: 'baseline',
      line: `首次纳入 ${files.length} 份资料（文档 ${md} 份 · 代码与其它 ${code} 份）— 从这里开始，之后的每次改动都会出现在每日脉络里`,
      ingestedCount: files.length,
      latestDay,
      latestDayCount,
    };
  }

  if (latestDay) {
    return {
      kind: 'recent',
      line: `最近活跃日 ${latestDay.slice(5).replace('-', '/')} · ${latestDayCount} 条变更`,
      ingestedCount: null,
      latestDay,
      latestDayCount,
    };
  }

  return {
    kind: 'silent',
    line:
      files.length > 0
        ? `已纳入 ${files.length} 份资料，尚未捕获到变更 —— 编辑任意文件后这里会出现今天的脉搏`
        : '工作区还是空的：导入或新建资料后，这里会显示第一屏脉搏',
    ingestedCount: files.length > 0 ? files.length : null,
    latestDay: null,
    latestDayCount: null,
  };
}

/**
 * 记忆卡空态引导（只在真的没有任何载体时给出，且只提示怎么产生记忆，
 * 不假装已有规则）：返回 null 表示不需要引导。
 */
export function memoryEmptyHint(input: {
  carrierCount: number;
  activeRuleCount: number;
}): string | null {
  if (input.carrierCount > 0 || input.activeRuleCount > 0) return null;
  return '未识别到记忆载体（AGENTS.md / CLAUDE.md）。拍板时勾选「同步写入项目长期记忆」即会自动创建并沉淀铁律。';
}

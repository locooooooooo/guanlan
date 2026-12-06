import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  FileText,
  GitCommitHorizontal,
  History,
  X,
} from 'lucide-react';
import {
  fetchFileHistory,
  fetchRevisionContent,
  revisionRawUrl,
  type FileHistory,
} from '../services/workspaceClient';
import { eventKindDisplayMeta } from '../utils/contributionGraph';
import { formatLocalDateTime, localDay, timeBasisLabel, type EventTimeOrder } from '../utils/timeFormat';
import { buildFileTimelineNodes, fileEventRevisionId, fileTimelineTimestamp } from '../utils/fileTimeline';
import { formatByteSize, isPreviewableHtmlFormat } from '../utils/formatMeta';
import { buildHtmlSandboxDocument } from '../utils/htmlPreview';
import { Button } from './ui/primitives';
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  ScrollArea,
} from './ui';
import { GlassSkeleton } from './ui/GlassSkeleton';

interface FileTimelineDrawerProps {
  isOpen: boolean;
  fileId: string;
  onClose: () => void;
  onOpenRevision: (fileId: string, revisionId: string) => void;
}

function kindLabel(kind: string): string {
  switch (kind) {
    case 'discovered':
      return '首次基线';
    case 'appeared':
      return '新出现';
    case 'modified':
      return '内容修改';
    case 'missing':
      return '路径不可访问';
    case 'moved_or_copied':
      return '同哈希副本候选';
    case 'file_renamed':
      return '重命名';
    case 'file_moved':
      return '移动路径';
    case 'file_trashed':
      return '移入回收站';
    case 'decision_raised':
      return '提出决策';
    case 'decision_changed':
      return '决策更新';
    case 'workspace_baseline':
      return '首次纳入';
    case 'read_error':
      return '读取问题';
    case 'read_recovered':
      return '读取恢复';
    default:
      return kind;
  }
}

export const FileTimelineDrawer: React.FC<FileTimelineDrawerProps> = ({
  isOpen,
  fileId,
  onClose,
  onOpenRevision,
}) => {
  const [history, setHistory] = useState<FileHistory | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>('');
  const [previewRevisionId, setPreviewRevisionId] = useState<string>('');
  const [preview, setPreview] = useState<{ revisionId: string; text?: string; error?: string } | null>(null);
  const [entered, setEntered] = useState(false);
  const [timeOrder, setTimeOrder] = useState<EventTimeOrder>('occurred');

  useEffect(() => {
    if (!isOpen) {
      setEntered(false);
      return;
    }
    const raf = window.requestAnimationFrame(() => setEntered(true));
    return () => window.cancelAnimationFrame(raf);
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !fileId) return;
    let cancelled = false;
    setLoading(true);
    setError('');
    setHistory(null);
    setPreviewRevisionId('');
    setPreview(null);
    void fetchFileHistory(fileId).then((result) => {
      if (cancelled) return;
      setLoading(false);
      if (!result) {
        setError('暂时无法读取这份文件的版本记录。');
        return;
      }
      setHistory(result);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, fileId]);

  const nodes = useMemo(
    () => history ? buildFileTimelineNodes(history, timeOrder) : [],
    [history, timeOrder]
  );

  useEffect(() => {
    if (!isOpen || !previewRevisionId || !history) return;
    const rev = history.revisions.find((r) => r.revision_id === previewRevisionId);
    if (!rev || !rev.snapshot_available) return;
    if (history.file.format === 'pdf') return;
    let cancelled = false;
    setPreview(null);
    void fetchRevisionContent(previewRevisionId).then((result) => {
      if (cancelled) return;
      if (!result.ok) {
        setPreview({
          revisionId: previewRevisionId,
          error: result.code === 'SNAPSHOT_UNAVAILABLE'
            ? '这个版本的快照不可用，仍可核对版本记录。'
            : result.error || '按版本读取正文失败',
        });
        return;
      }
      setPreview({ revisionId: previewRevisionId, text: result.text });
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, previewRevisionId, history]);

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const isPdf = history?.file.format === 'pdf';
  const isHtml = isPreviewableHtmlFormat(history?.file.format);
  const selectedPreview = preview?.revisionId === previewRevisionId ? preview : null;
  const previewText = selectedPreview?.text;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="文件时间线"
      data-esc-layer="open"
      className="glx-backdrop-in fixed inset-0 z-50 bg-[color:var(--ink-anchor)]/38 dark:bg-black/62 backdrop-blur-sm flex justify-end p-2 sm:p-3"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-timeline-panel=""
        data-sheet-variant="inset"
        className="glx-t-panel bg-popover/95 dark:bg-popover/95 backdrop-blur-2xl w-full max-w-2xl h-full flex flex-col overflow-hidden rounded-2xl border border-border/85 text-foreground"
        style={{
          transform: entered ? 'none' : 'translateX(32px)',
          opacity: entered ? 1 : 0,
          boxShadow: 'var(--glass-shadow-pop)',
        }}
      >
        <div className="px-6 py-4 bg-card/85 backdrop-blur-md border-b border-border/80 flex items-center justify-between gap-3 shrink-0">
          <div className="min-w-0">
            <h2 className="font-serif-claude text-[17px] leading-[1.35] font-semibold tracking-[-0.01em] text-foreground flex items-center gap-2">
              <History className="w-4 h-4 text-[color:var(--accent-iris)] shrink-0" />
              <span className="truncate">文件时间线 · {history?.file.title || '读取中…'}</span>
            </h2>
            <p className="text-xs text-muted-foreground font-mono truncate mt-0.5">
              {history?.file.current_path || fileId}
            </p>
            {history?.aliases && history.aliases.length > 1 && (
              <p
                className="text-[length:var(--text-micro)] text-muted-foreground font-mono truncate mt-0.5"
                title={history.aliases.join(' → ')}
              >
                曾用路径：{history.aliases.filter((a) => a !== history.file.current_path).join(' · ')}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭文件时间线"
            className="inline-flex size-8 items-center justify-center rounded-lg border border-border/75 bg-card/75 text-muted-foreground hover:bg-accent hover:text-foreground transition-colors cursor-pointer shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <ScrollArea scrollFade className="flex-1 min-h-0">
        <div className="p-6 space-y-4">
          {loading && (
            <div
              role="status"
              className="flex flex-col items-center gap-3 py-8 w-full"
            >
              <GlassSkeleton lines={2} className="w-64" />
              <span className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
                正在读取版本链与相关事件…
              </span>
            </div>
          )}

          {!loading && error && (
            <div className="p-3.5 rounded-md border-[color:var(--btn-danger-border)] bg-[color:color-mix(in_srgb,var(--stage-ink-exec)_8%,transparent)] text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--btn-danger-ink)] flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {!loading && history && (
            <>
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-sm font-medium tabular-nums">{history.revisions.length} 个版本 · {history.events.length} 条事件</span>
                  <div role="group" aria-label="文件时间线排序依据" className="inline-flex rounded-lg border border-border bg-muted/70 p-0.5">
                    {(['occurred', 'observed'] as const).map((basis) => (
                      <button key={basis} type="button" aria-pressed={timeOrder === basis}
                        onClick={() => setTimeOrder(basis)}
                        className="rounded-md px-2.5 py-1 text-xs text-muted-foreground aria-pressed:bg-card aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-xs">
                        {basis === 'occurred' ? '发生时间' : '采集时间'}
                      </button>
                    ))}
                  </div>
                </div>
                <div data-timeline-order-note="" className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground" title="内容演进请看版本时光机（按修订链）">
                  <span>{timeOrder === 'occurred' ? '按发生时间从新到旧，缺少日期时用采集时间。' : '按观澜取得证据的时间从新到旧。'}</span>
                  {history.statements.length > 0 && <span>{history.statements.length} 条决策陈述</span>}
                  {history.edges.length > 0 && <span>{history.edges.length} 条引用</span>}
                </div>
              </div>

              {nodes.length === 0 && (
                <Empty className="rounded-2xl border border-dashed border-border/80 bg-card/65 py-8">
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <History className="size-4" />
                    </EmptyMedia>
                    <EmptyTitle>该文件没有版本与相关事件记录</EmptyTitle>
                    <EmptyDescription>
                      当文档发生首次入库、内容修订或决策引用时，时间脊柱会自动记录每个可追溯节点
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              )}

              <div className="relative pl-6 space-y-3" data-timeline-nodes="">
                <span
                  aria-hidden="true"
                  data-timeline-spine=""
                  className="pointer-events-none absolute left-[7px] top-3 bottom-3 w-[1.5px] rounded-full"
                  style={{
                    background:
                      'linear-gradient(180deg, color-mix(in srgb, var(--accent-iris) 55%, transparent) 0%, rgba(38,36,61,0.12) 85%, transparent 100%)',
                  }}
                />
                {nodes.map((node, nodeIdx) => {
                  const rev = node.revision;
                  const record = rev ?? node.events[0];
                  const shownAt = fileTimelineTimestamp(record, timeOrder);
                  const nodeDay = localDay(shownAt);
                  const prevNode = nodeIdx > 0 ? nodes[nodeIdx - 1] : null;
                  const prevDay = prevNode
                    ? localDay(fileTimelineTimestamp(prevNode.revision ?? prevNode.events[0], timeOrder))
                    : '';
                  const showDayHeader = Boolean(nodeDay) && nodeDay !== prevDay;
                  const kindBadges = rev
                    ? Array.from(
                        new Map(
                          node.events.map((ev) => {
                            const meta = eventKindDisplayMeta(ev.kind);
                            return [meta.shortTag, meta];
                          })
                        ).values()
                      ).slice(0, 2)
                    : [];
                  const showingOccurrence = timeOrder === 'occurred' && Boolean(record.occurred_at);
                  const available = rev ? rev.snapshot_available : false;
                  const isActivePreview = rev && rev.revision_id === previewRevisionId;
                  return (
                    <React.Fragment key={node.key}>
                      {showDayHeader && (
                        <div
                          data-timeline-day-group={nodeDay}
                          className="relative flex items-center gap-1.5 pt-1 font-mono text-[11px] font-medium text-[color:var(--ink-soft)] tabular-nums"
                        >
                          <GitCommitHorizontal
                            className="size-3.5 text-[color:var(--contrib-l3)] shrink-0"
                            aria-hidden="true"
                          />
                          <span>{nodeDay}</span>
                        </div>
                      )}
                    <div
                      data-timeline-node={node.key}
                      data-timeline-node-kind={rev ? 'revision' : 'events'}
                      className="relative"
                    >
                      <span
                        aria-hidden="true"
                        className={`absolute -left-[22px] top-4 size-2.5 rounded-full ring-4 ring-white/90 ${
                          nodeIdx === 0
                            ? 'bg-[color:var(--accent-iris)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent-iris)_22%,transparent)]'
                            : rev
                              ? 'bg-[color:var(--ink-soft)]'
                              : 'bg-[color:var(--stage-ink-decision)]'
                        }`}
                      />
                      <div
                        className={`depth-2-card p-3.5 transition-shadow ${
                          isActivePreview
                            ? 'ring-2 ring-[color:color-mix(in_srgb,var(--accent-iris)_55%,transparent)]'
                            : ''
                        }`}
                      >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                          {rev ? (
                            <span
                              className="px-1.5 py-0.5 rounded bg-muted/80 border border-border font-mono text-[length:var(--text-micro)] text-[color:var(--accent-iris-deep)] shrink-0"
                              title={`版本 v${rev.seq} · ${formatByteSize(rev.size_bytes)}${rev.snapshot_available ? '' : ' · 快照不可用'}`}
                            >
                              v{rev.seq}
                            </span>
                          ) : (
                            <span className="px-1.5 py-0.5 rounded bg-muted/80 border border-border font-mono text-[length:var(--text-micro)] text-[color:var(--ink-soft)] shrink-0">
                              {fileEventRevisionId(node.events[0]) ? '所指版本未载入' : '未记录版本'}
                            </span>
                          )}
                          {kindBadges.map((meta) => (
                            <span
                              key={meta.shortTag}
                              className="rounded px-1.5 py-0.5 font-mono text-[10px] leading-none bg-[color:color-mix(in_srgb,var(--contrib-l3)_14%,transparent)] text-[color:var(--ink-strong)] shrink-0"
                            >
                              {meta.shortTag}
                            </span>
                          ))}
                          <span className="font-mono text-[length:var(--text-micro)] text-[color:var(--ink-soft)] tabular-nums flex items-center gap-1">
                            <CalendarClock className="w-3.5 h-3.5 text-[color:var(--ink-soft)] shrink-0" />
                            {formatLocalDateTime(shownAt)}
                          </span>
                          <span className="text-xs text-muted-foreground">
                            {showingOccurrence ? timeBasisLabel(record.occurred_source) : '采集时间'}
                            {!record.occurred_at && ' · 发生日期待考'}
                          </span>
                        </div>

                        {rev && (
                          <div className="flex items-center gap-2 shrink-0">
                            {available ? (
                              <>
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() =>
                                    setPreviewRevisionId((prev) =>
                                      prev === rev.revision_id ? '' : rev.revision_id
                                    )
                                  }
                                >
                                  <FileText className="w-3 h-3 shrink-0" />
                                  <span>{isActivePreview ? '收起正文' : '看该时点内容'}</span>
                                </Button>
                                <Button
                                  size="sm"
                                  onClick={() => onOpenRevision(fileId, rev.revision_id)}
                                >
                                  <BookOpen className="w-3 h-3 shrink-0" />
                                  <span>阅读器打开</span>
                                </Button>
                              </>
                            ) : (
                              <span
                                className="px-2 py-1 rounded-[var(--r-ctl)] font-medium text-[length:var(--text-micro)] border-[color:color-mix(in_srgb,var(--stage-ink-decision)_45%,transparent)] bg-[color:color-mix(in_srgb,var(--stage-ink-decision)_10%,transparent)] text-[color:var(--stage-ink-decision-text)] flex items-center gap-1"
                                title="已保留版本记录，当前无法读取快照正文"
                              >
                                <AlertTriangle className="w-3 h-3 shrink-0" />
                                <span>快照不可用</span>
                              </span>
                            )}
                          </div>
                        )}
                      </div>

                      {record.occurred_at && record.observed_at !== record.occurred_at && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {showingOccurrence ? `采集于 ${formatLocalDateTime(record.observed_at)}` : `${timeBasisLabel(record.occurred_source)} · ${formatLocalDateTime(fileTimelineTimestamp(record, 'occurred'))}`}
                        </p>
                      )}
                      {rev && node.events.length > 0 && (
                        <details className="mt-2 border-t border-border/70 pt-2">
                          <summary className="cursor-pointer text-xs font-medium text-muted-foreground">
                            相关事件（{node.events.length}）
                          </summary>
                          <ul className="mt-2 space-y-2 text-xs">
                            {node.events.map((ev) => (
                              <li key={ev.event_id}>
                                <span className="text-muted-foreground">
                                  {kindLabel(ev.kind)} · {timeOrder === 'observed' || !ev.occurred_at ? '采集时间' : timeBasisLabel(ev.occurred_source)} {formatLocalDateTime(fileTimelineTimestamp(ev, timeOrder))}
                                </span>
                                <p className="text-foreground">{ev.headline}</p>
                                {ev.detail && <p className="text-muted-foreground">{ev.detail}</p>}
                              </li>
                            ))}
                          </ul>
                        </details>
                      )}
                      {!rev && (
                        <div className="mt-2 text-sm">
                          <span className="text-xs text-muted-foreground">{kindLabel(node.events[0].kind)}</span>
                          <p>{node.events[0].headline}</p>
                          {node.events[0].detail && <p className="text-xs text-muted-foreground">{node.events[0].detail}</p>}
                        </div>
                      )}

                      {rev && available && isActivePreview && (
                        <div className="mt-2.5 pt-2.5 border-t border-[#26243D]/10">
                          <div
                            className="mb-2 flex items-center justify-between font-mono text-[length:var(--text-micro)] text-[color:var(--ink-soft)] tabular-nums"
                            data-timeline-preview-meta=""
                          >
                            <span>该时点正文 · v{rev.seq}</span>
                            <span>{formatByteSize(rev.size_bytes)}</span>
                          </div>
                          {isPdf ? (
                            <iframe
                              title={`版本 v${rev.seq} 原文（PDF）`}
                              src={`${revisionRawUrl(rev.revision_id)}#toolbar=0&navpanes=0&view=FitH`}
                              className="w-full h-72 rounded border border-[#26243D]/10 bg-white"
                            />
                          ) : !selectedPreview ? (
                            <div role="status" className="flex flex-col items-center gap-2.5 py-4 w-full">
                              <GlassSkeleton lines={2} className="w-full max-w-md" />
                              <span className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--ink-soft)]">
                                正在按版本读取正文…
                              </span>
                            </div>
                          ) : selectedPreview.error ? (
                            <div className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] text-[color:var(--stage-ink-decision-text)] flex items-start gap-1.5">
                              <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                              <span>{selectedPreview.error}</span>
                            </div>
                          ) : isHtml && previewText ? (
                            (() => {
                              const prepared = buildHtmlSandboxDocument(previewText, {
                                allowScripts: true,
                                allowExternalHttps: false,
                              });
                              return (
                                <iframe
                                  title={`版本 v${rev.seq} 原文（HTML 沙盒渲染）`}
                                  sandbox={prepared.sandboxAttr}
                                  srcDoc={prepared.srcDoc}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-72 rounded border border-[#26243D]/10 bg-white"
                                />
                              );
                            })()
                          ) : (
                            <pre className="p-3 rounded border border-border bg-muted/70 font-mono text-[length:var(--text-micro)] text-[color:var(--ink-soft)] whitespace-pre-wrap break-all max-h-72 overflow-y-auto">
                              {selectedPreview.text === undefined ? '此格式可在阅读器中查看。' : selectedPreview.text || '（该版本正文为空）'}
                            </pre>
                          )}
                        </div>
                      )}
                      </div>
                    </div>
                    </React.Fragment>
                  );
                })}
              </div>
            </>
          )}
        </div>
        </ScrollArea>

      </div>
    </div>
  );
};

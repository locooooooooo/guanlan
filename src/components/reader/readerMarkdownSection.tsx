
import React from 'react';
import {
  AlertTriangle,
  Check,
  ClipboardCopy,
  ChevronDown,
  ChevronRight,
  Loader2,
  Lock,
  PlusCircle,
  RotateCcw,
  Save,
  Scale,
} from 'lucide-react';
import { Button } from '../ui/primitives';
import { GlassSkeleton } from '../ui/GlassSkeleton';
import { formatSourceLineFallbackNotice, scrollToSourceLine } from './readerMarkdownModel';
import type { ReaderCtx } from './useReaderController';
import ReaderSelectionBar from './readerSelectionBar';
import { changedBlockLines } from '../../utils/selectionActions';
import type { SelectionIntent } from '../../utils/selectionActions';

function ReaderEdgeToc({
  sections,
  activeSectionId,
  pendingLines,
  changedLines,
  onJump,
}: {
  sections: ReadonlyArray<{ title: string; level: number; startLine: number }>;
  activeSectionId: string;
  pendingLines: ReadonlyArray<number>;
  changedLines: ReadonlySet<number>;
  onJump: (section: { title: string; startLine: number }) => void;
}) {
  if (sections.length < 2) return null;
  const visible = sections.slice(0, 48);
  const changed = Array.from(changedLines);
  const endOf = (index: number) => visible[index + 1]?.startLine ?? Number.POSITIVE_INFINITY;
  return (
    <div
      data-reader-edge-toc=""
      className="pointer-events-none absolute top-1/2 z-20 hidden -translate-y-1/2 min-[1280px]:block"
      style={{ right: 'max(0.5rem, calc((100% - 828px) / 2 - 1.5rem))' }}
    >
      <div className="group pointer-events-auto relative flex flex-col items-end gap-1 rounded-full bg-[color:var(--depth-1-bg)]/78 px-1.5 py-2 shadow-sm backdrop-blur">
        {visible.map((sec, index) => {
          const start = sec.startLine;
          const end = endOf(index);
          const active = activeSectionId === sec.title;
          const hasPending = pendingLines.some((line) => line >= start && line < end);
          const hasChanged = changed.some((line) => line >= start && line < end);
          const width = sec.level <= 1 ? 16 : sec.level === 2 ? 12 : 8;
          return (
            <button
              key={`${sec.title}-${sec.startLine}`}
              type="button"
              onClick={() => onJump(sec)}
              title={`${sec.title}${hasPending ? ' · 含待拍板' : ''}${hasChanged ? ' · 有未读增量' : ''}`}
              className="flex h-2 cursor-pointer items-center gap-1"
            >
              {hasPending && (
                <span className="size-1 shrink-0 rounded-full bg-[color:var(--stage-ink-decision)]" />
              )}
              {hasChanged && (
                <span className="size-1 shrink-0 rounded-full bg-[color:var(--accent-wave)]" />
              )}
              <span
                className={`h-px rounded-full transition-all ${
                  active
                    ? 'bg-[color:var(--ink-strong)]'
                    : 'bg-[color:var(--ink-faint)]/55 group-hover:bg-[color:var(--ink-soft)]'
                }`}
                style={{ width }}
              />
            </button>
          );
        })}
        <div className="pointer-events-none absolute right-full top-1/2 mr-2 w-60 -translate-y-1/2 rounded-xl border border-[color:var(--glass-hairline)] bg-[color:var(--depth-2-bg)] p-2 opacity-0 shadow-lg transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100">
          <div className="mb-1 px-1 text-[10.5px] text-[color:var(--ink-faint)]">章节</div>
          <div className="max-h-[60vh] space-y-0.5 overflow-y-auto">
            {visible.map((sec) => (
              <button
                key={`toc-${sec.title}-${sec.startLine}`}
                type="button"
                onClick={() => onJump(sec)}
                className={`block w-full truncate rounded px-1.5 py-0.5 text-left text-[11.5px] ${
                  activeSectionId === sec.title
                    ? 'bg-accent text-[color:var(--ink-strong)]'
                    : 'text-[color:var(--ink-soft)] hover:bg-accent/70 hover:text-[color:var(--ink-strong)]'
                }`}
                style={{ paddingLeft: 6 + Math.max(0, sec.level - 1) * 8 }}
              >
                {sec.title}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ReaderMarkdownSection({ ctx }: { ctx: ReaderCtx }) {
  const {
    paperLightMode,
    outlineOpen,
    inspectorOpen,
    setOutlineOpen,
    showLineNumbers,
    setShowLineNumbers,
    outline,
    changedSectionsOutline,
    activeSectionId,
    setActiveSectionId,
    onMarkReadHere,
    activeFile,
    currentRev,
    markdownScrollRef,
    handleMarkdownScroll,
    sourceLineFallback,
    setSourceLineFallback,
    calloutsCollapsed,
    setCalloutsCollapsed,
    handleAddSectionToContext,
    bodyPhase,
    fetchError,
    setFetchError,
    contentKey,
    markdownBlocks,
    renderMarkdownBlock,
    resolveCardByAnchor,
    renderDecisionResolveCard,
    decisionFormItems,
    pendingDecisionBlocks,
    decisionSelectedCount,
    decisionCopied,
    handleCopyDecisionInstruction,
    onAddDecisionToBasket,
    handleAddDecisionToBasket,
    decisionSaveBridge,
    decisionSave,
    handleSaveDecisionReceipt,
    decisionSaveError,
    annotateFromBlock,
  } = ctx;
  const changedLines =
    activeFile.format === 'md'
      ? changedBlockLines(markdownBlocks as never, changedSectionsOutline)
      : new Set<number>();

  const jumpToNextDecision = () => {
    const root = markdownScrollRef.current;
    if (!root) return;
    const cards = Array.from(root.querySelectorAll<HTMLElement>('[data-decision-card]'));
    if (cards.length === 0) return;
    const anchorTop = root.getBoundingClientRect().top + 120;
    const next = cards.find((card) => card.getBoundingClientRect().top > anchorTop) ?? cards[0];
    next.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const jumpToNextChangedBlock = () => {
    const root = markdownScrollRef.current;
    if (!root) return;
    const blocks = Array.from(root.querySelectorAll<HTMLElement>('[data-changed-block]'));
    if (blocks.length === 0) return;
    const anchorTop = root.getBoundingClientRect().top + 120;
    const next = blocks.find((block) => block.getBoundingClientRect().top > anchorTop) ?? blocks[0];
    next.scrollIntoView({ behavior: 'smooth', block: 'center' });
  };

  const jumpToSection = (section: { title: string; startLine: number }) => {
    setActiveSectionId(section.title);
    onMarkReadHere(activeFile.file_id, currentRev.revision_id, section.title);
    scrollToSourceLine(section.startLine);
  };

  const handleSelectionIntent = (intent: SelectionIntent) => {    if (intent.action === 'decision') {
      annotateFromBlock(intent.line ?? 0, intent.decisionText ?? intent.excerpt);
      return;
    }
    if (intent.action === 'correction') {
      handleAddSectionToContext(
        intent.line ?? 1,
        (intent.line ?? 1) + 2,
        intent.excerpt,
        intent.correctionText ?? '纠偏'
      );
      return;
    }
    if (intent.action === 'read_here' && intent.sectionTitle) {
      onMarkReadHere(activeFile.file_id, currentRev.revision_id, intent.sectionTitle);
    }
  };

  return (
    <div className="relative flex-1 flex overflow-hidden">
      {outlineOpen && (
        <aside
          aria-label="章节大纲与提要"
          className={`glx-fade-in absolute inset-y-0 left-0 z-20 w-[248px] max-w-[75%] border-r p-3.5 overflow-y-auto shadow-xl hidden md:block lg:static lg:shrink-0 lg:shadow-none transition-colors ${
            paperLightMode
              ? 'bg-[#FAF9FD]/95 border-[color:var(--glass-hairline)]'
              : 'bg-[#14161F] border-white/[0.08]'
          }`}
        >
          <div className="flex items-center justify-between gap-2 pb-2.5 mb-2.5 border-b border-[color:var(--glass-hairline)]">
            <span className="text-[11.5px] font-semibold tracking-wide text-[color:var(--ink-strong)]">
              章节大纲与提要
            </span>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => setShowLineNumbers((v) => !v)}
                className={`text-[11px] leading-none cursor-pointer transition-colors ${
                  paperLightMode
                    ? 'text-[#9A6A45] hover:text-[#7C5436]'
                    : 'text-[#E5A96A] hover:text-[#F3C186]'
                }`}
              >
                {showLineNumbers ? '隐藏行号' : '显示来源行'}
              </button>
              <button
                type="button"
                onClick={() => setOutlineOpen(false)}
                aria-label="收起章节大纲"
                title="收起章节大纲（纸面回到全宽）"
                className={`shrink-0 rounded px-1.5 py-0.5 text-[13px] leading-none cursor-pointer transition-colors ${
                  paperLightMode
                    ? 'text-[color:var(--ink-soft)] hover:bg-[#EAE7DE] hover:text-[color:var(--ink-strong)]'
                    : 'text-[color:var(--ink-soft)] hover:bg-white/10 hover:text-[color:var(--ink-strong)]'
                }`}
              >
                ×
              </button>
            </div>
          </div>

          {outline.length === 0 ? (
            <div className="rounded-[10px] border border-dashed border-[color:var(--glass-hairline)] px-3 py-5 text-center space-y-1">
              <p className="text-[12px] font-medium text-[color:var(--ink-soft)]">
                本文档暂无层级标题
              </p>
              <p className="text-[11px] leading-relaxed text-[color:var(--ink-faint)]">
                使用 Markdown 标题（# / ##）后将自动生成可跳转目录
              </p>
            </div>
          ) : (
          <div className="space-y-0.5">
            {outline.map((sec) => {
              const isChangedSinceRead =
                changedSectionsOutline.includes(sec.title);
              return (
                <button
                  key={`${sec.title}-${sec.startLine}`}
                  type="button"
                  onClick={() => {
                    setActiveSectionId(sec.title);
                    onMarkReadHere(
                      activeFile.file_id,
                      currentRev.revision_id,
                      sec.title
                    );
                    scrollToSourceLine(sec.startLine);
                  }}
                  className={`w-full text-left px-2.5 py-1.5 rounded-[8px] text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)] cursor-pointer transition-colors ${
                    sec.level === 3 ? 'pl-5 text-[12px]' : sec.level === 2 ? 'pl-3.5 text-[12.5px]' : 'font-semibold'
                  } ${
                    activeSectionId === sec.title
                      ? paperLightMode
                        ? 'bg-[#EFE7DC] text-[#9A5B33] font-medium'
                        : 'bg-white/10 text-[#F0BA7B] font-medium'
                      : paperLightMode
                        ? 'text-[color:var(--ink-soft)] hover:bg-[#EFECE5] hover:text-[color:var(--ink-strong)]'
                        : 'text-[color:var(--ink-soft)] hover:bg-white/[0.06] hover:text-[color:var(--ink-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-1.5">
                    <span className="truncate">{sec.title}</span>
                    <span
                      className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-mono shrink-0 tabular-nums opacity-70"
                    >
                      L{sec.startLine}
                    </span>
                  </div>
                  {isChangedSinceRead && (
                    <div className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] text-[color:var(--accent-wave)] mt-0.5">
                      上次读后有改动
                    </div>
                  )}
                </button>
              );
            })}
          </div>
          )}
        </aside>
      )}

      <div className="relative flex min-h-0 flex-1">
      <div
        ref={markdownScrollRef}
        onScroll={handleMarkdownScroll}
        data-changed-lines={changedLines.size > 0 ? changedLines.size : undefined}
        className={`h-full min-w-0 flex-1 overflow-y-auto px-4 py-4 md:px-6 md:py-5 xl:px-8 transition-colors ${
          paperLightMode
            ? 'depth-0-surface text-[#1F1E1D]'
            : 'bg-[#0F1117] text-[#F4F3EE]'
        }`}
      >
        {pendingDecisionBlocks.length > 0 && (
          <div className="sticky top-0 z-10 mx-auto mb-2 flex max-w-[820px] justify-end">
            <button
              type="button"
              data-reader-decision-jump=""
              onClick={jumpToNextDecision}
              title="滚到下一处未决拍板卡（到末尾回到第一处）"
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium shadow-sm backdrop-blur transition-colors ${
                paperLightMode
                  ? 'border-[#E3DCC9] bg-[#FBF6EE]/95 text-[#9A6A45] hover:bg-[#F5EBD9]'
                  : 'border-[#383633] bg-[#262320]/95 text-[#D99B52] hover:bg-[#2E2821]'
              }`}
            >
              <Scale className="size-3.5 shrink-0" aria-hidden="true" />
              <span>⚖ {pendingDecisionBlocks.length} 处待拍板 · 下一处 ↓</span>
            </button>
          </div>
        )}
        {changedLines.size > 0 && (
          <div className="sticky top-0 z-10 mx-auto mb-2 flex max-w-[820px] justify-end" style={{ top: pendingDecisionBlocks.length > 0 ? '2.5rem' : '0' }}>
            <button
              type="button"
              data-reader-changed-jump=""
              onClick={jumpToNextChangedBlock}
              title="滚到下一处青蓝增量段落（到末尾回到第一处）"
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11.5px] font-medium shadow-sm backdrop-blur transition-colors ${
                paperLightMode
                  ? 'border-[#CFE5DD] bg-[#F0FAF7]/95 text-[color:var(--sem-iteration-ink)] hover:bg-[#E0F2ED]'
                  : 'border-white/[0.08] bg-[#122020]/95 text-[color:var(--sem-iteration)] hover:bg-[#1A3030]'
              }`}
            >
              <span aria-hidden="true">✦</span>
              <span>{changedLines.size} 处新改动 · 定位 ↓</span>
            </button>
          </div>
        )}
        {sourceLineFallback && (
          <div
            role="status"
            className={`sticky top-0 z-10 mx-auto max-w-[820px] mb-3 flex items-center justify-between gap-3 rounded-xl border px-3.5 py-2 text-xs shadow-sm ${
              paperLightMode
                ? 'bg-[#FBF6EE]/95 border-[#E3DCC9] text-[#9A6A45] backdrop-blur'
                : 'bg-[#262320]/95 border-[#383633] text-[#D99B52] backdrop-blur'
            }`}
          >
            <span>
              {formatSourceLineFallbackNotice(
                sourceLineFallback.target,
                sourceLineFallback.landed
              )}
            </span>
            <button
              type="button"
              aria-label="关闭定位回退提示"
              onClick={() => setSourceLineFallback(null)}
              className={`shrink-0 rounded px-1.5 font-sans ${
                paperLightMode ? 'hover:bg-[#EAE7DE]' : 'hover:bg-[#2E2B27]'
              }`}
            >
              ×
            </button>
          </div>
        )}
        <div
          className={`mx-auto max-w-[828px] rounded-[20px] px-7 py-6 md:px-11 md:py-8 transition-colors ${
            paperLightMode
              ? 'bg-[#FFFEFA] shadow-[0_14px_42px_-14px_rgba(38,36,61,0.09),0_2px_6px_rgba(38,36,61,0.04),0_0_0_1px_rgba(38,36,61,0.055)]'
              : 'bg-[#171921] shadow-[0_18px_48px_-14px_rgba(0,0,0,0.55),0_0_0_1px_rgba(255,255,255,0.07)]'
          }`}
        >
        <div className="reader-measure mx-auto space-y-6">
          {outline.filter((s) => s.isExplicitCallout).length > 0 && (
            <div className="text-xs">
              <button
                type="button"
                onClick={() => setCalloutsCollapsed((v) => !v)}
                className={`w-full flex items-center justify-between gap-3 rounded-md px-3 py-2 border text-left transition-colors ${
                  paperLightMode
                    ? 'bg-[#F5F0E8] border-[#E3DCC9]'
                    : 'bg-[#262320] border-[#383633]'
                }`}
              >
                <span
                  className="font-medium"
                  title="提取自原文显式提要段落，仅作导航与引用入口"
                >
                  文档提要
                </span>
                <span className="shrink-0 text-[length:var(--text-ui)] leading-[var(--lh-ui)] tabular-nums text-[#D99B52]">
                  {outline.filter((s) => s.isExplicitCallout).length} 条提要 ·{' '}
                  {calloutsCollapsed ? '展开' : '收起'}
                </span>
              </button>
              {!calloutsCollapsed && (
                <div className="mt-2">
                  {outline
                    .filter((s) => s.isExplicitCallout)
                    .map((sec) => (
                      <div
                        key={sec.startLine}
                        className={`py-2.5 border-b ${
                          paperLightMode ? 'border-[#E3E0D8]' : 'border-[#383633]'
                        }`}
                      >
                        <div className="flex items-center justify-between font-medium">
                          <span>{sec.title}</span>
                          <span className="font-mono text-[11px] opacity-70">
                            L{sec.startLine}–{sec.endLine}
                          </span>
                        </div>
                        <p className="opacity-80 line-clamp-2 mt-0.5">{sec.summaryText}</p>
                        <div className="flex items-center justify-between pt-1">
                          <button
                            type="button"
                            onClick={() => {
                              setActiveSectionId(sec.title);
                              setShowLineNumbers(true);
                            }}
                            className={`font-medium hover:underline ${
                              paperLightMode ? 'text-[#9A6A45]' : 'text-[#D99B52]'
                            }`}
                          >
                            定位原文行 L{sec.startLine}
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              handleAddSectionToContext(
                                sec.startLine,
                                sec.endLine,
                                `${sec.title}: ${sec.summaryText || ''}`,
                                `来自章节「${sec.title}」`
                              )
                            }
                            className="text-xs font-medium text-emerald-700 dark:text-emerald-400 flex items-center gap-1 hover:underline"
                          >
                            <PlusCircle className="w-3 h-3" />
                            <span>加入上下文</span>
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </div>
          )}

          {bodyPhase === 'error' ? (
            <div
              role="alert"
              className={`p-4 rounded-lg border text-sm space-y-2 ${
                paperLightMode
                  ? 'bg-rose-50 border-rose-300 text-rose-800'
                  : 'bg-rose-950/40 border-rose-800 text-rose-200'
              }`}
            >
              <div className="font-semibold flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-500 shrink-0" />
                <span>此版本正文读取失败（不使用磁盘当前内容冒充历史版本）</span>
              </div>
              <p className="text-xs leading-relaxed">{fetchError[contentKey]}</p>
              <p className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-mono opacity-80 tabular-nums">
                revision={currentRev.revision_id}
              </p>
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  setFetchError((prev) => {
                    const next = { ...prev };
                    delete next[contentKey];
                    return next;
                  })
                }
              >
                <RotateCcw className="w-3.5 h-3.5" />
                重试读取正文
              </Button>
            </div>
          ) : bodyPhase === 'loading' ? (
            <div
              role="status"
              className={`p-6 rounded-lg border flex flex-col items-center justify-center gap-2.5 text-sm ${
                paperLightMode
                  ? 'bg-[#F5F0E8] border-[#E3DCC9] text-[#6E6A61]'
                  : 'bg-[#1A1917] border-[#383633] text-[#A1A09A]'
              }`}
            >
              <GlassSkeleton lines={2} className="w-full max-w-sm" />
              <span className="text-[length:var(--text-ui-body)] leading-[var(--lh-ui-body)]">
                正在按版本读取正文（首次对账期间可能较慢）…
              </span>
              <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)]">
                文档框架已就绪，正文到达后自动显示
              </span>
              <span className="text-[length:var(--text-micro)] leading-[var(--lh-micro)] font-mono opacity-70 tabular-nums">
                revision={currentRev.revision_id}
              </span>
            </div>
          ) : (
          <article className="read-body space-y-0">
            {markdownBlocks.map((block) => {
              const node = renderMarkdownBlock(block);
              const anchorBlock = resolveCardByAnchor.get(block.line);
              const changed = changedLines.has(block.line);
              const wrapped = changed ? (
                <div
                  key={`blk-${block.line}`}
                  data-changed-block={block.line}
                  aria-label="自上次阅读后改动"
                  className="relative pl-2.5 before:absolute before:inset-y-0.5 before:left-0 before:w-[2px] before:rounded-full before:bg-[color:var(--sem-iteration)] before:content-['']"
                >
                  {node}
                </div>
              ) : (
                node
              );
              return anchorBlock ? (
                <React.Fragment key={`blk-${block.line}`}>
                  {wrapped}
                  {renderDecisionResolveCard(anchorBlock)}
                </React.Fragment>
              ) : (
                wrapped
              );
            })}
          </article>
          )}
          <ReaderSelectionBar
            fileId={activeFile.file_id}
            revisionId={currentRev.revision_id}
            sectionTitle={activeSectionId || null}
            canWriteFile={Boolean(decisionSaveBridge)}
            onIntent={handleSelectionIntent}
            paperLightMode={paperLightMode}
          />
        </div>
        </div>
      </div>
      {!inspectorOpen && !outlineOpen && activeFile.format === 'md' && (
        <ReaderEdgeToc
          sections={outline}
          activeSectionId={activeSectionId}
          pendingLines={pendingDecisionBlocks.map((block) => block.line)}
          changedLines={changedLines}
          onJump={jumpToSection}
        />
      )}
      </div>

      {decisionSelectedCount >= 1 && (
        <div
          data-decision-action-bar
          role="group"
          aria-label="决策回传动作条"
          className={`glx-slide-up-in absolute bottom-4 left-1/2 -translate-x-1/2 z-30 flex max-w-[calc(100%-2rem)] flex-wrap items-center gap-2 rounded-lg border px-3 py-2 shadow-[var(--glass-shadow)] backdrop-blur ${
            paperLightMode
              ? 'border-[#E3E0D8] bg-white/92 text-[#1F1E1D]'
              : 'border-white/[0.12] bg-[#1B1D27]/94 text-[#F3F4F8]'
          }`}
        >
          <span className="whitespace-nowrap text-xs font-medium text-[color:var(--ink-strong)]">
            已选择 {decisionSelectedCount} 项决策
          </span>
          <Button
            size="sm"
            variant={decisionCopied ? 'secondary' : 'primary'}
            onClick={handleCopyDecisionInstruction}
            title="把文档标题、已勾选项与填空内容组装为结构化 markdown 写入剪贴板"
          >
            {decisionCopied ? (
              <>
                <Check className="h-3.5 w-3.5 shrink-0" />
                <span>已复制</span>
              </>
            ) : (
              <>
                <ClipboardCopy className="h-3.5 w-3.5 shrink-0" />
                <span>生成决策指令并复制</span>
              </>
            )}
          </Button>
          {onAddDecisionToBasket && (
            <Button size="sm" variant="secondary" onClick={handleAddDecisionToBasket}>
              <PlusCircle className="h-3.5 w-3.5 shrink-0" />
              <span>加入证据篮</span>
            </Button>
          )}
          {decisionSaveBridge ? (
            <Button
              size="sm"
              variant={decisionSave === 'saved' ? 'secondary' : 'primary'}
              onClick={handleSaveDecisionReceipt}
              disabled={decisionSave === 'saving'}
              title={
                decisionSave === 'saved'
                  ? '已回写原文件；重新扫描后版本列表将更新'
                  : '把勾选与填空写回工作区原文件（冲突检测保护）'
              }
            >
              {decisionSave === 'saving' ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                  <span>保存中…</span>
                </>
              ) : decisionSave === 'saved' ? (
                <>
                  <Check className="h-3.5 w-3.5 shrink-0" />
                  <span>已回写 ✓</span>
                </>
              ) : (
                <>
                  <Save className="h-3.5 w-3.5 shrink-0" />
                  <span>保存回写原文件</span>
                </>
              )}
            </Button>
          ) : (
            <Button
              size="sm"
              variant="secondary"
              disabled
              aria-disabled="true"
              title="当前环境为只读快照：复制指令回传智能体即可落盘"
            >
              <Lock className="h-3.5 w-3.5 shrink-0" />
              <span>保存回写原文件</span>
            </Button>
          )}
          {decisionSaveError && (
            <span
              role="alert"
              className="whitespace-nowrap text-xs text-[color:var(--accent-wave)]"
            >
              {decisionSaveError}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

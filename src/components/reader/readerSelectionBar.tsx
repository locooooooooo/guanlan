import React, { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCheck, CheckCircle2, Gavel, ShieldAlert } from 'lucide-react';
import {
  SELECTION_ACTIONS,
  buildSelectionIntent,
  type SelectionAction,
  type SelectionIntent,
} from '../../utils/selectionActions';

export interface SelectionFacts {
  line: number | null;
  excerpt: string;
  sectionTitle: string | null;
}

interface ReaderSelectionBarProps {
  fileId: string;
  revisionId: string;
  sectionTitle: string | null;
  canWriteFile: boolean;
  onIntent: (intent: SelectionIntent) => void;
  paperLightMode: boolean;
}

const ACTION_ICON: Record<SelectionAction, React.ReactNode> = {
  decision: <Gavel className="size-3" aria-hidden="true" />,
  correction: <ShieldAlert className="size-3" aria-hidden="true" />,
  read_here: <CheckCheck className="size-3" aria-hidden="true" />,
};

const BAR_FLOAT_GAP_PX = 44;
const BAR_BELOW_GAP_PX = 10;
const BASKET_FEEDBACK_MS = 1600;

/** 从当前选区反推所在源行（优先 data-event-source-line 祖先，退化为 null）。 */
export function selectionFactsFromDom(selection: Selection | null): SelectionFacts | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const el =
    node.nodeType === 1 ? (node as Element) : (node.parentElement as Element | null);
  const lineHost = el?.closest('[data-event-source-line]') ?? null;
  const rawLine = lineHost?.getAttribute('data-event-source-line') ?? '';
  const line = /^\d+$/.test(rawLine) ? Number(rawLine) : null;
  return { line, excerpt: text, sectionTitle: null };
}

/**
 * 纸面划词浮条：选区落定后浮出三个极简动作（转为待拍板分歧 / 纠偏并记入
 * 铁律 / 标记已读到这里）。动作意图由 buildSelectionIntent 纯函数裁决，
 * 写文件的那一个在桌面桥缺席时诚实禁用；浮条本身零副作用。选区贴近视口
 * 顶部时翻转到选区下方；入篮动作以「✓ 已加入交棒证据」短驻反馈代替无声消失。
 */
export const ReaderSelectionBar: React.FC<ReaderSelectionBarProps> = ({
  fileId,
  revisionId,
  sectionTitle,
  canWriteFile,
  onIntent,
  paperLightMode,
}) => {
  const [facts, setFacts] = useState<SelectionFacts | null>(null);
  const [position, setPosition] = useState<{ x: number; y: number; bottom: number } | null>(null);
  const [basketConfirmed, setBasketConfirmed] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const confirmTimerRef = useRef<number | null>(null);

  const clearBasketFeedback = useCallback(() => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    setBasketConfirmed(false);
  }, []);

  const dismissBar = useCallback(() => {
    clearBasketFeedback();
    setFacts(null);
    setPosition(null);
  }, [clearBasketFeedback]);

  const handleMouseUp = useCallback(
    (event: MouseEvent) => {
      if (rootRef.current?.contains(event.target as Node)) return;
      clearBasketFeedback();
      const next = selectionFactsFromDom(window.getSelection());
      if (!next) {
        setFacts(null);
        setPosition(null);
        return;
      }
      const sel = window.getSelection();
      const rect = sel && sel.rangeCount > 0 ? sel.getRangeAt(0).getBoundingClientRect() : null;
      setFacts(next);
      setPosition(
        rect
          ? { x: rect.left + rect.width / 2, y: rect.top, bottom: rect.bottom }
          : { x: 160, y: 160, bottom: 176 }
      );
    },
    [clearBasketFeedback]
  );

  useEffect(() => {
    document.addEventListener('mouseup', handleMouseUp);
    const onScroll = () => {
      dismissBar();
    };
    document.addEventListener('scroll', onScroll, true);
    return () => {
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('scroll', onScroll, true);
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
    };
  }, [handleMouseUp, dismissBar]);

  if (!facts || !position) return null;

  const flipBelow = position.y - BAR_FLOAT_GAP_PX < 12;
  const barTop = flipBelow
    ? Math.max(12, position.bottom + BAR_BELOW_GAP_PX)
    : position.y - BAR_FLOAT_GAP_PX;

  const intents = SELECTION_ACTIONS.map((meta) =>
    buildSelectionIntent({
      action: meta.action,
      fileId,
      revisionId,
      line: facts.line,
      sectionTitle,
      excerpt: facts.excerpt,
      canWriteFile,
    })
  );

  if (basketConfirmed) {
    return (
      <div
        ref={rootRef}
        role="status"
        data-selection-bar-confirmed="correction"
        className={`fixed z-40 flex items-center gap-1.5 rounded-full border px-3 py-1.5 shadow-lg glx-popover-in ${
          paperLightMode
            ? 'border-[#DED8CB] bg-[#FFFDF8] text-[#3A342B]'
            : 'border-white/[0.12] bg-[#1B1E28] text-[#F3F4F8]'
        }`}
        style={{ left: Math.max(12, position.x - 90), top: barTop }}
      >
        <CheckCircle2
          className="size-3.5 shrink-0 text-[color:var(--sem-memory,#5B8A72)]"
          aria-hidden="true"
        />
        <span className="whitespace-nowrap text-[11px] leading-none font-medium">
          已加入交棒证据
        </span>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label="划词批阅动作"
      data-selection-bar=""
      className={`fixed z-40 flex items-center gap-1 rounded-full border px-1.5 py-1 shadow-lg ${
        paperLightMode
          ? 'border-[#DED8CB] bg-[#FFFDF8] text-[#3A342B]'
          : 'border-white/[0.12] bg-[#1B1E28] text-[#F3F4F8]'
      }`}
      style={{ left: Math.max(12, position.x - 150), top: barTop }}
    >
      {SELECTION_ACTIONS.map((meta, index) => {
        const intent = intents[index];
        const disabled = !intent;
        return (
          <button
            key={meta.action}
            type="button"
            data-selection-action={meta.action}
            disabled={disabled}
            title={disabled ? `${meta.hint}（当前选区不满足前置条件）` : meta.hint}
            onClick={() => {
              if (!intent) return;
              onIntent(intent);
              window.getSelection()?.removeAllRanges();
              if (intent.action === 'correction') {
                setBasketConfirmed(true);
                if (confirmTimerRef.current !== null)
                  window.clearTimeout(confirmTimerRef.current);
                confirmTimerRef.current = window.setTimeout(() => {
                  confirmTimerRef.current = null;
                  setBasketConfirmed(false);
                  setFacts(null);
                  setPosition(null);
                }, BASKET_FEEDBACK_MS);
                return;
              }
              dismissBar();
            }}
            className={`inline-flex cursor-pointer items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] leading-none font-medium motion-safe:transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
              paperLightMode
                ? 'hover:bg-[#F1EBDF]'
                : 'hover:bg-white/[0.08]'
            }`}
          >
            {ACTION_ICON[meta.action]}
            {meta.label}
          </button>
        );
      })}
    </div>
  );
};

export default ReaderSelectionBar;

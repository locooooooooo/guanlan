import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, ZoomIn, ZoomOut } from 'lucide-react';

/**
 * 图片灯箱：深色遮罩上按视口取景，滚轮缩放、拖拽平移，Esc / 点背景关闭。
 * 只做查看，不写任何文件。
 */
export function ImageLightbox({
  src,
  alt,
  onClose,
}: {
  src: string;
  alt: string;
  onClose: () => void;
}): React.ReactElement {
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const clampScale = (value: number) => Math.min(6, Math.max(0.4, value));

  return createPortal(
    <div
      data-image-lightbox="open"
      data-esc-layer="open"
      role="dialog"
      aria-modal="true"
      aria-label={`查看图片：${alt}`}
      className="fixed inset-0 z-[70] flex items-center justify-center overflow-hidden bg-black/82 backdrop-blur-sm"
      onClick={onClose}
      onWheel={(event) => {
        event.preventDefault();
        setScale((prev) => clampScale(prev * (event.deltaY < 0 ? 1.12 : 0.89)));
      }}
    >
      <div className="absolute right-4 top-4 z-10 flex items-center gap-1.5">
        <button
          type="button"
          aria-label="缩小"
          onClick={(event) => {
            event.stopPropagation();
            setScale((prev) => clampScale(prev * 0.85));
          }}
          className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-white/12 text-white hover:bg-white/22"
        >
          <ZoomOut className="size-4" />
        </button>
        <button
          type="button"
          aria-label="放大"
          onClick={(event) => {
            event.stopPropagation();
            setScale((prev) => clampScale(prev * 1.18));
          }}
          className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-white/12 text-white hover:bg-white/22"
        >
          <ZoomIn className="size-4" />
        </button>
        <button
          type="button"
          aria-label="关闭图片预览"
          onClick={onClose}
          className="inline-flex size-8 cursor-pointer items-center justify-center rounded-full bg-white/12 text-white hover:bg-white/22"
        >
          <X className="size-4" />
        </button>
      </div>
      <img
        src={src}
        alt={alt}
        draggable={false}
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragRef.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y };
        }}
        onPointerMove={(event) => {
          const drag = dragRef.current;
          if (!drag) return;
          setOffset({
            x: drag.ox + (event.clientX - drag.x),
            y: drag.oy + (event.clientY - drag.y),
          });
        }}
        onPointerUp={(event) => {
          dragRef.current = null;
          event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        style={{ transform: `translate(${offset.x}px, ${offset.y}px) scale(${scale})` }}
        className="max-h-[92vh] max-w-[92vw] cursor-grab touch-none select-none rounded-lg object-contain shadow-2xl active:cursor-grabbing"
      />
    </div>,
    document.body
  );
}

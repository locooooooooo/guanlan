import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { fileCurrentMediaUrl } from '../../services/workspaceClient';

/** 悬停驻留超过该时长才唤醒解码器（全局唯一实例） */
export const HOVER_PREVIEW_DELAY_MS = 350;

/**
 * 视口卸载三连：暂停 → 摘除源绑定 → 强制 load。
 * 只调 pause 甚至直接卸载组件，浏览器内核仍会扣留硬解显存与文件句柄，
 * 必须按此顺序触发底层解码管线销毁。
 */
export function teardownVideoElement(el: HTMLVideoElement): void {
  el.pause();
  el.removeAttribute('src');
  el.load();
}

interface ActiveHoverPreview {
  fileId: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HoverVideoPreviewHandlers {
  onVideoPreviewEnter: (fileId: string, el: HTMLElement) => void;
  onVideoPreviewLeave: () => void;
}

export interface HoverVideoPreview {
  handlers: HoverVideoPreviewHandlers;
  layer: React.ReactElement | null;
}

/**
 * 全局单槽悬停播放器：网格滚动浏览始终零解码器，仅当鼠标在单张视频卡上
 * 驻留超过 350ms 才吸附一个 <video> 实例到卡片矩形；移出、滚动、缩放、
 * 按下即拆（卸载三连）。层自身是 fixed 定位的 portal，卡片失败（404/解码
 * 不支持）时静默退回下层静态封面。
 */
export function useHoverVideoPreview(): HoverVideoPreview {
  const [active, setActive] = useState<ActiveHoverPreview | null>(null);
  const timerRef = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeRef = useRef<ActiveHoverPreview | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const teardown = useCallback(() => {
    clearTimer();
    const el = videoRef.current;
    if (el) {
      teardownVideoElement(el);
      videoRef.current = null;
    }
    if (activeRef.current) {
      activeRef.current = null;
      setActive(null);
    }
  }, [clearTimer]);

  const onVideoPreviewEnter = useCallback(
    (fileId: string, el: HTMLElement) => {
      if (activeRef.current?.fileId === fileId && timerRef.current === null) {
        return;
      }
      teardown();
      const rect = el.getBoundingClientRect();
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        const next = {
          fileId,
          left: rect.left,
          top: rect.top,
          width: rect.width,
          height: rect.height,
        };
        activeRef.current = next;
        setActive(next);
      }, HOVER_PREVIEW_DELAY_MS);
    },
    [teardown]
  );

  const onVideoPreviewLeave = useCallback(() => {
    teardown();
  }, [teardown]);

  useEffect(() => {
    const onViewportDisturbed = () => teardown();
    const options = { capture: true, passive: true } as const;
    window.addEventListener('scroll', onViewportDisturbed, options);
    window.addEventListener('wheel', onViewportDisturbed, options);
    window.addEventListener('resize', onViewportDisturbed);
    window.addEventListener('pointerdown', onViewportDisturbed, options);
    return () => {
      window.removeEventListener('scroll', onViewportDisturbed, options);
      window.removeEventListener('wheel', onViewportDisturbed, options);
      window.removeEventListener('resize', onViewportDisturbed);
      window.removeEventListener('pointerdown', onViewportDisturbed, options);
      teardown();
    };
  }, [teardown]);

  const layer = active
    ? createPortal(
        <div
          data-hover-video-preview={active.fileId}
          className="pointer-events-none fixed z-[60] overflow-hidden rounded-xl shadow-[0_18px_44px_-20px_rgba(0,0,0,0.65)]"
          style={{
            left: active.left,
            top: active.top,
            width: active.width,
            height: active.height,
          }}
        >
          <video
            ref={videoRef}
            src={fileCurrentMediaUrl(active.fileId)}
            muted
            autoPlay
            loop
            playsInline
            onError={() => teardown()}
            className="h-full w-full bg-black object-cover"
          />
        </div>,
        document.body
      )
    : null;

  return { handlers: { onVideoPreviewEnter, onVideoPreviewLeave }, layer };
}

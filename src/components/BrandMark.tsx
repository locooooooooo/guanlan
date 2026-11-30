import React from 'react';

export type BrandMarkSize = 'sm' | 'md' | 'lg' | 'xl';

interface BrandMarkProps {
  size?: BrandMarkSize;
  className?: string;
}

const SIZE_CLASSES: Record<BrandMarkSize, string> = {
  sm: 'size-7',
  md: 'size-9',
  lg: 'size-12',
  xl: 'size-14',
};

/**
 * 司辰翼漏银匣徽（粉）的界面版。
 *
 * 图形是设计定稿的粉调 3D 渲染原稿（public/assets/guanlan-logo-source.png），
 * 由 native/crates/guanlan-desktop/gen-icon.mjs 处理成圆角方图 public/guanlan-logo.png。
 * 母题与旧徽同源：折耳朱砂眼 + 暖白夹页 + 对称双翼 + 铂金流沙漏。
 * 纯静态零动画（遵循 P1 静：ping / 呼吸动效仅用于未读与新变化提示，不属品牌位）。
 */
export const BrandMark: React.FC<BrandMarkProps> = ({ size = 'sm', className = '' }) => (
  <span
    aria-hidden="true"
    data-brand-mark={size}
    data-brand-motif="folder-hourglass"
    data-chronos-emblem="wings-tab-eye"
    className={`inline-flex shrink-0 aspect-square items-center justify-center ${SIZE_CLASSES[size]} ${className}`}
  >
    <img
      src="/guanlan-logo.png"
      alt=""
      width={512}
      height={512}
      draggable={false}
      className="size-full block object-contain"
    />
  </span>
);

export default BrandMark;

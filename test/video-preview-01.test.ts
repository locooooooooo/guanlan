import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  fileCurrentMediaUrl,
  filePosterUrl,
  resolveApiUrl,
  setApiBaseUrl,
} from '../src/services/workspaceClient';
import { resolveNonLegacyPreviewMode } from '../src/components/NonLegacyFilePreviewPanel';
import {
  teardownVideoElement,
  HOVER_PREVIEW_DELAY_MS,
} from '../src/components/media/HoverVideoLayer';
import { VIDEO_DECODE_FALLBACK_HINT, formatUiMeta } from '../src/utils/formatMeta';

describe('视频预览 v1（封面网格 + 单槽播放 + 系统兜底）', () => {
  it('封面与当前媒体地址按 file_id 走专用端点并绑定 apiBase', () => {
    setApiBaseUrl('http://127.0.0.1:39120');
    assert.equal(
      filePosterUrl('f_abc123'),
      'http://127.0.0.1:39120/api/v1/files/f_abc123/poster'
    );
    assert.equal(
      fileCurrentMediaUrl('f_abc123'),
      'http://127.0.0.1:39120/api/v1/files/f_abc123/current-media'
    );
    assert.equal(
      resolveApiUrl('/api/v1/files/f%2Fescape/poster').includes('%2F'),
      true,
      'file_id 需经 URI 编码防路径注入'
    );
    setApiBaseUrl('');
  });

  it('卸载三连的顺序固定：pause → removeAttribute → load', () => {
    const calls: string[] = [];
    const fake = {
      pause: () => calls.push('pause'),
      removeAttribute: (name: string) => calls.push(`removeAttribute:${name}`),
      load: () => calls.push('load'),
    };
    teardownVideoElement(fake as unknown as HTMLVideoElement);
    assert.deepEqual(calls, ['pause', 'removeAttribute:src', 'load']);
  });

  it('预览面板把视频类路由到 video 模式，且不受快照档位影响', () => {
    assert.equal(resolveNonLegacyPreviewMode('mp4', false, '素材/demo.mp4'), 'video');
    assert.equal(resolveNonLegacyPreviewMode('mkv', false, '素材/原盘.mkv'), 'video');
    assert.equal(resolveNonLegacyPreviewMode('mov', false, '素材/a.mov'), 'video');
    assert.equal(
      resolveNonLegacyPreviewMode('png', false, '图片/a.png'),
      'metadata_only',
      '非视频的第三档仍走元数据诚实口径'
    );
    assert.equal(resolveNonLegacyPreviewMode('png', true, '图片/a.png'), 'image');
  });

  it('视频类判定与兜底文案契约', () => {
    assert.equal(formatUiMeta('mp4').formatClass, 'video');
    assert.equal(formatUiMeta('webm').formatClass, 'video');
    assert.ok(VIDEO_DECODE_FALLBACK_HINT.includes('系统默认播放器'));
    assert.ok(HOVER_PREVIEW_DELAY_MS >= 200, '悬停驻留阈值不得过短以免误触发解码');
  });
});

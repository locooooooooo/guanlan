import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  buildMiniPopover,
  buildSafeDeepLink,
  computeStatusBadge,
} from '../packages/orca-plugin-guanlan/src/index.ts';
import { buildGuanlanDeepLinkUrl, parseGuanlanDeepLink, validateDeepLinkRelPath } from '../src/utils/deepLink.ts';
import {
  AUTO_WAKE_BRIDGE_STORAGE_KEY,
  buildDispatchRecoveryPrompt,
  readAutoWakeBridgeEnabled,
} from '../src/utils/dispatchBrief.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

test('src/utils/deepLink：白名单校验与路径穿越拦截', () => {
  assert.equal(validateDeepLinkRelPath('../../Windows/System32/drivers/etc/hosts'), null);
  assert.equal(parseGuanlanDeepLink('guanlan://open?path=../../Windows/System32/drivers/etc/hosts'), null);
  assert.equal(parseGuanlanDeepLink('guanlan://open?path=.env'), null);
  assert.equal(parseGuanlanDeepLink('guanlan://delete?dispatch=DISP-001'), null);
  assert.equal(parseGuanlanDeepLink('guanlan://open?dispatch=DISP-001&evil=1'), null);

  const parsed = parseGuanlanDeepLink(
    'guanlan://open?root_key=0123456789ABCDEF&path=docs%2Fspec.md&line=42&decision=dec_1'
  );
  assert.ok(parsed);
  assert.equal(parsed.root_key, '0123456789abcdef');
  assert.equal(parsed.path, 'docs/spec.md');
  assert.equal(parsed.line, 42);
  assert.equal(parsed.decision, 'dec_1');

  const url = buildGuanlanDeepLinkUrl({
    root_key: '0123456789abcdef',
    dispatch: 'DISP-042',
  });
  assert.equal(url, 'guanlan://open?root_key=0123456789abcdef&dispatch=DISP-042');
  assert.equal(buildGuanlanDeepLinkUrl({ path: '../escape.md' }), null);
});

test('dispatchBrief：自动唤醒默认关闭且恢复短令包含任务单编号', () => {
  assert.equal(AUTO_WAKE_BRIDGE_STORAGE_KEY, 'guanlan.autoWakeOrcaBridge.v1');
  assert.equal(readAutoWakeBridgeEnabled(), false);
  const prompt = buildDispatchRecoveryPrompt('DISP-042');
  assert.ok(prompt.includes('DISP-042'));
  assert.ok(prompt.includes('get_dispatch_brief'));
});

test('packages/orca-plugin-guanlan：总行数 < 400、纯只读零写调用且状态角标/浮卡符合克制规范', () => {
  const pluginPath = resolve(repoRoot, 'packages/orca-plugin-guanlan/src/index.ts');
  const source = readFileSync(pluginPath, 'utf8');
  const lineCount = source.split(/\r?\n/).length;
  assert.ok(lineCount < 400, `插件源码行数为 ${lineCount}，必须严格控制在 < 400 行`);
  assert.ok(!/writeFileSync|unlinkSync|rmSync|method:\s*['"](POST|PUT|DELETE|PATCH)['"]/i.test(source));

  assert.equal(
    computeStatusBadge({
      connected: false,
      rootKey: null,
      branch: null,
      p0Count: 0,
      p1Count: 0,
      activeDispatch: null,
    }).text,
    '观澜未连接'
  );
  assert.equal(
    computeStatusBadge({
      connected: true,
      rootKey: '0123456789abcdef',
      branch: 'feat/x',
      p0Count: 2,
      p1Count: 1,
      activeDispatch: { dispatch_id: 'DISP-042', title: 'X', status: 'suspended_hitl' },
    }).text,
    '待拍板 3'
  );
  assert.equal(
    computeStatusBadge({
      connected: true,
      rootKey: '0123456789abcdef',
      branch: 'feat/x',
      p0Count: 0,
      p1Count: 0,
      activeDispatch: { dispatch_id: 'DISP-042', title: 'X', status: 'in_progress' },
    }).text,
    'DISP-042 · 进行中'
  );

  const popover = buildMiniPopover({
    connected: true,
    rootKey: '0123456789abcdef',
    branch: 'feat/x',
    p0Count: 1,
    p1Count: 0,
    activeDispatch: { dispatch_id: 'DISP-042', title: '测试单', status: 'suspended_hitl' },
  });
  assert.ok(popover.lines.length <= 5, '浮卡行数不得超过 5 行');
  assert.equal(popover.actionLabel, '↗ 回到观澜核对原文与拍板');
  assert.equal(popover.deepLinkUrl, 'guanlan://open?root_key=0123456789abcdef&dispatch=DISP-042');
  assert.equal(buildSafeDeepLink({ path: '../../etc/passwd' }), null);
});

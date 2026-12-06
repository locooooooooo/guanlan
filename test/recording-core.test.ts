import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SESSION_OWNER,
  buildFfmpegArgs,
  buildFfconcat,
  buildHudAss,
  buildViewerHtml,
  evenCeil,
  imageSize,
  isDuplicateFrame,
  parseArgs,
  parseTimeline,
  pickPageTarget,
  prunePlan,
  remapTimeline,
  sessionDirName,
  timelineLine,
  validateScenario,
} from '../scripts/recording-core.mjs';

function frame(entries: Array<Record<string, unknown>>) {
  return entries.map((entry) => timelineLine(entry)).join('');
}

test('parseArgs：默认 fixture 模式，--url / --attach 各选其一', () => {
  const base = parseArgs([]);
  assert.equal(base.mode, 'fixture');
  assert.equal(base.format, 'jpeg');
  assert.equal(base.idleClamp, 1.5);
  assert.equal(base.mp4, true);

  assert.equal(parseArgs(['--url', 'http://127.0.0.1:5173']).mode, 'url');
  assert.equal(parseArgs(['--attach', '9222']).mode, 'attach');
  assert.equal(parseArgs(['--workspace', 'some/dir']).mode, 'fixture');
});

test('parseArgs：互斥、越界与未知参数都报错', () => {
  assert.throws(() => parseArgs(['--url', 'http://x', '--attach', '9222']), /只能选择其一/);
  assert.throws(() => parseArgs(['--format', 'gif']), /只支持 png \/ jpeg/);
  assert.throws(() => parseArgs(['--every-nth', '0']), /需要 1~60/);
  assert.throws(() => parseArgs(['--nope']), /未知参数/);
  assert.throws(() => parseArgs(['--url']), /缺少参数值/);
});

test('sessionDirName：本地墙钟时间戳格式', () => {
  const name = sessionDirName(new Date(2026, 11, 6, 9, 5, 7));
  assert.equal(name, '2026-12-06T09-05-07');
});

test('isDuplicateFrame：与上一张已保存帧逐字节比较', () => {
  assert.equal(isDuplicateFrame(null, 'abc'), false);
  assert.equal(isDuplicateFrame('abc', 'abc'), true);
  assert.equal(isDuplicateFrame('abc', 'abd'), false);
});

test('parseTimeline：跳过空行、坏行、缺 t 的行，并按 t 排序', () => {
  const text = [
    '{"t":300,"f":"frames/f000002.jpg","w":100,"h":100}',
    '',
    'not-json',
    '{"t":100,"ev":"move","nx":0.5,"ny":0.5}',
    '{"f":"frames/f000003.jpg"}',
    '{"t":200,"f":null,"same":true,"w":100,"h":100}',
    '{"t":50,',
    '{"t":400,"ev":"unknown-kind","extra":1}',
  ].join('\n');
  const entries = parseTimeline(text);
  assert.deepEqual(
    entries.map((entry) => entry.t),
    [100, 200, 300, 400]
  );
  assert.equal(entries[3].ev, 'unknown-kind', '未知事件原样保留');
});

test('remapTimeline：中段长静止压到 idle-clamp，并记录 clamps', () => {
  const entries = parseTimeline(
    frame([
      { t: 0, f: 'frames/f000001.jpg', w: 100, h: 100 },
      { t: 5000, f: 'frames/f000002.jpg', w: 100, h: 100 },
      { t: 12000, f: 'frames/f000003.jpg', w: 100, h: 100 },
    ])
  );
  const schedule = remapTimeline(entries, { tailHoldMs: 800, maxIdleMs: 1500 });
  assert.equal(schedule.frames[0].exportT, 0);
  assert.equal(schedule.frames[1].exportT, 1500, '5 秒死窗压到 1.5 秒');
  assert.equal(schedule.frames[2].exportT, 3000);
  assert.equal(schedule.clamps.length, 2);
  assert.equal(schedule.clamps[0].skippedMs, 3500);
  assert.equal(schedule.skippedMs, 3500 + 5500);
});

test('remapTimeline：idle-clamp 为 0 表示不钳制（保留真实间隔）', () => {
  const entries = parseTimeline(
    frame([
      { t: 0, f: 'frames/f000001.jpg' },
      { t: 5000, f: 'frames/f000002.jpg' },
    ])
  );
  const schedule = remapTimeline(entries, { tailHoldMs: 800, maxIdleMs: 0 });
  assert.equal(schedule.frames[1].exportT, 5000);
  assert.equal(schedule.clamps.length, 0);
});

test('remapTimeline：尾部静止最多保留 tail-hold', () => {
  const entries = parseTimeline(
    frame([
      { t: 0, f: 'frames/f000001.jpg' },
      { t: 1000, f: 'frames/f000002.jpg' },
      { t: 9000, ev: 'move', nx: 0.2, ny: 0.3 },
    ])
  );
  const schedule = remapTimeline(entries, { tailHoldMs: 800, maxIdleMs: 1500 });
  assert.equal(schedule.totalExportMs, 1000 + 800);
});

test('remapTimeline：输入被重映射，错误单独归类', () => {
  const entries = parseTimeline(
    frame([
      { t: 0, f: 'frames/f000001.jpg' },
      { t: 500, ev: 'down', nx: 0.5, ny: 0.5 },
      { t: 6000, ev: 'error', text: 'boom' },
      { t: 6100, f: 'frames/f000002.jpg' },
    ])
  );
  const schedule = remapTimeline(entries, { tailHoldMs: 800, maxIdleMs: 1500 });
  assert.equal(schedule.inputs.length, 1);
  assert.equal(schedule.inputs[0].t, 500);
  assert.equal(schedule.errors.length, 1);
  assert.equal(schedule.errors[0].text, 'boom');
  assert.ok(schedule.errors[0].t <= 2100);
});

test('buildFfconcat：末帧按时长分块铺满并以末帧封尾', () => {
  const schedule = {
    frames: [
      { f: 'frames/f000001.jpg', durationMs: 1500 },
      { f: 'frames/f000002.jpg', durationMs: 1800 },
    ],
  };
  const text = buildFfconcat(schedule);
  assert.ok(text.startsWith('ffconcat version 1.0\n'));
  assert.match(text, /file 'frames\/f000001\.jpg'\nduration 1\.500/);
  assert.match(text, /file 'frames\/f000002\.jpg'\nduration 1\.000\nfile 'frames\/f000002\.jpg'\nduration 0\.800\nfile 'frames\/f000002\.jpg'\n$/);
});

test('buildFfconcat：单引号文件名直接拒绝', () => {
  assert.throws(
    () => buildFfconcat({ frames: [{ f: "frames/it's.jpg", durationMs: 100 }] }),
    /非法单引号/
  );
});

test('buildFfmpegArgs：偶数尺寸、yuv420p、ASS 在 fps 之后', () => {
  assert.equal(evenCeil(1441), 1442);
  assert.equal(evenCeil(900), 900);
  const args = buildFfmpegArgs(1441, 901, 'frames.ffconcat', 'video.mp4', { assFile: 'hud.ass' });
  const filter = args[args.indexOf('-vf') + 1];
  assert.match(filter, /scale=1442:902/);
  assert.match(filter, /fps=24,ass=hud\.ass$/);
  assert.ok(args.includes('yuv420p'));
  assert.ok(args.includes('libx264'));
  assert.ok(args.includes('+faststart'));
});

test('imageSize：PNG 与 JPEG 头都能读出宽高', () => {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(320, 16);
  png.writeUInt32BE(180, 20);
  assert.deepEqual(imageSize(png), { format: 'png', width: 320, height: 180 });

  const jpeg = Buffer.alloc(24);
  jpeg[0] = 0xff;
  jpeg[1] = 0xd8;
  jpeg[2] = 0xff;
  jpeg[3] = 0xc0;
  jpeg.writeUInt16BE(17, 4);
  jpeg[6] = 8;
  jpeg.writeUInt16BE(100, 7);
  jpeg.writeUInt16BE(200, 9);
  assert.deepEqual(imageSize(jpeg), { format: 'jpeg', width: 200, height: 100 });
  assert.equal(imageSize(Buffer.from('not-an-image')), null);
});

test('buildViewerHtml：内嵌时间轴、转义 <、引用帧文件', () => {
  const html = buildViewerHtml(
    [{ t: 0, f: 'frames/f000001.jpg' }, { t: 100, ev: 'key', key: '<Ctrl + K>' }],
    { name: 'demo', summary: '2 帧' }
  );
  assert.match(html, /window\.__GUANLAN_REC_DATA__ = /);
  assert.match(html, /frames\/f000001\.jpg/);
  assert.ok(!html.includes('</script><script'), '正文里的尖括号被转义，不会截断脚本');
  assert.match(html, /Ctrl \+ K/);
});

test('buildHudAss：时间码、按键胶囊、错误点与快进提示都写进字幕', () => {
  const ass = buildHudAss(
    {
      frames: [{ f: 'frames/f000001.jpg', exportT: 0, durationMs: 1200 }],
      inputs: [{ t: 100, ev: 'key', key: 'Ctrl + K' }, { t: 200, ev: 'down', nx: 0.5, ny: 0.5 }],
      errors: [{ t: 300, text: 'boom' }],
      clamps: [{ exportT: 400, skippedMs: 5000, realT: 900 }],
    },
    { width: 1440, height: 900 }
  );
  assert.match(ass, /\[Script Info\]/);
  assert.match(ass, /PlayResX: 1440/);
  assert.match(ass, /F0001/);
  assert.match(ass, /Ctrl \+ K/);
  assert.match(ass, /跳过静止 \+5\.0s/);
  assert.match(ass, /Dialogue: 7,/, '错误点用第 7 层');
});

test('prunePlan：只删本工具所有且超出 keep 的会话组', () => {
  const names = [
    '2026-12-01T10-00-00.assets',
    '2026-12-01T10-00-00.mp4',
    '2026-12-02T10-00-00.assets',
    '2026-12-02T10-00-00.mp4',
    '2026-12-03T10-00-00.assets',
    'notes.txt',
    'random.mp4',
  ];
  const owned = new Set(['2026-12-01T10-00-00', '2026-12-02T10-00-00', '2026-12-03T10-00-00']);
  const doomed = prunePlan(names, 2, (stem) => owned.has(stem));
  assert.deepEqual(doomed.sort(), ['2026-12-01T10-00-00.assets', '2026-12-01T10-00-00.mp4']);
  assert.deepEqual(prunePlan(names, 2, () => false), [], '没有 ownership 标记的一律不动');
  assert.ok(!doomed.includes('notes.txt'));
  assert.ok(!doomed.includes('random.mp4'));
});

test('validateScenario：动作互斥、label 必填、断言类型校验', () => {
  const ok = validateScenario({
    name: 'demo',
    steps: [
      { label: '等待首页', waitFor: '[data-home-brief]' },
      { label: '点击', click: '[data-home-bubble-next]', expect: '[data-home-bubble-stage]' },
      { label: '断言计数', expectCount: 3, expect: '[data-contrib-cell]' },
    ],
  });
  assert.equal(ok.name, 'demo');
  assert.equal(ok.steps.length, 3);

  const withPrecondition = validateScenario({
    name: 'demo2',
    steps: [{ label: '点击前先等', waitFor: '#a', click: '#b' }],
  });
  assert.equal(withPrecondition.steps.length, 1, 'waitFor 是前置条件，可与一个动作并存');

  assert.throws(() => validateScenario({ name: 'x', steps: [] }), /steps/);
  assert.throws(
    () => validateScenario({ name: 'x', steps: [{ label: 'a', click: '#a', press: 'Enter' }] }),
    /只能有一个动作/
  );
  assert.throws(() => validateScenario({ name: 'x', steps: [{ click: '#a' }] }), /label/);
  assert.throws(
    () => validateScenario({ name: 'x', steps: [{ label: 'a', expectCount: 'many' }] }),
    /expectCount/
  );
});

test('pickPageTarget：排除 devtools 与扩展页，优先本地回环', () => {
  const targets = [
    { type: 'page', url: 'devtools://devtools/bundled/x.html', webSocketDebuggerUrl: 'ws://a' },
    { type: 'page', url: 'chrome-extension://abc/popup.html', webSocketDebuggerUrl: 'ws://b' },
    { type: 'page', url: 'http://127.0.0.1:5173/', webSocketDebuggerUrl: 'ws://c' },
  ];
  assert.equal(pickPageTarget(targets)?.webSocketDebuggerUrl, 'ws://c');
  assert.equal(pickPageTarget(targets, 'http://127.0.0.1:5173')?.webSocketDebuggerUrl, 'ws://c');
  assert.equal(pickPageTarget(targets, 'http://127.0.0.1:9999'), null);
});

test('SESSION_OWNER 是写进 session.json 的归属标记', () => {
  assert.equal(SESSION_OWNER, 'guanlan-recording');
});

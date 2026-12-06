const DEFAULT_OPTIONS = {
  mode: 'fixture',
  url: null,
  attachPort: null,
  workspace: null,
  outDir: 'reports/recordings',
  format: 'jpeg',
  quality: 82,
  maxWidth: 1440,
  maxHeight: 900,
  everyNth: 1,
  tailHold: 0.8,
  idleClamp: 1.5,
  keep: 10,
  maxGb: 2,
  mp4: true,
  hud: true,
  cleanMp4: false,
  scenario: null,
  help: false,
};

const ACTIONS = new Set(['click', 'press', 'type', 'scroll', 'sleep']);

const ASSERTIONS = new Set(['expect', 'expectAbsent', 'expectText', 'expectCount']);

const DISCRETE_EVENTS = new Set(['down', 'wheel', 'key', 'error']);

const MIN_FRAME_MS = 40;

export const SESSION_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?$/;

export const SESSION_OWNER = 'guanlan-recording';

export const INPUT_TELEMETRY_SOURCE = `(() => {
  if (window.__guanlanRecHooked) return;
  window.__guanlanRecHooked = true;
  const norm = (value, total) => +(value / (total || 1)).toFixed(4);
  const point = (event) => ({ nx: norm(event.clientX, innerWidth), ny: norm(event.clientY, innerHeight) });
  const send = (payload) => { try { window.__guanlanRecInput(JSON.stringify(payload)); } catch {} };
  let lastMove = 0;
  addEventListener('pointermove', (event) => {
    const now = Date.now();
    if (now - lastMove < 50) return;
    lastMove = now;
    send({ ev: 'move', ...point(event) });
  }, { passive: true });
  addEventListener('pointerdown', (event) => send({ ev: 'down', ...point(event) }), { passive: true });
  addEventListener('wheel', (event) => send({ ev: 'wheel', ...point(event) }), { passive: true });
  const MODIFIERS = new Set(['Control', 'Alt', 'Meta', 'Shift']);
  addEventListener('keydown', (event) => {
    if (event.repeat) return;
    if (MODIFIERS.has(event.key)) return;
    const parts = [];
    if (event.ctrlKey) parts.push('Ctrl');
    if (event.altKey) parts.push('Alt');
    if (event.metaKey) parts.push('Meta');
    if ((event.ctrlKey || event.altKey || event.metaKey) && event.shiftKey) parts.push('Shift');
    if (parts.length === 0) return;
    parts.push(event.key.length === 1 ? event.key.toUpperCase() : event.key);
    send({ ev: 'key', key: parts.join(' + ') });
  }, { capture: true });
})();`;

function pad2(value) {
  return String(value).padStart(2, '0');
}

function clampNumber(value, min, max, label) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < min || numeric > max) {
    throw new Error(`${label} 需要 ${min}~${max} 的数字，收到 ${value}`);
  }
  return numeric;
}

/**
 * 生成会话目录名（本地墙钟时间）。
 * @param {Date} [date]
 * @returns {string}
 */
export function sessionDirName(date = new Date()) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(
    date.getHours()
  )}-${pad2(date.getMinutes())}-${pad2(date.getSeconds())}`;
}

/**
 * 解析命令行参数；`--url` / `--attach` / 默认 fixture 三选一。
 * @param {string[]} [argv]
 * @returns {Record<string, any>}
 */
export function parseArgs(argv = []) {
  const options = { ...DEFAULT_OPTIONS };
  const seen = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const nextValue = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`${arg} 缺少参数值`);
      return argv[index];
    };
    const nextNumber = (min, max) => clampNumber(nextValue(), min, max, arg);
    if (seen.has(arg) && arg.startsWith('--')) throw new Error(`参数重复：${arg}`);
    seen.add(arg);
    switch (arg) {
      case '--url':
        options.url = nextValue();
        options.mode = 'url';
        break;
      case '--attach':
        options.attachPort = nextNumber(1, 65535);
        options.mode = 'attach';
        break;
      case '--fixture':
        options.mode = 'fixture';
        break;
      case '--workspace':
        options.workspace = nextValue();
        options.mode = 'fixture';
        break;
      case '--out':
        options.outDir = nextValue();
        break;
      case '--scenario':
        options.scenario = nextValue();
        break;
      case '--format': {
        const value = nextValue();
        if (value !== 'png' && value !== 'jpeg') throw new Error(`--format 只支持 png / jpeg，收到 ${value}`);
        options.format = value;
        break;
      }
      case '--quality':
        options.quality = nextNumber(1, 100);
        break;
      case '--max-width':
        options.maxWidth = nextNumber(320, 7680);
        break;
      case '--max-height':
        options.maxHeight = nextNumber(240, 4320);
        break;
      case '--every-nth':
        options.everyNth = nextNumber(1, 60);
        break;
      case '--tail-hold':
        options.tailHold = nextNumber(0, 60);
        break;
      case '--idle-clamp':
        options.idleClamp = nextNumber(0, 120);
        break;
      case '--keep':
        options.keep = nextNumber(1, 1000);
        break;
      case '--max-gb':
        options.maxGb = nextNumber(0.1, 100);
        break;
      case '--no-mp4':
        options.mp4 = false;
        break;
      case '--no-hud':
        options.hud = false;
        break;
      case '--clean-mp4':
        options.cleanMp4 = true;
        break;
      case '--help':
      case '-h':
        options.help = true;
        break;
      default:
        throw new Error(`未知参数 ${arg}（--help 查看用法）`);
    }
  }
  const modes = [options.url ? 'url' : null, options.attachPort ? 'attach' : null].filter(Boolean);
  if (modes.length > 1) throw new Error('--url 与 --attach 只能选择其一');
  if (options.workspace && options.mode !== 'fixture') {
    throw new Error('--workspace 只用于 --fixture 模式');
  }
  return options;
}

/**
 * 与上一张已保存帧逐字节比较。
 * @param {string|null} prevBase64
 * @param {string} nextBase64
 * @returns {boolean}
 */
export function isDuplicateFrame(prevBase64, nextBase64) {
  return prevBase64 !== null && prevBase64 === nextBase64;
}

/**
 * 序列化一行时间轴。
 * @param {Record<string, any>} entry
 * @returns {string}
 */
export function timelineLine(entry) {
  return `${JSON.stringify(entry)}\n`;
}

/**
 * 容错解析时间轴：跳过空行、坏行与缺 `t` 的行，未知事件保留，按 `t` 排序。
 * @param {string} text
 * @returns {Array<Record<string, any>>}
 */
export function parseTimeline(text) {
  const entries = [];
  for (const line of String(text ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    if (typeof parsed.t !== 'number' || !Number.isFinite(parsed.t)) continue;
    entries.push(parsed);
  }
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.t - b.entry.t || a.index - b.index)
    .map((item) => item.entry);
}

/**
 * 选出应删除的旧会话组；只处理命名符合会话格式且 `isOwned` 认可的组。
 * @param {readonly string[]} entries
 * @param {number} keep
 * @param {(stem: string) => boolean} [isOwned]
 * @returns {string[]}
 */
export function prunePlan(entries, keep, isOwned = () => true) {
  const stems = new Map();
  for (const entry of entries) {
    let stem = null;
    if (entry.endsWith('.mp4')) stem = entry.slice(0, -4);
    else if (entry.endsWith('.assets')) stem = entry.slice(0, -'.assets'.length);
    else if (SESSION_DIR_PATTERN.test(entry)) stem = entry;
    if (!stem || !SESSION_DIR_PATTERN.test(stem)) continue;
    const group = stems.get(stem) ?? [];
    group.push(entry);
    stems.set(stem, group);
  }
  const ordered = [...stems.keys()].filter((stem) => isOwned(stem)).sort();
  const doomed = [];
  for (const stem of ordered.slice(0, Math.max(0, ordered.length - keep))) {
    doomed.push(...stems.get(stem));
  }
  return doomed;
}

/**
 * 把真实时间轴映射到导出时钟（tail-hold / idle-clamp；`maxIdleMs <= 0` 表示不钳制）。
 * @param {Array<Record<string, any>>} entries
 * @param {{ tailHoldMs?: number, maxIdleMs?: number }} [options]
 * @returns {{ frames: Array<Record<string, any>>, inputs: Array<Record<string, any>>, errors: Array<Record<string, any>>, clamps: Array<Record<string, number>>, skippedMs: number, totalExportMs: number, lastFrameExportT: number, tailHoldMs: number, maxIdleMs: number }}
 */
export function remapTimeline(entries, options = {}) {
  const tailHoldMs = clampNumber(options.tailHoldMs ?? 800, 0, 60000, 'tailHoldMs');
  const maxIdleMs = clampNumber(options.maxIdleMs ?? 1500, 0, 120000, 'maxIdleMs');
  const sorted = parseTimeline(entries.map((entry) => timelineLine(entry)).join(''));
  if (sorted.length === 0) {
    return {
      frames: [],
      inputs: [],
      errors: [],
      clamps: [],
      skippedMs: 0,
      totalExportMs: 0,
      lastFrameExportT: 0,
      tailHoldMs,
      maxIdleMs,
    };
  }

  const frames = sorted.filter((entry) => typeof entry.f === 'string' && entry.f.length > 0);
  const inputs = sorted.filter((entry) => typeof entry.ev === 'string' && entry.ev !== 'error');
  const errors = sorted.filter((entry) => entry.ev === 'error');
  const anchors = sorted.filter(
    (entry) =>
      (typeof entry.f === 'string' && entry.f.length > 0) ||
      (typeof entry.ev === 'string' && DISCRETE_EVENTS.has(entry.ev))
  );
  const effectiveIdle = maxIdleMs > 0 ? maxIdleMs : Number.POSITIVE_INFINITY;

  const anchorsReal = anchors.map((entry) => entry.t);
  const anchorsExport = [];
  const clamps = [];
  let cursor = 0;
  for (let index = 0; index < anchors.length; index += 1) {
    if (index === 0) {
      anchorsExport.push(0);
      continue;
    }
    const dt = Math.max(0, anchorsReal[index] - anchorsReal[index - 1]);
    const mapped = Math.min(dt, effectiveIdle);
    if (dt > mapped) {
      clamps.push({ exportT: cursor, skippedMs: dt - mapped, realT: anchorsReal[index - 1] });
    }
    cursor += mapped;
    anchorsExport.push(cursor);
  }

  const lastReal = sorted[sorted.length - 1].t;
  const lastAnchorReal = anchors.length > 0 ? anchorsReal[anchorsReal.length - 1] : 0;

  const mapTime = (rawT) => {
    if (anchors.length === 0) return 0;
    if (rawT <= anchorsReal[0]) return 0;
    if (rawT >= lastAnchorReal) {
      return anchorsExport[anchorsExport.length - 1] + Math.min(rawT - lastAnchorReal, tailHoldMs);
    }
    let low = 0;
    let high = anchorsReal.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (anchorsReal[mid] <= rawT) low = mid;
      else high = mid - 1;
    }
    const withinCap = Math.min(rawT - anchorsReal[low], effectiveIdle);
    return anchorsExport[low] + withinCap;
  };

  const totalExportMs = Math.max(0, Math.round(mapTime(lastReal)));

  const mappedFrames = frames.map((entry, index) => {
    const realT = entry.t;
    const exportT = Math.round(mapTime(realT));
    const nextExport =
      index + 1 < frames.length ? Math.round(mapTime(frames[index + 1].t)) : totalExportMs;
    return {
      f: entry.f,
      w: Number.isFinite(entry.w) ? entry.w : 0,
      h: Number.isFinite(entry.h) ? entry.h : 0,
      realT,
      exportT,
      durationMs: Math.max(MIN_FRAME_MS, nextExport - exportT),
    };
  });

  return {
    frames: mappedFrames,
    inputs: inputs.map((entry) => {
      const mapped = { t: Math.round(mapTime(entry.t)), ev: entry.ev };
      if (typeof entry.nx === 'number') mapped.nx = entry.nx;
      if (typeof entry.ny === 'number') mapped.ny = entry.ny;
      if (typeof entry.key === 'string') mapped.key = entry.key;
      return mapped;
    }),
    errors: errors.map((entry) => ({
      t: Math.round(mapTime(entry.t)),
      text: String(entry.text ?? '').slice(0, 200),
    })),
    clamps,
    skippedMs: clamps.reduce((sum, clamp) => sum + clamp.skippedMs, 0),
    totalExportMs,
    lastFrameExportT: mappedFrames.length
      ? mappedFrames[mappedFrames.length - 1].exportT
      : 0,
    tailHoldMs,
    maxIdleMs,
  };
}

/**
 * 生成 ffconcat 清单；末帧按时长分块铺满，避免容器丢时长。
 * @param {{ frames: Array<{ f: string, durationMs: number }> }} schedule
 * @returns {string}
 */
export function buildFfconcat(schedule) {
  if (!schedule || !Array.isArray(schedule.frames) || schedule.frames.length === 0) {
    throw new Error('没有可拼接的帧');
  }
  const lines = ['ffconcat version 1.0'];
  const frames = schedule.frames;
  for (let index = 0; index < frames.length; index += 1) {
    const frame = frames[index];
    if (frame.f.includes("'")) throw new Error(`帧文件名含非法单引号：${frame.f}`);
    lines.push(`file '${frame.f}'`);
    if (index + 1 < frames.length) {
      lines.push(`duration ${(frame.durationMs / 1000).toFixed(3)}`);
      continue;
    }
    let remaining = frame.durationMs;
    while (remaining > 0) {
      const chunk = Math.min(remaining, 1000);
      lines.push(`duration ${(chunk / 1000).toFixed(3)}`);
      remaining -= chunk;
      if (remaining > 0) lines.push(`file '${frame.f}'`);
    }
  }
  lines.push(`file '${frames[frames.length - 1].f}'`);
  return `${lines.join('\n')}\n`;
}

function assTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const centis = Math.floor((total % 1000) / 10);
  return `${hours}:${pad2(minutes)}:${pad2(seconds)}.${pad2(centis)}`;
}

function assText(value) {
  return String(value).replace(/[{}]/g, '').replace(/\n/g, ' ');
}

/**
 * 生成 HUD 字幕（时码、按键、快进提示、错误点、光标与涟漪）。
 * @param {Record<string, any>} schedule
 * @param {{ width: number, height: number }} dims
 * @returns {string}
 */
export function buildHudAss(schedule, dims) {
  const width = Math.max(320, Math.round(dims?.width ?? 1440));
  const height = Math.max(240, Math.round(dims?.height ?? 900));
  const events = [];
  const pointerInputs = (schedule.inputs ?? []).filter(
    (entry) => typeof entry.nx === 'number' && typeof entry.ny === 'number'
  );

  for (let index = 0; index < (schedule.frames ?? []).length; index += 1) {
    const frame = schedule.frames[index];
    const start = frame.exportT;
    const end = start + frame.durationMs;
    const label = `[${(start / 1000).toFixed(1)}s · F${String(index + 1).padStart(4, '0')}]`;
    events.push(
      `Dialogue: 5,${assTime(start)},${assTime(end)},TimeCode,,0,0,0,,{\\an1\\pos(16,${height - 16})}${label}`
    );
  }

  for (const clamp of schedule.clamps ?? []) {
    const start = clamp.exportT;
    events.push(
      `Dialogue: 6,${assTime(start)},${assTime(start + 1500)},Hint,,0,0,0,,{\\an7\\pos(16,16)}>> 跳过静止 +${(
        clamp.skippedMs / 1000
      ).toFixed(1)}s`
    );
  }

  for (const error of schedule.errors ?? []) {
    events.push(
      `Dialogue: 7,${assTime(error.t)},${assTime(error.t + 1500)},ErrDot,,0,0,0,,{\\an7\\pos(34,20)\\p1\\c&H2B2BD6&}m 0 0 b 8 0 14 6 14 14 b 14 22 8 28 0 28 b -8 28 -14 22 -14 14 b -14 6 -8 0 0 0{\\p0}`
    );
  }

  for (const entry of schedule.inputs ?? []) {
    if (entry.ev !== 'key' || typeof entry.key !== 'string') continue;
    events.push(
      `Dialogue: 4,${assTime(entry.t)},${assTime(entry.t + 1600)},Capsule,,0,0,0,,{\\an1\\pos(16,${height - 52})}${assText(
        entry.key
      )}`
    );
  }

  for (const entry of pointerInputs) {
    const x = Math.round(entry.nx * width);
    const y = Math.round(entry.ny * height);
    events.push(
      `Dialogue: 0,${assTime(entry.t)},${assTime(entry.t + 140)},Cursor,,0,0,0,,{\\an7\\pos(${x},${y})\\p1\\c&HFFFFFF&\\bord1.4\\3c&H000000&}m 0 0 l 0 20 l 5 15 l 9 23 l 12 21 l 8 13 l 15 13{\\p0}`
    );
    if (entry.ev === 'down') {
      events.push(
        `Dialogue: 3,${assTime(entry.t)},${assTime(entry.t + 320)},Ripple,,0,0,0,,{\\an5\\pos(${x},${y})\\p1\\bord2\\1a&HFF&\\3c&H356BFF&\\fscy70\\fscx70\\t(0,320,\\fscx280\\fscy280\\3a&HC8&)}m 0 -12 b 7 -12 12 -7 12 0 b 12 7 7 12 0 12 b -7 12 -12 7 -12 0 b -12 -7 -7 -12 0 -12{\\p0}`
      );
    }
  }

  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    'ScaledBorderAndShadow: yes',
    'WrapStyle: 2',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: TimeCode,Consolas,22,&H00FFFFFF,&H00FFFFFF,&H00101010,&H90000000,0,0,0,0,100,100,0,0,3,2,0,1,0,0,0,1',
    'Style: Capsule,Microsoft YaHei,24,&H00FFFFFF,&H00FFFFFF,&H00101010,&H90000000,1,0,0,0,100,100,0,0,3,2,0,1,0,0,0,1',
    'Style: Hint,Microsoft YaHei,22,&H00FFFFFF,&H00FFFFFF,&H00101010,&H90000000,1,0,0,0,100,100,0,0,3,2,0,7,0,0,0,1',
    'Style: ErrDot,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1',
    'Style: Cursor,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,1.4,0,7,0,0,0,1',
    'Style: Ripple,Arial,20,&H00FFFFFF,&H00FFFFFF,&H00356BFF,&H00000000,0,0,0,0,100,100,0,0,1,2,0,5,0,0,0,1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...events,
    '',
  ].join('\n');
}

/**
 * 向上取偶（libx264 要求偶数尺寸）。
 * @param {number} value
 * @returns {number}
 */
export function evenCeil(value) {
  const rounded = Math.ceil(Number(value) || 0);
  return rounded % 2 === 0 ? rounded : rounded + 1;
}

/**
 * 组装 ffmpeg 参数（libx264 / yuv420p / 恒定 24fps / 可选 ASS 烧录）。
 * @param {number} width
 * @param {number} height
 * @param {string} ffconcatPath
 * @param {string} mp4Path
 * @param {{ assFile?: string|null, crf?: number, preset?: string }} [options]
 * @returns {string[]}
 */
export function buildFfmpegArgs(width, height, ffconcatPath, mp4Path, options = {}) {
  const targetWidth = evenCeil(width);
  const targetHeight = evenCeil(height);
  const filters = [
    `scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease`,
    `pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2`,
    'fps=24',
  ];
  if (options.assFile) filters.push(`ass=${options.assFile}`);
  const crf = options.crf ?? 18;
  const preset = options.preset ?? 'veryfast';
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    ffconcatPath,
    '-vf',
    filters.join(','),
    '-c:v',
    'libx264',
    '-crf',
    String(crf),
    '-preset',
    preset,
    '-r',
    '24',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    mp4Path,
  ];
}

/**
 * 从 PNG/JPEG 头部读宽高。
 * @param {Buffer} buffer
 * @returns {{ format: string, width: number, height: number }|null}
 */
export function imageSize(buffer) {
  if (!buffer || buffer.length < 24) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.length < 24) return null;
    return {
      format: 'png',
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buffer.length) {
      if (buffer[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = buffer[offset + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const length = buffer.readUInt16BE(offset + 2);
      if (length < 2) return null;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 <= buffer.length) {
        return {
          format: 'jpeg',
          height: buffer.readUInt16BE(offset + 5),
          width: buffer.readUInt16BE(offset + 7),
        };
      }
      offset += 2 + length;
    }
    return null;
  }
  return null;
}

/**
 * 从 CDP 目标里挑页面：排除 devtools 与扩展页，可按 URL 前缀匹配。
 * @param {Array<{ type?: string, url?: string, webSocketDebuggerUrl?: string }>} targets
 * @param {string|null} [urlPrefix]
 * @returns {{ type?: string, url?: string, webSocketDebuggerUrl?: string }|null}
 */
export function pickPageTarget(targets, urlPrefix = null) {
  if (!Array.isArray(targets)) return null;
  const excluded = ['devtools://', 'chrome-extension://', 'edge-extension://'];
  const pages = targets.filter(
    (item) =>
      item?.type === 'page' &&
      item.webSocketDebuggerUrl &&
      !excluded.some((prefix) => String(item.url || '').startsWith(prefix))
  );
  if (urlPrefix) {
    return pages.find((item) => String(item.url || '').startsWith(urlPrefix)) ?? null;
  }
  return (
    pages.filter((item) => /^https?:\/\/(127\.0\.0\.1|localhost):/.test(String(item.url || '')))[0] ?? null
  );
}

/**
 * 校验场景定义：name、steps、label 必填；每步至多一个动作；断言类型正确。
 * @param {any} def
 * @returns {{ name: string, viewport: { width: number, height: number }, consoleClean: boolean, steps: Array<Record<string, any>> }}
 */
export function validateScenario(def) {
  if (!def || typeof def !== 'object') throw new Error('场景必须导出对象');
  const name = String(def.name ?? '').trim();
  if (!name) throw new Error('场景缺少 name');
  if (!Array.isArray(def.steps) || def.steps.length === 0) throw new Error('场景缺少 steps');
  def.steps.forEach((step, index) => {
    const position = index + 1;
    if (!step || typeof step !== 'object') throw new Error(`第 ${position} 步不是对象`);
    if (typeof step.label !== 'string' || !step.label.trim()) {
      throw new Error(`第 ${position} 步缺少 label`);
    }
    const actions = Object.keys(step).filter((key) => ACTIONS.has(key) && step[key] !== undefined);
    if (actions.length > 1) throw new Error(`第 ${position} 步只能有一个动作：${actions.join(' / ')}`);
    if (step.waitFor !== undefined && (typeof step.waitFor !== 'string' || !step.waitFor.trim())) {
      throw new Error(`第 ${position} 步的 waitFor 需要非空选择器`);
    }
    for (const key of actions) {
      if (key === 'sleep' || key === 'scroll') {
        if (typeof step[key] !== 'number' || !Number.isFinite(step[key]) || step[key] < 0) {
          throw new Error(`第 ${position} 步的 ${key} 需要非负数字`);
        }
      } else if (typeof step[key] !== 'string' || !step[key].trim()) {
        throw new Error(`第 ${position} 步的 ${key} 需要非空字符串`);
      }
    }
    for (const key of ASSERTIONS) {
      if (step[key] === undefined) continue;
      if (key === 'expectCount') {
        if (typeof step[key] !== 'number' || !Number.isFinite(step[key])) {
          throw new Error(`第 ${position} 步的 expectCount 需要数字`);
        }
      } else if (typeof step[key] !== 'string' || !step[key].trim()) {
        throw new Error(`第 ${position} 步的 ${key} 需要非空字符串`);
      }
    }
  });
  return {
    name,
    viewport: def.viewport ?? { width: 1440, height: 900 },
    consoleClean: Boolean(def.consoleClean),
    steps: def.steps,
  };
}

const VIEWER_PLAYER_SOURCE = String.raw`
(() => {
  const data = window.__GUANLAN_REC_DATA__;
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const frames = entries.filter((e) => typeof e.f === 'string' && e.f.length > 0);
  const inputs = entries.filter((e) => e.ev === 'move' || e.ev === 'down' || e.ev === 'wheel');
  const keys = entries.filter((e) => e.ev === 'key' && typeof e.key === 'string');
  const errors = entries.filter((e) => e.ev === 'error');
  const gaps = entries.filter((e) => e.gap);
  const lastT = entries.length ? Math.max(...entries.map((e) => e.t), ...frames.map((e) => e.t)) : 0;
  const totalMs = Math.max(lastT, 40);
  const img = document.getElementById('frame');
  const hud = document.getElementById('hud');
  const ctx = hud.getContext('2d');
  const playBtn = document.getElementById('play');
  const prevBtn = document.getElementById('prev');
  const nextBtn = document.getElementById('next');
  const speedBtn = document.getElementById('speed');
  const progress = document.getElementById('progress');
  const clock = document.getElementById('clock');
  const gapBadge = document.getElementById('gap');
  const capsule = document.getElementById('capsule');
  const errDots = document.getElementById('errdots');
  let index = 0;
  let virtualT = 0;
  let baseT = 0;
  let baseWall = 0;
  let playing = false;
  let speed = 1;
  let hudOn = true;

  function frameAt(t) {
    let found = 0;
    for (let i = 0; i < frames.length; i += 1) {
      if (frames[i].t <= t) found = i;
      else break;
    }
    return found;
  }
  function showFrame(i) {
    if (!frames.length) return;
    index = Math.max(0, Math.min(frames.length - 1, i));
    img.src = frames[index].f;
    if (img.naturalWidth) img.style.aspectRatio = img.naturalWidth + ' / ' + img.naturalHeight;
  }
  function drawHud() {
    const rect = img.getBoundingClientRect();
    hud.width = rect.width;
    hud.height = rect.height;
    ctx.clearRect(0, 0, hud.width, hud.height);
    if (!hudOn) return;
    let latest = null;
    for (const e of inputs) {
      if (e.t <= virtualT) latest = e;
      else break;
    }
    if (latest && typeof latest.nx === 'number') {
      const x = latest.nx * hud.width;
      const y = latest.ny * hud.height;
      ctx.beginPath();
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.strokeStyle = 'rgba(0,0,0,0.75)';
      ctx.lineWidth = 1.5;
      ctx.arc(x, y, 6, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
    for (const e of inputs) {
      if (e.ev !== 'down' || typeof e.nx !== 'number') continue;
      const age = virtualT - e.t;
      if (age < 0 || age > 320) continue;
      const p = age / 320;
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(255,107,53,' + (1 - p) * 0.9 + ')';
      ctx.lineWidth = 2;
      ctx.arc(e.nx * hud.width, e.ny * hud.height, 8 + p * 26, 0, Math.PI * 2);
      ctx.stroke();
    }
    let lastKey = null;
    for (const e of keys) {
      if (e.t <= virtualT) lastKey = e;
      else break;
    }
    capsule.textContent = lastKey && virtualT - lastKey.t < 1600 ? lastKey.key : '';
    let lastError = null;
    for (const e of errors) {
      if (e.t <= virtualT) lastError = e;
      else break;
    }
    if (lastError && virtualT - lastError.t < 1500) {
      ctx.beginPath();
      ctx.fillStyle = 'rgba(214,43,43,0.95)';
      ctx.arc(24, 24, 8, 0, Math.PI * 2);
      ctx.fill();
    }
    let inGap = false;
    for (const g of gaps) {
      if (g.t <= virtualT && virtualT - g.t < 3000) inGap = true;
    }
    gapBadge.style.display = inGap ? 'inline-block' : 'none';
  }
  function render() {
    showFrame(frameAt(virtualT));
    progress.style.width = Math.min(100, (virtualT / totalMs) * 100) + '%';
    clock.textContent = (virtualT / 1000).toFixed(2) + 's / ' + (totalMs / 1000).toFixed(2) + 's';
    drawHud();
  }
  function seek(t) {
    virtualT = Math.max(0, Math.min(totalMs, t));
    baseT = virtualT;
    baseWall = performance.now();
    render();
  }
  function setPlaying(next) {
    playing = next;
    playBtn.textContent = playing ? '暂停' : '播放';
    if (playing) {
      baseT = virtualT >= totalMs ? 0 : virtualT;
      baseWall = performance.now();
      requestAnimationFrame(tick);
    }
  }
  function tick(now) {
    if (!playing) return;
    virtualT = baseT + (now - baseWall) * speed;
    if (virtualT >= totalMs) {
      virtualT = totalMs;
      render();
      setPlaying(false);
      return;
    }
    render();
    requestAnimationFrame(tick);
  }
  playBtn.addEventListener('click', () => setPlaying(!playing));
  prevBtn.addEventListener('click', () => {
    setPlaying(false);
    seek(frames[Math.max(0, frameAt(virtualT) - 1)]?.t ?? 0);
  });
  nextBtn.addEventListener('click', () => {
    setPlaying(false);
    seek(frames[Math.min(frames.length - 1, frameAt(virtualT) + 1)]?.t ?? totalMs);
  });
  speedBtn.addEventListener('click', () => {
    speed = speed === 0.5 ? 1 : speed === 1 ? 2 : speed === 2 ? 4 : 0.5;
    speedBtn.textContent = speed + 'x';
    baseT = virtualT;
    baseWall = performance.now();
  });
  progress.parentElement.addEventListener('pointerdown', (event) => {
    const rect = progress.parentElement.getBoundingClientRect();
    setPlaying(false);
    seek(((event.clientX - rect.left) / rect.width) * totalMs);
  });
  document.getElementById('hudToggle').addEventListener('change', (event) => {
    hudOn = event.target.checked;
    drawHud();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === ' ') { event.preventDefault(); setPlaying(!playing); }
    if (event.key === 'ArrowLeft') prevBtn.click();
    if (event.key === 'ArrowRight') nextBtn.click();
  });
  errDots.title = errors.slice(0, 10).map((e) => '(' + (e.t / 1000).toFixed(1) + 's) ' + (e.text || '')).join('\n');
  window.addEventListener('resize', drawHud);
  img.addEventListener('load', drawHud);
  render();
})();
`;

/**
 * 生成自包含查看器（内嵌时间轴，不依赖 ffmpeg）。
 * @param {Array<Record<string, any>>} entries
 * @param {{ name?: string, summary?: string }} [meta]
 * @returns {string}
 */
export function buildViewerHtml(entries, meta = {}) {
  const payload = JSON.stringify({ entries, meta })
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const title = String(meta.name ?? '录制回放');
  const summary = String(meta.summary ?? '');
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 13px/1.5 "Microsoft YaHei", system-ui, sans-serif; background: #11131a; color: #e8ebf2; }
  header { padding: 10px 14px; border-bottom: 1px solid #2a2f3d; display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  header h1 { font-size: 14px; margin: 0; }
  header .summary { color: #9aa4bd; }
  main { padding: 12px 14px 18px; }
  .stage { position: relative; width: 100%; max-width: 1280px; margin: 0 auto; background: #000; border-radius: 10px; overflow: hidden; }
  .stage img { display: block; width: 100%; height: auto; }
  .stage canvas { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
  .capsule { position: absolute; left: 12px; bottom: 12px; background: rgba(10,12,18,0.88); padding: 4px 10px; border-radius: 6px; font: 12px Consolas, monospace; }
  .gap { position: absolute; right: 12px; top: 12px; background: rgba(255,170,0,0.92); color: #201400; padding: 2px 8px; border-radius: 999px; font-size: 12px; display: none; }
  .bar { max-width: 1280px; margin: 10px auto 0; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
  button { background: #232838; color: #e8ebf2; border: 1px solid #363d51; border-radius: 6px; padding: 4px 10px; cursor: pointer; }
  button:hover { background: #2c3346; }
  .track { position: relative; flex: 1; min-width: 200px; height: 8px; background: #262b39; border-radius: 999px; cursor: pointer; }
  .fill { height: 100%; width: 0; background: #6f7cf0; border-radius: 999px; }
  .errdots { position: absolute; inset: 0; }
  .errdot { position: absolute; top: -2px; width: 6px; height: 12px; background: #e05252; border-radius: 2px; }
  .clock { font: 12px Consolas, monospace; color: #9aa4bd; min-width: 120px; text-align: right; }
  label { display: inline-flex; gap: 6px; align-items: center; color: #9aa4bd; }
</style>
</head>
<body>
<header>
  <h1>${title}</h1>
  <span class="summary">${summary}</span>
</header>
<main>
  <div class="stage">
    <img id="frame" alt="录制帧" />
    <canvas id="hud"></canvas>
    <div id="capsule" class="capsule"></div>
    <div id="gap" class="gap">画面空档</div>
  </div>
  <div class="bar">
    <button id="play">播放</button>
    <button id="prev">上一帧</button>
    <button id="next">下一帧</button>
    <button id="speed">1x</button>
    <div class="track"><div id="progress" class="fill"></div><div id="errdots" class="errdots"></div></div>
    <span id="clock" class="clock">0.00s</span>
    <label><input id="hudToggle" type="checkbox" checked /> 光标/涟漪</label>
  </div>
</main>
<script>
window.__GUANLAN_REC_DATA__ = ${payload};
${VIEWER_PLAYER_SOURCE}
</script>
</body>
</html>
`;
}

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import {
  INPUT_TELEMETRY_SOURCE,
  SESSION_OWNER,
  buildFfconcat,
  buildFfmpegArgs,
  buildHudAss,
  buildViewerHtml,
  evenCeil,
  imageSize,
  parseArgs,
  parseTimeline,
  pickPageTarget,
  prunePlan,
  remapTimeline,
  sessionDirName,
  timelineLine,
} from './recording-core.mjs';
import {
  launchBrowser,
  prepareFixtureApp,
  stopChild,
  waitForTarget,
} from './recording-fixture.mjs';

const SCRIPT = fileURLToPath(import.meta.url);

const REPO = path.resolve(path.dirname(SCRIPT), '..');

const BINDING = '__guanlanRecInput';

const FIRST_FRAME_TIMEOUT_MS = 45_000;

const GAP_THRESHOLD_MS = 3000;

const USAGE = `观澜录制（原始录制器）

用法：
  node scripts/recording-driver.mjs [选项]

选项：
  --fixture                 临时小夹具 + guanlan scan/serve + 无头 Chrome（默认）
  --workspace <目录>        改用指定目录（会先复制到临时目录，不改动原目录）
  --url <地址>              用临时 profile 起 Chrome 打开已有地址
  --attach <端口>           挂载已开远程调试的浏览器或 WebView2
  --out <目录>              产物根目录（默认 reports/recordings）
  --format <jpeg|png>       帧格式（默认 jpeg）
  --quality <1-100>         jpeg 质量（默认 82）
  --max-width <像素>        帧宽上限（默认 1440）
  --max-height <像素>       帧高上限（默认 900）
  --every-nth <1-60>        每 n 帧取 1
  --tail-hold <秒>          末尾静止保留（默认 0.8）
  --idle-clamp <秒>         中段静止钳制（默认 1.5；0 表示不钳制）
  --keep <n>                保留最近 n 个会话（默认 10）
  --max-gb <n>              单会话录制体积上限（默认 2）
  --no-mp4                  不合成视频，只保留帧、ffconcat 与 viewer
  --no-hud                  不采集输入、不烧 HUD
  --clean-mp4               合成无 HUD 的纯净视频
  -h, --help                显示这份用法
`;

export class CdpClient {
  constructor(wsUrl) {
    this.socket = new WebSocket(wsUrl);
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
    this.ready = new Promise((resolve, reject) => {
      this.socket.addEventListener('open', () => resolve(), { once: true });
      this.socket.addEventListener('error', () => reject(new Error('CDP 连接失败')), { once: true });
    });
    this.socket.addEventListener('message', ({ data }) => {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(message.error.message));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        for (const handler of this.handlers.get(message.method) ?? []) {
          try {
            handler(message.params);
          } catch {}
        }
      }
    });
    this.socket.addEventListener('close', () => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error('CDP 连接已关闭'));
      }
      this.pending.clear();
    });
  }

  on(method, handler) {
    const list = this.handlers.get(method) ?? [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  send(method, params = {}, timeoutMs = 10_000) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已关闭'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.socket.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async eval(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result?.exceptionDetails) {
      throw new Error(result.exceptionDetails.text ?? '页面求值失败');
    }
    return result?.result?.value;
  }

  close() {
    try {
      this.socket.close();
    } catch {}
  }
}

function probeFfmpeg() {
  return spawnSync('ffmpeg', ['-version'], { timeout: 5000, windowsHide: true }).status === 0;
}

function probeFfprobe() {
  return spawnSync('ffprobe', ['-version'], { timeout: 5000, windowsHide: true }).status === 0;
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${file} 退出码 ${code}\n${stderr.slice(-2000)}`));
    });
  });
}

async function probeVideo(videoPath, expected) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'json',
      videoPath,
    ],
    { timeout: 20_000, windowsHide: true }
  );
  const parsed = JSON.parse(stdout);
  const duration = Number(parsed?.format?.duration ?? 0);
  const stream = parsed?.streams?.[0] ?? {};
  const width = Number(stream.width ?? 0);
  const height = Number(stream.height ?? 0);
  const problems = [];
  if (!Number.isFinite(duration) || duration < 0.5) problems.push(`时长 ${duration}`);
  if (width <= 0 || height <= 0) problems.push(`分辨率 ${width}x${height}`);
  if (expected?.width && width !== expected.width) problems.push(`宽度 ${width} ≠ ${expected.width}`);
  if (expected?.height && height !== expected.height) problems.push(`高度 ${height} ≠ ${expected.height}`);
  return { duration, width, height, problems };
}

export async function startRecording(options) {
  const outDir = path.resolve(REPO, options.outDir);
  const startedAt = new Date();
  let dirName = sessionDirName(startedAt);
  let suffix = 1;
  while (fs.existsSync(path.join(outDir, `${dirName}.assets`))) {
    suffix += 1;
    dirName = `${sessionDirName(startedAt)}-${suffix}`;
  }
  const sessionDir = path.join(outDir, `${dirName}.assets`);
  const videoPath = path.join(outDir, `${dirName}.mp4`);
  const framesDir = path.join(sessionDir, 'frames');
  const timelinePath = path.join(sessionDir, 'timeline.jsonl');

  if (options.mp4 && !probeFfmpeg()) {
    throw new Error('未探测到 ffmpeg：请安装后重试，或加 --no-mp4 只保留帧与 viewer');
  }
  const hasFfprobe = probeFfprobe();
  await fsp.mkdir(framesDir, { recursive: true });
  await fsp.writeFile(timelinePath, '', 'utf8');

  const warnings = [];
  const errors = [];
  const monoT0 = performance.now();
  let cdpOffset = null;
  const relativeMs = (cdpTimestamp) => {
    const now = performance.now() - monoT0;
    if (typeof cdpTimestamp === 'number' && Number.isFinite(cdpTimestamp)) {
      if (cdpOffset === null) cdpOffset = now - cdpTimestamp * 1000;
      return Math.round(cdpTimestamp * 1000 + cdpOffset);
    }
    return Math.round(now);
  };

  let app = null;
  let cdp = null;
  if (options.mode === 'fixture') {
    app = await prepareFixtureApp(options);
    const target = await waitForTarget(app.cdpPort, app.endpoint);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
  } else if (options.mode === 'url') {
    const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'guanlan-rec-profile-'));
    const launched = await launchBrowser(options.url, profileDir);
    const target = await waitForTarget(launched.port, options.url);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    app = {
      cdpPort: launched.port,
      endpoint: options.url,
      stop: async () => {
        await stopChild(launched.child);
        await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
      },
    };
  } else {
    const response = await fetch(`http://127.0.0.1:${options.attachPort}/json/list`, {
      signal: AbortSignal.timeout(3000),
    });
    const targets = await response.json();
    const target = pickPageTarget(targets);
    if (!target?.webSocketDebuggerUrl) throw new Error('没有可挂载的页面目标');
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    app = { cdpPort: options.attachPort, endpoint: target.url, stop: async () => {} };
  }

  await cdp.ready;
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');

  let frameCount = 0;
  let prevBase64 = null;
  let lastFrameT = null;
  let sessionBytes = 0;
  let stopped = false;
  let session = null;
  let requestStop = () => {};

  const appendEntry = async (entry) => {
    await fsp.appendFile(timelinePath, timelineLine(entry), 'utf8');
  };

  const recordError = (text) => {
    const trimmed = String(text).slice(0, 200);
    if (!trimmed) return;
    if (errors.length < 50) errors.push(trimmed);
    void appendEntry({ t: relativeMs(null), ev: 'error', text: trimmed });
  };

  cdp.on('Runtime.consoleAPICalled', (params) => {
    if (params?.type !== 'error' && params?.type !== 'assert') return;
    recordError((params.args ?? []).map((arg) => arg.value ?? arg.description ?? '').join(' '));
  });
  cdp.on('Runtime.exceptionThrown', (params) => {
    const details = params?.exceptionDetails;
    recordError(details?.exception?.description ?? details?.text ?? '');
  });
  cdp.on('Log.entryAdded', (params) => {
    if (params?.entry?.level !== 'error') return;
    recordError(params.entry.text ?? '');
  });

  if (options.hud) {
    await cdp.send('Runtime.addBinding', { name: BINDING });
    await cdp
      .send('Page.addScriptToEvaluateOnNewDocument', { source: INPUT_TELEMETRY_SOURCE })
      .catch(() => warnings.push('注入输入遥测失败'));
    await cdp.send('Runtime.evaluate', { expression: INPUT_TELEMETRY_SOURCE }).catch(() => {});
    cdp.on('Runtime.bindingCalled', (params) => {
      if (params?.name !== BINDING) return;
      let payload;
      try {
        payload = JSON.parse(String(params.payload ?? ''));
      } catch {
        return;
      }
      if (!payload || typeof payload.ev !== 'string') return;
      const entry = { t: relativeMs(null), ev: payload.ev };
      if (typeof payload.nx === 'number') entry.nx = payload.nx;
      if (typeof payload.ny === 'number') entry.ny = payload.ny;
      if (typeof payload.key === 'string') entry.key = payload.key;
      void appendEntry(entry);
    });
  }

  let resolveFirstFrame = () => {};
  const firstFrame = new Promise((resolve) => {
    resolveFirstFrame = resolve;
  });

  const ext = options.format === 'png' ? 'png' : 'jpg';

  cdp.on('Page.screencastFrame', async (params) => {
    const t = relativeMs(params?.metadata?.timestamp);
    const w = params?.metadata?.deviceWidth ?? 0;
    const h = params?.metadata?.deviceHeight ?? 0;
    const data = params?.data ?? '';
    try {
      if (lastFrameT !== null && t - lastFrameT > GAP_THRESHOLD_MS) {
        await appendEntry({ t: lastFrameT + 1, gap: true });
      }
      if (data && data !== prevBase64) {
        frameCount += 1;
        const name = `frames/f${String(frameCount).padStart(6, '0')}.${ext}`;
        const buffer = Buffer.from(data, 'base64');
        await fsp.writeFile(path.join(sessionDir, name), buffer);
        await appendEntry({ t, f: name, w, h });
        prevBase64 = data;
        lastFrameT = t;
        sessionBytes += buffer.length;
        if (sessionBytes > options.maxGb * 1024 ** 3) {
          warnings.push('达到单会话体积上限，自动停止录制');
          requestStop('quota');
        } else {
          resolveFirstFrame(true);
        }
      } else {
        await appendEntry({ t, f: null, same: true, w, h });
        if (lastFrameT === null) lastFrameT = t;
      }
    } catch (error) {
      warnings.push(`帧写入失败：${error instanceof Error ? error.message : String(error)}`);
    } finally {
      try {
        await cdp.send('Page.screencastFrameAck', { sessionId: params?.sessionId });
      } catch {}
    }
  });

  await cdp.send('Page.startScreencast', {
    format: options.format,
    ...(options.format === 'jpeg' ? { quality: options.quality } : {}),
    maxWidth: options.maxWidth,
    maxHeight: options.maxHeight,
    everyNthFrame: options.everyNth,
  });

  const healthy = await Promise.race([
    firstFrame,
    new Promise((resolve) => setTimeout(() => resolve(false), FIRST_FRAME_TIMEOUT_MS)),
  ]);
  if (!healthy) warnings.push('45 秒内没有收到任何帧');

  const finalize = async (reason) => {
    stopped = true;
    await cdp.send('Page.stopScreencast').catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 200));

    const timelineText = await fsp.readFile(timelinePath, 'utf8').catch(() => '');
    const entries = parseTimeline(timelineText);
    const firstFrameEntry = entries.find((entry) => typeof entry.f === 'string');
    let dims = { width: 1440, height: 900 };
    if (firstFrameEntry) {
      const buffer = await fsp.readFile(path.join(sessionDir, firstFrameEntry.f)).catch(() => null);
      const size = buffer ? imageSize(buffer) : null;
      if (size) dims = { width: size.width, height: size.height };
    }
    const targetWidth = evenCeil(dims.width);
    const targetHeight = evenCeil(dims.height);
    const schedule = remapTimeline(entries, {
      tailHoldMs: options.tailHold * 1000,
      maxIdleMs: options.idleClamp * 1000,
    });

    let ffconcat = null;
    let mp4 = null;
    let mp4Verified = false;
    let videoDuration = null;
    let hudFile = null;
    if (schedule.frames.length > 0) {
      ffconcat = buildFfconcat(schedule);
      await fsp.writeFile(path.join(sessionDir, 'frames.ffconcat'), ffconcat, 'utf8');
      if (options.mp4 && probeFfmpeg()) {
        if (options.hud && !options.cleanMp4) {
          const ass = buildHudAss(schedule, { width: targetWidth, height: targetHeight });
          await fsp.writeFile(path.join(sessionDir, 'hud.ass'), ass, 'utf8');
          hudFile = 'hud.ass';
        }
        const args = buildFfmpegArgs(targetWidth, targetHeight, 'frames.ffconcat', 'video.mp4', {
          assFile: hudFile,
        });
        try {
          await execFileAsync('ffmpeg', args, {
            timeout: 120_000,
            cwd: sessionDir,
            windowsHide: true,
          });
          if (hasFfprobe) {
            const check = await probeVideo(path.join(sessionDir, 'video.mp4'), {
              width: targetWidth,
              height: targetHeight,
            });
            videoDuration = check.duration;
            mp4Verified = check.problems.length === 0;
            if (!mp4Verified) warnings.push(`视频校验未通过：${check.problems.join('；')}`);
          } else {
            warnings.push('未探测到 ffprobe，视频未校验');
          }
          mp4 = 'video.mp4';
        } catch (error) {
          warnings.push(`ffmpeg 合成失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } else {
      warnings.push('没有任何帧，未生成视频');
    }

    const endedAt = new Date();
    session = {
      owner: SESSION_OWNER,
      name: dirName,
      reason,
      startedAt: startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      mode: options.mode,
      target: { url: app?.endpoint ?? null },
      frameCount,
      totalMs: relativeMs(null),
      outputs: {
        mp4,
        mp4Verified,
        videoDuration,
        ffconcat: ffconcat !== null,
        hud: hudFile,
        viewer: 'viewer.html',
        timeline: 'timeline.jsonl',
        frames: frameCount,
      },
      warnings,
      errors,
    };

    cdp.close();
    await app?.stop?.().catch(() => {});

    await fsp.writeFile(
      path.join(sessionDir, 'viewer.html'),
      buildViewerHtml(entries, {
        name: dirName,
        summary: `${options.mode} · ${frameCount} 帧 · ${(session.totalMs / 1000).toFixed(1)}s${
          errors.length ? ` · ${errors.length} 个错误` : ''
        }`,
      }),
      'utf8'
    );
    await fsp.writeFile(
      path.join(sessionDir, 'session.json'),
      `${JSON.stringify(session, null, 2)}\n`,
      'utf8'
    );
    if (mp4) {
      await fsp.copyFile(path.join(sessionDir, 'video.mp4'), videoPath).catch(() => {});
    }

    try {
      const names = await fsp.readdir(outDir);
      const doomed = prunePlan(names, options.keep, (stem) => {
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(outDir, `${stem}.assets`, 'session.json'), 'utf8')
          );
          return parsed?.owner === SESSION_OWNER;
        } catch {
          return false;
        }
      });
      for (const name of doomed) {
        if (path.join(outDir, name) === sessionDir || name === `${dirName}.mp4`) continue;
        await fsp.rm(path.join(outDir, name), { recursive: true, force: true }).catch(() => {});
      }
    } catch {}

    return session;
  };

  const stop = async (reason = 'api') => {
    if (session) return session;
    if (stopped) return session;
    return finalize(reason);
  };
  requestStop = (reason) => {
    void stop(reason);
  };

  return {
    cdpPort: app.cdpPort,
    endpoint: app.endpoint,
    sessionDir,
    videoPath,
    options,
    healthy,
    stop,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }
  process.stdout.write(`录制开始 · 模式 ${options.mode}\n`);
  const recording = await startRecording(options);
  process.stdout.write(`session: ${recording.sessionDir}\n`);
  process.stdout.write('按 Ctrl+C 结束录制\n');
  process.on('SIGINT', () => {
    void recording.stop('sigint').then((session) => {
      process.stdout.write(
        `录制结束 · ${session.frameCount} 帧 · 输出 ${session.outputs.mp4 ?? '（无 mp4）'}\n`
      );
      process.exitCode = session.errors.length > 0 ? 1 : 0;
    });
  });
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT);

if (invokedDirectly) {
  main().catch((error) => {
    console.error(`录制失败：${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}

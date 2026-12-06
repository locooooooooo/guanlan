import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, pickPageTarget, validateScenario } from './recording-core.mjs';
import { CdpClient, startRecording } from './recording-driver.mjs';

const SCRIPT = fileURLToPath(import.meta.url);

const REPO = path.resolve(path.dirname(SCRIPT), '..');

const SCENARIO_DIR = path.join(REPO, 'scripts', 'recording-scenarios');

const DEFAULT_TIMEOUT_MS = 20_000;

const KEY_CODES = {
  Enter: 13,
  Escape: 27,
  Tab: 9,
  Backspace: 8,
  Delete: 46,
  ArrowUp: 38,
  ArrowDown: 40,
  ArrowLeft: 37,
  ArrowRight: 39,
  Home: 36,
  End: 35,
  PageUp: 33,
  PageDown: 34,
  ' ': 32,
};

const MODIFIER_BITS = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

const USAGE = `观澜录制测试（场景运行器）

用法：
  npm run record -- --scenario <名称> [选项]

场景放在 scripts/recording-scenarios/<名称>.mjs。

选项（除 --scenario 外同原始录制器）：
  --fixture                 临时小夹具 + guanlan scan/serve + 无头 Chrome（默认）
  --workspace <目录>        改用指定目录（先复制到临时目录，不改动原目录）
  --url <地址>              用临时 profile 起 Chrome 打开已有地址
  --attach <端口>           挂载已开远程调试的浏览器或 WebView2
  --out <目录>              产物根目录（默认 reports/recordings）
  --keep <n>                保留最近 n 个会话（默认 10）
  --no-mp4                  不合成视频
  --no-hud                  不采集输入、不烧 HUD
  -h, --help                显示这份用法
`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function modifierMask(parts) {
  return parts.reduce((mask, part) => mask | (MODIFIER_BITS[part] ?? 0), 0);
}

export function parseKeySpec(spec) {
  const parts = String(spec)
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean);
  const key = parts.pop();
  if (!key) throw new Error(`无法解析按键：${spec}`);
  const modifiers = modifierMask(parts);
  const upper = key.length === 1 ? key.toUpperCase() : key;
  const code =
    key.length === 1
      ? /[a-zA-Z]/.test(key)
        ? `Key${upper}`
        : /[0-9]/.test(key)
          ? `Digit${key}`
          : key
      : key;
  return {
    key: key === 'Space' ? ' ' : key,
    code,
    modifiers,
    windowsVirtualKeyCode: KEY_CODES[key] ?? (key.length === 1 ? upper.charCodeAt(0) : 0),
  };
}

async function waitFor(cdp, predicate, label, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await cdp.eval(predicate);
      if (value) return value;
    } catch {}
    await sleep(150);
  }
  throw new Error(`等待超时（${label}）`);
}

function selectorLiteral(selector) {
  return JSON.stringify(String(selector));
}

async function centerOf(cdp, selector, timeoutMs) {
  const value = await waitFor(
    cdp,
    `
      const el = document.querySelector(${selectorLiteral(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return null;
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    `,
    `元素可见 ${selector}`,
    timeoutMs
  );
  return value;
}

async function centerOfText(cdp, text, timeoutMs) {
  const value = await waitFor(
    cdp,
    `
      const needle = ${JSON.stringify(String(text))};
      const nodes = [...document.querySelectorAll('button, [role="tab"], [role="button"], a, [data-calendar-day-cell], [data-contrib-cell]')];
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 8 && rect.height > 8 && rect.bottom > 0 && rect.top < innerHeight;
      };
      const hit = nodes.find((el) => {
        if (!visible(el)) return false;
        const label = (el.getAttribute('aria-label') || '').trim();
        const own = (el.textContent || '').trim();
        return label.includes(needle) || own === needle || own.includes(needle);
      });
      if (!hit) return null;
      hit.scrollIntoView({ block: 'center', inline: 'center' });
      const rect = hit.getBoundingClientRect();
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    `,
    `可见文本 ${text}`,
    timeoutMs
  );
  return value;
}

async function clickAt(cdp, x, y) {
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    clickCount: 1,
  });
}

async function pressKey(cdp, spec) {
  const parsed = parseKeySpec(spec);
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: parsed.key,
    code: parsed.code,
    windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
    nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
    modifiers: parsed.modifiers,
  });
  await cdp.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: parsed.key,
    code: parsed.code,
    windowsVirtualKeyCode: parsed.windowsVirtualKeyCode,
    nativeVirtualKeyCode: parsed.windowsVirtualKeyCode,
    modifiers: parsed.modifiers,
  });
}

async function typeInto(cdp, selector, text) {
  await waitFor(
    cdp,
    `
      const el = document.querySelector(${selectorLiteral(selector)});
      if (!el) return null;
      el.focus();
      return document.activeElement === el;
    `,
    `输入框可聚焦 ${selector}`
  );
  await cdp.send('Input.insertText', { text: String(text) });
}

async function scrollBy(cdp, deltaY) {
  const center = await cdp.eval(`
    return { x: innerWidth / 2, y: innerHeight / 2 };
  `);
  await cdp.send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: center.x,
    y: center.y,
    deltaX: 0,
    deltaY,
  });
}

async function runAssertions(cdp, step) {
  if (step.expect) {
    const ok = await cdp.eval(`return Boolean(document.querySelector(${selectorLiteral(step.expect)}));`);
    if (!ok) throw new Error(`断言失败：找不到 ${step.expect}`);
  }
  if (step.expectAbsent) {
    const ok = await cdp.eval(
      `return !document.querySelector(${selectorLiteral(step.expectAbsent)});`
    );
    if (!ok) throw new Error(`断言失败：仍存在 ${step.expectAbsent}`);
  }
  if (step.expectText) {
    const ok = await cdp.eval(
      `return (document.body.innerText || '').includes(${JSON.stringify(String(step.expectText))});`
    );
    if (!ok) throw new Error(`断言失败：正文不含「${step.expectText}」`);
  }
  if (typeof step.expectCount === 'number') {
    const selector = step.expect ?? '*';
    const count = await cdp.eval(
      `return document.querySelectorAll(${selectorLiteral(selector)}).length;`
    );
    if (count !== step.expectCount) {
      throw new Error(`断言失败：${selector} 数量 ${count} ≠ ${step.expectCount}`);
    }
  }
}

async function runStep(cdp, step) {
  const timeoutMs = step.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (step.click) {
    const target = step.click.startsWith('text:') ? null : step.click;
    const center = target
      ? await centerOf(cdp, target, timeoutMs)
      : await centerOfText(cdp, step.click.slice('text:'.length), timeoutMs);
    await clickAt(cdp, center.x, center.y);
    await sleep(step.settleMs ?? 250);
  }
  if (step.press) {
    await pressKey(cdp, step.press);
    await sleep(step.settleMs ?? 150);
  }
  if (step.type) {
    await typeInto(cdp, step.target, step.type);
    await sleep(step.settleMs ?? 150);
  }
  if (typeof step.scroll === 'number') {
    await scrollBy(cdp, step.scroll);
    await sleep(step.settleMs ?? 200);
  }
  if (typeof step.sleep === 'number') {
    await sleep(step.sleep);
  }
  if (step.waitFor) {
    await waitFor(
      cdp,
      `return Boolean(document.querySelector(${selectorLiteral(step.waitFor)}));`,
      `元素 ${step.waitFor}`,
      timeoutMs
    );
  }
  await runAssertions(cdp, step);
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (!options.scenario) {
    const available = fs.existsSync(SCENARIO_DIR)
      ? fs.readdirSync(SCENARIO_DIR).filter((name) => name.endsWith('.mjs')).map((name) => name.slice(0, -4))
      : [];
    throw new Error(`缺少 --scenario。可用场景：${available.join('、') || '（无）'}`);
  }
  const scenarioPath = path.join(SCENARIO_DIR, `${options.scenario}.mjs`);
  if (!fs.existsSync(scenarioPath)) throw new Error(`找不到场景 ${scenarioPath}`);
  const scenario = validateScenario((await import(pathToFileURL(scenarioPath).href)).default);

  process.stdout.write(`场景 ${scenario.name} · 模式 ${options.mode}\n`);
  const recording = await startRecording(options);
  const results = [];
  let consoleErrors = [];

  try {
    const targetsResponse = await fetch(`http://127.0.0.1:${recording.cdpPort}/json/list`, {
      signal: AbortSignal.timeout(3000),
    });
    const targets = await targetsResponse.json();
    const target =
      pickPageTarget(targets, recording.endpoint) ??
      pickPageTarget(targets) ??
      null;
    if (!target?.webSocketDebuggerUrl) throw new Error('找不到可驱动的页面目标');
    const cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await waitFor(cdp, `return document.readyState === 'complete' && Boolean(document.body);`, '页面就绪');

    for (const step of scenario.steps) {
      const startedAt = Date.now();
      try {
        await runStep(cdp, step);
        results.push({ label: step.label, ok: true, ms: Date.now() - startedAt });
        process.stdout.write(`  ok   ${step.label}（${Date.now() - startedAt}ms）\n`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ label: step.label, ok: false, ms: Date.now() - startedAt, error: message });
        process.stdout.write(`  FAIL ${step.label}：${message}\n`);
      }
      await sleep(120);
    }
    cdp.close();
  } finally {
    const session = await recording.stop('scenario-done');
    consoleErrors = session.errors ?? [];
    const failed = results.filter((item) => !item.ok);
    const summary = {
      scenario: scenario.name,
      mode: options.mode,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      frames: session.frameCount,
      video: session.outputs.mp4 ? path.join(recording.sessionDir, session.outputs.mp4) : null,
      videoVerified: session.outputs.mp4Verified,
      videoDurationSec: session.outputs.videoDuration,
      consoleErrors: consoleErrors.length,
      consoleErrorSamples: consoleErrors.slice(0, 5),
      steps: results,
      failed: failed.length,
      warnings: session.warnings ?? [],
    };
    await fsp.writeFile(
      path.join(recording.sessionDir, 'summary.json'),
      `${JSON.stringify(summary, null, 2)}\n`,
      'utf8'
    );
    process.stdout.write(
      `\n摘要：${results.length} 步，失败 ${failed.length}，帧 ${session.frameCount}，视频 ${
        session.outputs.mp4 ?? '（无）'
      }\n${recording.sessionDir}\n`
    );
    const consoleCleanFailure = scenario.consoleClean && consoleErrors.length > 0;
    return failed.length > 0 || consoleCleanFailure ? 1 : 0;
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT);

if (invokedDirectly) {
  main()
    .then((code) => {
      process.exitCode = code ?? 0;
    })
    .catch((error) => {
      console.error(`录制测试失败：${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}

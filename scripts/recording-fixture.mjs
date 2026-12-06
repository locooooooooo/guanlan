import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(import.meta.url);

const REPO = path.resolve(path.dirname(SCRIPT), '..');

const EXE = path.join(REPO, 'native', 'target', 'release', 'guanlan.exe');

const DIST = path.join(REPO, 'dist');

const BROWSER_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
].filter(Boolean);

const FIXTURE_MTIME_BASE = Date.parse('2026-11-20T09:00:00+08:00');

const FIXTURE_FILES = [
  {
    rel: '01-产品需求/需求蓝图.md',
    dayOffset: 0,
    body: [
      '# 需求蓝图',
      '',
      '愿景：把项目记录做成可回看的时间线。',
      '',
      '[P1 - 待确认] 首页先呈现哪一类变化',
      '决定：___',
      '确认人：___',
      '',
      '核心结论：先呈现阻塞后续工作的决定。',
    ].join('\n'),
  },
  {
    rel: '01-产品需求/交付清单.md',
    dayOffset: 1,
    body: ['# 交付清单', '', '- [x] 首页晨报', '- [ ] 每日脉络日历', '- [ ] 贡献热力图'].join('\n'),
  },
  {
    rel: '02-方案设计/联动方案.md',
    dayOffset: 2,
    body: [
      '# 联动方案',
      '',
      '字段映射见 [字段映射表](../03-数据规范/字段映射表.md)。',
      '',
      '[P1 - 待确认] 字段口径是否冻结第三版',
      '决定：___',
      '确认人：___',
    ].join('\n'),
  },
  {
    rel: '02-方案设计/架构取舍.md',
    dayOffset: 3,
    body: ['# 架构取舍', '', '核心结论：读服务与索引同进程，写路径单线程排队。'].join('\n'),
  },
  {
    rel: '03-数据规范/字段映射表.md',
    dayOffset: 4,
    body: ['# 字段映射表', '', '定义 BOM 字段与图纸属性的统一口径。', '', '核心结论：口径已冻结。'].join('\n'),
  },
  {
    rel: '03-数据规范/坐标规范.md',
    dayOffset: 5,
    body: ['# 坐标规范', '', '世界坐标以主干为原点，日期卡走左轨。'].join('\n'),
  },
  {
    rel: '03-数据规范/样例数据.csv',
    dayOffset: 6,
    body: ['名称,数量,单位', '支架,12,件', '螺栓,48,个'].join('\n'),
  },
  {
    rel: '04-会议纪要/纪要-01.md',
    dayOffset: 7,
    body: ['# 会议纪要 01', '', '议题：首页只显示一件事是否够用。', '', '结论：先按单焦气泡试运行，再评估。'].join('\n'),
  },
  {
    rel: '04-会议纪要/纪要-02.md',
    dayOffset: 8,
    body: ['# 会议纪要 02', '', '议题：拍板回写的冲突处理。', '', '结论：冲突不覆盖，存草案。'].join('\n'),
  },
  {
    rel: '05-验收报告/验收记录.md',
    dayOffset: 9,
    body: ['# 验收记录', '', '- 晨报可见', '- 气泡可逐条推进', '- 日历可选日'].join('\n'),
  },
  {
    rel: '05-验收报告/示意图.svg',
    dayOffset: 9,
    body: [
      '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180">',
      '  <rect width="320" height="180" fill="#F4F1EA"/>',
      '  <circle cx="90" cy="90" r="46" fill="#6F7CF0" opacity="0.75"/>',
      '  <rect x="160" y="52" width="130" height="76" rx="10" fill="#D6A15B" opacity="0.8"/>',
      '</svg>',
    ].join('\n'),
  },
];

export function findBrowser() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  throw new Error('找不到 Chrome 或 Edge：设置 CHROME_PATH，或安装其中任意一个');
}

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error('无法分配端口'))));
    });
  });
}

export function fixtureWorkspace(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  for (const file of FIXTURE_FILES) {
    const full = path.join(targetDir, ...file.rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, `${file.body}\n`, 'utf8');
    const stamp = new Date(FIXTURE_MTIME_BASE + file.dayOffset * 86_400_000);
    fs.utimesSync(full, stamp, stamp);
  }
  return targetDir;
}

export function requireGuanlanExe() {
  if (!fs.existsSync(EXE)) {
    throw new Error(
      `找不到 ${EXE}：先在 native/ 执行 cargo build --release --locked -p guanlan-service`
    );
  }
  return EXE;
}

function runOnce(exe, args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
      if (code === 0) resolve(stdout);
      else reject(new Error(`guanlan ${args.join(' ')} 退出码 ${code}\n${stderr}${stdout}`));
    });
  });
}

export async function scanWorkspace(exe, workspace, env) {
  return runOnce(exe, ['scan', '--root', workspace], env);
}

export async function startServe(exe, workspace, env) {
  const child = spawn(exe, ['serve', '--root', workspace, '--watch'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const endpoint = await new Promise((resolve, reject) => {
    let stderr = '';
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (line.startsWith('GUANLAN_ENDPOINT=')) {
        resolve(line.slice('GUANLAN_ENDPOINT='.length).trim());
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.once('exit', (code) => reject(new Error(`guanlan serve 提前退出 ${code}\n${stderr}`)));
  });
  return { child, endpoint };
}

export async function launchBrowser(url, profileDir) {
  const browser = findBrowser();
  const port = await freePort();
  const child = spawn(
    browser,
    [
      '--headless=new',
      '--disable-gpu',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,900',
      '--force-device-scale-factor=1',
      '--force-color-profile=srgb',
      '--hide-scrollbars',
      url,
    ],
    { stdio: 'ignore', windowsHide: true }
  );
  return { child, port };
}

export async function waitForTarget(port, urlPrefix, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
        signal: AbortSignal.timeout(1500),
      });
      const targets = await response.json();
      const match = targets.find(
        (item) => item.type === 'page' && String(item.url || '').startsWith(urlPrefix)
      );
      if (match?.webSocketDebuggerUrl) return match;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`等待浏览器调试目标超时：${urlPrefix}`);
}

export async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
    setTimeout(resolve, 3000);
  });
}

export async function prepareFixtureApp(options) {
  const base = await fsp.mkdtemp(path.join(os.tmpdir(), 'guanlan-rec-'));
  const dataDir = path.join(base, 'data');
  const profileDir = path.join(base, 'chrome');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });

  const workspace = path.join(base, 'workspace');
  if (options.workspace) {
    await fsp.cp(options.workspace, workspace, { recursive: true });
  } else {
    fixtureWorkspace(workspace);
  }

  const exe = requireGuanlanExe();
  const env = {
    ...process.env,
    GUANLAN_DATA_DIR: dataDir,
    GUANLAN_DIST_DIR: DIST,
  };
  await scanWorkspace(exe, workspace, env);
  const serve = await startServe(exe, workspace, env);
  const browser = await launchBrowser(serve.endpoint, profileDir);
  await waitForTarget(browser.port, serve.endpoint);

  return {
    base,
    workspace,
    endpoint: serve.endpoint,
    cdpPort: browser.port,
    env,
    async stop() {
      await stopChild(browser.child);
      await stopChild(serve.child);
      await fsp.rm(base, { recursive: true, force: true }).catch(() => {});
    },
  };
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(SCRIPT);

if (invokedDirectly) {
  console.error('recording-fixture.mjs 是库模块，由 recording-driver.mjs / recording-run.mjs 使用');
  process.exitCode = 2;
}

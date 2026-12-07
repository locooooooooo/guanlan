import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_NAME = process.platform === 'win32' ? 'guanlan.exe' : 'guanlan';

function resolveGuanlanBin() {
  if (process.env.GUANLAN_BIN && fs.existsSync(process.env.GUANLAN_BIN)) {
    return process.env.GUANLAN_BIN;
  }
  const candidates = [
    path.join(REPO_ROOT, 'native', 'target', 'debug', BIN_NAME),
    path.join(REPO_ROOT, 'native', 'target', 'release', BIN_NAME),
  ].filter((p) => fs.existsSync(p));
  if (candidates.length === 0) {
    throw new Error(`未找到观澜可执行文件：请先在 native/ 构建 guanlan-cli (${BIN_NAME})`);
  }
  candidates.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
  return candidates[0];
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (e) {
      lastErr = e;
    }
    await sleep(intervalMs);
  }
  throw new Error(`等待超时 (${label}): ${lastErr ? lastErr.message : 'returned falsy'}`);
}

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function httpJson(endpoint, method, reqPath, body = null, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(reqPath, endpoint);
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      Accept: 'application/json',
      ...extraHeaders,
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: url.pathname + url.search,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode ?? 0, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

class McpClient {
  constructor(bin, worktreeDir, dataDir, label) {
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.stderrLines = [];
    this.child = spawn(bin, ['mcp', '--workspace', 'auto', '--mode', 'collaborate'], {
      cwd: worktreeDir,
      env: { ...process.env, GUANLAN_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      const entry = this.pending.get(msg.id);
      if (entry) {
        this.pending.delete(msg.id);
        entry.resolve(msg);
      }
    });
    const errRl = readline.createInterface({ input: this.child.stderr });
    errRl.on('line', (line) => this.stderrLines.push(line));
  }

  rpc(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`[${this.label}] RPC ${method} 超时; stderr=${this.stderrLines.join(' | ')}`));
      }, 15000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const resp = await this.rpc('tools/call', { name, arguments: args });
    return resp;
  }

  async close() {
    try {
      this.child.stdin.end();
    } catch {
    }
    await new Promise((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      const t = setTimeout(() => {
        try {
          this.child.kill();
        } catch {
        }
        resolve();
      }, 2000);
      this.child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
}

class SseWatcher {
  constructor(endpoint) {
    this.events = [];
    this.rl = null;
    this.req = http.get(new URL('/api/v1/stream', endpoint), (res) => {
      res.on('error', () => {});
      let currentEvent = 'message';
      let dataLines = [];
      const rl = readline.createInterface({ input: res });
      this.rl = rl;
      rl.on('error', () => {});
      rl.on('line', (line) => {
        if (line === '') {
          if (dataLines.length > 0) {
            const raw = dataLines.join('\n');
            let parsed = raw;
            try {
              parsed = JSON.parse(raw);
            } catch {
            }
            this.events.push({ event: currentEvent, data: parsed });
          }
          currentEvent = 'message';
          dataLines = [];
          return;
        }
        if (line.startsWith('event:')) {
          currentEvent = line.slice(6).trim();
        } else if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).trim());
        }
      });
    });
    this.req.on('error', () => {});
  }

  close() {
    try {
      this.rl?.close();
    } catch {
    }
    try {
      this.req.destroy();
    } catch {
    }
  }
}

async function yieldAllRegisteredInstances(dataDir) {
  const regPath = path.join(dataDir, 'runtime.json');
  const secPath = path.join(dataDir, 'runtime.secret');
  if (!fs.existsSync(regPath) || !fs.existsSync(secPath)) return;
  const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
  const secret = fs.readFileSync(secPath, 'utf8').trim();
  for (const inst of reg.instances || []) {
    try {
      await httpJson(inst.endpoint, 'POST', '/api/v1/runtime/yield-headless', {}, {
        'X-Guanlan-Runtime-Secret': secret,
      });
    } catch {
    }
  }
}

async function main() {
  const bin = resolveGuanlanBin();
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'guanlan-smoke-wt-'));
  const repoDir = path.join(tempBase, 'repo');
  const wtClaude = path.join(tempBase, 'wt-claude');
  const wtCodex = path.join(tempBase, 'wt-codex');
  const dataDir = path.join(tempBase, 'data');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  let mcpClaude = null;
  let mcpCodex = null;
  let sse = null;

  try {
    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'user.email', 'smoke@guanlan.local']);
    runGit(repoDir, ['config', 'user.name', 'GuanLan Smoke']);

    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# GuanLan Worktree Smoke\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'AGENTS.md'),
      '# 项目长期记忆\n\n## 架构与工程决策\n- 现行规则：统一由 runtime.json 动态发现服务\n- ~~已废止规则：禁止使用固定 39120 端口~~\n',
      'utf8',
    );
    fs.writeFileSync(path.join(repoDir, 'docs', 'spec.md'), '# 规范 v1\n\n初始约定。\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'init v1']);

    execFileSync(bin, ['scan', '--root', repoDir], {
      env: { ...process.env, GUANLAN_DATA_DIR: dataDir },
      stdio: 'inherit',
    });

    await sleep(30);
    fs.writeFileSync(path.join(repoDir, 'docs', 'spec.md'), '# 规范 v2\n\n已更新第二版基线。\n', 'utf8');
    runGit(repoDir, ['add', '.']);
    runGit(repoDir, ['commit', '-m', 'update v2']);

    execFileSync(bin, ['scan', '--root', repoDir], {
      env: { ...process.env, GUANLAN_DATA_DIR: dataDir },
      stdio: 'inherit',
    });

    runGit(repoDir, ['worktree', 'add', '-b', 'feat/claude', wtClaude, 'HEAD']);
    runGit(repoDir, ['worktree', 'add', '-b', 'feat/codex', wtCodex, 'HEAD']);

    [mcpClaude, mcpCodex] = [
      new McpClient(bin, wtClaude, dataDir, 'wt-claude'),
      new McpClient(bin, wtCodex, dataDir, 'wt-codex'),
    ];

    const [initA, initB] = await Promise.all([
      mcpClaude.rpc('initialize', { protocolVersion: '2024-11-05' }),
      mcpCodex.rpc('initialize', { protocolVersion: '2024-11-05' }),
    ]);
    assert.equal(initA.result.serverInfo.name, 'guanlan-mcp');
    assert.equal(initB.result.serverInfo.name, 'guanlan-mcp');

    const [listA, listB] = await Promise.all([
      mcpClaude.rpc('tools/list'),
      mcpCodex.rpc('tools/list'),
    ]);
    assert.equal(listA.result.tools.length, 9, 'collaborate 默认必须暴露 9 工具');
    assert.equal(listB.result.tools.length, 9);
    assert.ok(!listA.result.tools.some((t) => t.name === 'guanlan.resolve_decision'));

    const regPath = path.join(dataDir, 'runtime.json');
    const reg = await waitFor(
      () => {
        if (!fs.existsSync(regPath)) return null;
        const parsed = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        if (parsed.instances?.length === 1 && parsed.instances[0].workspaces?.length === 1) {
          return parsed;
        }
        return null;
      },
      { label: '单无头实例收敛' },
    );

    const firstInst = reg.instances[0];
    const sharedRootKey = firstInst.workspaces[0].root_key;
    assert.match(sharedRootKey, /^[0-9a-f]{16}$/);

    const workspaceDirs = fs
      .readdirSync(dataDir)
      .filter((name) => /^[0-9a-f]{16}$/.test(name));
    assert.deepEqual(
      workspaceDirs,
      [sharedRootKey],
      '多 Worktree 绝不允许生成第二份数据目录',
    );

    const filesResp = await httpJson(firstInst.endpoint, 'GET', '/api/v1/files?q=docs/spec.md', null, {
      'X-Guanlan-Root-Key': sharedRootKey,
    });
    assert.equal(filesResp.status, 200);
    const specFile = filesResp.json.items.find((f) => f.relative_path === 'docs/spec.md');
    assert.ok(specFile, '主仓索引中应存在 docs/spec.md');
    const staleRevV1 = `${specFile.file_id}_r1`;

    const createDisp = await httpJson(
      firstInst.endpoint,
      'POST',
      '/api/v1/dispatches',
      {
        title: '多 Worktree 协同验证单',
        goal_summary: '验证认领、权限闸门、换端口重连与漂移检测',
        target_platform: 'orca',
        file_paths: ['docs/spec.md'],
        directory_rules: ['docs/'],
      },
      { 'X-Guanlan-Root-Key': sharedRootKey },
    );
    assert.equal(createDisp.status, 201);
    const dispatchId = createDisp.json.dispatch.dispatch_id;
    assert.equal(dispatchId, 'DISP-001');

    const briefCall = await mcpClaude.callTool('guanlan.get_dispatch_brief', {
      dispatch_id: dispatchId,
    });
    assert.notEqual(briefCall.result?.isError, true);
    const brief = JSON.parse(briefCall.result.content[0].text);
    assert.equal(brief.dispatch.status, 'in_progress');
    assert.equal(brief.dispatch.branch, 'feat/claude');
    assert.ok(brief.constitution.rules.some((r) => r.includes('动态发现服务')));
    assert.ok(!brief.constitution.markdown.includes('已废止规则'));

    const denied = await mcpCodex.callTool('guanlan.resolve_decision', {
      statement_id: 'stmt_fake',
      decision: '越权拍板',
      confirmer: 'codex',
    });
    assert.equal(denied.error?.code, -32043, 'collaborate 模式必须硬拦截 resolve_decision');
    assert.ok(denied.error.message.includes('PERMISSION_DENIED_HITL_GATE'));

    const secret = fs.readFileSync(path.join(dataDir, 'runtime.secret'), 'utf8').trim();
    const yieldRes = await httpJson(
      firstInst.endpoint,
      'POST',
      '/api/v1/runtime/yield-headless',
      {},
      { 'X-Guanlan-Runtime-Secret': secret },
    );
    assert.equal(yieldRes.status, 200);

    await waitFor(
      () => {
        if (!fs.existsSync(regPath)) return true;
        const p = JSON.parse(fs.readFileSync(regPath, 'utf8'));
        return !p.instances.some((i) => i.instance_id === firstInst.instance_id);
      },
      { label: '旧无头实例释放注册表' },
    );

    const [reconnectA, reconnectB] = await Promise.all([
      mcpClaude.callTool('guanlan.list_pending_decisions', {}),
      mcpCodex.callTool('guanlan.list_pending_decisions', {}),
    ]);
    assert.notEqual(reconnectA.result?.isError, true, '重启后 wt-claude 必须无感重连');
    assert.notEqual(reconnectB.result?.isError, true, '重启后 wt-codex 必须无感重连');

    const newReg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(newReg.instances.length, 1);
    const newInst = newReg.instances[0];
    assert.notEqual(newInst.instance_id, firstInst.instance_id);

    sse = new SseWatcher(newInst.endpoint);
    await waitFor(() => sse.events.some((e) => e.event === 'hello'), { label: 'SSE hello' });

    const wtOnlyAbs = path.join(wtClaude, 'docs', 'wt-claude-only.md');
    fs.writeFileSync(wtOnlyAbs, '# Only in wt-claude\n', 'utf8');

    const reportCall = await mcpClaude.callTool('guanlan.report_dispatch_result', {
      dispatch_id: dispatchId,
      status: 'suspended_hitl',
      changed_paths: [{ path: wtOnlyAbs, change_kind: 'added' }],
      input_context_hashes: { 'docs/spec.md': staleRevV1 },
      blocker_note: 'Worktree 与主库存在未定边界',
      ai_recommendation: {
        recommended_option: '方案 A',
        candidates: ['方案 A', '方案 B'],
      },
    });
    assert.notEqual(reportCall.result?.isError, true);
    const reportBody = JSON.parse(reportCall.result.content[0].text);
    assert.equal(reportBody.dispatch.status, 'suspended_hitl');
    assert.equal(reportBody.dispatch.changed_paths[0].rel_path, 'docs/wt-claude-only.md');
    assert.equal(
      reportBody.dispatch.changed_paths[0].in_main_worktree,
      false,
      '未合入主库的新增文件必须诚实标为 in_main_worktree=false',
    );
    assert.equal(
      reportBody.dispatch.context_drift[0].drift_type,
      'stale_read',
      '传入早于基线的 v1 版本必须触发 stale_read 告警',
    );

    const sseDispatch = await waitFor(
      () =>
        sse.events.find(
          (e) =>
            e.event === 'dispatch.updated' &&
            e.data?.dispatch_id === dispatchId &&
            e.data?.status === 'suspended_hitl',
        ),
      { label: 'SSE dispatch.updated' },
    );
    assert.equal(sseDispatch.data.branch, 'feat/claude');
    assert.ok(
      String(sseDispatch.data.worktree_path).toLowerCase().includes('wt-claude'),
      `SSE 必须携带 worktree_path 归因，实得：${sseDispatch.data.worktree_path}`,
    );

    console.log(
      `[smoke-multi-worktree] PASS: root_key=${sharedRootKey}, old_port=${firstInst.endpoint}, new_port=${newInst.endpoint}, drift=stale_read, sse=dispatch.updated`,
    );
  } finally {
    if (sse) sse.close();
    if (mcpClaude) await mcpClaude.close();
    if (mcpCodex) await mcpCodex.close();
    await yieldAllRegisteredInstances(dataDir);
    await sleep(200);
    try {
      fs.rmSync(tempBase, { recursive: true, force: true });
    } catch {
    }
  }
}

main().catch((err) => {
  console.error('[smoke-multi-worktree] FAIL:', err);
  process.exit(1);
});

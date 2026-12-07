# MCP stdio 代理

`guanlan mcp` 让支持 MCP 的智能体读写观澜的工作区。它是一个**代理**：自己不开数据库、不扫目录、不维护另一套历史，只把工具与只读资源的调用转成对本地 `guanlan serve` 的 HTTP 请求。所有安全边界都建立在「代理从不直接读工作区文件」这一点上。

## 职责与事实来源

| 部分 | 职责 | 出处 |
| --- | --- | --- |
| 端点发现与路由 | `parse_mcp_cli_args` 与 `DynamicHttpBackend`：支持 `--endpoint`（`is_loopback_http_endpoint` 强校验回环）或 `--workspace <auto\|目录>` 经 `runtime.json` 探活、热挂载与 `spawn.lock` 无头自启汇聚。 | [`mcp/mod.rs`](../../native/crates/guanlan-service/src/mcp/mod.rs)、[`runtime/registry.rs`](../../native/crates/guanlan-service/src/runtime/registry.rs) |
| Worktree 归一与双根沙箱 | `resolve_workspace_target` 鉴别真实 Git Worktree（`commondir` + `worktrees` 父目录）并归一回主仓 `rootKey`（Submodule 绝不穿透父仓）；`remap_dual_root_path` 归一 Worktree 与主仓绝对路径。 | [`mcp/worktree.rs`](../../native/crates/guanlan-service/src/mcp/worktree.rs) |
| stdio 传输 | `serve_stdio` 逐行读 JSON-RPC 2.0，有响应就写一行；诊断只走 stderr。 | [`mcp/mod.rs`](../../native/crates/guanlan-service/src/mcp/mod.rs) |
| 消息分发 | `handle_message_with_mode` 与 `dispatch_request` 处理 `initialize`、`ping`、`tools/list`、`tools/call`、`resources/list`、`resources/templates/list`、`resources/read`，并执行三档权限双层拦截。 | [`mcp/mod.rs`](../../native/crates/guanlan-service/src/mcp/mod.rs) |
| HTTP 客户端 | `HttpBackend` 与 `DynamicHttpBackend` 手写最小 `TcpStream` HTTP/1.1 客户端（免疫代理劫持），动态模式每请求附带 `X-Guanlan-Root-Key` 并在断连时自动重连重试一次。 | [`mcp/mod.rs`](../../native/crates/guanlan-service/src/mcp/mod.rs) |
| 工具与资源清单 | `TOOL_NAMES`（10 工具保序）、`tool_definitions` 与 `resource_definitions`；内置协作规范模板见 [`skills/guanlan/SKILL.md`](../../skills/guanlan/SKILL.md)。 | [`mcp/mod.rs`](../../native/crates/guanlan-service/src/mcp/mod.rs) |
| 路径沙箱 | `validate_mcp_rel_path`、`validate_mcp_dir_prefix`、`is_sensitive_secret_path`。 | [`storage/sandbox.rs`](../../native/crates/guanlan-core/src/storage/sandbox.rs)、[`application/context.rs`](../../native/crates/guanlan-core/src/application/context.rs) |
| 宿主配置与 Skill 安装 | `mcp_host_config` 替 6 大宿主合并配置并支持生命周期 Hook（`.claude/settings.local.json` / `.cursor/hooks.json`）无损挂载与精准卸载（`include_hooks` / `uninstall_hooks`）；`mcp_install_skill`（`POST /api/v1/mcp/install-skill`）受控写入 `.claude/skills/guanlan/SKILL.md` 或 `.agents/skills/guanlan/SKILL.md`。 | [`http/mod.rs`](../../native/crates/guanlan-service/src/http/mod.rs) |
| 结构化代理 CLI 与原生 Hook | `guanlan agent <cmd>`（7 个数据子命令 + `watch-bridge` 自动唤醒订阅 + `hook <session-start\|notification-idle\|stop>` Fail-Open 生命周期引擎），共用 `DynamicHttpBackend` 与双根沙箱，绝不直读工作区或 SQLite。 | [`agent/mod.rs`](../../native/crates/guanlan-service/src/agent/mod.rs)、[`agent/hook.rs`](../../native/crates/guanlan-service/src/agent/hook.rs) |

## 运行路径

### 启动

`guanlan mcp` 调用 `run` 并解析 `--endpoint` / `GUANLAN_ENDPOINT` 或 `--workspace <auto|目录>`（含 `--exact-root`、`--no-auto-spawn`、`--mode <readonly|collaborate|privileged>`）。均缺失时向 stderr 打一行错误包络并以 1 退出，参数非法以 2 退出；显式端点同样只接受本地回环 `http://(127.0.0.1|localhost|[::1]):<port>`。在 `--workspace` 模式下，先解析主仓权威 `rootKey`，再按「`runtime.json` 精确命中 + 防伪探活 → 已有实例热挂载 `ensure-mounted` → 争抢 `runtime.spawn.lock` 静默自启无头服务」三级发现接通服务。

### 一次工具调用

1. 客户端写一行 `{"jsonrpc":"2.0","id":…,"method":"tools/call","params":{…}}`。
2. `dispatch_request` 按 `TOOL_NAMES` 找到工具，未知名返回 -32602；再核验 `McpPermissionMode::allows_tool`——越权直接返回 `-32043`（`PERMISSION_DENIED_HITL_GATE` / `PERMISSION_DENIED_READONLY_MODE`）且不发任何 HTTP 请求。
3. 工具函数做参数校验与沙箱校验，然后经 `HttpBackend` / `DynamicHttpBackend` 发请求。每个请求一条连接（`Connection: close`），连接超时 5 秒，读写超时 20 秒，响应体上限 16 MiB。
4. 成功结果包成一个 `text` 内容块；失败包成带 `isError: true` 的结果。**工具级失败不断协议。**

提交类工具拿到 202 后轮询 `GET /api/v1/jobs/{id}`：每 300 毫秒一次，至多 33 次，约 10 秒封顶。超时如实报告「仍在进行中」，不冒充终态。

### 协议面

- `initialize` 回显客户端的 `protocolVersion`，没给时钉 `2024-11-05`；`serverInfo` 是 `guanlan-mcp` 加 crate 版本。
- 通知（没有 `id` 的消息）不回。对端发来的响应帧忽略。
- 未知方法 -32601，消息不是对象或缺字段 -32600，JSON 解析失败 -32700。

## 工具与权限闸门

代理支持三档权限 `--mode <readonly|collaborate|privileged>`（默认与环境变量 `GUANLAN_MCP_MODE` 缺省均为 `collaborate`），采用 `tools/list` 过滤 + `tools/call` `-32043` 硬拦截双层防线：

| 序号 | 工具 | 权限（`ro` / `collab` / `priv`） | 转发到 / 说明 |
| --- | --- | --- | --- |
| 0 | `guanlan.read_artifact` | 全允许 | `GET /files?q=` + `GET /revisions/{id}/content`（UTF-8 按 256 KiB 截断；413 回退 `raw=1`；PDF 只返回 `raw_url`） |
| 1 | `guanlan.propose_revision` | 禁 / 允 / 允 | `POST /revision-proposals` + 轮询（写独立草案分支） |
| 2 | `guanlan.resolve_decision` | 禁 / **-32043 硬拦** / 允 | `POST /decisions/{id}/resolve` + 轮询（仅人类 UI 或 `--mode privileged` 开放） |
| 3 | `guanlan.commit_checkpoint` | 禁 / 允 / 允 | `POST /checkpoints`（同步 201，支持 `dispatch_id` 与 Worktree 来源元数据） |
| 4 | `guanlan.get_context_bundle` | 全允许 | `POST /context`（Token 预算感知上下文包） |
| 5 | `guanlan.search_workspace` | 全允许 | `GET /search`（代理侧二次剔除敏感凭据路径） |
| 6 | `guanlan.get_resume_context` | 全允许 | `GET /workspace/resume-context`（最近 SUCCESS、非噪音演进文件、现行铁律与活跃任务单） |
| 7 | `guanlan.list_pending_decisions` | 全允许 | `GET /workspace/pending-decisions`（按 `P0→P1→P2` 排序，P0/P1 标 `blocks_execution=true`） |
| 8 | `guanlan.get_dispatch_brief` | 全允许（`ro` 不认领） | `GET /dispatches/{id}` + 可选推进 `in_progress`（下发实时剔除 `~~...~~` 的主库铁律） |
| 9 | `guanlan.report_dispatch_result` | 禁 / 允 / 允 | `POST /dispatches/{id}/report`（路径经双根沙箱归一，输出 `in_main_worktree` 与 `stale_read`/`concurrent_update` 漂移） |

`TOOL_NAMES[0..6]` 的名称与顺序是公开兼容性契约，测试按它逐字断言。

### 只读 MCP Resources

`initialize` 声明 `resources` 能力；`resources/list` 固定返回 4 项，`resources/templates/list` 声明任务单简报模板，`resources/read` 均返回 `text/markdown`：

- `guanlan://workspace/resume-context`
- `guanlan://workspace/pending-decisions`
- `guanlan://workspace/constitution`（主库现行有效长期记忆，已剔除 `~~...~~` 废止条目）
- `guanlan://dispatches/active`
- `guanlan://dispatches/{dispatch_id}/brief`（校验 `dispatch_id` 无路径穿越）

### 结构化代理 CLI（`guanlan agent`）

供脚本、Orca / Codex 自动化流程与生命周期 Hook 使用的无状态终端代理：

- **7 个基础子命令**：`status`、`resume`、`context`（默认 12000 字符预算裁剪，优先保留现行铁律与已确认决定）、`decisions`（支持 `--assert-no-p0` 命中 P0 返回退出码 `5`）、`checkpoint`（自动探测环境平台与 `worktree_path` / `branch`）、`propose`（支持 `--stdin` 完整 UTF-8 与 `--from-file`，前置过双根沙箱与 `is_sensitive_secret_path`，命中直接以退出码 `4` / `SECRET_PATH_DENIED` 拒绝）、`dispatch-report`（支持 `--from-git-status` 自动剔除 `.git/` 与凭据文件）。
- **实时唤醒订阅与 Fail-Open 原生 Hook**：`watch-bridge --platform <orca>` 订阅 SSE `dispatch.unblocked` 触发 10 秒冷却幂等唤醒；`hook <session-start|notification-idle|stop>` 实行全局异常捕获与 1200 毫秒硬超时熔断，服务不可达或超限时输出 `{}` 并恒以退出码 `0`（`fail_open_exit_code()`）返回，绝不阻塞宿主终端。
- **确定性退出码**：`0` 成功、`2` 参数错误、`3` 服务不可达/超时、`4` 路径越界或凭据/权限拒绝、`5` 存在未决 P0 卡点、`6` 任务单不存在或状态迁移非法（`hook` 子命令恒兜底 `0`）；stdout 严格仅一行 JSON（`ok: true/false`），诊断走 stderr。

## 约束与失败行为

- **代理不读工作区文件。** 读正文只能通过已索引的版本：先按相对路径精确匹配到 `file_id`，再按 `revision_id` 读。服务端同样只按 `revision_id` 提供，不提供任意路径下载。
- **路径先过沙箱，再发任何 HTTP 请求。** `resolve_file` 在调用后端之前先 `validate_mcp_rel_path`，拒绝路径逃逸、绝对路径、UNC、编码穿越与敏感凭据文件。`search_workspace` 的 `path_prefix` 走 `validate_mcp_dir_prefix`。
- **敏感凭据路径被拒。** 判定以 `is_sensitive_secret_path` 为准，包括 `.env` 与 `.env.*`（`.example`、`.sample`、`.template` 结尾的除外）、`.npmrc`、`.pypirc`、`.netrc`、`id_rsa` 一类私钥、`credentials.json`、`secrets.*`、`service-account.json`、`.pem`、`.key`、`.p12`、`.pfx`、`.keystore`，以及 `.ssh/`、`.aws/` 下的任何路径。命中返回 `SECRET_PATH_DENIED`。检索结果还会再过滤一遍，即使这些路径历史上曾入库也不透出。
- **标识符不能夹带路径分隔符。** `revision_id`、`statement_id`、`file_id` 经 `validate_identifier_segment`，防止把 `/`、`..` 或控制字符注入 URL 路径。
- **端点与工作区均缺失就失败。** 不猜测固定默认端口；`resolve_endpoint` 与发现通道强制校验 `is_loopback_http_endpoint`（仅允许 `127.0.0.1`、`localhost`、`[::1]`）。
- **Worktree 归一与 Submodule 隔离。** 仅当 `.git` 文件指向 `.../.git/worktrees/<name>` 且存在 `commondir` 时归一回主仓库 `rootKey`；Git Submodule（`.../.git/modules/<name>`）保持独立工作区不向上穿透。
- **写宿主配置的端点**（`POST /api/v1/mcp/host-config`）支持 `orca`、`claude_code`、`codex`、`cursor`、`zcode`、`antigravity`。未传 `endpoint` 时写入 `runtime_dir()/bin/` 下的稳定入口并带 `["mcp", "--workspace", "auto", "--mode", "collaborate"]`（自动清除历史陈旧 `GUANLAN_ENDPOINT`）；显式传入 `endpoint` 时仅接受回环地址并保留 `GUANLAN_ENDPOINT` 兼容格式。

## 验证

```sh
cd native
cargo test --locked -p guanlan-service --lib -- mcp::
cargo test --locked -p guanlan-service --test e05_concurrent_mcp_audit
cargo test --locked -p guanlan-service --test ma01_ma02_runtime_worktree
cargo test --locked -p guanlan-service --test ma03_ma04_dispatches
cargo test --locked -p guanlan-service --test ma06_agent_cli
cargo test --locked -p guanlan-service --test ma07_dispatch_launch
cargo test --locked -p guanlan-service --test ma11_agent_hook
```
根目录并发与多 Worktree 冒烟：`node scripts/smoke-multi-worktree.mjs`。

`mcp_tests.rs` 用 mock 后端逐字断言每个工具发出的 method、path 与 body，另有对真实本地 TCP 监听的端到端用例。`e05_concurrent_mcp_audit.rs` 起真实的 `guanlan serve` 与多个 MCP 子进程，覆盖并发、沙箱与账本审计。

手动验证：先 `guanlan serve --root <目录> --port 8787`，再 `GUANLAN_ENDPOINT=http://127.0.0.1:8787 guanlan mcp`，向标准输入贴一行 `tools/list` 请求。

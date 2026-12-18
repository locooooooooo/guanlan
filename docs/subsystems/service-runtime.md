# 服务运行时

`guanlan serve` 与桌面壳共用同一条启动流程：校验工作区、解析数据目录、取工作区排他锁、让唯一写线程与只读连接池就位、绑定回环端口、装配路由。读请求经有界查询通道落在只读连接上；写请求全部排队到唯一写线程；写线程的产物经通知桥变成 SSE 事件。

## 职责与事实来源

| 部分 | 职责 | 出处 |
| --- | --- | --- |
| 启动编排 | `start_readonly_service` 读 `ServeConfig` 并调用 `start_service_with_projects_file` / `start_service_with_deep_link`，后者是 CLI 与桌面壳共用的唯一启动实现。 | [`lib.rs`](../../native/crates/guanlan-service/src/lib.rs) |
| 拍板解锁防抖 | `UnblockCoordinator` 在最后一条关联 P0/P1 清零后经 3 秒防抖窗（`GUANLAN_UNBLOCK_DEBOUNCE_MS`）与 10 秒 `dispatch_id` 幂等锁发送 `dispatch.unblocked`，联动 `/api/v1/dispatches/{id}/wake` 按句柄类型双路唤醒挂起终端或 Orca 对话（`orca_session_id:*` 走 `agent send`，终端句柄走 `terminal send`；缺句柄或离线诚实回退短令）。 | [`unblock_engine.rs`](../../native/crates/guanlan-service/src/unblock_engine.rs)、[`dispatch_adapters.rs`](../../native/crates/guanlan-service/src/dispatch_adapters.rs) |
| 安全深链转发 | `POST /api/v1/runtime/deep-link` 凭 `X-Guanlan-Runtime-Secret` 鉴权并复验 `guanlan://open?...` 白名单，通过 `deep_link_tx` 转发至已存活桌面实例。 | [`deep_link.rs`](../../native/crates/guanlan-service/src/deep_link.rs)、[`http/mod.rs`](../../native/crates/guanlan-service/src/http/mod.rs) |
| 工作区排他锁 | `acquire_workspace_lock` 在 `<数据目录>/service.lock` 上取 OS 级排他锁（Windows `LockFileEx`、Unix `flock`）。占用判定只看锁，不看文件内容；pid 与取锁时间写进 `service.lock.info`，仅供诊断。 | [`runtime/mod.rs`](../../native/crates/guanlan-service/src/runtime/mod.rs) |
| 数据目录 | `default_data_dir` 解析为 `<base>/<rootKey>`。`base` 是 `GUANLAN_DATA_DIR`（整体替换，不是追加）或 `%LOCALAPPDATA%\Guanlan\workspaces`。 | [`storage/mod.rs`](../../native/crates/guanlan-core/src/storage/mod.rs) |
| 唯一写线程 | `IndexJobManager` 持有进程里唯一一条可写连接，线程名 `guanlan-index-writer`。所有写库都排队到这里，见[索引](indexing.md)。 | [`index_jobs.rs`](../../native/crates/guanlan-service/src/index_jobs.rs) |
| 通知中枢 | `NoticeHub` 是容量 64 的 broadcast 通道；写线程经 `SseNotice` 投递，`notice_seq` 是与业务 `events.seq` 无关的传输层序号。桥线程名 `guanlan-notice-bridge`。 | [`runtime/mod.rs`](../../native/crates/guanlan-service/src/runtime/mod.rs) |
| 只读连接池 | 启动时开 `pool_size_from_env()` 条独立只读连接（默认 4），每条各自认领同一工作区行。`ReadonlyStore` 没有任何写方法。 | [`query_exec.rs`](../../native/crates/guanlan-service/src/http/query_exec.rs)、[`storage/mod.rs`](../../native/crates/guanlan-core/src/storage/mod.rs) |
| 监听地址 | 写死 `127.0.0.1`，`port = 0` 时由内核分配。没有改成监听其他地址的开关。 | [`lib.rs`](../../native/crates/guanlan-service/src/lib.rs) |
| 标准输出约定 | `run_serve` 只向 stdout 打一行 `GUANLAN_ENDPOINT=http://127.0.0.1:<port>`，其余诊断全走 stderr。启动器与 MCP 代理都靠这一行拿到权威端口。 | [`main.rs`](../../native/crates/guanlan-service/src/main.rs) |
| 实例身份 | `generate_instance_id` 由 pid、纳秒时钟、端口与根目录派生出 `inst_` 加 16 位十六进制。 | [`runtime/mod.rs`](../../native/crates/guanlan-service/src/runtime/mod.rs) |
| 静态资源 | `resolve_dist_dir` 取 `GUANLAN_DIST_DIR` 或可执行文件同级的 `dist/`；目录存在才挂载，否则非 `/api` 路径返回 404 包络。 | [`runtime/mod.rs`](../../native/crates/guanlan-service/src/runtime/mod.rs)、[`http/mod.rs`](../../native/crates/guanlan-service/src/http/mod.rs) |
| 多项目并存 | `ProjectHub` 管理多个 `ProjectRuntime`，每个项目有自己的数据目录、锁、写线程与连接池。项目表在 `projects.json`（`default_projects_file_path`）；支持经 `ensure_mounted` 热挂载且不切换 UI 激活项。 | [`projects.rs`](../../native/crates/guanlan-service/src/projects.rs) |
| 运行时注册表 | `runtime.json` 登记活跃实例 `endpoint`、`pid`、`mode` 与托管 `root_key` 清单，伴随 `runtime.secret`、30s 心跳、死进程自洁、无头空闲回收（`--idle-timeout-secs`）与 `yield-headless` 平滑礼让。 | [`runtime/registry.rs`](../../native/crates/guanlan-service/src/runtime/registry.rs) |
| 跨项目隔离路由 | `scope_root_key_middleware` 读取 `X-Guanlan-Root-Key` 精确路由至对应 `ProjectRuntime` 而不改动 UI 激活项目；未挂载显式返回 `404 WORKSPACE_NOT_MOUNTED`。 | [`http/mod.rs`](../../native/crates/guanlan-service/src/http/mod.rs) |
| 目录清单缓存 | `FolderInventoryCache` 把整树目录枚举挪出只读查询：按根路径缓存（`GUANLAN_FOLDER_CACHE_MS`，默认 3 秒），文件夹增删改移成功后主动失效；本次有目录读不到时保留上一次成功结果。项目树、跨项目总览与 `/folders` 都读这份缓存。 | [`folders.rs`](../../native/crates/guanlan-service/src/folders.rs) |
| 只读挂载 | `MountRegistry` 以只读方式打开参考工作区，状态在主区数据目录的 `mounts.json`。 | [`mounts.rs`](../../native/crates/guanlan-service/src/mounts.rs) |
| 桌面壳跨源 | `build_router_with_desktop_cors` 只为 `tauri.localhost` 与本机开发端口放行 CORS。CLI 模式用 `build_router`。 | [`http/mod.rs`](../../native/crates/guanlan-service/src/http/mod.rs) |
| 停机 | `RunningService::shutdown` 先经 `ProjectHub::signal_shutdown` 通知所有项目写线程协作中止在途大扫描，再关闭通知中枢、触发 axum 优雅停机（2 秒超时后强制 abort 防止长连接挂死），最后由 `ProjectHub::shutdown_all` 经 `spawn_blocking` join 写线程并逐个释放锁与监听。 | [`lib.rs`](../../native/crates/guanlan-service/src/lib.rs)、[`projects.rs`](../../native/crates/guanlan-service/src/projects.rs) |

## 运行路径

### 启动

`guanlan serve --root <目录> [--port N] [--watch] [--headless] [--idle-timeout-secs N]` 进入 `run_serve`，以 `cors_desktop: false`、`background_index: watch` 调用 `start_service_with_options`。`--headless` 启用无头按需自启模式（默认开启 `watch` 与 1800 秒空闲自动退出）。桌面壳以 `cors_desktop: true`、`background_index: true` 调用同一套启动编排。

1. 校验 `--root` 是目录，否则 `NOT_FOUND`。
2. 解析数据目录；对主区根做 `normalize_mount_root`，作为挂载互斥的基准。
3. 取工作区锁。被占用返回 `ROOT_IN_USE`。
4. `Writer::open_at` 打开或创建可写库：先过 schema 版本门禁，再跑迁移与备份，见[存储](storage.md)。
5. 建通知中枢与桥线程，`IndexJobManager::start_with_options` 把写连接移进写线程。
6. 开只读连接池并认领工作区行。库里登记的 `root_key` 与请求的不一致时只在 stderr 告警，不拒绝服务。
7. 绑定 `127.0.0.1`，再由实际端口生成实例身份。
8. 装配 `AppState` 与路由。
9. 仅当 `background_index` 为真：启动 watcher，先把上一轮遗留的 queued / running 任务重新入队（`recover_from_job_runs`），再入队一次 `VerifyAll`。为假时不扫描、不监听，只提供既有数据的读取与写回端点。
10. 绑定端口后立即确保 `runtime.secret` 就位并将自身条目登记进 `runtime.json`，同时启动每 30 秒刷新心跳的协调任务（带 `--idle-timeout-secs` 时一并监管空闲回收及 `/api/v1/runtime/yield-headless` 平滑礼让信号）；停机或退出时注销实例并释放全部工作区锁。

CLI 最后打印端点行并 `join`。桌面壳持有 `RunningService`，切换或退出时调用 `shutdown`。

### 一次读请求

处理器调用 `run_query`，经 `AppState::active_exec()` 拿到激活项目的执行器，再进 `QueryExecutor::run`：

1. **准入**：排队数达到 `max_waiters`（`GUANLAN_QUERY_MAX_QUEUE`，默认 64）立即返回 `INDEX_BUSY`。
2. **排队**：等许可最多 `wait_deadline`（`GUANLAN_QUERY_WAIT_MS`，默认 5000 毫秒），超时同样 `INDEX_BUSY`。
3. **取连接**：许可数等于连接数，拿到许可必有一条连接。
4. **安装取消守护**：响应 future 被丢弃（客户端断开）时 `CancelGuard` 调 `interrupt`；progress handler 同时检查取消标志与 `exec_deadline`（`GUANLAN_QUERY_EXEC_MS`，默认 30000 毫秒）。
5. **阻塞任务**：刷新缓存的 `index_generation`，在 `catch_unwind` 里执行查询体，归池清理后先还连接、再放许可。

查询体在 `ReadonlyStore::read_txn` 的同一个 DEFERRED 读事务里执行，多条 SELECT 落在同一一致性视图上。

### 一次写命令

需要写库的端点不直接碰库：处理器调用 `active_jobs()` 上的 `execute_file_op`、`commit_checkpoint`、`run_storage_gc`、`batch_reading_state` 等方法，把命令连同回执通道发给写线程，然后在 `spawn_blocking` 里 `recv_timeout` 等回执。超时返回 `INDEX_BUSY`。后台任务走 `submit_kind`，得到 `job_id` 后由调用方轮询 `/api/v1/jobs/{id}`。

### SSE

`GET /api/v1/stream` 连接即发 `hello`（`instance_id`、`notice_seq`、`index_generation`），之后常规变更以 `workspace-change` 事件发出，协同任务单变更还会发送具名事件 `dispatch.updated`、`decision.resolved` 与 `dispatch.unblocked`（关联未决 P0/P1 严格归零 + 3 秒防抖 + 10 秒幂等锁去重）；每 15 秒一个 `ping` 注释行保活。慢订阅者被 broadcast 丢弃旧通知时只跳过，不报错。

## 状态

任务只有四态：`Queued`、`Running`、`Completed`、`Failed`。挂起、等待人工这类语义属于任务节点层，见[长任务引擎](longtask-engine.md)。

- **同类合并**：`verify_all` 单飞；`changed_paths` 只并入仍在排队的同类任务，合并后不超过 2000 条；`set_initiative_dirs` 幂等覆盖；其余类型永不合并。
- **取消**是协作式的。排队中的任务立即落到 `Failed`；运行中的任务通过共享原子取消标志在文件采集（目录/文件/64 KiB 流式哈希块间隙）及事务前对账阶段及时停下，同样落到 `Failed` 并标注已取消。事务提交点不可中断。服务停机或切换工作区时，`IndexJobManager::signal_shutdown` 会第一时间置位全部活跃任务的取消标志。对外的状态在活跃期报 `cancelled`。
- **重启恢复**：`recover_from_job_runs` 读 `job_runs` 表，把上一轮的 queued / running 任务重新入队；请求体无法重建的标为失败。
- **写线程调度**：`writer_loop` 先服务显式命令；没有命令且 L4A 摘要有积压时，每空闲 40 毫秒处理一小批（至多 3 篇），任何交互式命令都能立刻抢占。

## 约束与失败行为

- 只监听回环地址。stdout 只有一行端点约定，新增诊断信息必须走 stderr。
- `background_index` 默认关闭。开启后的启动核验会改写 `last_observed_at` 等观测事实，`smoke-v1` 的 Node ↔ Rust 端点比对依赖「打开已有数据零扫描」这个口径。
- 同一数据目录的第二个实例得到 `ROOT_IN_USE`（409）。进程崩溃留下的锁文件不构成占用，内核随句柄释放锁。
- 只读连接打不开时启动直接失败，不退化为可写连接；`user_version` 不在 `{0, 1, 2, 3}` 内同样拒绝打开。
- 饱和一律是 `INDEX_BUSY`（503）并带 `Retry-After: 2`：队列满、排队超时、响应预算等待超时、写线程回执超时都用它。
- 查询体 panic 不再让连接随任务消失：`catch_unwind` 接住后丢弃该连接、重建并重新认领工作区，对外返回 500。
- 内联正文受响应字节预算约束，见[查询接口](query-api.md)。
- 项目树、跨项目总览和 `/folders` 的目录枚举都在只读数据库查询之外，由 `FolderInventoryCache` 供给。项目树与总览共享只读清单，总览取目录数时只读清单长度。刷新遇到不可读目录时，缓存保留上一次成功结果，并从此次尝试起重新计算有效期。有效期到期或文件夹操作使缓存失效后，下次读取会重新枚举。将 `GUANLAN_FOLDER_CACHE_MS` 设为 0 会在每次读取时尝试刷新。
- `projects.json` 与 `mounts.json` 损坏或缺失都按空表起步，不阻断启动。某个项目遇 `ROOT_IN_USE` 或目录缺失时只是该项目离线，不拖垮其他项目。

## 验证

```sh
cd native
cargo test --locked -p guanlan-service --lib -- lifecycle_tests runtime::tests runtime::registry::tests
cargo test --locked -p guanlan-service --lib -- x_guanlan_root_key_isolates_projects_without_switching_ui_active
cargo test --locked -p guanlan-service --test ma01_ma02_runtime_worktree
cargo test --locked -p guanlan-service --lib -- shutdown_aborts_in_flight_large_verify_all_promptly
cargo test --locked -p guanlan-service --lib -- bounded_executor_saturates_deterministically cancel_releases_capacity_promptly panicking_query_is_contained_and_pool_recovers generation_cached_for_error_envelope_on_first_request
cargo test --locked -p guanlan-service --lib -- response_budget
cargo test --locked -p guanlan-service --lib -- multi_project_hub_end_to_end_lifecycle
cargo test --locked -p guanlan-service --lib -- folders::
cargo test --locked -p guanlan-core --lib -- query::projects::tests
cargo test --locked -p guanlan-service --lib -- background_index_false_keeps_readonly_zero_scan_contract
cargo test --locked -p guanlan-service --test v03_l4a_and_decisions_ssot
cargo test --locked -p guanlan-service --test ma10_unblock_and_bridge
cargo test --locked -p guanlan-service --test ma12_deep_link
```

`cargo test` 在 `native/` 下执行才会用上 `rust-toolchain.toml` 锁定的工具链。这些测试会启动真实服务并写工作区数据目录；跑之前把 `GUANLAN_DATA_DIR` 指到临时目录，否则写的是本机真实的数据目录。`npm run gate` 两件事都会替你做好。

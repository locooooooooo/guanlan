# 桌面壳

桌面壳是一个 Tauri v2 程序 `guanlan-desktop.exe`。它**不复制**任何数据库与索引代码：壳只负责启动、切换、连接同一个 `guanlan-service`，再给网页提供十几个原生能力。安装包里另带一个 `guanlan.exe` 作为命令行与 MCP 代理的 sidecar。

## 职责与事实来源

| 部分 | 职责 | 出处 |
| --- | --- | --- |
| 启动与窗口 | `main` 解析命令行与 `guanlan://open?...` 安全深链、单实例转发至存活桌面端、注册全局热键、装配 Tauri 命令、创建主窗口。 | [`guanlan-desktop/src/main.rs`](../../native/crates/guanlan-desktop/src/main.rs) |
| 安全深链路由 | `parse_deep_link_arg` 校验 `guanlan://open` 白名单参数并经 `try_forward_deep_link_to_running_desktop` 转发至 `/api/v1/runtime/deep-link`。 | [`guanlan-desktop/src/main.rs`](../../native/crates/guanlan-desktop/src/main.rs)、[`deep_link.rs`](../../native/crates/guanlan-service/src/deep_link.rs) |
| 工作区运行时 | `DesktopRuntime::switch_to` 校验目录、复用或重启内嵌服务（附带 `deep_link_tx` 通道）、处理 `ROOT_IN_USE`。 | [`guanlan-desktop/src/main.rs`](../../native/crates/guanlan-desktop/src/main.rs) |
| 配置 | `desktop.json`：最近工作区列表与呼出热键。 | [`guanlan-desktop/src/config.rs`](../../native/crates/guanlan-desktop/src/config.rs) |
| 注入桥 | `build_init_script` 在页面脚本之前注入 `window.__GUANLAN_API__`、`window.__GUANLAN_BOOT__`、`window.__GUANLAN_INITIAL_DEEP_LINK__` 与 `SAVE_BRIDGE_JS`。 | [`guanlan-desktop/src/main.rs`](../../native/crates/guanlan-desktop/src/main.rs) |
| 原生系统操作 | 资源管理器定位、默认程序打开、剪贴板、外部文件导入。 | [`guanlan-desktop/src/system_bridge.rs`](../../native/crates/guanlan-desktop/src/system_bridge.rs) |
| 原生对话框 | Windows 上直接调 COM `IFileOpenDialog` 选文件夹与文件。 | [`guanlan-desktop/src/folder_picker.rs`](../../native/crates/guanlan-desktop/src/folder_picker.rs) |
| 资源管理器 | 两种安装包都提供文件的「打开方式」候选项与「使用观澜打开」菜单。NSIS 还注册文件夹菜单。 | [NSIS 钩子](../../native/crates/guanlan-desktop/installer/windows-context-menu.nsh)、[MSI 注册项](../../native/crates/guanlan-desktop/installer/windows-file-associations.wxs) |
| 应用配置 | 窗口、图标、安装包目标、WebView2 引导方式。 | [`guanlan-desktop/tauri.conf.json`](../../native/crates/guanlan-desktop/tauri.conf.json) |
| 发布配置 | 只多加一项：把 `binaries/guanlan` 作为 sidecar 打进安装包。 | [`guanlan-desktop/tauri.release.conf.json`](../../native/crates/guanlan-desktop/tauri.release.conf.json) |

## 运行路径

### 启动

1. 单独传入 `--register-context-menu` 或 `--unregister-context-menu` 时注册或移除当前用户的文件夹菜单与 `HKCU\Software\Classes\guanlan` 深链协议并退出；传入 `--deep-link <url>` 或裸 `guanlan://...` 时先过白名单解析与路径穿越拦截，合法时若已有存活桌面实例则携 `X-Guanlan-Runtime-Secret` 转发至 `/api/v1/runtime/deep-link` 并直接退出，冷启动时仅在 `desktop.json` / `projects.json` 已托管列表中匹配 `root_key`（绝不扫描陌生盘符）；传入文件时转入单文件阅读窗口。
2. `default_config_path` 定位 `desktop.json`：`GUANLAN_DESKTOP_CONFIG` 显式指定，否则 `%LOCALAPPDATA%\Guanlan\desktop.json`。
3. 解析启动工作区，优先级是：命令行目录（`--open`、`--workspace`、`--root` 或位置参数）> `GUANLAN_WORKSPACE_ROOT` > `desktop.json` 里仍然存在的 `lastRoot`。都没有就是**零配置首启**，由前端渲染引导，没有任何硬编码的默认目录。
4. 注册全局热键，默认 `alt+k`（`DEFAULT_HOTKEY`），`desktop.json` 的 `hotkey` 可覆盖。配置非法时回退默认并告警；注册失败只告警，不阻断启动。
5. `switch_to` 接入启动工作区，把结果作为初始状态。
6. 创建主窗口 `main`，1440×900，最小 960×600，把初始化脚本注入页面。

### 从资源管理器打开文件

双击已选观澜为默认应用的文件、选择「打开方式 → 观澜」或「使用观澜打开」都会把同一份文件交给桌面壳。文件命令带引号传递完整路径。`parse_open_target` 也接收位置参数与 `--open`。每次打开文件时，[单文件窗口](../../native/crates/guanlan-desktop/src/file_viewer.rs) 直接显示磁盘上的当前内容，已有工作台可以继续使用原项目。此路径独立于工作区索引服务与全局热键。

单文件窗口采用无框一体化顶栏（`decorations(false)`），窗口尺寸与位置独立保存在 `desktop.json` 的 `quickFileWindowBounds`（默认 `840 × 780` 居中，并自动过滤最小化幽灵坐标与越界尺寸），绝不覆写主工作台几何。所有路径与写操作均受沙箱和护栏约束：

- `read_opened_file`、`save_opened_file`（经 `save_file_with_cas` 做 CRLF 归一乐观并发比对 + 同目录 `.tmp` 原子落盘，外部修改时返回 `CONFLICT:` 不写任何字节）与 `read_opened_local_image`（严格沙箱在当前文件父目录内，仅允许相对路径本地图片）。
- `list_opened_siblings` 与 `switch_opened_file` 只做父目录浅层 `.md` 枚举，拒绝 `..`/子目录穿越；`open_dropped_file` 仅放行由原生 `WindowEvent::DragDrop(Drop)` 登记的文件。
- 后台 `guanlan-qf-watch` 线程以 300ms 轮询 + 120ms 防抖监听当前文件磁盘变更，吸收自身保存触发的指纹，外部修改时派发 `guanlan:opened-file-changed`；若路径落在 `desktop.json` 已登记工作区内，支持通过 `open_in_workspace` 拉起主工作台。
- 文本限 4 MiB，PDF 与图片限 32 MiB。类型不支持、文件消失、读取失败或超限都会显示原因。具体格式见 `mime_type`，两种安装包的格式清单由桌面测试核对。[前端阅读行为](frontend-app.md#单文件阅读)
- **视频文件不解码，走 handoff**：`is_video_path`（与 guanlan-core `VIDEO_TOKENS` 同一清单）命中时 `OpenedFileMeta.media_handoff = true`，前端不读字节，直接渲染 handoff 卡并提供 `open_opened_file_with_default_app`（`system_bridge::open_absolute_path_with_default_app`，窗口能拿到路径即用户显式意图，不走工作区沙箱）与资源管理器定位；拖放白名单同样放行视频扩展名。窗口内嵌播放（需作用域受限的单文件媒体流服务）是后续事项。

### 切换工作区

`switch_to` 的顺序是固定的：

1. 目录不存在返回 `NOT_FOUND`。
2. 目标与当前是同一个 `rootKey` 时直接复用现役服务，不重启。
3. 否则先 `shutdown` 旧服务：先向全部项目写线程发送协作取消信号（中止含大体积音视频的在途扫描），再关闭 SSE、停机 HTTP 监听（2 秒超时兜底），最后在阻塞线程池 join 写线程并释放端口、监听与排他锁。
4. `start_service_with_projects_file` 启动新服务：端口为 0（随机）、`cors_desktop: true`、`background_index: true`，项目表文件放在 `desktop.json` 旁边。若遇 `ROOT_IN_USE`，先调用 `try_yield_headless_for_root` 礼貌通知占用锁的无头 `guanlan serve --headless` 实例排空释放并退出，成功后自动重试接入；桌面壳启动时亦会刷新 `runtime_dir()/bin/` 下的稳定 CLI shim 入口。
5. 成功则把该工作区置顶写进最近列表（至多 10 条）。
6. 新工作区遇 `ROOT_IN_USE` 时不报错，而是返回 `root_in_use` 状态，附带数据目录、锁文件路径与锁诊断（pid、取锁时间），以及 `previousRoot`，让前端给出恢复选项。

退出时 `RunEvent::Exit` 里 `shutdown_active`。

### 网页如何调用原生能力

前端**不依赖** `@tauri-apps/api`，`package.json` 里只有 `@tauri-apps/cli`。壳通过初始化脚本在 `window` 上挂几个对象，前端用 [`desktopBridge.ts`](../../src/services/desktopBridge.ts) 包了一层；在浏览器里这些函数都会优雅降级。

| 注入的全局 | 用途 |
| --- | --- |
| `window.__GUANLAN_API__` | API 基址，前端据此把请求发到内嵌服务的随机端口 |
| `window.__GUANLAN_BOOT__` | 初始的 `DesktopSessionState` |
| `window.__GUANLAN_INITIAL_DEEP_LINK__` | 经白名单校验后的冷启动 `GuanlanDeepLink` 只读导航意图（无时为 `null`） |
| `window.__GUANLAN_SAVE_FILE__` | 保存回写，转 `save_workspace_file` 命令 |
| `window.__GUANLAN_WORKSPACE_BRIDGE__` | `getState`、`pickFolder`、`switchWorkspace`、`removeRecentWorkspace` |
| `window.__GUANLAN_SYSTEM_BRIDGE__` | `pickExternalFiles`、`revealInExplorer`、`openWithDefaultApp`、`writeClipboardText`、`resolveWorkspacePath`、`importExternalFiles` |
| `window.__GUANLAN_UPDATE_BRIDGE__` | `check`、`install`，对应下面的检查与安装更新命令 |

壳还通过 `window.eval` 向页面派发四个自定义事件：`guanlan:native-drag-drop`（原生拖放）、`guanlan:global-shortcut`（全局热键）、`guanlan:update-progress`（下载进度：`phase`、`downloaded`、`total`）与 `guanlan:deep-link`（单实例转发到达的安全只读深链）。

### Tauri 命令

`save_workspace_file`、`get_desktop_state`、`pick_workspace_folder`、`pick_external_files`、`switch_workspace`、`remove_recent_workspace`、`reveal_in_explorer`、`open_with_default_app`、`write_clipboard_text`、`resolve_workspace_path`、`import_external_files`、`get_windows_context_menu_status`、`set_windows_context_menu`、`check_desktop_update`、`install_desktop_update`。共 15 个，全部经 `window.__TAURI_INTERNALS__.invoke` 调用。

## 约束与失败行为

- **壳不复制服务实现。** 任何索引、查询、写入逻辑的改动都在 `guanlan-service` 与 `guanlan-core` 里，壳只调用 `start_service_with_projects_file` 与 `RunningService`。
- **WebView 传来的路径不可信。** 所有带相对路径的命令都先过校验：拒绝绝对路径、`..`、盘符、冒号、控制符与 Windows 保留名，再逐段规范化并确认仍在工作区根下。
- **保存回写是乐观并发的。** 磁盘内容与阅读时的原文不一致就返回 `CONFLICT`，不落任何字节，见[工作区写入](workspace-writes.md)。
- **外部文件导入只写工作区内部**，禁止导入到隐藏的点目录，同名冲突自动改名。
- **`desktop.json` 读不到或解析失败时按空配置起步**，不阻断启动。旧格式只有 `lastRoot` 一个键，向后兼容。
- **Tauri 的能力清单是空的**（`capabilities.json` 为 `{}`）。工作台原生访问经上面这 15 个命令，单文件窗口在 `file_viewer::run` 中单独注册受控命令（读取、CAS 原位保存、父目录沙箱本地图片读取、浅层同级切换、原生拖放切换、置顶/拖拽/窗口控制、剪贴板、系统打开方式与关联工作区拉起）。**更新器也走工作台的桥**：`tauri-plugin-updater` 只在 Rust 侧注册，网页不调用插件的命令，所以不需要 `updater:default` 权限。
- **更新只在用户点「设置 → 关于观澜 → 检查更新」时发生**，没有启动时检查、没有后台轮询。`tauri.conf.json` 里有更新器公钥，`endpoints` 为空：生产包在更新源定下来之前显示「未配置更新源」，不联网。演练用的回环更新源由构建脚本的 `--updater-test-endpoint` 临时叠加，不写进仓库里的发布配置。签名私钥在仓库外，见[构建与发布](release-pipeline.md#自动更新)。
- **`security.csp` 是 `null`**，没有配置内容安全策略。
- **文件关联**通过 `OpenWithProgids` 添加观澜候选，用 `SystemFileAssociations` 注册支持格式的独立菜单。NSIS 写入当前用户（HKCU），MSI 写入整机（HKLM），卸载按各自的安装范围移除观澜项。默认应用由用户在系统中选择。文件夹菜单沿用当前用户的注册方式。
- release 构建不弹控制台窗口，debug 构建保留终端以便看 stderr。

## 验证

```sh
cd native
cargo test --locked -p guanlan-desktop
cargo test --locked -p guanlan-desktop -- save_workspace_file_tests
cargo test --locked -p guanlan-desktop -- desktop_runtime_switches desktop_import_external_files
cargo test --locked -p guanlan-desktop -- ma12_deep_link_cli_parser_and_protocol_registry_commands
cargo test --locked -p guanlan-service --test ma12_deep_link
cd .. && node scripts/build-windows-installer.mjs --check-only
```

桌面壳的测试里有三项带耗时断言：已建库工作区二次切回出首屏要小于 300 毫秒，外部文件导入后出现在时间线要小于 500 毫秒，大体积工作区扫描中途切走要小于 800 毫秒（`desktop_runtime_switches_promptly_while_previous_workspace_is_scanning`）。它们在 `cargo test --workspace` 里随 Windows CI 一起跑。

打包与安装包的构建见[构建与发布](release-pipeline.md)。

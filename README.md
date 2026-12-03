<p align="center">
  <img src="native/crates/guanlan-desktop/icons/128x128@2x.png" width="96" height="96" alt="观澜 Guanlan" />
</p>

# 观澜 Guanlan

**简体中文** | [English](README.en.md)

> 司辰记时，观澜见脉。档案在本地，每次改动与拍板都有迹可循。

观澜是本地优先、零锁定的文件工作台。打开一个已有的文件夹，无论里面是代码、研究笔记还是一场展览的方案，都能按天回看项目怎样一步步走到今天。

观澜想帮你把注意力留给需要判断的事。回到项目时，先看哪个决定还卡着后续工作。发现两份方案说法不一，可以从那天的记录打开当时的文件版本，比较分歧从哪次修改开始，再带着依据拍板或交给同伴修订。[产品设计原则](docs/product-principles.md)

## 下载与安装（Windows）

在发布页下载 Windows x64 安装包。[GitHub Releases](https://github.com/locooooooooo/guanlan/releases)

安装后，右键 Markdown、文本、PDF 或图片，选「使用观澜打开」即可单独阅读文件。要让某种格式以后双击就用观澜打开，在「打开方式 → 选择其他应用」里选「观澜」，再选「始终」。Windows 11 的文件右键命令也可在「显示更多选项」里找到。NSIS 安装包还提供「用观澜打开此文件夹」。

| 文件 | 用途 |
| --- | --- |
| `Guanlan_<版本>_x64-setup.exe` | NSIS 安装包，含资源管理器右键入口 |
| `Guanlan_<版本>_x64_zh-CN.msi` | 使用 Windows Installer 部署 |
| `guanlan-cli-<版本>-x86_64-pc-windows-msvc.exe` | 独立 CLI 与 MCP 代理，可改名为 `guanlan.exe` 加入 `PATH` |
| `SHA256SUMS` | 核对三个下载文件的 SHA-256 |

桌面端需要 WebView2。当前安装包未做代码签名，Windows 可能显示「未知发布者」。应用内的「检查更新」由用户手动触发，需要先配置更新源。[构建与发布](docs/subsystems/release-pipeline.md#自动更新)

## 打开工作区后

再次打开已有索引的视频或素材目录时，首页先显示已保存的项目摘要，文件清单在后台分批载入。桌面端同时核验采集范围内的文件，离线期间的内容改动会并入版本历史。

- **看今天要处理什么。** 首页「今日观澜」汇集待拍板事项、智能体工作回合和项目长期记忆。点进事项可以核对原文，再填写决定。
- **找一次改动的来龙去脉。** 在「全景溯源」按日浏览迭代、决策与记忆，切到月历找日期，或在星图查看直接关联的文件。
- **读当时的版本。** 从资产库打开 Markdown、Office、PDF、图片、HTML 或源码，沿版本轴续读或比较支持的格式。界面会说明快照缺失的情况。
- **交棒与核对。** 把版本、原文选段和纠偏批注放进证据篮，复制增量任务单。交棒的目标文件出现新版本后，首页提供核对入口。智能体也可以通过 stdio 查询索引、提交草案或登记决定。[MCP 接入](docs/reference.md#mcp-接入)

## 快速开始

从源码运行需要 Node.js 22.13 或更高版本。CI 使用 Node 22。Rust 工具链由仓库锁定，在 `native/` 目录下执行 Cargo。[工具链配置](native/rust-toolchain.toml)

在仓库根目录打开第一个终端。将示例路径替换为一个**已存在的文件夹**。

```sh
npm ci
cd native
cargo run --locked -p guanlan-service -- serve --root "<你的工作区目录>" --port 8787 --watch
```

`--watch` 会在首次启动时扫描文件夹，之后监听修改。看到 `GUANLAN_ENDPOINT=http://127.0.0.1:8787` 后，保持服务运行。在仓库根目录打开**第二个终端**。

```sh
npm run dev
```

打开第二个终端中 Vite 在 `Local` 一行打印的地址。Vite 把 `/api` 转发到 Rust 服务，后端使用其他端口时可通过 `GUANLAN_SERVE` 指定地址。桌面安装包会自行启动内嵌服务。

## 数据与隐私

索引与去重快照默认存于 `%LOCALAPPDATA%\Guanlan\workspaces\<rootKey>`。个人阅读进度与收藏保存在当前浏览器或桌面 WebView 的本地存储中。重命名、移动、拍板回写和采纳草案等操作有各自的写入护栏。确认删除后文件进入系统回收站。[数据目录](docs/reference.md#数据目录) · [工作区写入](docs/subsystems/workspace-writes.md)

工作区索引和检索在本机完成，无遥测、无云同步。页面加载时会尝试从 Google Fonts 获取字体，离线时使用后备字体。HTML 预览可手动放行 HTTPS 外链，配置更新源后可手动检查更新。

## 开发与文档

前端使用 React 19、Vite 和 Tailwind CSS。`native/` 下的三个 Rust crate 分别负责领域与 SQLite 索引、HTTP/SSE 与 MCP 服务、Tauri v2 桌面壳。`server/` 保留作 Node ↔ Rust 写入对拍的基准和夹具生成器。[子系统设计参考](docs/subsystems/README.md)

日常操作、命令与诊断、子系统、数据契约和发布说明都有对应的入口。[文档导航](docs/README.md)

修改代码先读仓库工作约定。提交前运行 `npm run gate`，需要冒烟与 Node ↔ Rust 写入对拍时运行 `npm run gate -- --full`。适用范围和验证记录写法见验收标准。[仓库说明](AGENTS.md) · [验收标准](docs/code-standards.md#验收标准) · [贡献指南](docs/contributors.md)

## 许可证

项目使用 MIT 许可证。Windows 桌面版分发组件的许可证索引随仓库提供。[LICENSE](LICENSE) · [第三方许可索引](THIRD_PARTY_NOTICES)

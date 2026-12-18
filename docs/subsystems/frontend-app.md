# 前端应用

前端是一个 React 19 单页应用，由 Vite 构建，Tailwind 4 负责样式。它的全部数据都来自本地 `guanlan serve` 的 `/api/v1`，自己不持久化任何业务事实；能在浏览器之外做的事（选文件夹、定位文件、保存回写）都经桌面壳注入的桥。

## 职责与事实来源

| 部分 | 职责 | 出处 |
| --- | --- | --- |
| 入口 | 导入 `index.css`，首帧之前同步水合明暗主题，挂载 `App`。 | [`src/main.tsx`](../../src/main.tsx) |
| 派发任务单中心 | 抽屉收敛为「证据篮 / 活跃任务单 / MCP 配置 / SKILL 安装 / 离线 3 行短令兜底」：移除自定义命令行模板与非 Orca CLI 直发按钮，仅保留 Orca 隔离 Worktree 直发与「拍板解锁后自动唤醒 Orca（默认关闭）」开关；纯函数 `dispatchBrief.ts` 提供分支名清洗与三行短令构建。 | [`AgentContextDrawer.tsx`](../../src/components/modals/AgentContextDrawer.tsx)、[`dispatchBrief.ts`](../../src/utils/dispatchBrief.ts) |
| 安全深链与 Orca 只读插件 | `deepLink.ts` 解析与白名单校验 `guanlan://open?...` 并由 `useWorkspaceStore.tsx` 执行只读跳转高亮；独立轻包 `packages/orca-plugin-guanlan/`（<400 行零写接口）读取 `runtime.json` 展示「待拍板 N / DISP-xxx · 进行中」角标并唤起深链。 | [`deepLink.ts`](../../src/utils/deepLink.ts)、[`packages/orca-plugin-guanlan`](../../packages/orca-plugin-guanlan/src/index.ts) |
| 跨目录任务单验看台 | 4 段式只读验看抽屉（摘要与上下文漂移分级警告、暂停态 `ai_recommendation` 与原位拍板、散落新建文件顺手归位/回收站清理、五类语义角色分组与工具噪音折叠）；对 `!in_main_worktree` 变更诚实标示未合并状态，绝不伪造版本对比。 | [`DispatchReviewDrawer.tsx`](../../src/components/modals/DispatchReviewDrawer.tsx)、[`dispatchReview.ts`](../../src/utils/dispatchReview.ts) |
| 装配层 | `App` 是**唯一**调用 `useWorkspaceStore()` 的地方。它只做装配：顶栏、工作区门禁、五个分节、弹窗栈。 | [`src/App.tsx`](../../src/App.tsx) |
| 状态 | `useWorkspaceStore` 是一个自定义 Hook，不是状态库。全部状态、副作用与处理器都在里面，返回一个 `ctx` 对象。 | [`src/stores/useWorkspaceStore.tsx`](../../src/stores/useWorkspaceStore.tsx) |
| 分节渲染 | `AppBanners`、`AppMainViews`、`AppLibraryStage`、`AppModalsStack`、`GlobalDirectorySidebar`（左侧目录栏仅展示当前聚焦的单个项目目录树，多项目切换与增删统一由顶栏 `TopHeader` 下拉触发）、`ProjectSwitchTransition`（切换聚焦项目期间的过渡条与整层遮罩），都接收 `{ ctx }`。 | [`src/components/app/`](../../src/components/app) |
| 取数客户端 | `workspaceClient.ts` 是 `src/` 里**唯一**调用 `fetch` 与 `EventSource` 的模块。 | [`src/services/workspaceClient.ts`](../../src/services/workspaceClient.ts) |
| 契约类型 | `apiTypes.ts` 手工镜像 Rust DTO；`types/guanlan.ts` 是视图模型与既有的 wire 字段名。 | [`src/services/apiTypes.ts`](../../src/services/apiTypes.ts)、[`src/types/guanlan.ts`](../../src/types/guanlan.ts) |
| 桌面桥 | `desktopBridge.ts` 包装壳注入的全局对象，在浏览器里全部优雅降级。 | [`src/services/desktopBridge.ts`](../../src/services/desktopBridge.ts) |
| 构建身份 | `appBuildInfo.ts` 读 Vite 编译期注入的版本、git 短哈希与构建时间。 | [`src/utils/appBuildInfo.ts`](../../src/utils/appBuildInfo.ts) |
| 构建配置 | `vite.config.ts` 注入 `define` 常量并把 `/api` 代理到本地服务。 | [`vite.config.ts`](../../vite.config.ts) |
| 基础组件 | `src/components/ui/` 基于 `@base-ui/react` 与 `class-variance-authority`；`cn()` 合并 Tailwind 类。 | [`src/components/ui/`](../../src/components/ui)、[`src/lib/cn.ts`](../../src/lib/cn.ts) |

`src/utils/guanlanEngine.ts` 名字带「engine」，但它是**在线的界面代码**：二十多个组件文件、六个工具模块和 store 直接导入它。里面是中文二元分词检索、Markdown 大纲、预算内的 diff、本地关系图、SVG 净化、未读判定，以及一个调试用的 MCP 契约控制台的客户端模拟（`executeMcpTool`，界面入口藏在 `localStorage` 的 `guanlan.debug.mcp` 开关后面，和真正的 `guanlan mcp` 代理不是一回事）。不要把它当成遗留代码清理。

真正只服务于旧 Node 管线的是 `src/services/FileScanner.ts` 与 `src/services/WorkspaceTransformer.ts`，见[旧 Node 管线与对拍](legacy-node-pipeline.md)。

## 运行路径

### 启动

`main.tsx` 先 `initAppThemeSync()` 再渲染，避免首帧闪烁。全站明暗主题（`appThemeStore`）与画布舷窗主题（`canvasThemeStore` + `.dark-porthole[data-canvas-theme]`）双向联动：浅色壳层恒配纸面画布、深色壳层恒配夜航画布，从顶栏或画布分段钮任一入口切换都会同步整站与画布。首屏可以直接使用本机字体，Google Fonts 样式表加载完成后才应用到屏幕。`App` 调用一次 store，拿到 `ctx` 后：

1. 顶栏 `TopHeader`。
2. 没有可用后端且处于桌面会话时，渲染 `WorkspaceGateModal`（首启引导、切换工作区、`ROOT_IN_USE` 恢复）。
3. 有后端时渲染横幅栈与主视图。首次进入全景或资产库时挂载目录侧栏，此后保留展开与筛选状态。资产库页签同时渲染 `AppLibraryStage`。
4. 最后是抽屉与弹窗栈 `AppModalsStack`。
5. 切换聚焦项目期间，额外渲染 `ProjectSwitchTransition`（见下）。

### 单文件阅读

桌面壳传入单文件时，`App` 挂载 [OpenedFileReader](../../src/components/OpenedFileReader.tsx)。Markdown 复用工作台的块解析与排版，并默认启用无衬线现代屏显纸面栈（`.qf-paper-prose`）、留白分段（去 H2 通栏横线）、48px 天头留白、4px 渐隐细轨与右缘微缩大纲（[QuickFileEdgeToc](../../src/components/quickfile/QuickFileEdgeToc.tsx)）。支持一体化无框 40px 顶栏（阅读态半隐退让、置顶 `Alt+T`、`Aa` 暖纸/纯白/夜航切换与字号记忆、匹配工作区时一键在主台打开）、小节悬停一键净拷纯文本（[quickFileMarkdown.ts](../../src/utils/quickFileMarkdown.ts)）、右下角全文/划选实时计字标尺、双击/`E` 原位轻改与 CAS 保存、外部改稿无感保位热刷新（左侧 3px 青蓝增量边线 + [QuickFileDiffView](../../src/components/quickfile/QuickFileDiffView.tsx)）、本地相对图片灯箱（网络外链图片仍不自动加载），以及同目录兄弟连读（[QuickFileSiblingDrawer](../../src/components/quickfile/QuickFileSiblingDrawer.tsx)，`Alt+←/→`、`Ctrl+P`）与 `Ctrl+F` 页内查找、`Esc` 分层关窗。超过 256 Ki 个 UTF-16 码元或 4000 行的 Markdown 全文按源码显示；文本支持 UTF-8 和带 BOM 的 UTF-16；图片在窗口内缩放，PDF 使用 WebView 的文档查看器；读取失败与空文件各自有明确提示。[桌面启动入口](desktop-shell.md#从资源管理器打开文件)

### 资产库概览

资产库概览是**两栏**：可收起的左侧目录树（`GlobalDirectorySidebar`）+ 中间资产墙（`AtlasView`）。`filteredFiles`（store 投影）默认剔除噪音文件黑名单（`isNoiseFilePath`，锁文件/点文件/构建产物——在目录树打开底噪开关或使用搜索仍可找到它们），概览计数与卡片墙因此只呈现核心资产；筛选面板（`FilterDropdown`）提供五大语义角色（`semanticRoleOfPath`）、内容角色与主题三组筛选，不再按文件扩展名筛选。`TaskPackageGallery` 不把「全部文档皆工程源码」的包当专项展示。`RightInspector` 只在阅读态溯源或移动端显式打开时挂载，概览页不再常驻右栏；文件物理操作（定位目录、复制路径、重命名、移动、回收站）只在阅读器标题栏的 ⋯ 菜单（`FileSystemActionBar`）与右键菜单 `FileContextMenu` 里出现，右栏不再重复一排按钮，写入护栏不变。目录树行只在行内 `title` 给出完整路径与轻量元信息，不再挂悬停详情大卡。

**视频卡的静动分离。** 网格滚动浏览零解码器：视频卡片只渲染按当前内容哈希寻址的 WebP 封面（`filePosterUrl`，未生成时显示「封面生成中」占位），加载失败按来源地址记账回退占位。只有鼠标在某张卡上驻留 ≥350ms（`HOVER_PREVIEW_DELAY_MS`），全局唯一的 `useHoverVideoPreview` 槽位才吸附一个 `<video>` 到卡片矩形播当前内容；移出、滚动、滚轮、缩放、按下任一发生即按「pause → removeAttribute('src') → load()」卸载三连拆除（不这样浏览器内核会扣留硬解显存与文件句柄）。悬停播放失败静默退回下层封面；封面与播放地址由 [workspaceClient](../../src/services/workspaceClient.ts) 的 `filePosterUrl` / `fileCurrentMediaUrl` 统一给出。[悬停播放层](../../src/components/media/HoverVideoLayer.tsx) · [资产墙](../../src/components/AtlasView.tsx)

### 全景溯源

在顶栏切换到「星图」默认直达**全局星图画布**（`panoramaMode` 默认值为 `'canvas'`，由 `useWorkspaceStore` 初始化）；右上分段器仍可切往「每日脉络」（按日/周流式归档或贡献热力日历），各子模块数据与时间口径保持一致。

| 入口 | 能核对什么 | 实现 |
| --- | --- | --- |
| 全局星图（默认） | 画布默认使用抓手，可切换视图、粒度、筛选域和全站主题，也可聚焦司辰。`chronosSliderOpen` 控制司辰立绘，`computeDynamicTrunkEndY` 按活跃日与空档日调整时间轴长度。 | [KnowledgeGraph](../../src/components/KnowledgeGraph.tsx) · [画布控制](../../src/components/graph/useGraphCanvasController.tsx) · [时间轴布局](../../src/components/graph/geometry.ts) |
| 每日脉络 · 脉络流 | 按日或周折叠为摘要条。展开可看「迭代包」「人类决策」「记忆演进」「已验收任务单」。事件可按五类语义角色筛选，工具噪音从迭代记录中过滤。 | [DailyReviewStream](../../src/components/DailyReviewStream.tsx) · [buildDailyReviewStream](../../src/utils/dailyReview.ts) · [dispatchReview](../../src/utils/dispatchReview.ts) |
| 每日脉络 · 贡献矩阵 | 顶部常驻 GitHub 风格 52–53 周贡献热力图（五档绿阶、年份切换与操作类型占比）。月历按天排成七列，选中一天后在右侧读「修改动态」时间线与三类明细（仅有日汇总时显示代表样本）。年度视图用 7 列周对齐绿阶点阵与按月贡献动态。「文档矩阵」打开原有的文件矩阵。 | [DailyReviewCalendar](../../src/components/DailyReviewCalendar.tsx) · [ContributionHeatmap](../../src/components/ContributionHeatmap.tsx) · [贡献图模型](../../src/utils/contributionGraph.ts) · [日期汇总](../../src/utils/dailyCalendar.ts) · [文档矩阵](../../src/components/CalendarBoardView.tsx) · [矩阵窗口化测试](../../test/tl-cal-02-window.test.ts) |

**选日与返回。** 日历首次随索引载入定位到最近有记录的日期，手动选日或翻月后保留位置。只有当日汇总时显示已索引条数，明细载入后再展示文件与决定。通过来源入口从阅读器返回，会回到日历所选日期或脉络流已展开的时段。[日历](../../src/components/DailyReviewCalendar.tsx) · [脉络流](../../src/components/DailyReviewStream.tsx)

**从文档矩阵核对首稿。** 日期格、当天的文件清单及近期文件按首个记录版本打开。矩阵保留选中的日期和窗口，读完可直接返回。旧摘要缺少首版标识时，已知 v1 的文件仍能直达原文，其余文件打开时间线供核对。[矩阵与阅读器接线](../../src/components/app/AppMainViews.tsx) · [首版选择](../../src/utils/dailyCalendar.ts)

**从时段打开版本。** 迭代文件与记忆文件都取该文件在所选时段内最后一条已载入事件所指的版本。按发生时间查看时优先用来源时间，缺少时用采集时间。按采集时间查看时直接用采集时间。同一时刻用采集时间、事件 ID 依次定序。[时段排序与版本选择](../../src/utils/dailyReview.ts)

**证据不全时。** 事件缺少版本标识，条目显示「未记录版本」。已有标识但版本链暂未载入匹配行，阅读器显示「暂未取得这条记录所指的版本」，保留返回入口和文件时间线。取得该行后，按这个版本的快照可用性展示内容。[阅读入口](../../src/components/app/AppLibraryStage.tsx)

### 首页

顶栏主导航收敛为正交三项：**「日历 · 星图 · 资产库」**（[TopHeader](../../src/components/TopHeader.tsx) 保持 44px 单行与既定 `PrimaryTab` 键名 `'home' | 'panorama' | 'library'` 不变）。默认首屏为**案头单页台历**，默认收起左侧物理目录树，围绕「今天该审阅/拍板什么，过去每天推了什么」组织双焦段视图：[首页装配](../../src/components/HomeView.tsx) · [台历模型](../../src/utils/deskCalendar.ts)

| 视距 | 组件与入口 | 核心职责与视觉约束 |
| --- | --- | --- |
| 近景 · 案头单页台历 | [DeskCalendarView](../../src/components/DeskCalendarView.tsx)（`data-home-mode="calendar"`） | 顶部悬 1..31 **月微缩刻度眉**（迭代青点、拍板琥珀点、今日圈环）与 `退后看整月挂历 (M)`；下方在微暗衬底（`--desk-backdrop`）上居中展示 920px 暖白宣纸页（`--desk-paper`，深色模式下对应深暖炭灰纸面）。今日视图顶部内嵌单行「交代一件事」派单条（`D` 键聚焦、`⌘↵`/`Ctrl↵` 直发 Orca 并可选已装 Agent 胶囊，自动注入现行铁律与证据篮批注；Orca 离线时自动退化为 `[复制交棒单]`），右侧显示 `Orca 运行中` 状态微标；主体按虚线三原色顺序呈现：**待你拍板（琥珀，含历史遗留 `源自 MM-DD 遗留` 与原位 `QuickResolveForm`）→ 今日推进回合（青蓝，含进行中 Orca 沙盒行与 `[跳去车间 ↗]`）→ 新立长期记忆（苔绿与全量规则抽屉）**；有提交未验收时顶部展示回棒核对条。 |
| 今日清平诚实空态 | `isPeacefulEmpty`（同在 `DeskCalendarView`） | 严格遵循自然日时间诚实原则——历史工作回合绝不冒充今日。当「今日」无待拍板、无定案、无当日回合、无新立记忆、无当日服务端索引事件且无回执任务单时，呈现留白「今日清平」卡面（不叠三张写着「暂无」的盒子），页脚提供 `[← 翻看上一活跃日]` 便签与至多 3 份核心卷宗入口。 |
| 远景 · 墙上整月挂历 | [WallCalendarView](../../src/components/WallCalendarView.tsx)（`data-home-mode="wall"`） | 按 `M` 键、点击日期眉或 `退后看整月挂历 (M)` 切换（`120ms ease-out` `.glx-calendar-zoom-enter` 微缩放，支持 `prefers-reduced-motion` 降级）。7 列周一对齐月历格严格只放 3 样东西：**左上日期+微印、居中 `≤12` 字 `dailySign` 日签、底部 1..3 格青蓝脉冲条**，空白周日绝不填废话；顶条提供 `全部 / 仅看拍板日 / 记忆演进` 筛查胶囊；点击历史格跳转至该日台历存档页并挂出右上 `历史回放 · 回到今日 (T)` 书签；经 `onOpenDailyCalendar(date)` 唤起的日历跳转统一收敛回主页。 |

**首页日历快捷键。** 在非输入态且无修饰键时支持全局单键巡检：`D` 在今日单页台历聚焦「交代一件事」派单输入框（处于月挂历或历史日时自动切回今日）、`M` 在单页台历与整月挂历间缩放切换、`T` 一键跳回今天、`[` / `]` 在案头台历视图下严格按有内容的活跃日索引前后跳转（自动跳过空白周末与无提交日）。

首页预取记忆载体正文与近期提交，经 `buildDeskDayPageModel` 与 `buildWallMonthModel` 生成只读投影，不消费服务端全库未决总数 `decisionsUnresolvedTotal`（待决计数与卡片列表完全同源）。**拍板优先序与 `QuickResolveForm` 写法不变**：冲突来源最先，其次阻塞项、悬置天数与编号。[排序与分组](../../src/utils/decisionLists.ts) · [QuickResolveForm](../../src/components/QuickResolveForm.tsx) · [工作区写入](workspace-writes.md)

### 决策雷达

**从决定核对来源。** 顶栏雷达的「按文档」在每份来源文档下列出相关决定。点击事项打开该文档内第一条可定位的证据。同一文档的多条依据可以展开，按显示的版本号选择对应的行、Office 段落或 PDF 页码。单份依据的记载与决定汇总状态有差别时，两者并列显示。快速拍板沿用表单的首份依据，只在对应行提供。[决策雷达](../../src/components/DecisionRadar.tsx)

### 阅读器

**从文件追查变化。** 文件时间线默认按发生时间从新到旧排列，发生日期未知时标出采集时间，也可切换为全按采集时间排序；按日插入分组标头，并在版本徽标旁直接展示变更操作类型短标。只有日期精度的记录保留到天。版本下可展开相关事件，决定事件也可通过载荷中的版本标识关联原文。缺少标识或所指版本未载入的事件单列。快照不可用时保留版本记录。抽屉正文和轻预览都跟随所选版本，等待时显示读取状态。进入历史版本后，阅读器保留与最新版比对的入口，切版由读者决定。[时间线排序](../../src/utils/fileTimeline.ts) · [文件时间线](../../src/components/FileTimelineDrawer.tsx) · [轻预览](../../src/components/QuickPreviewModal.tsx)

**视频的精览与阅读视图。** QuickLook 对视频类只在**最新版本**出 `<video controls>`（播放地址 `fileCurrentMediaUrl` 对应当前磁盘内容，头行明示「播放对应当前磁盘内容」）；选中的是历史版本时落到通用元数据卡——历史版本只有元数据，不用当前内容冒充旧版。解码失败（error 事件）按文件+版本键记账，展示 `VIDEO_DECODE_FALLBACK_HINT` 与「用系统默认播放器打开」；阅读视图的 `resolveNonLegacyPreviewMode` 把视频类路由到新的 `video` 模式（不受快照档位影响，视频恒第三档），同一套兜底。轻预览头行另有「系统播放器」直达按钮（`onOpenWithDefaultApp`，含工作区越狱校验）。[轻预览](../../src/components/QuickPreviewModal.tsx) · [非旧管线预览面板](../../src/components/NonLegacyFilePreviewPanel.tsx)

阅读器标题栏是**恒定单行**：`ReaderFileHeaderSection`（[`readerChromeSections.tsx`](../../src/components/reader/readerChromeSections.tsx)）身份段 + 操作段，`index.css` 的 `.glx-reader-header` 显式 `flex-wrap: nowrap`。容器宽度 ≤980px 时不折行，只按固定顺序让位：变更提示 → 文档日期（`data-reader-header-secondary`，已去掉灰底胶囊；日期同时写进版本轴悬浮说明，隐藏后仍可查）→ 阅读状态文案（保留 `aria-label`）。阅读纸正文用 17px / 1.88 行高与行内 code 底色，长文段落间距沿用既有 `space-y-6`。

右栏 `RightInspector` 只承担阅读证据：所选对象详情、时光轨迹、引用与反向引用、决策归属、折叠的个人备注，以及底部「文件时间线」「加入证据篮」两个动作；文件物理操作与「复制给智能体」分别由标题栏 ⋯ 菜单与顶栏「交棒」统一承接。三栏不是无条件并排：展开溯源且窗口窄于 1536px 时，`AppLibraryStage` 自动收起左侧目录树（记住是自动收起，关闭溯源时恢复），把宽度让给正文；用户在展开期间手动改过侧栏则尊重手动状态。

原位拍板卡（`DecisionResolveCard`）默认只露议题、方案、备注与「确认拍板 / 已知悉」；确认人、角色、生效范围与生效日期折叠为一行「确认身份：… · 修改」，确认人缺失时自动展开。Markdown 阅读模型（[`readerMarkdownModel.ts`](../../src/components/reader/readerMarkdownModel.ts)）在不使用 `dangerouslySetInnerHTML` 的前提下安全解析常见 GitHub 风格 HTML 标签（如 `<p align="center">`、`<div>`、`<img width height alt>`、`<a>`、`<strong>`、`<em>`、`<code>`、`<hr>` 并跳过 `<!-- ... -->` 注释，同时完整保留反引号代码片段与泛型尖括号字面）；围栏代码块交给 `tokenizeCodeLines`（[`codeSyntax.ts`](../../src/utils/codeSyntax.ts)）按围栏语言着色；非 Markdown 源码预览走同一套 tokenizer。

### 取数

所有请求经 `workspaceClient.ts` 的 `requestJson` 与 `requestJsonPost`。两者**不抛异常**：`toResult` 只在状态码 2xx 且包络 `ok === true` 时算成功，网络层失败映射为 `code: 'ABORTED'` 或一句连接提示。基址默认同源；桌面壳通过 `window.__GUANLAN_API__` 注入内嵌服务的随机端口。

首页从 bootstrap 取得前 100 条文件摘要及全库计数，与阅读状态合并后即可显示。专项摘要独立加载，进入资产库、全景、命令面板或上下文抽屉时取完整产物状态。前端在目录界面或文件操作需要时请求 `/folders`。

有后续游标时，`fetchAllFileSummaries` 每页最多读取 500 条，直接并入 `fileCacheRef`。续页复用首批筛选统计。游标失效时从新首页读取统计，工作区切换或启动请求被替换时取消在途分页。只有同一代际收齐全部文件 ID 才清理缓存和阅读进度。随后读取关联与服务状态，发现更新的代际就重新取数。[文件分页契约](../../native/docs/contract-query-api.md#13-get-apiv1files)

实时更新靠 `subscribeWorkspaceStream` 订阅 `GET /api/v1/stream`。它为 `hello`、`workspace-change`、`dispatch.updated`、`decision.resolved` 与 `dispatch.unblocked` **显式注册命名事件监听器**，因为 `EventSource.onmessage` 只收未命名事件；收到 `dispatch.unblocked` 时仅在用户显式勾选自动唤醒开关且目标平台为 `orca` 时调用 `postWakeDispatch`。

### 状态如何流动

- **事实放在 ref 里，React 状态是它的投影。** `fileCacheRef` 存放文件清单。`files` 在首批和加载结束时立即更新，中间页由 `publishFiles` 以 150 毫秒尾沿防抖合批发布。目录元数据未变时，单篇详情水合与 Markdown 正文补齐只更新 `hydratedFilesById`。`activeFile` 通过 `fileById` 和详情缓存取值。`applyFileSummaries` 遇到新版本或删除时同步失效旧详情。
- **SVG 封面正文补齐走目标化行替换。** `publishContentFor` 只替换一行，其余行保持引用身份，让首页/画廊卡片上的 memo 不失效。
- **关闭态浮层与非 Markdown 链接索引按需惰性计算。** 命令面板（`useCommandPalette`）、轻预览队列（`useQuickPreview`）、文件/目录移动选项（`useFileOps` / `fileOpFolderOptions`）、筛选下拉（`FilterDropdown`）、增量聚光灯（`spotlightItems`）、阅读岛明细表（`ReadingIsland`）及阅读器 Markdown 路径索引（`useReaderController`）在未开启或非 Markdown 文件时跳过全量扫描。
- **代际计数当竞态守卫。** `eventFetchGenRef` 让旧窗口的在途请求作废；`dayQueryRef` 配合 `sameDayQuery` 防止日期窗口串页。
- **按工作区分桶的持久化。** 阅读状态与静音文件夹按 `workspace_id` 分桶存在本机存储；阅读状态经 `coalescedPersist` 做 800 毫秒尾沿合批写入（页面隐藏、切换工作区或项目前立刻补写）。
- **切换工作区或项目时整体复位。** `resetWorkspaceScopedState` 重置全部工作区范围内的状态（含 SSE 断连状态与重扫/重试防重锁）。桌面端切换工作区期间，由 `switchingWorkspace` 与同步镜像 `switchingWorkspaceRef` 暂停旧后端的 SSE 订阅、任务与状态轮询以及断连/扫描失败红条，改为在 `AppBanners` 展示中性「正在切换工作区」状态条。
- **切换聚焦项目有过渡条。** `useMultiProjects` 的 `activatingProjectId` 是「正在激活的项目」的事实源：它在发起激活请求**之前**置上、在请求返回**之后**才清，中间至少维持 `PROJECT_SWITCH_FEEDBACK_MIN_MS`（400 毫秒），请求再快也不会只闪一帧。期间 `App` 渲染 `ProjectSwitchTransition`：窗口顶部一条不确定态进度条（`.glx-switch-progress`，只动 `transform`，`prefers-reduced-motion` 下停帧成整条实心亮线）加一层整窗遮罩，吞掉这期间的点击，避免切到一半误触。遮罩的 `z-index` 高于弹层（z-50）、低于 toast（z-60），切换失败的提示仍能看见。切换期间顶栏的项目下拉按钮禁用并转圈；`handleActivateProject` 用 `activatingRef` 拒绝并发的第二次切换。

### 订阅方式

视图不做选择器订阅。`App` 调用一次 Hook，把整个 `ctx` 传给五个分节，分节再按需解构 20 到 70 个字段。任何状态变化都会让 `App` 与五个分节重新渲染，下层视图通过逐个传 props 隔离。高频或局部的纯展示状态（画布主题 `canvasThemeStore`、后台语义整理进度 `l4aProgressStore`）不进 store 状态，由对应叶子组件经 `useSyncExternalStore` 订阅，避免更新拖动整棵 `App` 树重渲。

store 反过来从组件导入值（`pageItemToEvent`、`enterEventFrame`、`Tabs`、`toastManager`），组件又从 store 导入类型与常量。这是导入 store 的测试会把整棵组件树拉进来的原因。

## 约束与失败行为

- **数据没接通时不拿演示样本兜底。** 未接通时是中性的空配置（`EMPTY_WORKSPACE_CONFIG`）；测试不得导入生产演示数据。
- **清单不完整时不剪枝。** 后台续拉失败时缓存只是部分清单，直接按它剪枝会把未拉到页文件的阅读进度、收藏与本地批注永久删除，且阅读状态会在合批窗口后写回本机，没有补救机会。只有续拉成功且清单完整（条数与服务端计数对得上）才剪枝。
- **磁盘改动带来新版本时必须让旧的详情缓存失效**，否则阅读器停在旧版本，「标为已读」会标错版本，未读永远清不掉。
- **失败或取消的内容请求不缓存成空对象**，否则同版本正文补齐后仍命中旧的空对象，预览永远缺失。
- **入口负责加载样式。** `main.tsx` 导入全局 `index.css`，组件样式由 `App.tsx` 集中导入。node:test 经 tsx 直接加载组件和纯函数，这些模块不能导入 `.css`。
- **纯函数模块不得导入 `.css` 或 React。** `src/utils` 下的规则模块要在 node 测试里直接可导入。
- **存储访问必须对 `window` 不存在和抛异常都安全**（`safeStorage.ts`）。隐私收紧的浏览器里首次访问 `localStorage` 就会抛 `SecurityError`，在渲染路径里裸读会让整棵树白屏。
- **桌面壳 absent 时一切降级。** `desktopBridge.ts` 的每个函数都先判断桥是否存在。
- **构建身份在编译期注入**（`__GUANLAN_APP_VERSION__`、`__GUANLAN_GIT_SHA__`、`__GUANLAN_BUILD_TIME__`）。`appBuildInfo.ts` 在这些常量不存在时（node 测试）回退到兜底字面量。
- **没有国际化层。** 界面文案是中文字面量，`<html lang="zh-CN">`。
- **没有 ESLint、Prettier 或任何格式化工具。** `npm run lint` 是 `tsc --noEmit` 加注释门禁（`scripts/lint-comments.mjs`）。

## 样式约定

复审已有界面和设计新交互时，先确定用户此刻要判断什么，再决定哪些信息常显、哪些按需展开、哪些情形值得打断。具体取舍见[时间与注意力](../product-principles.md)。

- Tailwind 4 工具类为主，语义色经 `index.css` 的 `@theme inline` 映射成 CSS 变量。
- 四个独立 CSS 文件：`index.css`（令牌与全局）、`styles/motion.css`（动效层）、`components/canvas/canvasWidgets.css`（舷窗内的 `.cvw-*`）、`components/eventGraph.css`（下钻层）。后两个只使用 `--cv-*` 令牌，`canvas-theme.test.ts` 守着画布文件里不出现裸十六进制色值。
- `data-*` 属性是测试钩子，例如 `data-cal-row`、`data-reader-shell`。

## 验证

```sh
npm run lint
npm test
npm run build
```

`npm test` 通过 tsx 和 node:test 执行 TypeScript 用例，文件匹配范围见 [package.json](../../package.json)。断言有三种风格并存：调用真实函数或用 `react-dom/server` 渲染真实组件；把源码文件当字符串读出来做子串或正则匹配；个别用例起真实的本地 HTTP 桩服务或子进程。没有 DOM、没有事件模拟，点击与滚动的接线靠代码评审保证。

单独跑一个文件：

```sh
node node_modules/tsx/dist/cli.mjs --test test/a03-watcher-sse.test.ts
```

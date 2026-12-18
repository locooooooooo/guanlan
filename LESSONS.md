<!-- reviewed-through: 7e0b5fa (2026-11-24) -->

# 合并进来的工作给出的教训

观澜的代码有很大一部分由智能体编写，再由人或智能体评审后合并。合并进来的工作会出问题：同一个 bug 修了又修，验证做得太薄，文档写了没人跑。这里留下从这些问题里学到的东西。改代码之前先读。每条教训先写规则，再写为什么，最后是证据。一条教训在 3 个不同的日子被评审发现，就并入 [docs/code-standards.md](docs/code-standards.md)。

**初始内容从哪里来。** 仓库以单个压缩提交开源（`7e0b5fa`），更早的提交历史不在仓库里。所以下面多数教训不是从逐日复盘里来的，而是**回填**的：从源码注释和回归测试里留存的记录还原出来。每条都指向仓库里现在还读得到的证据，标注了「来源」。回填的教训只代表「出过这个问题」，不代表「评审见过几次」。从这之后，新的教训来自对合并提交的复盘，会写明是哪次。

## 读不全的时候

- **读不到、读不全，就保留原状并报告，绝不当成「没有」。**
  - 采集器对读不到的目录「保留原有记录，报告问题，不判定缺失」；触到文件数或深度上限时标记范围不完整，这一轮不做缺失检测。来源：`index/collector.rs`、`index/mod.rs` 的 `reconcile_collected`。
  - 前端的后台续拉失败时，缓存只是一部分清单。阅读状态每次变化就写回本机，按这份清单剪枝会把没拉到页的文件的进度、收藏、批注「永久删除」，且没有补救机会。现在只有续拉成功且条数与服务端计数对得上才剪枝。来源：`src/stores/useWorkspaceStore.tsx` 的剪枝守卫。
  - 参考工作区离线时保留最后已知的摘要并标 `online = false`，「绝不伪造在线数据」。来源：`guanlan-service/src/mounts.rs`。
- **半成品不冒充成品。**
  - 检索索引还在建或被清空时，检索端点返回空结果加状态字段，「绝不拿半成品索引冒充结果」。来源：`query/search.rs`。
  - L4A 进度 `total = 0` 时置空，不造 100% 的假进度。来源：`src/stores/useWorkspaceStore.tsx`。
  - 状态投影在没有服务端数据时走本地回退，未决计数如实为 `null`，不拿 `0` 冒充已对账。来源：`src/utils/stateProjection.ts`。

- **从历史记录打开原文，要等到文件与版本都匹配再显示正文。** 文件摘要可能先于版本链到达。如果阅读器在这段间隙展示当前版，核对旧方案的人就会看到后来改过的尺寸。移除版本检查后，「阅读每日记录时，版本链未载入也不会短暂展示最新版正文」会读到最新的 150 厘米，恢复检查后读到旧版的 120 厘米。[阅读器回归测试](test/home-sidebar-daily-calendar.test.ts)

## 缓存与派生数据要跟着事实走

- **事实变了，建立在它上面的缓存要失效。** 磁盘改动带来新版本时若不丢掉旧的详情缓存，阅读器停在旧版本，「标为已读」标错版本，未读永远清不掉。来源：`applyFileSummaries`。
- **没定下来的状态不要缓存。** 占位版本行先到时缓存了空对象，正文补齐后仍命中旧对象，预览永远缺失。只缓存可判定的终态。来源：`src/utils/filePreviewCache.ts`。
- **目录刷新失败也要记下尝试时刻。** 一次枚举失败后只保留旧目录，沿用旧的过期时间，会让项目树和总览的每个请求都立即重扫。`folders::tests::failed_refresh_reuses_last_listing_for_one_ttl` 用暂时离线又恢复的目录守住重试间隔。
- **多套缓存各管各的，就会互相覆盖。** 正文曾分散在三套缓存里：一个入口把「已请求」永久标记，失败后不再补取；晚到的详情整链替换版本列表，丢掉已经并入的正文。现在统一由一个带字节预算的协调层管。来源：`src/utils/revisionContentStore.ts`。
- **发起新查询时先作废旧窗口。** 「此前漏 bump」：切换「仅未定时事件」时没有推进代际，旧指纹签发的在途游标续页把旧窗口的事件追加进了新窗口。来源：`toggleUndatedEvents`。
- **派生数据可以丢弃重建，但规则版本要登记。** 检索索引的规则版本与库内标记不符时自动全量重建。抽取规则版本一升就是全量重派生，必须是一次独立的变更。来源：`index/search_index.rs`、`index/writer.rs` 的 `EXTRACT_RULE_VERSION`。

## 不可信输入

- **解析器的每一步都必须前进，并且有硬上限。** PDF 词法器在三个位置各出过一次原地打转，每次都把进程内存推到数十 GB，最后以 96 GiB 分配失败崩溃：
  - 内联图像找不到 `EI` 边界时原地 `continue`；
  - CMap 流里的游离 `>` 被通用分支反复推成空 token；
  - 解释阶段的文本累计没有封顶，「直到序列化时才崩溃」。

  三次都来自真实的 CAD 或打印 PDF，每次各加一道上限和一个回归测试。来源：`index/pdf.rs` 的 `stray_gt_in_cmap_terminates_tokenization`、`inline_image_without_ei_terminates_tokenization`、`page_text_accumulation_is_hard_capped`。
- **解析崩溃不能拖垮唯一写线程。** Office 与 PDF 解析都包在 `catch_unwind` 里。来源：`index/office.rs`、`index/pdf.rs`。
- **按字节切字符串之前，先确认切在字符边界上。**
  - 非 ASCII 路径的第 8 个字节落在多字节字符中间，`path[..n]` 在启动时 panic。来源：`domain/mounts.rs` 的 `strip_extended_prefix`。
  - 按字节取哈希前两位，遇到以多字节字符开头的损坏哈希就 panic。来源：`storage/mod.rs`、`index/ident.rs`。
- **写下去的字节必须与登记的哈希一致。** 快照落盘前重读临时文件重算哈希，不符就按「本轮不稳定」丢弃，等下一轮。采纳草案时先校验、再原子改名。来源：`Writer::write_snapshot_to_disk`、`index_jobs.rs` 的 `write_workspace_file`。

## 跨实现一致性

- **两份实现的规则，先有共享向量。** Token 估算与阶段分类各有共享向量文件，两端同读。卡点块解析与密钥脱敏也是双份实现，却没有共享向量，改的时候只能靠人记得两侧同步。来源：`native/testdata/token-vectors.json`、`stage-vectors.json`。
- **身份公式连怪癖都要照抄。** 用 `chars()` 代替 `encode_utf16()` 会让含 emoji 的路径算出不同的 ID。用 `canonicalize` 求 `rootKey` 会引入 `\\?\` 前缀。`detail_json` 的键序是手工拼串保住的。`mtime` 列声明是 INTEGER，真实库里绝大多数行却是 REAL。来源：`index/ident.rs`、`domain/path_win32.rs`、`index/derive.rs`、`storage/mod.rs`。
- **同一毫秒里的两次操作要有不同的事件身份。** 连续重命名、移动、删除曾在事件身份上碰撞，事件被静默丢弃。现在用严格单调的时间戳。来源：`index/file_ops.rs` 的 `monotonic_now_iso`。
- **被跳过的对拍不算跑过。** 身份向量夹具不在 git 里，缺文件时那个测试打印 `[skip]` 就返回。来源：`domain/vectors_fixture_test.rs`。
- **品牌徽曾有四份独立拷贝，换图标要一次换完。** 同一枚「司辰翼漏银匣徽」过去分别活在 `gen-icon.mjs`（→ `app-icon.png` → `icons/**`）、`BrandMark.tsx`、`public/guanlan-logo.svg` 与 `index.html` 的内联 favicon 里，互相没有引用；只改桌面源图会留下一新一旧两套母题。现在徽标已收敛为**位图单一来源**：设计原稿 `public/assets/guanlan-logo-source.png` → `gen-icon.mjs` 裁剪/圆角/缩放出 `public/guanlan-logo.png`（界面与 favicon）与 `app-icon.png`（桌面源图）→ `tauri icon` 出 `icons/**`。改徽标的顺序是「换原稿 → 跑 `gen-icon.mjs` → 跑 `tauri icon`」，不要手改任何中间产物。测试只锁像素探针与来源存在性，锁不住几何漂移，改完要在 16–128px 明暗底对照图上逐格目检。来源：`test/brand-chronos-identity.test.ts`。
- **3D 渲染稿当徽标，小尺寸是它最弱的一档。** 粉调 3D 稿在 28px（顶栏 sm）及以上读得出「粉块 + 金沙漏」，缩到 16px 的浏览器标签页就糊成粉白方块：这类原稿的信息密度是给 256px 以上看的，缩放解决不了。要么让设计另出一版小尺寸简化稿，要么明说 favicon 辨识度下降，别假装缩放就够了。来源：`public/assets/guanlan-logo-source.png`（1254px 稿）、16/28/32/48/64/128px 明暗底对照目检。
- **换了 exe 的图标，Windows 还会继续显示旧的。** 图标按「路径」缓存在 `%LOCALAPPDATA%\Microsoft\Windows\Explorer\iconcache_*.db` 里，只替换 exe 不会让它失效；任务栏、桌面、开始菜单都会继续画旧标，看起来像「没换」。验证方法是直接从 exe 里抽图标：`ExtractAssociatedIcon(exe)` 拿到的是磁盘上的真实资源，与屏幕上显示的不一致就说明是缓存。修复顺序：结束 `explorer.exe` → 删除 `iconcache_*.db` → 重启 `explorer.exe` → `ie4uinit.exe -show`。来源：本次换标后任务栏仍显示旧曜石徽，抽出的 exe 图标已是粉标，清缓存后一致。
- **`setup.exe` 的图标不是应用的图标，要单独配。** `bundle.icon` 只影响应用 exe 与运行期图标；NSIS 安装器与卸载器各有一项独立配置，不写就退回 NSIS 自带的「地球 + 下载箭头」。`bundle.windows.nsis.installerIcon` 与 `uninstallerIcon` 都要指向 `icons/icon.ico`。MSI 在 Tauri 里没有对应配置项，仍是通用图标。来源：`native/crates/guanlan-desktop/tauri.conf.json`、`dist-release/Guanlan_1.2.4_x64-setup.exe` 抽出的 256px 图标。

## 并发与状态

- **运行中的任务不能再并入新工作。** `ChangedPaths` 若并入正在运行的任务，二次保存会被静默丢弃。现在只并入仍在排队的同类任务。来源：`index_jobs.rs` 的 `changed_paths_never_merges_into_already_running_job`。
- **同哈希的恢复候选只能用一次。** 两个同哈希的新文件各自认领同一个缺失文件，会算出相同的版本 ID，在事务里撞唯一约束，回滚整轮对账。命中后立刻移出候选池。来源：`reconcile_collected`。
- **状态机的幂等就是 `running` 的持久性；首次落库是静默的。** 没有既有行时的第一次写入不发迁移事件、不计变化、不推进代际。来源：`index/state_engine.rs`。
- **连接归还之前，先清掉上一个请求的取消标志。** 否则「上一请求的取消误伤复用连接的新请求」。来源：`http/query_exec.rs`、`ReadonlyStore::reset_query_state`。
- **panic 过的查询不能把连接带走。** 此前一次 panic 让读事务永不结束，后续查询被钉在旧快照上。来源：`storage/mod.rs`（RAII 读事务守卫与连接重建）。
- **测试起的常连接要显式断开。** fetch 默认 keep-alive，`server.close()` 会一直等。来源：`test/workspace-client-v1.test.ts`。
- **服务停机前先协作取消在途长任务，且绝不在异步工作线程上裸 `join` 阻塞线程。** 桌面端切换工作区时，`RunningService::shutdown` 先关了 HTTP 与 SSE，再在异步上下文里等 `IndexJobManager::shutdown` 的 `writer_thread.join()`；若旧工作区含大体积音视频文件、正跑整盘 `VerifyAll` 流式 SHA-256，写线程无法中断，导致切换卡死数十秒乃至数分钟，期间前端对已停机的旧端口持续报「连接已中断 / 扫描失败 / 无法连接观澜读服务」。现在取消标志贯通采集、64 KiB 流式哈希与事务前对账，`ProjectRuntime::shutdown` 先发取消信号再进 `spawn_blocking` 等写线程退出，前端在切换窗口内暂停旧后端 SSE 与轮询。来源：提交「desktop: 切换工作区或停机时协作中止在途扫描，消除假断连报错」。

## 写入护栏

- **会写用户文件的路径都要过同一套护栏。** 只读保护加在了文件与文件夹操作上，拍板回写、草案采纳、MCP 宿主配置三条写路径漏了。新增写路径时要对照[工作区写入](docs/subsystems/workspace-writes.md)的护栏一览补齐。来源：2026-11-24 编写子系统参考时发现；2026-11-28 补齐（提交「http: 拍板回写、草案采纳与 MCP 宿主配置端点补齐只读写护栏」）。
- **冲突不覆盖。** 拍板回写、草案采纳、桌面壳保存都用 CAS，冲突时不写文件，把本来想写的内容存成草案。写 MCP 宿主配置时，已有文件解析失败就中止，「以避免覆写人工配置」。
- **删除只进回收站。** 严禁对用户工作区文件调用任何永久删除 API。
- **两阶段导出。** 先预览拿到令牌，再确认导出；参数漂移就拒绝。来源：`application/capsule.rs`。
- **人工审阅不可跳过，失联如实标未知。** 修复动作只有两个白名单，没有任何直接完结的动作。来源：`application/review_board.rs`。
- **候选事项不自动采纳。** 编织器只产出候选与证据。来源：`domain/candidate_weaver.rs`。

## 性能是有代价的，要量

- **分别量首页可见和全清单载入。** 首页只判断项目有没有专项，等待每个文件的产物状态会随库增长。实测 60,907 份活跃文件时，专项摘要为 107 字节，完整投影为 24,788,844 字节。浏览器还要单独验证外部字体迟到时本地首页能否绘制。[状态投影回归](native/crates/guanlan-service/src/http/longtask_tests.rs) · [首屏回归](test/perf-selection-and-lazy-overlays.test.ts)
- **先选样本，再按入选文件去重计数。** 窗口查询外层的 `rn <= samples` 可以限制返回行数，内层的关联计数仍可能对每个候选执行。时间线只取 1 条样本时，给未入选文件再加 512 条引用，旧查询从 36,813 增至 135,055 条 SQLite VM 指令。回归用例同时检查同一文件入选两次的开销。[事件聚合测试](native/crates/guanlan-core/src/query/events_tests.rs)
- **只比较版本身份，不重算内容。** 未读统计曾对每个基线落后的文件跑全文二维 LCS，「2200 份文件就是 2200 次」。来源：`hasUnreadChanges`。
- **分页不能每页重读全量。** 文件摘要、事件、决定、版本链各有一次「不再每页全量重读」的修复。来源：`query/` 各模块的查询计划与分页实现。
- **频繁切换的状态不要放进 React 树。** 画布主题用 `useState` 时一次切换是整棵树重渲两次，实测 2.1 秒；移出 React 状态后 723 毫秒。来源：`src/stores/useWorkspaceStore.tsx` 的 `handleCanvasThemeChange`。
- **大列表要开窗。** 日历一次渲染 4776 天、上万个元素，改成窗口化加聚合槽。来源：`test/tl-cal-02-window.test.ts`。
- **按名字找子节点要查表，不要在数组里线性找。** 非当前项目的目录树在构建时，每插入一条路径都在父节点的 `children` 里 `find` 一遍，同一目录下的子目录越多越慢：5 万个子目录要 16.8 秒，改成按（父节点，名字）查表后 0.12 秒。来源：`src/utils/sidebarTree.ts` 的 `createChildLookupByParentAndName` 与它的回归测试。
- **大正文走流式，内联有字节预算。** 此前整读快照再复制再序列化，单请求峰值是正文的三倍。来源：`http/response_budget.rs`。
- **读取用流式哈希，恒定内存。** 代价是变更文件读两遍，换来的是 2 GB 的视频也只占 64 KiB 的缓冲。来源：`index/collector.rs`。
- **表达式索引要对着真实的查询计划验收，只断言「命中索引名」不算。** `idx_files_ws_status_normpath` 的 `REPLACE` 查找串写成了空串，索引等于按路径原值排序，而分页查询比较的是反斜杠。规划器照样报「用了这条索引」（拿它做 `workspace_id` 与 `status` 的等值查找），同一个计划的下一行才是 `USE TEMP B-TREE FOR ORDER BY`，所以只断言计划里出现索引名的测试一直是绿的，实际每一页都在整序。现在索引定义与查询的排序键共用一个常量，测试拿真实的页查询去跑 `EXPLAIN QUERY PLAN`、断言没有 `TEMP B-TREE`；另有一条测试断言顺序确实是 `/` 分隔的路径，因为共用常量之后两边会「一致地错」，只有顺序能发现。[查询计划测试](native/crates/guanlan-core/src/query/files_tests.rs) · [旧库就地重建](native/crates/guanlan-core/src/index/writer.rs)
- **同一台机器上的前后对比，放在同一个进程里交错跑，先比结果再比快慢。** 这台机器的噪声有 ±30%，分两次跑分不清是优化还是抖动。采集器的基准把改造前的实现冻结成一份副本，与新实现逐轮交错执行，结论只取同一轮里的比值；两边的采集结果逐字段相等之后才谈耗时。来源：`index/collector.rs` 的 `parallel_collection_matches_single_threaded_collection`。
- **量之前先排除杀毒软件的实时扫描。** Defender 对每个新打开的文件约 35 毫秒，6 万个文件的采集几乎全在等它，进程只占用很少的 CPU，看起来像卡死。用一个只做打开操作的探针量单次开销就能确认。不去改用户的杀毒设置，只在跑基准前把文件预热一遍。用户第一次索引大目录时等的主要也是它。
- **「两边等价」的测试抓不到两边一起变的回归，改造前的输出要先钉成向量。** 「并行采集与单线程采集逐项相同」的测试，在把「深度截断后就停止遍历」这个旧回归重新引入时照样是绿的，因为两种采集方式一起变了。把改造前的实现在 208 种场景（文件数上限 × 深度上限 × 熔断 × 取消）下的输出钉成表之后，同一个变异才变红。来源：`index/collector.rs` 的 `collection_outcomes_match_the_vectors_pinned_from_the_previous_collector`。
- **一次性的开销也要拆开来量。** 修正分页索引会让每个既有库在首次打开时走一次迁移。真实库副本上这一步是 14 秒，其中索引重建只有 55 毫秒，其余全在迁移前的备份上：每步只拷 64 页，每步都在目标库上提交一次事务。步长改成 2048 页后拷贝从约 13 秒降到约 4 秒，不动任何持久化设置。来源：`storage/migration.rs` 的 `BACKUP_PAGES_PER_STEP`。
- **界面里跟着文件数走的整表派生，要么改成跟着事件走，要么先分清冷热。** 每日复盘流只为知道「带事件的文件落在哪个任务包」，却把全部文件归组成任务包，连每份文档的阶段与摘要都算一遍：6 万份文件时这一步 315 毫秒，而当天只有 1 条事件。改成按需解析之后，只有出现迭代事件的文件才落到包上，口径逐字保留（同包另有非噪音成员的噪音文件照旧入卡，钉在测试里）。来源：`src/utils/dailyReview.ts` 的 `createPackageResolver`。
- **逐文件取本地日期不要走 `Intl.formatToParts`。** 「最近更新」给每份文件取一次本地日历日，每次都经 ICU 拆字段，6 万份文件 250 毫秒；本地时区下改用 `Date` 的取值方法后 24 毫秒。指定了时区、或年份不是四位数时仍走 Intl。测试把进程设到东八区，拿跨日的固定值和一批样本与 Intl 逐字对比，因为持续集成的机器跑在 UTC 上，用 UTC 取值方法的变异在那里不会变红。来源：`src/utils/timeFormat.ts` 的 `localPartsOf`。
- **对账里逐个文件查库的部分，按文件数决定要不要整表预载，并先在同一个进程里按旧写法量一次基线。** 身份识别原来每个文件至少查两次库（文件行、最新版本），每出一个新文件还要把整个恢复候选池扫一遍。现在采集到的文件数达到 `BULK_IDENTITY_MIN_FILES` 时三条查询整表预载，恢复候选按最新内容哈希建索引，一个新文件只和同哈希的候选比；定向对账只有几个文件，仍逐个查。60,385 份文件的稳态库上，按旧写法逐个查是 7.5 秒，预载的几个单项各在 0.2–0.6 秒。两种读法写出的历史逐表对拍。稳态下新实现的整段耗时没有量到干净值：那次测量赶上了异常的库状态（见下一条），测出 85 秒，不能当证据。来源：`index/mod.rs` 的 `IdentityLookups` 与 `bulk_identity_lookups_write_the_same_history_as_per_file_lookups`。
- **量库上的耗时之前，先看它的 WAL 有多大。** 首次索引中途被终止的测试库留下 4.27 GB 没做过检查点的 WAL。在这份库上，一个事务里 60,385 次 `touch_file` 用了 189 秒，同一轮的身份识别段是 85 秒；全新库上写入 6 万份文件的事务是 17 秒。那次没有在检查点之后重测，因果只到「与 WAL 状态同时出现」为止。做法：接手一份库之前先看 `index.db-wal` 的大小，异常大的先做一次检查点再量。
- **首次索引的耗时按阶段在同一次运行里记全，不同次运行的阶段不能拼在一起。** 6 万份 markdown 的全新索引到状态机完成为 15 分钟：采集 661 秒、写快照与首版推导 205 秒、事务 17 秒、派生重建 12 秒，搜索索引另计。更早一次运行里事务之后多出半小时，当时没有逐段探针，归因不到具体阶段；带探针重跑没有复现。同一时段单独量到「首次读一个 8 KB 的文件要 44 毫秒，紧接着重读是 0.04 毫秒」，所以更可能是环境里的冷读。没有改动杀毒软件的设置去验证因果。

## 验证

- **改 Windows 文件关联时，把已有默认应用放进夹具，并实际构建两种安装包。** Tauri 的 NSIS 默认关联宏会改写扩展名的默认值，WiX 的跨组件引用要到链接阶段才能验证。此次在带有其他默认应用和候选项的隔离注册表里执行了安装、打开和卸载。MSI 链接时报告 `[#Path]` 跨越两个 Feature，改用安装目录后通过。[桌面壳](docs/subsystems/desktop-shell.md#从资源管理器打开文件)

- **写了测试不等于跑了测试。** 早期合入的测试曾只写了用例却跳过执行 `npm test`/lint/build，直到后续统一门禁才发现问题。来源：日历与时间线回归测试历史。
- **测试名要和断言一致。** MCP 代理的 `tools/list` 测试原名里写着「四个」，断言的却是 6 个；另一个用例的标题曾写「耗时 < 40ms」，断言的却是小于 120。两处现已改成一致。
- **验证命令要真的跑到测试。** 编写子系统参考时，三条 `cargo test` 命令的过滤条件写成了测试文件名，而模块路径其实是另一个名字，每条都匹配到 0 个测试、退出码却是 0。逐条真跑、看「running N tests」的 N 才发现。来源：提交「docs: 十二个子系统的设计参考」。
- **改之前先跑一遍基线。** 建立这套规范时先在未改动的提交上跑全部门禁，才发现 `npm run build` 有一次偶发崩溃。没有基线就分不清是自己弄坏的还是本来就有。
- **测试不碰真实数据目录。** 不设 `GUANLAN_DATA_DIR` 时，Rust 测试会写进已安装的观澜正在用的那个目录。
- **文档里的数字会过期，链接不会。** 契约文档写着 MCP 有 4 个工具、监听是 8 秒轮询加 1500 毫秒防抖、采集上限是 5000 和 14，代码早已是 6 个、100 毫秒加 220 毫秒、20 万和 32。写文档时链接到源码里的常量，不抄数值。同理，文档里引用提交写标题，不写哈希：提交说明一旦改写，哈希就全变了，而分支被压缩合并后它们在 `main` 上根本不存在。来源：提交「docs: 说明文字与源码对齐」。
- **检查工具自己也会错，先用已知的结果校准它。** 建立这套规范的过程中，我写的一次性检查给过三次错误结论，每次都是「没问题」，回头复核才发现不对：内联在 shell 里的 `node -e` 因为转义，把能匹配的判定式说成不匹配；变异脚本没找到目标文本却照常退出，测试全绿被当成了变异没被测出来；下载文件的路径里带了斜杠，文件根本没写成，检查结果全是「不存在」。做法：检查写成脚本文件；变异工具找不到目标就报错；每个检查先对一个已知应该报错的输入跑一遍，再用它的结论。还有一次是变异脚本的辅助函数把替换函数本身写进了文件：测试红了，红的却不是想验证的那一条。变异工具每施加一种改动，都要把实际写进去的行打出来。再有一次，变异脚本每一轮都没有真的还原源文件（存原文的函数从未被调用），六种变异叠在一起跑，记录看上去条条被抓到，回头核对才发现三个文件都停在变异之后的状态。现在每一轮施加之前先确认文件与原文逐字相同，全部跑完再逐个核对一遍。
- **测试绿不等于测到了。** 新写的两条测试，在理应打破它们的变异下仍然是绿的。一条只喂了一组汇总，「取第一组」和「取最后一组」没有区别；另一条的变异点根本不在被测路径上。每条新测试都要用一次变异确认它会变红。来源：提交「scripts: 一条命令跑完全部门禁」的开发过程。
- **跑不起来的流水线，把里面的脚本抽出来在本地跑。** 发布工作流没法在本地触发，就把每段 `run:` 原样抽出来，用临时的本地标签和一个记录参数的 `gh` 替身演练。第一轮就抓到一个真错误：预检那一步没有 `set -e`，预检失败之后退出码被下一行盖成了 0，构建会照常进行。来源：提交「release: 推送 v* 标签即构建安装包并发版」的开发过程。
- **先确认依赖的运行时还在不在。** `main` 上的 CI 用的 `actions/checkout@v4` 这些 action 跑在 Node 20 上，而 GitHub 在 2026-09-23 把 Node 20 从托管 runner 上移除了。升级 action 之前先看它的 `action.yml`：`using` 是什么，自己用到的输入还在不在。来源：提交「ci: action 升到基于 Node 24 的主版本」。
- **本机装的 npm 和 CI 的不是同一个版本时，本机通过说明不了 CI 会过。** 仓库里曾有一个没人用的顶层 `esbuild ^0.25`，Node 24 自带的 npm 11 放行它，CI 用 Node 22 自带的 npm 10 则让 `npm ci` 直接以 `ERESOLVE` 退出。依本机结果写下「`npm ci` 不受影响」，直到照 `ci.yml` 用 Node 22 跑一遍才发现。做法：把 CI 用的 Node 版本取到独立目录里，照工作流的命令原样跑一次；依赖树另有一个不联网的测试（`npm ls --all`）守着。
- **在输出里找「跳过」的提示之前，先确认那段输出到得了你眼前。** 门禁曾在 `cargo test` 的输出里找 `[skip]`；守它的单元测试喂的是手写的输出，一直是绿的。可 libtest 会截获通过的测试打印的内容，那段输出从来到不了门禁：同一台机器上 381 个「通过」里，有 3 个测试其实提前返回了、什么都没验证，门禁一次也没提过。做法：让测试把跳过的原因写进 `GUANLAN_TEST_SKIP_LOG`，门禁读那个文件；再对着真实的一次运行，看记录里有没有点名。
- **并发写同一个文件时，整行拼好再写一次。** 跳过记录最初用 `writeln!(file, "{name}: {reason}")` 直接写，格式化宏会把一行拆成几次 `write`，两个测试同时跳过时字交错在了一起。留了一个并发测试守着它。
- **界面的前后对比要把旧源码另打成一份包，同一个浏览器轮流加载。** 分两次跑会被机器负载冒充：同一份新构建收尾的长任务，安静时量到 983 毫秒，忙时 887 毫秒，而旧构建在同一时段是 1585 毫秒。两份包交替加载两轮，只取同一轮里的比值（约 1600 毫秒降到约 850 毫秒）。分页的「首版本」查询犯的是同一个错：冷读中位 73 毫秒，同一份数据紧接着再跑一遍是 1.3 毫秒，执行计划从头到尾都是索引查找，差的只是随机读在不在缓存里。
- **变异活下来时，先判断它是不是等价变异。** `stageOfPath` 的一个变异（换回未小写的关键词表）活了下来，核对后发现 36 个关键词本来就全是小写，旧代码里每次调用都做的 `toLowerCase()` 一直是空转。等价变异记下来就好，不算漏测；不核对就去补测试，补出来的也是测不出差别的断言。

## 界面

- **按日期打开原文时，让日期和版本标识来自同一条记录。** 文档矩阵曾按首稿日期摆放文件，点击时却使用当前版本。布展项目里，11 月 27 日的 120 厘米因此被显示为 12 月 1 日修订后的 150 厘米。回归用例同时核对首版、当前版，以及旧摘要缺少标识时的处理。[文件摘要测试](native/crates/guanlan-core/src/query/files_tests.rs) · [矩阵版本选择测试](test/workspace-client-v1.test.ts)
- **渲染路径里不要裸读本机存储。** 浏览器禁止所有 Cookie 时，首次访问 `localStorage` 就抛异常，顶栏渲染失败等于整棵树白屏。门控 UI 缺席可以接受，白屏不能。来源：`src/utils/safeStorage.ts`。
- **事件派发结束后不要再读 `currentTarget`。** React 在派发一结束就把它置空，而 `setState` 的更新函数可能拖到渲染期才执行，读它会抛异常并白屏。来源：`src/components/DocumentTimeMachineView.tsx`。
- **直跳不是开关。** 画布里「再点同值即清空」是 toggle，首页跳转要的是锁定聚焦，不能复用同一个处理器。来源：`src/components/app/AppMainViews.tsx`。
- **「读到这里」不能顺手清掉未读。** 记录章节定位时若推进了 `last_read_revision_id`，点一下大纲就会瞬间清掉全部「上次读后有改动」的高亮。来源：`src/stores/useWorkspaceStore.tsx`。
- **脏数据不要决定默认视图。** 一条 2013 年的事件让迷你月历默认停在十三年前。默认定位取最新活跃月份。来源：`src/components/CalendarSidePanels.tsx`。
- **随机文件名会进截图。** 截图基线用临时目录的随机后缀作为工作区名，曾让同一页面跨跑差异 2.4%。来源：`scripts/visual-baseline.mjs`。
- **判断材料新鲜度的时间要在首屏可见。** 从「待拍板」点进证据原文时，文件头只有标题、版本与状态，文档日期与采集时刻只藏在折叠的「溯源」面板和版本轴弹层里，用户看不到文章时间、无法判断材料是否过期。现在文件头常驻文档时间胶囊：`source_time`（文档日期）优先，无记载时显式写「采集于」回退 `observed_at`；摘要占位行的 `source_time` 是最早版本时间，不得冒充当前版日期。来源：2026-11-25 用户报告；`src/components/reader/readerChromeSections.tsx` 的 `buildReaderDocTimeView`，`test/reader-doc-time-01.test.ts`。
- **切换聚焦不是往集合里加一项。** 多项目侧栏的 `expandedProjects` 只 `add` 不 `delete`，切一次项目就多留一棵展开的树，而且持久化到 `localStorage`，重启后两份依旧。切换聚焦项目时要收起旧聚焦项、展开新聚焦项；用户手动展开的其他项目保持，多项目同时展开仍是显式能力。来源：2026-11-25 用户报告；`useMultiProjects.handleActivateProject`、`sidebarTree.expandedProjectsAfterActivate`，`test/multiproject-switch-collapse-01.test.ts`。
- **切换要有「进行中」的可见状态，并把误触挡在切换之外。** 切换项目会让整个界面重建，期间旧项目的按钮还看得见，用户会顺手点，点下去就落在刚被换掉的界面上。切换期间要给出可见的进行中提示（顶部不确定态进度条 + 顶栏项目下拉转圈），并用一层整窗遮罩吞掉这期间的点击。遮罩的层级要高于弹层、低于 toast，否则切换失败的提示看不见。来源：2026-11-27 用户要求「切换项目加一个 loading 的过渡条，防止期间误触」；`src/components/app/ProjectSwitchTransition.tsx`、`src/hooks/useMultiProjects.ts` 的 `activatingProjectId`，`test/project-switch-transition-01.test.ts`。
- **重写组件 props 传递块时，逐个核对每个入口还在。** 首页三卡先后经过三次提交（原位拍板 / 铁律卡片墙 / 晨批焦点环）改写同一段 props，最后一次把 `onQuickResolved` 漏掉了：类型检查过、SSR 测试过（它们只断言卡片内部锚点是否存在），但真实界面上「原位拍板」按钮整块消失，直到实机截图才发现。做法：会穿过三层组件的回调，加一条源码级「逐层接线」断言（`test/quick-resolve-01.test.ts` 的接线用例），并在改完 props 块后实机看一眼。
- **快到看不见的等待等于没有反馈。** 切换请求几十毫秒就返回时，过渡条会只闪一帧，用户看到的是「闪了一下」而不是「正在切换」。切换期间的状态要有最短可见时长（观澜取 400 毫秒），请求慢时按实际耗时走。来源：2026-11-27 实现切换过渡条时的取舍；`src/utils/projectSwitchFeedback.ts` 的 `remainingProjectSwitchFeedbackMs`。
- **界面诊断先对当前 `HEAD` 复一次，再动手。** 录屏或截图里的问题可能已经在后续提交里修过；照着旧描述改，会推翻已有的、带回归测试的修复，或去删一个已经不存在的东西。做法：每条诊断先在源码里定位并跑一次 SSR 或截图，确认症状仍在，再写测试。证据：2026-11-30 按一段 75 秒录屏做减负，六组问题里「底部常驻悬浮岛」「源码无语法高亮」「首页四枚快捷入口」在当前 `HEAD` 已经不存在（悬浮岛已无该文案，`NonLegacyFilePreviewPanel` 已接 `tokenizeCodeLines`，首页只剩三枚按钮）；照描述去改会误删真实能力。
- **合并「重复按钮」之前先核对载荷。** 同一个抽屉底部的「生成结构化 Prompt」与「一键复制上下文清单」看似两个动作，实际都调 `copyWithFeedback(unifiedExportText, …)`，是同一个载荷的两个按钮；而顶栏「交棒」复制的是 `handoffPackage` 的增量任务单，和证据篮的上下文清单不是一回事。先读处理函数、比对载荷，再决定删哪一个；删错就是把一种输出从界面上抹掉。来源：2026-11-30 交棒抽屉收口；`AgentContextDrawer.tsx` 的 `handleCopy` 与 `useWorkspaceStore.handleCopyHandoff`。
- **单行优先时，时间可以收成悬浮说明，但不能无声消失。** 阅读页顶栏锁单行后，≤980px 会隐藏文档日期；同一条日期必须同时写进版本轴悬浮说明，正常宽度仍常驻首屏。来源：2026-11-30 顶栏减负对 2026-11-25「判断材料新鲜度的时间要在首屏可见」的窄宽让步；`readerChromeSections.tsx` 的 `buildReaderDocTimeView` 与 `.glx-reader-header` 容器查询。

## 做对了的例子

- **迁移失败。** `f03_injected_migration_failure_rolls_back_losslessly_and_backup_restores_cleanly` 人为让迁移失败，验证原库完好、备份能还原。
- **并发的人工编辑。** `e02_concurrent_human_edit_blocks_adopt_via_cas_without_losing_any_character` 让人和智能体同时改一个文件，断言一个字符都不丢。
- **身份公式。** `scripts/parity-reconcile.ts` 刻意不共享任何实现，只比对两边的库。

## 已在代码规范里的

单一目标、测试与证据、范围完整性、实现兼容和默认值等规则已收入工程规范。查询当前要求时，按任务直接查对应章节。[改动范围](docs/code-standards.md#一个改动包含什么) · [测试规范](docs/code-standards.md#测试) · [验收标准](docs/code-standards.md#验收标准)

## 待处理

建立这套规范的过程中看到、但按「一个改动一个目标」没有顺手修的问题。每一条都应该有自己的 Issue，修掉之后从这里删掉：

- **需要维护者决定的：**
  - 发布标签只在后继提交上有绿色 CI 时能否验收，历史文字有两种口径。提交 `74128a6` 的代码规范写「标签所在提交」，同一提交的发布手册也接受「之后包含它的提交」。`09eca03` 明确了 CI 停用期间须在标签提交上跑本地全量门禁。后继提交的适用条件仍待统一。[发布判定](docs/subsystems/release-pipeline.md#发布判定)
  - 安装包里没有随附许可文件：`tauri.conf.json` 与 `tauri.release.conf.json` 没有配置 `bundle.resources`、`license` 或 `licenseFile`，仓库里的 `LICENSE` 与 `THIRD_PARTY_NOTICES` 都不会装到用户机器上。要不要随安装包带上、以什么形式带，由维护者定。安装包按 `embedBootstrapper` 内嵌了 WebView2 引导程序（微软的安装器，约 1.8 MB），它的再分发条款没有核实过。
  - GitHub 上的 `ci` 工作流已停用。它唯一一次运行（`main` 上）五个作业一个都没启动，失败注解是「recent account payments have failed or your spending limit needs to be increased」。恢复要处理账户的 Actions 额度或付款方式；恢复之前，验证以本地 `npm run gate -- --full` 为准（见[构建与发布](docs/subsystems/release-pipeline.md#ci)）。
  - 派发抽屉收敛为仅 Orca 直发后，`WorkspaceSettingsModal` 里的自定义命令行模板编辑成了无人消费的死配置：用户改了模板不会有任何效果。要么把设置项与 `dispatchBrief.ts` 的模板解析一并撤下，要么给直发流程恢复消费点，由维护者定。来源：`src/components/modals/WorkspaceSettingsModal.tsx`、`src/utils/dispatchBrief.ts`。
- **CI 工具链路径。** `ci.yml` 的 `rust-core` 和 `rust-desktop` 作业从 `native/` 运行 shell，但工具链解析步骤读取 `native/rust-toolchain.toml`。从作业目录执行已复现 `No such file or directory`。恢复远程 CI 时需修正这两步并确认实际选中的 Rust 版本。
- **靠别名认领一个仍在原路径上活跃的文件时，那一轮照样把它标成缺失。** 文件出现在一个有别名的路径上、原路径已经不在磁盘上时，身份靠别名认对了，内容没变就不出新版本；但文件行的路径没有跟着改，随后的缺失判定按库里的旧路径找不到它，于是先出一条缺失事件，下一轮才恢复并改路径。这个行为在批量预载之前就有，两种身份读法一致，对拍场景的最后几步就是它（别名是手工登记的）。[一轮对账](docs/subsystems/indexing.md#一轮对账)
- **大库上的界面加载，下一步的方向：**
  - 打开项目时顺序拉完全部分页（6 万份文件是 121 个请求、约 30 MB、约 5 秒）；分页连续到达时，150 毫秒的防抖一直被重置，首批之后要等全部到齐列表才更新，随后是一次整表派生的长任务（这次改造后 6 万份文件约 0.85 秒，上万份以下感觉不到）。每一次 `files` 换引用（打开一份文件、已读状态变化）都会把这些按路径分类的整表重算再跑一遍。可做的：按路径缓存「噪音、角色、阶段、任务包」这些只依赖路径的事实；重的派生用 `useDeferredValue` 挪出紧急渲染；单文件更新时增量更新任务包。来源：`src/stores/useWorkspaceStore.tsx` 的 `publishFiles` 与 `recentItems`，`src/utils/taskPackages.ts` 的 `groupFilesIntoPackages`。
  - 复盘流的计数与出卡口径不一致：工具噪音文件的事件照常计入「迭代」计数，出不出卡却看它的任务包里有没有非噪音成员，而注释写的是「工具噪音不进流」。这次按「口径逐字保留」原样保留并钉进了测试，要不要统一由产品定。来源：`src/utils/dailyReview.ts`。
  - 摘要缓存的容量远小于大库的文件数，整表重算时每一份都重算。直接调大上限会把已打开文件的正文字符串留在内存里，得先改成只缓存算得贵的那些。来源：`src/utils/taskPackages.ts` 的 `DERIVED_SUMMARY_CACHE_CAPACITY`。
- **测试没有真正执行的：** 下面这个在 `npm run gate` 的运行记录里会被点名。CI 的 Rust 作业直接跑 `cargo test`，而 libtest 会截获通过的测试打印的内容，日志里看不到它。
  - `identity_vectors_from_fixture` 在干净 checkout 上跳过，因为 CI 的 Rust 作业不生成夹具。
- **测试没有隔离真实环境的：** Rust 测试自身不设数据目录，直接跑 `cargo test --workspace` 会写进已安装的观澜正在用的数据目录。`npm run gate` 替 Rust 步骤设好了临时的 `GUANLAN_DATA_DIR`，所以经由门禁跑是安全的；测试代码本身还没有改。
- **行为待核实的（只读了代码，没有运行验证）：** 索引写线程上除了解析器之外没有 panic 兜底，一处 panic 会让线程退出，之后的任务全部失败；查询的执行超时与取消可能以 500 而不是 503 返回；`guanlan scan` 先打开可写库、后取工作区锁。
- **仓库卫生：**
  - `npm run build` 的偶发崩溃（`@tailwindcss/oxide` 4.3.4 的 `boundary.rs`）。`npm run gate` 只对它自动重试一次，根因没有查。
  - 测试在系统临时目录里留下目录，从不清理。Rust 测试的 `guanlan-core-*`、`guanlan-svc-*` 一类（六个文件、十五处），以及 Node 测试 `test/v04-events-query.test.ts`，它每次运行留下 5 个 `guanlan-evq-*`。建立这套规范时，本机 `%TEMP%` 里有 22565 个 `guanlan-*` 目录、58498 个文件、约 4.8 GB。
  - `npm run gate` 的每一步没有超时。某一步卡住时门禁会一直等着，既不失败也不提示；CI 的 cargo 步骤有超时。建立这套规范时，有一轮门禁在 `npm test` 停了十多分钟，同一个测试文件单独跑 20 次没有复现，原因没有查清。2026-12-07 又遇到一次：机器在跑系统维护（杀毒引擎与磁盘清理都占着 CPU 和磁盘）时，`test/decision-receipt-02-writeback.test.ts`、`test/f03-installer-migration.test.ts`、`test/perf-selection-and-lazy-overlays.test.ts` 三个文件各吃满一个核十二分钟，日志不再增长；三个文件单独跑都在 1 秒内通过，随后门禁里的 `npm test` 17.5 秒跑完。
  - `ma03_ma05_dispatch_lifecycle_drift_stall_sse_and_install_skill` 在满载下会挂：12 个占满 CPU 的空转循环之下单独跑这个测试二进制 3/3 失败，撤掉负载后孤立跑通过；在 `main`（`71b5b90`，视频工作之前）上带同样的负载同样失败——先于视频改动存在的负载敏感断言，不是那批改动引入的。清洁门禁里稳定通过。修它之前先弄清断言依赖的时序余量。
  - 身份数字向量测试里使用了历史本机样本路径（`native/crates/guanlan-core/src/domain/mod.rs`）；改路径会改变向量的值，要连向量一起重新生成。
  - `package.json` 没有 `description`、`license`、`repository`、`engines`。
  - 安装包没有代码签名，首次运行会有系统的未知发布者提示。
  - 安装包脚本直接启动 `cargo`，不像门禁脚本那样到 `~/.cargo/bin` 去找：cargo 不在 `PATH` 上时（非交互 shell 常常如此），`node scripts/build-windows-installer.mjs` 建完 `dist/` 之后以 `ENOENT` 退出。
  - 跑 `npm run gate` 期间，`native/crates/guanlan-desktop/app-icon.png` 曾被改写成一张 1254×1254 的 RGB 图（仓库里的是 1024×1024 RGBA），`test/brand-chronos-identity.test.ts` 的「1024px 桌面源图」断言随之变红。逐一复跑门禁的每一步（lint、test、build、安装包核验、cargo fmt/clippy/test）都未能复现，把源图改回来后门禁全绿；改写者未知。做前端改动时若这条断言变红，先确认图源本身有没有被换过。
  - 本机设了 `HTTP_PROXY` / `HTTPS_PROXY`（127.0.0.1:10808），`NO_PROXY` 里只有回环与局域网。Tauri 打包要内嵌 WebView2 引导程序，会去 `https://go.microsoft.com/fwlink/p/?LinkId=2124703` 下载（约 1.8 MB）；这个下载经代理会挂到超时并返回 0 字节，Tauri 读到不完整的文件就报 `failed to bundle project: io: unexpected end of file`，表现为 NSIS 成功而 MSI 失败。直连该地址只要 1.2 秒且完整。打包前把 `go.microsoft.com` 与 `msedge.sf.dl.delivery.mp.microsoft.com` 加进 `NO_PROXY`（大小写两份都要）即可绕过；本机已缓存的 `%LOCALAPPDATA%\tauri\MicrosoftEdgeWebview2Setup.exe` 并不能替代，Tauri 每次仍会下载。

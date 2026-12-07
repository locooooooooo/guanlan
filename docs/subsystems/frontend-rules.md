# 前端规则与跨语言镜像

观澜有九条规则在两种语言里各有一份实现。它们必须给出同样的结果，但**只有三条有自动化的保证**，其余靠人工同步。改任何一条规则之前，先在这张表里找到它的另一侧。

## 跨语言镜像一览

| 规则 | 前端 | 另一侧 | 什么在保证一致 |
| --- | --- | --- | --- |
| 六态状态迁移 | `nextDocState`，[`stateProjection.ts`](../../src/utils/stateProjection.ts) | `next_artifact_state`，[`state_machine.rs`](../../native/crates/guanlan-core/src/index/state_machine.rs) | 没有自动对拍。`test/state-machine-01.test.ts` 与 `src/utils/stateProjection.test.ts` 锁前端的词与规则，Rust 侧有自己的穷举单测。改规则必须两侧同步。 |
| Token 估算 | `estimateTokensFromText`，[`contextBudget.ts`](../../src/utils/contextBudget.ts) | `estimate_tokens`，[`state_machine.rs`](../../native/crates/guanlan-core/src/index/state_machine.rs) | 共享向量 [`token-vectors.json`](../../native/testdata/token-vectors.json)：TS 用 `readFileSync` 读，Rust 用 `include_str!` 编译期读。 |
| 阶段分类 | `stageOfPath`，[`taskPackages.ts`](../../src/utils/taskPackages.ts) | `stage_from_path`，[`state_machine.rs`](../../native/crates/guanlan-core/src/index/state_machine.rs) | 共享向量 [`stage-vectors.json`](../../native/testdata/stage-vectors.json)。两套实现的规则**有意存在分歧**，分歧登记在向量文件里；`stage_from_path_keeps_registered_divergences` 与 `test/stage-classify-01.test.ts` 各自守着。要收敛分歧，先改向量文件，再两侧同步实现。 |
| 卡点块解析 | `parseDecisionBlocks`，[`decisionBlocks.ts`](../../src/utils/decisionBlocks.ts) | `parse_decision_blocks`，[`decision_block.rs`](../../native/crates/guanlan-core/src/index/decision_block.rs) | 没有对拍。各自的测试覆盖。标记正则、字段行与选项行的口径必须一致。 |
| 未读判定 | `hasUnreadChanges`，[`guanlanEngine.ts`](../../src/utils/guanlanEngine.ts) | 服务端只存 `reading_states` 基线，不做比较 | 不是镜像，是分工：服务端记 `last_read_revision_id`，前端拿它和 `current_revision_id` 比较。 |
| 密钥脱敏 | `isSensitiveSecretPath`、`sanitizeContextText`，[`contextSanitizer.ts`](../../src/utils/contextSanitizer.ts) | `is_sensitive_secret_path`、`sanitize_context_text`，[`context.rs`](../../native/crates/guanlan-core/src/application/context.rs) | 没有对拍。两套独立实现的敏感路径清单与密钥片段规则。新增一种密钥形态要两侧都加。 |
| 全文检索 | `searchWorkspace`，[`guanlanEngine.ts`](../../src/utils/guanlanEngine.ts) | `search_index.rs` 与 `search_tokens.rs` | 独立实现，口径本就不同：前端是本地二元分词，服务端是混合倒排索引。 |
| 响应 DTO | `apiTypes.ts` | `dto.rs` | 手工镜像，见[查询接口](query-api.md)。 |
| 分支清洗与模板护栏 | `sanitizeBranchSlug`、`parseCustomLaunchTemplateJson`，[`dispatchBrief.ts`](../../src/utils/dispatchBrief.ts) | `sanitize_branch_slug`、`expand_launch_args`，[`dispatch_adapters.rs`](../../native/crates/guanlan-service/src/dispatch_adapters.rs) | 双边各自单测覆盖（`dispatchBrief.test.ts` 与 `ma07_dispatch_launch.rs`），均限制 ASCII `[a-z0-9/-]` 上限 48 字符并拒绝壳解释器。 |
| 散落新建文件判别与任务单验看分类 | `detectStrayArtifactsForDispatch`、`mapDispatchToReviewLane`、`classifyDispatchDrift`，[`dispatchReview.ts`](../../src/utils/dispatchReview.ts) | `detect_stray_artifacts`，[`candidate_weaver.rs`](../../native/crates/guanlan-core/src/domain/candidate_weaver.rs) | 双边共有 12 项白名单、`.md`/`.txt` 临时散落特征与目录规矩建议；TS 侧单测覆盖（`dispatchReview.test.ts`、`ma08-dispatch-review-ui.test.ts`），Rust 侧集成测试覆盖（`ma09_stray_cleanup.rs`）。 |
| 身份公式 | 旧 Node 的 `rootKeyOf`（[`server/WorkspaceStore.ts`](../../server/WorkspaceStore.ts)）与 `stableFileId`、`revisionIdOf`（[`server/reconcile.ts`](../../server/reconcile.ts)） | `root_key_of`、`stable_file_id`、`revision_id_of`，[`domain/mod.rs`](../../native/crates/guanlan-core/src/domain/mod.rs) | `scripts/parity-reconcile.ts` 逐表对拍，加 `identity-vectors.json`，见[旧 Node 管线与对拍](legacy-node-pipeline.md)。 |

## 各条规则的要点

### 六态状态迁移

`nextDocState` 是 Rust `next_artifact_state` 的逐字镜像：先判逆向回流边（执行中或已交付出现新的阻塞级未决就回到待确认），再按当前态走正向边。`Archived` 恒返回 `null`。信号里的 `exec_slot_completed`、`deliver_slot_completed`、`user_accepted` 是可选的一次性入参。

`DOC_STATE_LABEL`、`DOC_STATE_STAGE`、`STAGE_DOC_STATE`、`TASK_NODE_STATE_LABEL`、`DECISION_STATUS_*`、`STATEMENT_STATUS_LABEL` 是前端唯一的状态词表出口。专项卡片、专项详情、星图节点、文档顶栏一律从这里取词，禁止自造状态文案。`projectInitiativeState` 与 `projectArtifactState` 是双层投影：有服务端 `/state-overview` 就采信，没有就按本地阶段回退，未决计数如实为 `null`，不拿 `0` 冒充已对账。

### Token 估算

冻结公式：`est_tokens = ceil(cjk_chars × 0.7 + non_cjk_bytes / 3.5)`。CJK 码位区间写死为 U+3000–U+303F、U+4E00–U+9FFF、U+F900–U+FAFF、U+FF01–U+FF5E。阈值 65536。这是一个 ±20% 量级的启发式，只用来判阈值，不冒充精确值。

注入粒度因子：全文 1、摘要 0.2、仅变更 diff 0.15、仅元数据 0.02、仅决策 0.05。

### 未读判定

三态，只比较版本身份，O(1)：没有阅读基线是 `never_read`；`last_read_revision_id` 等于 `current_revision_id` 是 `up_to_date`；否则是 `updated_since_last_read`。章节级细节按需由 `computeChangedSectionsSinceRead` 另算。

这条规则是一次性能修复的产物：此前基线落后的文件每次统计都跑全文二维 LCS，2200 份文件就是 2200 次。

### 工具噪声过滤

`isToolNoisePath`（[`documentIdentity.ts`](../../src/utils/documentIdentity.ts)）把运行产物、长十六进制与 UUID 段、`run-<8 位以上数字>` 一类路径排除出任务包与智能视图。它决定列表计数、徽标数与画布过滤是否守恒。

### 晨批键盘流

首页「今日观澜」的巡检键位由**首页作用域**的 hook 接管（[`useMorningReviewKeys.ts`](../../src/hooks/useMorningReviewKeys.ts) + [`morningReview.ts`](../../src/utils/morningReview.ts)），不进全局快捷键注册表：j / k（或 ↑ / ↓）在「待拍板项 + 工作回合」混排的焦点环上巡检、Space 打开该条证据的轻预览、Enter 打开拍板表单或首个文件、1..9 预选该决策的方案胶囊。让路规则：输入框/可编辑区、有 `data-esc-layer` 或 `role="dialog"` 弹层、带修饰键时一律不接管。焦点环越界钳位，空列表返回 -1。全局注册表不再声明 j/k/h/l（旧条目无消费者，已移除），速查表把它们标注为「首页晨批 · 星图聚光灯」。

### 工作回合标题的分级取材与去泛化

生成工作回合标题时还会处理泛化章节名与根配置文件。[`sessionBursts.ts`](../../src/utils/sessionBursts.ts)

- **去泛化**：`GENERIC_SECTION_TITLES` 收录「变更说明 / 概述 / 简介 / 背景 / 附录 / 待确认事项」等高频结构词；`isGenericSectionTitle` 同时把「去掉标点与折叠占位符后有效字符 < 4」判为泛化。命中时 `qualifySectionTitle` 向上补主语——优先该文档当前版本的 H1（`firstHeadingOf`，快照不可读则退化为 null），否则用文件名词干（`fileStemOf`，连字符转空格），输出「存储契约 · 变更说明」这种有主语形态。同一回合同时命中具体业务章节与泛化章节时，具体者优先，泛化尾缀被剥离。
- **根配置兜底**：`ROOT_CONFIG_BASENAMES`（Cargo.toml / package.json / tsconfig.json / vite.config.* 等清单类，不含锁文件）是真实工作，会进工作回合但不算业务文档；当回合只涉及这些文件且没有可用的章节或拍板标题时，统一命名为「工程依赖与配置维护（N 份文件）」。

### 划词批阅与增量阅读边线

两条**前端专用**呈现层规则（[`selectionActions.ts`](../../src/utils/selectionActions.ts)）：

- `buildSelectionIntent` 把纸面选区原文翻译成三动作之一：转为待拍板分歧（**唯一写文件的动作**，要求桌面桥在场且有行锚，缺席时诚实禁用）、纠偏并记入铁律（零文件写入：记纠偏批注并入证据篮，入宪在记忆卡片墙一键完成）、标记已读到这里（推进 `last_section_id`，不动已读基线）。前置不满足一律返回 `null`，不替用户编纠偏内容，只引用选段原文（归一空白后 ≤240 字符）。
- `changedBlockLines` 按 `computeChangedSectionsSinceRead` 的章节口径把「上次读后有改动的章节」映射到正文块行号，阅读纸在这些块左侧画 `--sem-iteration` 青蓝细线。**画线不等于已读**：边线绝不顺手推进 `last_read_revision_id`（LESSONS「读到这里不能顺手清掉未读」），水位线仍走显式按钮。

### 案头台历与整月挂历（时间诚实与物理隐喻）

纯粹呈现层规则（[`deskCalendar.ts`](../../src/utils/deskCalendar.ts)），不改写任何服务端指标：

- **自然日时间诚实**：`buildDeskDayPageModel` 按 `localDay(...) === selectedDate` 严格归属当日工作回合与新立记忆，绝不把多日前的旧提交塞进「今天」；当日无任何待拍板、已定案、回合、新记忆、索引事件与任务单回执且 `isToday === true` 时，`isPeacefulEmpty` 为真，界面进入「今日清平」与上一活跃日快捷便签。
- **跨日未决结转**：历史上产生的未决架构分歧（排除候选项与当前刚拍板项）在「今日」页置顶渲染并标记 `isCarriedOver` 与 `originMonthDay`（如 `源自 12-04 遗留`），不因跨日而被淹没，但绝不叠到无关的历史空白页上。
- **日签与活跃日跳转**：`extractDailySign` 剥离常见 Git 前缀、Markdown 符号与路径装饰并截断为至多 12 个字，确保 7 列月历格单行不撑爆；`findAdjacentActiveDays` 只沿 `buildActiveDaysIndex` 产出的有记录日序列跳转，自动越过无提交日与空白周末。

### 工作回合聚合与批阅锚点

两条**前端专用**呈现层规则（[`sessionBursts.ts`](../../src/utils/sessionBursts.ts)、[`reviewAnchor.ts`](../../src/utils/reviewAnchor.ts)），不在跨语言镜像表里：

- `buildWorkBursts` 先归并相邻间隔不超过 180 秒的事件，再合并间隔不超过 30 分钟且存在直接文件引用的回合。两步都在同一个本地自然日内进行。除清单类根配置外，工具噪音与缺少文件记录的事件会被过滤。
- 标题优先采用变更章节，其次是拍板事项、纯根配置维护、匹配时窗内的 Git 提交首行，再其次是两版代码差异中的符号名。证据不足时仅给出文件数或决策进度，目录名不参与标题生成。
- 「上次批阅」锚点（localStorage 每工作区 `guanlan.reviewAnchor.v1.<rootKey>`）取最近一次批阅动作时刻——拍板确认（以决定账本确认时间为准）或人工「标记已读」，两者取更晚者。首页晨报与迭代卡的窗口从自然日切割改为「自上次批阅以来」；无锚点回退「昨日至今」，锚点窗口零增量回退最近活跃日脉搏。写入必须容错（隐私模式不冒泡）。

### 资产语义角色与噪音文件黑名单

两条**前端专用**呈现层规则（[`assetRoles.ts`](../../src/utils/assetRoles.ts)），不在跨语言镜像表里——它们只决定界面默认展示什么，服务端数据与画布节点不受影响：

- `semanticRoleOfPath` 把资产划入五大语义角色之一：智能体记忆 / 人类决策 / 架构与契约 / 业务文档 / 工程源码。判定只吃路径与格式两个输入，顺序即优先级：记忆（basename 词干/关键词、目录段）→ 人类决策（basename 强信号，沿用任务包 `DECISION_BASENAME_KEYWORDS` 口径并追加「拍板」；目录段）→ 工程源码（格式属 code 域，复用 `classifyAssetDomain`）→ 架构与契约（路径关键词，拉丁词按词边界）→ 业务文档（兜底）。它与 ContentRole（正文关键词）、StageRole（项目推进阶段）是三条互不替代的轴；判定不出就用业务文档兜底，绝不猜内容。角色色取 `--sem-*` 三原色语义令牌（见 `src/index.css`），新组件不得自造第四种语义色。
- `isNoiseFilePath` 回答「要不要默认出现在动态流/计数/预览列表里」：点开头文件、锁文件通配、清单与构建配置的精确 basename、编译产物后缀。目录树默认也隐藏这些文件，可用底噪开关显示。搜索与服务端索引仍保留这些文件。AGENTS.md 一类记忆载体有意不在名单里。扩展名单一律改 `assetRoles.ts` 与它的测试向量，调用方不得各自加判定。

### Diff 预算

超限一律**明确拒绝**，不静默截断，不拿空结果冒充「无变化」：

- `computeMarkdownDiff`：每侧至多 20000 行，动态规划至多 400 万格，超限返回 `DIFF_TOO_LARGE`。
- [`multimodalDiff.ts`](../../src/utils/multimodalDiff.ts)：`lcsMatchedPairs` 至多 250 万格；SVG 每侧至多 1500 个形状；表格每侧至多 1000 行、4000 条单元格明细。
- 服务端的语义 diff 是另一套预算，见[长任务引擎](longtask-engine.md)。

### 任务包归组

[`taskPackages.ts`](../../src/utils/taskPackages.ts)：每个路径按 G1 → G2 → G3 → G5 恰好落入一个任务包；工具噪声不参与；阶段按「文件名关键词 > 容器目录 > 未分类」判定。五个智能视图在一次遍历里派生，列表计数、顶部徽标数与画布过滤节点数恒等。

### 零捏造

- 版本内容：旧版本快照拿不到就明说，拒绝用当前磁盘内容冒充。
- 摘要与指纹：`packageFingerprint.ts` 的火花图与格式缎带只来自真实版本。
- 阅读岛：从未读过的文件不计入「离开后有变化」，也从不被置灰。

## 约束

- **纯函数模块不得导入 `.css` 或 React。** `stateProjection.ts`、`decisionBlocks.ts`、`multimodalDiff.ts`、`chronosDigest.ts`、`contextBudget.ts`、`dispatchBrief.ts`、`dispatchReview.ts`、`deskCalendar.ts` 都要在 node 测试里直接可导入。
- **对 `apiTypes.ts` 只做类型导入**，编译期擦除，避免与 services 层形成运行时回环。
- **`contextSanitizer.ts` 绝不读取 `process.env` 或任何宿主环境变量**，只做确定性的文本与路径检测。
- **改镜像规则时，同一改动里两侧一起改**，并在提交说明里写明另一侧改了什么。
- `DOC_STATE_STAGE` 与 `STAGE_DOC_STATE` 两张映射表是裁定值，文档六态与既有五阶段没有同构映射，待确认。

## 验证

```sh
node node_modules/tsx/dist/cli.mjs --test test/state-machine-01.test.ts src/utils/stateProjection.test.ts
node node_modules/tsx/dist/cli.mjs --test test/context-budget-01.test.ts test/stage-classify-01.test.ts
node node_modules/tsx/dist/cli.mjs --test src/utils/guanlanDiffBudget.test.ts src/utils/multimodalDiff.test.ts
node node_modules/tsx/dist/cli.mjs --test test/listfix-core-filter.test.ts src/utils/smartViews.test.ts
```

`context-budget-01` 与 `stage-classify-01` 直接读 `native/testdata/` 下的两份向量文件，所以 `npm test` 依赖仓库里的 `native/testdata` 目录。要新增一条双端规则，先把向量写进共享文件，再让两侧的测试都读它。

# `@guanlan/orca-plugin` — Orca 极简只读状态角标插件（MA-12）

- **严格只读、零写接口**：只读取本地 `runtime.json` 并向 `127.0.0.1` 回环观澜服务发起 `GET /api/v1/workspace/pending-decisions` 与 `GET /api/v1/dispatches` 只读查询，不修改工作区业务文件，也不复制阅读器或数据库代码。
- **状态角标**：
  - 未决阻塞 > 0：`待拍板 N`
  - 有进行中任务单：`DISP-xxx · 进行中`
  - 其余已连接：`观澜已连接`
- **极简浮卡（≤ 5 行）与唯一深链按钮**：点击角标弹出不超过 5 行摘要，唯一按钮 `[↗ 回到观澜核对原文与拍板]` 生成经安全白名单校验的 `guanlan://open?root_key=...&dispatch=...` 深链并交由操作系统唤起观澜桌面端。

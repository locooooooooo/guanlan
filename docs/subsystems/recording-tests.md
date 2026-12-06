# 录制测试

界面改动要能回答「点了之后发生了什么、卡在哪一步、比以前慢了吗」。静态截图看不出来。录制测试把一次真实操作录成帧序列、时间轴与视频，并对每一步做断言，迭代时跑一遍就能看回放、看每步结果。

它不是门禁的一部分：需要 ffmpeg、产物大、每次跑要起服务与浏览器。纯逻辑（时间轴、导出、清理）有单测，随 `npm test` 进 `npm run gate`。

## 职责与边界

| 部分 | 职责 | 出处 |
| --- | --- | --- |
| 纯逻辑 | 参数、会话命名、时间轴容错解析、导出时钟重映射、ffconcat、HUD 字幕、ffmpeg 参数、图片尺寸、查看器、保留策略、场景校验 | [`scripts/recording-core.mjs`](../../scripts/recording-core.mjs) |
| 驱动 | 连接或启动被测应用，注入输入遥测，接 CDP 帧流，收尾合成视频与查看器 | [`scripts/recording-driver.mjs`](../../scripts/recording-driver.mjs) |
| 场景运行器 | 加载场景、逐步执行动作与断言，写 `summary.json`，用退出码表示失败 | [`scripts/recording-run.mjs`](../../scripts/recording-run.mjs) |
| 夹具与被测应用 | 临时小夹具、`guanlan scan`/`serve`、无头 Chrome 启动与目标匹配 | [`scripts/recording-fixture.mjs`](../../scripts/recording-fixture.mjs) |
| 场景 | 每个文件导出一个对象，见下文「场景」 | [`scripts/recording-scenarios/`](../../scripts/recording-scenarios) |

边界：不录桌面壳的 WebView2（可用 `--attach` 自行挂载已开远程调试的目标）；不做视频自动比对；不接入 CI 与发布；不改 `scripts/visual-baseline.mjs` 与其基线。

## 产物

默认输出到 `reports/recordings/`（已 gitignore），每次运行一个会话：

```
<stem>.mp4                      # 有 ffmpeg 时的成片（含 HUD）
<stem>.assets/
  frames/f000001.jpg            # 原始帧，页面不注入任何视觉层
  timeline.jsonl                # 唯一真相源
  frames.ffconcat               # 变帧率拼接清单
  hud.ass                       # 输入 HUD，合成时烧录
  viewer.html                   # 自包含回放，不依赖 ffmpeg
  session.json                  # 会话元数据，含 owner 标记
  summary.json                  # 场景每步结果（场景模式）
```

`session.json` 的 `owner` 固定为 `guanlan-recording`，保留策略只删除带这个标记的会话组。

## 时间轴

`timeline.jsonl` 一行一个 JSON 对象，`t` 是相对开始的毫秒数：

| 形态 | 例子 | 说明 |
| --- | --- | --- |
| 新帧 | `{"t":30,"f":"frames/f000001.jpg","w":1440,"h":900}` | 只有新帧才落文件，帧号连续 |
| 重复帧 | `{"t":306,"f":null,"same":true,"w":1440,"h":900}` | 与上一张已保存帧的 Base64 完全相等 |
| 空档 | `{"t":3010,"gap":true}` | 距上一帧超过 3 秒 |
| 指针 | `{"t":295,"ev":"move","nx":0.7368,"ny":0.2087}` | 只记归一化坐标，`move` 50ms 节流 |
| 按键 | `{"t":19576,"ev":"key","key":"Ctrl + K"}` | 只记带修饰键的组合；普通打字不记 |
| 错误 | `{"t":2000,"ev":"error","text":"…"}` | 页面异常与 `console.error`，截断到 200 字符 |

解析容忍末行截断、非法行与未知事件，并按 `t` 排序（采集侧两个时钟交错，文件内不保证有序）。

## 导出

- **mp4 用导出时钟**：中段无输入且无换帧的死窗压到 `--idle-clamp`（默认 1.5 秒，`0` 表示不钳制），末尾静止最多保留 `--tail-hold`（默认 0.8 秒），压缩量在 HUD 角标提示。有输入的窗口保持真实时长。
- **viewer 用真实时钟**：回放保留真实停顿，用于逐帧核对与取证。两者时长不应互相比对。
- **HUD** 只存在于成片：光标、点击涟漪（320ms，与 viewer 一致）、组合键胶囊、时码、快进角标、错误红点。
- **视频校验**：`ffprobe` 读时长、宽高与编码；时长短于 0.5 秒、分辨率不符都记为未通过。没有 `ffprobe` 时明确警告，不假装通过。

## 运行路径

1. `npm run record -- --scenario <名称>` 加载场景并校验。
2. 起被测应用：默认临时小夹具 → `guanlan scan` → `guanlan serve` → 无头 Chrome；`--url` 打开已有地址；`--attach <端口>` 挂载已开调试端口的目标。
3. 注入输入遥测（`Runtime.addBinding` + 页面脚本，只读、无 DOM 注入），接 `Page.startScreencast`。
4. 帧到达：去重 → 写帧与时间轴 → 回 Ack。先落盘再 Ack，崩溃时时间轴完整；高速拖拽会降帧，用 `--every-nth` 权衡。
5. 逐步执行场景动作与断言。单步失败不中断，录完整过程，最终退出码非零。
6. 收尾：停帧流 → 重映射 → `frames.ffconcat` → `hud.ass` → ffmpeg → 校验 → `viewer.html` → `session.json` → 按 `--keep` 清理。

## 场景

`scripts/recording-scenarios/<名称>.mjs` 默认导出：

```js
export default {
  name: 'home-morning-brief',
  consoleClean: true,
  steps: [
    { label: '首页晨报可见', waitFor: '[data-home-brief]' },
    { label: '展开全部概览', click: 'text:展开全部概览', waitFor: '[data-brief-card="decision"]' },
  ],
};
```

- 动作（每步至多一个）：`click`（选择器，或 `text:可见文本`）、`press`（如 `Escape`、`Control+K`）、`type`（配合 `target` 选择器，只写固定文本）、`scroll`、`sleep`。
- `waitFor` 是动作之后的等待条件；没有动作时它单独等待。`settleMs` 给动作后的界面留时间。
- 断言：`expect`、`expectAbsent`、`expectText`、`expectCount`（可配 `expect` 选择器）。
- `consoleClean: true` 时，录到任何页面错误即判失败。

首批场景：`home-morning-brief`（晨报与单焦气泡）、`decision-resolve`（快拍表单打开与关闭，不提交）、`daily-review`（全景溯源 → 日历 → 选日）。

## 隐私与保留

- 输入遥测只记归一化坐标与组合键，**不记输入框正文**；页面不注入任何视觉层。
- 录制产物含工作区路径、文件名与界面内容，只落在 `reports/` 并被 gitignore；**不要提交、不要外发**。
- `--workspace` 提供的目录会先复制到临时目录再扫描，不改动原目录；涉及写路径（拍板回写）的场景只在临时夹具里跑。
- `--keep` 控制滚动保留的会话数；`--max-gb` 是单会话体积上限，超限自动停录，不删除历史。

## 失败行为

- 没有 ffmpeg：默认直接报错并提示安装或加 `--no-mp4`；`--no-mp4` 只保留帧、ffconcat 与 viewer。
- `--no-mp4` 或合成失败：保留帧与 `frames.ffconcat`，`session.json` 的 `outputs.mp4` 为 null 并记 warning。
- 45 秒没有收到任何帧：记 warning，正常收尾并保留已写内容。
- 收尾时只删除带 `owner` 标记、且超出 `--keep` 的旧会话；异名条目与无标记目录一律不动。

## 验证

```sh
node node_modules/tsx/dist/cli.mjs --test test/recording-core.test.ts   # 纯逻辑单测（随 npm test 进 gate）
npm run record -- --scenario home-morning-brief
npm run record -- --scenario decision-resolve
npm run record -- --scenario daily-review
npm run record -- --scenario home-morning-brief --no-mp4
```

跑完看 `summary.json` 的每步结果与耗时；有 mp4 时抽帧核对：

```sh
ffmpeg -ss 3.0 -i reports/recordings/<stem>.mp4 -frames:v 1 /tmp/frame.png
```

`viewer.html` 可直接用浏览器打开（与 `frames/` 同目录），不依赖 ffmpeg。

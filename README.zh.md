# dsh-soda-todo-nag

[English](README.md) | **中文**

DeepSeek Harness 的 **todo 纪律守卫**。

模型在多步任务里会一路干下去、忘了更新 todo 列表 —— 规则写在 AGENTS.md 里也有用，因为规则是静态的、埋在长文档里，**动作发生的那一刻它不看**。这个插件就在那一刻提醒它。

## 为什么需要它

装这个插件之前，扫了一遍自己 11-13 之前的全部会话（工具调用 >10 次的 **41 场**）：

**28 场（68%）一次都没调用过 `todo_write`。** 调用过的 13 场，平均每场 18 次。

几个例子：

| 会话 | 工具调用 | `todo_write` 次数 |
|---|---|---|
| A | 311 | **0** |
| B | 418 | **0** |
| C | 703 | **0** |
| D | 267 | 4（之后连续 42 次调用没再更新） |
| E | 113 | 5（maxGap 24） |

用了的也会隔 20–40 次工具调用才更新一次。

> 数字口径：扫 `~/.dsh/sessions` + 归档库里的 `session.v4.jsonl.zstd`，逐帧解压后统计 `tool/call` 事件，`todo_write` 按工具名计。想知道自己是多少，同一个文件里能复算。

结论：**得在动作发生的那一刻提醒，不能只靠文档。**

## 怎么工作

和官方 `@deepseek-ai/dsh-repeat-tool-reminder` 同一套机制：

- 监听 `tools/post-execute` waterfall
- 通过返回值的 `additionalContexts` 注入一条归属明确的 synthetic `user/message`
  （`source.kind = 'todo-nag'`, `form = 'notice'`）
- **绝不阻止或改写工具调用**，只追加提醒
- 判定完全基于会话事件（`agent.session.log`），不维护自增计数 —— 会话恢复 / 插件热重载后能直接重建状态

三类提醒：

1. **建表提醒**：本轮连续 `minCallsBeforeCreate`（默认 6）次工具调用还没有任何 todo 列表 → 提醒先建表。如果上一轮有未完成的列表，会把旧列表贴出来让它重建。
2. **更新提醒**：已建列表，但连续 `minCallsBeforeUpdate`（默认 6）次调用没更新，且还有未完成项 → 列出未完成项，要求立刻标 `completed` / `in_progress`。
3. **收尾提醒**：已建列表、还有未完成项、距上次写表 `minCallsBeforeFinish`（默认 2）次调用 → 弹一条【todo 收尾】，**优先于前两种、每轮最多一次、不占 `maxPerTurn` 配额**。

### 为什么要第 3 类（这个插件最核心的一段）

前两类都挂在**工具结果**后面弹。而模型漏标的典型现场是：

```
最后一步做完（工具调用返回）→ 直接写最终回答
```

**那一步之后没有工具调用了**，前两类天然抓不到 —— 这不是调阈值能解决的，是位置问题。

判断「这一步是不是最后一步」在插件里**做不到**（停在哪是模型决定的，插件只看得到已经发生的事件），所以：条件放宽（2 次调用就提醒）、频率收紧（每轮 1 次）、文案写成「快结束就先关表，还在干就无视」。

**宁可多一条，不要漏最后一步。**

## 安装

从 npm：

```bash
dsh plugin --profile <profile> add dsh-soda-todo-nag
```

从 GitHub（想固定提交时）：

```bash
dsh plugin --profile <profile> add "git+https://github.com/Ambulr/dsh-soda-todo-nag.git#<commit>"
```

或者用 agent 的 `plugin_manager`：

```
plugin_manager(action="install_bundle", target="<包目录绝对路径>")
```

桌面版也可以走 设置 → 插件 → 添加插件。

## 配置

`cordis.patch.yml`（包内自带，profile 里可覆盖）：

```yaml
- insert:
    - id: todo-nag
      name: 'dsh-soda-todo-nag'
      config:
        enabled: true
        minCallsBeforeCreate: 6
        minCallsBeforeUpdate: 6
        repeatEvery: 8
        maxPerTurn: 1
        minCallsBeforeFinish: 2
        goalRoundFactor: 2
        onlyMainAgent: true
```

| 字段 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `minCallsBeforeCreate` | `6` | 没列表时，连续多少次调用后提醒建表 |
| `minCallsBeforeUpdate` | `6` | 有列表时，连续多少次调用未更新就提醒 |
| `repeatEvery` | `8` | 两次常规提醒之间的最小调用间隔 |
| `maxPerTurn` | `1` | 每轮最多几次常规提醒（收尾提醒不占） |
| `minCallsBeforeFinish` | `2` | 距上次写表多少次调用弹收尾提醒 |
| `goalRoundFactor` | `2` | goal 处于 `active` 时，更新阈值与间隔乘这个倍数（goal 轮没有新信息，催得越勤越容易原地转） |
| `onlyMainAgent` | `true` | 跳过 subagent（它们有自己的列表） |

## 自测

```bash
node test.mjs
```

mock ctx/session 覆盖：阈值触发、节流、全完成不提醒、跨轮重建、subagent 跳过、异常放行。输出 `ALL PASS` 才算过。

## 调试

默认不产生 IO。要抓判定过程：在系统临时目录（或 `DSH_TODO_NAG_DEBUG_DIR` 指定的目录）建一个空文件 `todo-nag-debug.on`，插件就会把每步判定写进同目录的 `todo-nag-debug.log`。删掉开关文件即停。

## 坑（都是真的）

- **`agent.session.events` 不存在。** Session 的真实事件日志是 `session.log`（append-only 数组），公开读法是 `session.snapshotEvents()`（带弃用标记）。初版写成 `session.events` → `Array.isArray` 恒为 false → `summarizeTurn` 永远返回 null → **一次都没提醒过**（插件已经 active、包计数也 +1，光看加载状态完全看不出来）。
- **注入的消息必须带 `id` + `role`。** DSH 的 followup → inbox → `session.append` 全程原样落盘、不做规范化补齐；少一个字段就是「服务端 422」或「会话被判 corrupt」。本插件用 `randomUUID()` 补全。
- **不要在 `post-execute` 里抛错。** 异常一律 catch 后原样放行下游，否则一个提醒插件能挡住整条工具链。

## 作者其他项目

- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed) —— 给 AI 代理的记忆框架（文本 + git + 亲手判断）
- [dsh-soda-authoring](https://github.com/Ambulr/dsh-soda-authoring) —— DSH skill / 插件制作手册

## License

MIT

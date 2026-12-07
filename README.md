# dsh-soda-todo-nag

**English** | [中文](README.zh.md)

A **todo-discipline guard** for DeepSeek Harness.

Models working through a multi-step task keep going and forget to update the todo list. Putting the rule in AGENTS.md does not fix it: a rule is static, it sits in a long document, and **it is not looked at at the moment the action happens**. This plugin reminds the model at exactly that moment.

## Why it exists

Before building this, I scanned every one of my own sessions before 2026-11-13 with more than 10 tool calls (**41 sessions**):

**28 of them (68%) never called `todo_write` once.** In the 13 that did, the average was 18 calls per session.

A few examples:

| Session | Tool calls | `todo_write` calls |
|---|---|---|
| A | 311 | **0** |
| B | 418 | **0** |
| C | 703 | **0** |
| D | 267 | 4 (then 42 consecutive calls without an update) |
| E | 113 | 5 (maxGap 24) |

Even the sessions that used it often went 20–40 tool calls between updates.

> How the numbers were produced: scan `~/.dsh/sessions` and the archive's `session.v4.jsonl.zstd`, decompress every frame, count `tool/call` events, and count `todo_write` by tool name. You can recompute the same way against your own sessions.

Conclusion: **the reminder has to fire at the moment of action; documentation alone loses.**

## How it works

Same mechanism as the official `@deepseek-ai/dsh-repeat-tool-reminder`:

- listens on the `tools/post-execute` waterfall
- injects one clearly-attributed synthetic `user/message` through the return value's `additionalContexts` (`source.kind = 'todo-nag'`, `form = 'notice'`)
- **never blocks or rewrites a tool call** — it only appends a reminder
- decides purely from session events (`agent.session.log`), with no self-incrementing counter — state can be rebuilt after a session resume or a plugin hot reload

Three kinds of reminders:

1. **Create a list** — this turn has had `minCallsBeforeCreate` (default 6) tool calls and there is still no todo list → remind the model to create one. If the previous turn left an unfinished list, the old list is quoted so it can be rebuilt.
2. **Update the list** — a list exists, but `minCallsBeforeUpdate` (default 6) calls went by without an update and items are still unfinished → list the unfinished items and ask for `completed` / `in_progress` now.
3. **Close the list** — a list exists, items are unfinished, and `minCallsBeforeFinish` (default 2) calls have passed since the last write → post a 【todo 收尾】 notice. It takes priority over the other two, fires at most once per turn, and does not count against `maxPerTurn`.

### Why the third kind exists (the core of this plugin)

The first two fire **after a tool result**. The typical moment where a model forgets to close its list looks like this:

```
last step finishes (tool result comes back) → final answer is written
```

**There is no tool call after that step**, so the first two kinds can never catch it. This is not a threshold problem; it is a position problem.

A plugin **cannot** know "this is the last step" (where to stop is the model's decision; the plugin only sees events that already happened), so: loosen the condition (2 calls is enough), tighten the frequency (once per turn), and word it as "about to finish → close the list; still working → ignore this".

**One spare reminder is better than a missed final step.**

## Install

From npm:

```bash
dsh plugin --profile <profile> add dsh-soda-todo-nag
```

From GitHub (when you want to pin a commit):

```bash
dsh plugin --profile <profile> add "git+https://github.com/Ambulr/dsh-soda-todo-nag.git#<commit>"
```

Or through the agent's `plugin_manager`:

```
plugin_manager(action="install_bundle", target="<absolute path of the package directory>")
```

On the desktop client you can also use Settings → Plugins → Add plugin.

## Configuration

`cordis.patch.yml` ships with the package (a profile can override it):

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

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `minCallsBeforeCreate` | `6` | Calls without any list before reminding to create one |
| `minCallsBeforeUpdate` | `6` | Calls without an update before reminding again |
| `repeatEvery` | `8` | Minimum calls between two regular reminders |
| `maxPerTurn` | `1` | Max regular reminders per turn (the close-list one does not count) |
| `minCallsBeforeFinish` | `2` | Calls since the last list write before the close-list reminder |
| `goalRoundFactor` | `2` | Multiplier for `minCallsBeforeUpdate` / `repeatEvery` while a goal is `active` (goal rounds have no new information, so nudging harder only makes the model spin) |
| `onlyMainAgent` | `true` | Skip subagents (they have their own lists) |

## Self-test

```bash
node test.mjs
```

The mock ctx/session covers: threshold firing, throttling, no reminder when everything is done, rebuild across turns, subagent skip, and letting errors pass through. It only counts as passing when it prints `ALL PASS`.

## Debugging

By default it produces no IO. To capture the decision process, create an empty file named `todo-nag-debug.on` in the system temp directory (or the directory given by `DSH_TODO_NAG_DEBUG_DIR`); the plugin then writes each decision to `todo-nag-debug.log` in the same directory. Delete the switch file to stop.

## Pitfalls (all of these are real)

- **`agent.session.events` does not exist.** The real session event log is `session.log` (an append-only array); the public read is `session.snapshotEvents()` (marked deprecated). The first version used `session.events` → `Array.isArray` was always false → `summarizeTurn` always returned null → **it never reminded at all** (the plugin was active and the package count went up, so the load state looked perfectly healthy).
- **Injected messages must carry `id` + `role`.** DSH's followup → inbox → `session.append` path writes everything through verbatim and normalises nothing; a missing field means "server 422" or a session judged corrupt. This plugin fills both with `randomUUID()`.
- **Never throw inside `post-execute`.** Every error is caught and passed downstream untouched; otherwise a reminder plugin can take out the whole tool chain.

## Other projects by the author

- [soda-memory-seed](https://github.com/Ambulr/soda-memory-seed) — a memory framework for AI agents (text + git + hands-on judgement)
- [dsh-soda-authoring](https://github.com/Ambulr/dsh-soda-authoring) — a handbook for writing DSH skills and plugins

## License

MIT

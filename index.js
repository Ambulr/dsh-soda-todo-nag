// todo-nag — todo 列表纪律守卫。
//
// 为什么要有它：规则写在 AGENTS.md 里，但模型在多步任务中会一路做下去、忘了
// 更新 todo 列表（实测 9 个会话里 6 个一次都没调用过 todo_write，用了的也会
// 隔 20–40 次工具调用才更新一次）。静态规则挡不住，得在「动作发生的那一刻」
// 提醒。
//
// 做法与 @deepseek-ai/dsh-repeat-tool-reminder 同一套官方机制：
// 监听 tools/post-execute waterfall，在工具结果之后通过 additionalContexts
// 注入一条归属明确的 synthetic user/message；绝不阻止或改写工具调用。
//
// 判定完全基于会话事件（agent.session.events），不维护自增计数，
// 因此会话恢复、插件热重载后都能从日志里直接重建状态。

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const name = 'todo-nag';
export const inject = [];

/**
 * 调试日志：开关文件存在时才写（排查用，正式运行不产生 IO）。
 * 目录默认是系统临时目录，可用环境变量 DSH_TODO_NAG_DEBUG_DIR 改。
 */
const DEBUG_DIR = process.env.DSH_TODO_NAG_DEBUG_DIR || os.tmpdir();
const DEBUG_ON = path.join(DEBUG_DIR, 'todo-nag-debug.on');
const DEBUG_LOG = path.join(DEBUG_DIR, 'todo-nag-debug.log');
function dbg(message) {
  try {
    if (!fs.existsSync(DEBUG_ON)) return;
    fs.appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

const DEFAULTS = {
  enabled: true,
  minCallsBeforeCreate: 6,
  // 2026-12-07 降频：3 → 6。普通轮次每 3 次调用就催一次，会把模型催成
  // 「执行。→ 提醒 → 执行。」的循环（session-5b2b8cb9 turn 93 里 todo_write 写了 11 次，
  // 表早就不动了）。收尾提醒（minCallsBeforeFinish=2）不受影响，最后一步照样兜。
  minCallsBeforeUpdate: 6,
  repeatEvery: 8,
  maxPerTurn: 1,
  // 收尾提醒的阈值。2026-11-25：定 2 —— 只要「上次写表之后又干了 2 次活、表里还有没完成的」，
  // 就在这一次工具结果后面提醒一次。这比常规提醒（minCallsBeforeUpdate=6）更早，专门抢在
  // 「最后一步做完、还剩一步就要开始写最终回答」那个窗口。
  minCallsBeforeFinish: 2,
  onlyMainAgent: true,
  // goal 轮降频倍数：目标处于 active 时，更新阈值和重复间隔都乘这个数。
  // 理由：goal 自动继续轮里模型本来就无新信息、容易被提醒推着原地转，少催一点。
  goalRoundFactor: 2,
};

/** 自己不参与计数（todo_write 会重置状态；ask_user_question 不算推进）。 */
const SKIP_TOOLS = new Set(['todo_write', 'ask_user_question']);

/** 单次倒扫的窗口上限，避免超长会话每步全量扫描。 */
const SCAN_WINDOW = 5000;

/** 提醒文案最多列出的未完成项。 */
const MAX_LISTED_ITEMS = 8;

export function apply(ctx, config) {
  const cfg = normalize(config);
  /** agent -> { turnKey, nudges, lastNudgeAt } */
  const states = new WeakMap();

  ctx.on('tools/post-execute', async (exec, _result, next) => {
    const downstream = await next();
    let reminder = null;
    try {
      const evs = readEvents(exec?.agent?.session);
      dbg(`post-execute name=${exec?.name} hasAgent=${Boolean(exec?.agent)} events=${Boolean(evs)} len=${evs?.length}`);
      reminder = maybeRemind(cfg, states, exec);
      if (reminder) dbg(`inject summary=${reminder.source?.summary}`);
    } catch (err) {
      dbg(`error ${err?.stack || err}`);
      ctx.logger?.warn?.(`[todo-nag] 判定失败: ${err?.message || err}`);
      return downstream;
    }
    if (!reminder) return downstream;
    const additionalContexts = [reminder, ...(downstream?.additionalContexts ?? [])];
    if (downstream?.kind === 'block') {
      return { kind: 'block', feedback: downstream.feedback, additionalContexts };
    }
    return { ...downstream, additionalContexts };
  });
}

function normalize(config) {
  const raw = { ...DEFAULTS, ...(config || {}) };
  const num = (value, fallback) =>
    Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
  // 2026-12-17：maxPerTurn 允许 0（= 关掉常规提醒），原来 0 被当非法回落成默认 1
  const nonNeg = (value, fallback) =>
    Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : fallback;
  return {
    enabled: raw.enabled !== false,
    minCallsBeforeCreate: num(raw.minCallsBeforeCreate, DEFAULTS.minCallsBeforeCreate),
    minCallsBeforeUpdate: num(raw.minCallsBeforeUpdate, DEFAULTS.minCallsBeforeUpdate),
    repeatEvery: num(raw.repeatEvery, DEFAULTS.repeatEvery),
    maxPerTurn: nonNeg(raw.maxPerTurn, DEFAULTS.maxPerTurn),
    minCallsBeforeFinish: num(raw.minCallsBeforeFinish, DEFAULTS.minCallsBeforeFinish),
    onlyMainAgent: raw.onlyMainAgent !== false,
    goalRoundFactor: num(raw.goalRoundFactor, DEFAULTS.goalRoundFactor),
  };
}

function maybeRemind(cfg, states, exec) {
  if (!cfg.enabled) {
    dbg('skip: disabled');
    return null;
  }
  const agent = exec?.agent;
  if (!agent) {
    dbg('skip: no agent');
    return null;
  }
  if (cfg.onlyMainAgent && isSubagent(agent)) {
    dbg('skip: subagent');
    return null;
  }
  if (SKIP_TOOLS.has(exec?.name)) {
    dbg(`skip: tool ${exec.name}`);
    return null;
  }

  const summary = summarizeTurn(agent.session);
  if (!summary) {
    dbg('skip: no summary');
    return null;
  }
  dbg(
    `summary turn=${summary.turnKey} calls=${summary.toolCalls} sinceWrite=${summary.toolCallsSinceWrite} ` +
      `hasWrite=${summary.hasWrite} list=${summary.list ? summary.list.length : 'null'} prev=${summary.prevList ? summary.prevList.length : 'null'}`,
  );

  const prev = states.get(agent);
  const st = prev && prev.turnKey === summary.turnKey
    ? prev
    : { turnKey: summary.turnKey, nudges: 0, lastNudgeAt: -Infinity, finishNudged: false };

  const open = summary.list ? summary.list.filter((item) => item && item.status !== 'completed') : [];
  let text = null;
  let label = null;

  // —— 收尾提醒（2026-11-25 加，主人点名「todo 没停」的那次）。**优先于常规提醒**。
  //
  // 为什么要单独一条：常规提醒挂在**工具结果**后面，而模型漏标的现象恰恰是
  // 「最后一步做完、直接写最终回答」—— 那一步之后没有工具调用，常规提醒天然抓不到。
  // 所以这条的条件更宽松（上次写表后 2 次调用就提醒）、不占 maxPerTurn 配额，
  // 但每轮最多一次。判断「是不是最后一步」在插件里做不到（停在哪是模型决定的），
  // 所以文案写成「快结束就先关表、还在干就无视」—— 宁可多一条，不要漏最后一步。
  if (!st.finishNudged && summary.hasWrite && open.length > 0
      && summary.toolCallsSinceWrite >= cfg.minCallsBeforeFinish) {
    text = finishText(open, summary.list);
    label = 'todo 收尾提醒';
    st.finishNudged = true;
  }

  // —— 常规提醒：受 maxPerTurn / repeatEvery 节流（和收尾提醒配额独立）。
  // goal 轮把阈值和间隔都放大，别把模型催成「催→做→再催」的循环。
  const goalFactor = summary.goalActive ? cfg.goalRoundFactor : 1;
  const repeatEvery = cfg.repeatEvery * goalFactor;
  const minCallsBeforeUpdate = cfg.minCallsBeforeUpdate * goalFactor;
  const throttled = st.nudges >= cfg.maxPerTurn
    || summary.toolCalls - st.lastNudgeAt < repeatEvery;
  if (!text && !throttled) {
    if (!summary.hasWrite) {
      // 本轮还没写过列表。上一轮留下的未完成列表仍然算数，提醒重建。
      if (summary.toolCalls >= cfg.minCallsBeforeCreate) {
        text = summary.prevList && summary.prevList.length > 0
          ? rebuildText(summary.prevList, summary.toolCalls)
          : createText(summary.toolCalls);
        label = 'todo 建表提醒';
      }
    } else if (open.length > 0 && summary.toolCallsSinceWrite >= minCallsBeforeUpdate) {
      text = updateText(open, summary.toolCallsSinceWrite, summary.list);
      label = 'todo 更新提醒';
    }
    if (text) {
      st.nudges += 1;
      st.lastNudgeAt = summary.toolCalls;
    }
  }

  states.set(agent, st);
  if (!text) return null;

  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'todo-nag',
      form: 'notice',
      summary: label ?? 'todo 提醒',
    },
  });
}

/**
 * 会话事件的真实来源。Session 的公开日志是 `session.log`（append-only 数组）；
 * `session.events` 在宿主里并不存在（2026-11-13 实测 Array.isArray 为 false，
 * 这正是插件初版永远不提醒的根因）。`snapshotEvents()` 是带弃用标记的公开读法，
 * 作为回退。
 */
function readEvents(session) {
  if (Array.isArray(session?.log)) return session.log;
  if (typeof session?.snapshotEvents === 'function') {
    try {
      const snapshot = session.snapshotEvents();
      if (Array.isArray(snapshot)) return snapshot;
    } catch {}
  }
  return null;
}

/**
 * 从会话事件尾部倒扫，得到「当前这一轮」的 todo 相关事实。
 * 倒序命中最近一次 todo/write 之前的所有 tool/call 就是「距上次更新过了几次调用」。
 */
function summarizeTurn(session) {
  const events = readEvents(session);
  if (!events) return null;
  const tail = events.length;

  let toolCalls = 0;
  let toolCallsSinceWrite = 0;
  let hasWrite = false;
  let list = null;
  let prevList = null;
  let turnKey = `session@${session?.id ?? 'unknown'}`;
  // 2026-12-18 修（L10）：原来只在尾部 SCAN_WINDOW（5000）事件里找 turn/start；
  // 一轮超过 5000 事件就找不到，turnKey 退化成 session@id → 跨轮状态不重置。
  // 现在先不限窗口地往前找最近的 turn/start，再只在这一轮里数工具调用。
  let turnStartIndex = 0;
  for (let i = tail - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event && event.type === 'turn/start') {
      turnKey = `turn@${event.seq ?? i}`;
      turnStartIndex = i;
      break;
    }
  }

  for (let i = tail - 1; i > turnStartIndex; i -= 1) {
    const event = events[i];
    if (!event) continue;
    const type = event.type;
    if (type === 'tool/call') {
      toolCalls += 1;
      if (!hasWrite) toolCallsSinceWrite += 1;
      continue;
    }
    if (type === 'todo/write' && !hasWrite) {
      hasWrite = true;
      list = Array.isArray(event.data?.todos) ? event.data.todos : [];
    }
  }

  // 本轮没写过时，从本轮起点继续往前找上一轮的列表。
  if (!hasWrite) {
    for (let i = turnStartIndex - 1; i >= 0 && i >= turnStartIndex - 50000; i -= 1) {
      const event = events[i];
      if (!event) continue;
      if (event.type === 'todo/write') {
        prevList = Array.isArray(event.data?.todos) ? event.data.todos : [];
        break;
      }
    }
  }

  return { turnKey, toolCalls, toolCallsSinceWrite, hasWrite, list, prevList, goalActive: goalIsActive(events) };
}

/**
 * 最近的 goal 是否 active —— 只服务「goal 轮降频」。
 * 倒扫到最近一条带 phase 的 goal/change 为止；扫不到就当没有目标（普通轮）。
 * 不按 turn 截断：goal 往往是上一轮创建、本轮继续的，本轮内没有 goal/change。
 */
function goalIsActive(events) {
  // 2026-12-18：goal 可能在很早以前创建；倒扫窗口放大到 10 万事件（原来 5000 会漏）
  const floor = Math.max(0, events.length - 100000);
  for (let i = events.length - 1; i >= floor; i -= 1) {
    const event = events[i];
    if (event && event.type === 'goal/change' && event.data?.goal?.phase) {
      return event.data.goal.phase === 'active';
    }
  }
  return false;
}

function isSubagent(agent) {
  try {
    if (!agent) return false;
    // 2026-12-17 修（H1）：DSH 真实 Agent 没有 parent/depth。子代理看 header 的
    // origin / parentSession / delegationDepth，或 options.subagentDepth（dsh-subagent 同口径）。
    const h = agent.session?.header || agent.session || {};
    if (h.origin === 'subagent') return true;
    if (h.parentSession != null || h.parentSessionId != null) return true;
    const dh = Number(h.delegationDepth ?? 0);
    if (Number.isFinite(dh) && dh > 0) return true;
    const od = Number(agent.options?.subagentDepth ?? 0);
    if (Number.isFinite(od) && od > 0) return true;
    if (agent.parent != null) return true;
    if (typeof agent.depth === 'number' && agent.depth > 0) return true;
    if (typeof agent.delegationDepth === 'number' && agent.delegationDepth > 0) return true;
    if (typeof agent.parentSessionId === 'string' && agent.parentSessionId) return true;
  } catch {}
  return false;
}

function formatItems(items) {
  const shown = items.slice(0, MAX_LISTED_ITEMS);
  const lines = shown.map((item) => `- [${item.status}] ${item.content}`);
  if (items.length > shown.length) lines.push(`- …还有 ${items.length - shown.length} 项`);
  return lines.join('\n');
}

function createText(calls) {
  return [
    `【todo 检查】这一轮已经连续执行了 ${calls} 次工具调用，但还没有任何 todo 列表。`,
    '如果这是多步任务（而不是一两个动作就能收尾的简单请求），现在就调用 todo_write 建表：',
    '一步一条，当前正在做的那条标 in_progress，其余 pending；然后继续干活。',
    '如果是简单任务，忽略这条提醒即可。',
  ].join('\n');
}

function rebuildText(prevList, calls) {
  const open = prevList.filter((item) => item && item.status !== 'completed');
  if (open.length === 0) return createText(calls);
  return [
    `【todo 检查】这一轮已经连续执行了 ${calls} 次工具调用，但没有 todo 列表（上一轮的列表在新一轮开始时被清空了）。`,
    '上一轮还没做完的项：',
    formatItems(open),
    '先把这份列表用 todo_write 重建出来（保留没做完的项，把当前要做的标 in_progress），再继续推进，别让进度从界面上消失。',
  ].join('\n');
}

function updateText(open, sinceWrite, list) {
  const total = Array.isArray(list) ? list.length : open.length;
  return [
    `【todo 检查】已经连续 ${sinceWrite} 次工具调用没有更新 todo 列表，当前还有 ${open.length}/${total} 项未完成：`,
    formatItems(open),
    '每完成一步就立刻调用 todo_write 更新整张表：做完的标 completed，下一项标 in_progress。',
    '不要攒到最后一次性补记——那时进度已经失真了。',
  ].join('\n');
}

/** 收尾提醒：兜「最后一步做完、直接写最终回答」这个盲区。 */
function finishText(open, list) {
  const total = Array.isArray(list) ? list.length : open.length;
  return [
    `【todo 收尾】表里还有 ${open.length}/${total} 项没标完成，而这一轮可能已经到最后一步了。`,
    formatItems(open),
    '',
    '**如果你现在准备写最终回答**：先把表关掉（做完的标 completed）再说话。',
    '做完最后一步之后往往就没有工具调用了，常规提醒挂在工具结果后面，天然抓不到这一步——这条是专门兜它的。',
    '**如果还要接着干**：把当前那项标 in_progress，无视这条即可。',
  ].join('\n');
}

function createUserMessage(input) {
  return Object.freeze({
    ...input,
    role: 'user',
    id: randomUUID(),
  });
}

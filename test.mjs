// todo-nag 逻辑自测：不依赖 DSH 运行时，用 mock ctx/session 验证判定与文案。
import { apply } from './index.js';

function makeCtx() {
  const handlers = {};
  const warns = [];
  return {
    handlers,
    warns,
    on(event, handler) {
      handlers[event] = handler;
      return () => { delete handlers[event]; };
    },
    logger: { warn: (msg) => warns.push(msg) },
  };
}

function makeAgent(events, extra = {}) {
  return { id: 'agent-1', session: { id: 'sess-1', log: events }, ...extra };
}

const next = async () => ({ kind: 'enter', messages: [] });

let failures = 0;
function check(label, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok ? '' : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
}

function buildEvents({ turnCalls = 0, todos = null, todosAt = null, prevTodos = null }) {
  const events = [
    { seq: 0, type: 'session' },
    { seq: 1, type: 'turn/start' },
  ];
  let seq = 2;
  if (prevTodos) {
    // 上一轮的列表 + turn 结束，然后新 turn
    events.push({ seq: seq++, type: 'todo/write', data: { todos: prevTodos } });
    events.push({ seq: seq++, type: 'turn/end' });
    events.push({ seq: seq++, type: 'turn/start' });
  }
  for (let i = 0; i < turnCalls; i += 1) {
    if (todosAt !== null && i === todosAt) {
      events.push({ seq: seq++, type: 'todo/write', data: { todos: todos ?? [] } });
    }
    events.push({ seq: seq++, type: 'tool/call', data: { name: 'read' } });
    events.push({ seq: seq++, type: 'tool/result' });
  }
  if (todosAt === null && todos) {
    events.push({ seq: seq++, type: 'todo/write', data: { todos } });
  }
  return events;
}

async function run(events, cfgOverrides = {}, agentExtra = {}) {
  const ctx = makeCtx();
  apply(ctx, cfgOverrides);
  const handler = ctx.handlers['tools/post-execute'];
  const agent = makeAgent(events, agentExtra);
  const exec = { name: 'read', arguments: {}, agent };
  const decision = await handler(exec, null, next);
  return { decision, ctx };
}

function reminderText(decision) {
  const ctxs = decision?.additionalContexts ?? [];
  if (!ctxs.length) return null;
  return ctxs[0].content.map((c) => c.text).join('\n');
}

// 1) 空会话，2 次调用 → 不提醒
{
  const { decision } = await run(buildEvents({ turnCalls: 2 }));
  check('2 次调用不提醒', reminderText(decision), null);
}

// 2) 6 次调用没有列表 → 建表提醒
{
  const { decision } = await run(buildEvents({ turnCalls: 6 }));
  const text = reminderText(decision);
  check('6 次调用提醒建表', Boolean(text && text.includes('还没有任何 todo 列表')), true);
  check('提醒带 source', decision?.additionalContexts?.[0]?.source?.kind, 'todo-nag');
  check('提醒是 user 角色', decision?.additionalContexts?.[0]?.role, 'user');
  check('提醒有 id', typeof decision?.additionalContexts?.[0]?.id === 'string', true);
}

// 3) 建了列表，2 次调用 → 收尾提醒（2026-11-25 新行为：收尾提醒比常规早，2 次调用就到阈值）
{
  const todos = [
    { content: 'A', status: 'in_progress' },
    { content: 'B', status: 'pending' },
  ];
  const { decision } = await run(buildEvents({ turnCalls: 2, todos, todosAt: 0 }));
  const text = reminderText(decision);
  check('建表后 2 次调用 → 收尾提醒', Boolean(text && text.includes('【todo 收尾】')), true);
}

// 4) 建了列表，5 次调用没更新 → 仍然先是收尾提醒（它优先级更高）
{
  const todos = [
    { content: 'A', status: 'in_progress' },
    { content: 'B', status: 'pending' },
  ];
  const { decision } = await run(buildEvents({ turnCalls: 5, todos, todosAt: 0 }));
  const text = reminderText(decision);
  check('5 次未更新先出收尾提醒', Boolean(text && text.includes('【todo 收尾】')), true);
  check('收尾提醒列出未完成项', Boolean(text && text.includes('[in_progress] A') && text.includes('[pending] B')), true);
}

// 4b) 收尾提醒发过之后，常规「更新提醒」仍然会补一次（两套配额独立）
{
  const todos = [
    { content: 'A', status: 'in_progress' },
    { content: 'B', status: 'pending' },
  ];
  const events = buildEvents({ turnCalls: 3, todos, todosAt: 0 });
  const ctx = makeCtx();
  apply(ctx, {});
  const handler = ctx.handlers['tools/post-execute'];
  const agent = makeAgent(events);
  const seen = [];
  let seq = 3000;
  for (let i = 0; i < 10; i += 1) {
    events.push({ seq: seq++, type: 'tool/call', data: { name: 'read' } });
    const d = await handler({ name: 'read', arguments: {}, agent }, null, next);
    const t = reminderText(d);
    if (t) seen.push(t.includes('【todo 收尾】') ? 'finish' : 'update');
  }
  check('收尾之后还有常规更新提醒', seen.includes('finish') && seen.includes('update'), true);
}

// 5) 列表全部 completed → 不提醒
{
  const todos = [{ content: 'A', status: 'completed' }];
  const { decision } = await run(buildEvents({ turnCalls: 8, todos, todosAt: 0 }));
  check('全完成不提醒', reminderText(decision), null);
}

// 6) 上一轮有未完成列表、本轮无写入，6 次调用 → 重建提醒
{
  const prevTodos = [
    { content: '老任务1', status: 'completed' },
    { content: '老任务2', status: 'in_progress' },
  ];
  const { decision } = await run(buildEvents({ turnCalls: 6, prevTodos }));
  const text = reminderText(decision);
  check('跨轮未完成 → 重建提醒', Boolean(text && text.includes('上一轮还没做完')), true);
  check('重建提醒带旧列表', Boolean(text && text.includes('老任务2')), true);
}

// 7) 每轮最多 1 次常规提醒（2026-12-07 从 2 降频）
{
  const events = buildEvents({ turnCalls: 30 });
  const ctx = makeCtx();
  apply(ctx, {});
  const handler = ctx.handlers['tools/post-execute'];
  const agent = makeAgent(events);
  let count = 0;
  let seq = 1000;
  for (let i = 0; i < 20; i += 1) {
    // 模拟真实推进：每次多一次工具调用
    events.push({ seq: seq++, type: 'tool/call', data: { name: 'read' } });
    const d = await handler({ name: 'read', arguments: {}, agent }, null, next);
    if (d?.additionalContexts?.length) count += 1;
  }
  check('每轮常规提醒上限 1 次', count, 1);
}

// 8) subagent 被跳过
{
  const events = buildEvents({ turnCalls: 8 });
  const { decision } = await run(events, {}, { parent: {} });
  check('subagent 不提醒', reminderText(decision), null);
}

// 9) todo_write 自身不触发提醒
{
  const ctx = makeCtx();
  apply(ctx, {});
  const handler = ctx.handlers['tools/post-execute'];
  const agent = makeAgent(buildEvents({ turnCalls: 10 }));
  const d = await handler({ name: 'todo_write', arguments: {}, agent }, null, next);
  check('todo_write 不触发', reminderText(d), null);
}

// 10) 判定异常不影响下游决策
{
  const ctx = makeCtx();
  apply(ctx, {});
  const handler = ctx.handlers['tools/post-execute'];
  const badAgent = { id: 'x', get session() { throw new Error('boom'); } };
  const d = await handler({ name: 'read', arguments: {}, agent: badAgent }, null, next);
  check('异常时原样放行', d.kind, 'enter');
  check('异常被记录', ctx.warns.some((w) => w.includes('判定失败')), true);
}

// 11) 收尾提醒：表里还有未完成项、距上次写表 ≥2 次调用 → 优先发收尾提醒
{
  const todos = [
    { content: 'A', status: 'completed' },
    { content: 'B', status: 'completed' },
    { content: 'C', status: 'in_progress' },
  ];
  const { decision } = await run(buildEvents({ turnCalls: 8, todos, todosAt: 0 }));
  const text = reminderText(decision);
  check('收尾提醒能触发', Boolean(text && text.includes('【todo 收尾】')), true);
  check('收尾提醒列出剩下那项', Boolean(text && text.includes('[in_progress] C') && !text.includes('[completed] A')), true);
  check('收尾提醒带 source', decision?.additionalContexts?.[0]?.source?.summary, 'todo 收尾提醒');
}

// 12) 全完成了就不该有收尾提醒（别在已经关表之后还吵）
{
  const todos = [{ content: 'A', status: 'completed' }];
  const { decision } = await run(buildEvents({ turnCalls: 8, todos, todosAt: 0 }));
  check('全完成 → 无收尾提醒', reminderText(decision), null);
}

// 13) 刚更新完表（sinceWrite 很小）不触发收尾提醒
{
  const todos = [{ content: 'A', status: 'in_progress' }];
  const { decision } = await run(buildEvents({ turnCalls: 1, todos, todosAt: 0 }));
  check('刚写表不催收尾', reminderText(decision), null);
}

// 14) 收尾提醒每轮只发一次（常规提醒另有配额，这里只数收尾那种）
{
  const todos = [{ content: 'A', status: 'in_progress' }];
  const events = buildEvents({ turnCalls: 6, todos, todosAt: 0 });
  const ctx = makeCtx();
  apply(ctx, {});
  const handler = ctx.handlers['tools/post-execute'];
  const agent = makeAgent(events);
  let finishCount = 0;
  let seq = 2000;
  for (let i = 0; i < 12; i += 1) {
    events.push({ seq: seq++, type: 'tool/call', data: { name: 'read' } });
    const d = await handler({ name: 'read', arguments: {}, agent }, null, next);
    const t = reminderText(d);
    if (t && t.includes('【todo 收尾】')) finishCount += 1;
  }
  check('收尾提醒每轮上限 1 次', finishCount, 1);
}

// 15) goal active 时常规更新提醒降频（阈值 ×2）
{
  const todos = [{ content: 'A', status: 'in_progress' }];
  const mk = (goalPhase) => {
    const evs = buildEvents({ turnCalls: 3, todos, todosAt: 0 });
    if (goalPhase) evs.splice(1, 0, { seq: 900, type: 'goal/change', data: { goal: { phase: goalPhase } } });
    return evs;
  };
  const runAll = async (evs) => {
    const ctx = makeCtx();
    apply(ctx, {});
    const handler = ctx.handlers['tools/post-execute'];
    const agent = makeAgent(evs);
    let seq = 5000;
    let updates = 0;
    for (let i = 0; i < 8; i += 1) {
      evs.push({ seq: seq++, type: 'tool/call', data: { name: 'read' } });
      const d = await handler({ name: 'read', arguments: {}, agent }, null, next);
      const t = reminderText(d);
      if (t && t.includes('【todo 检查】') && !t.includes('【todo 收尾】')) updates += 1;
    }
    return updates;
  };
  const normal = await runAll(mk(null));
  const goal = await runAll(mk('active'));
  check('普通轮 8 次推进会出现常规更新提醒', normal >= 1, true);
  check('goal 轮 8 次推进不催常规更新', goal, 0);
}

// 16) 2026-12-17：子代理真字段（DSH 真实 Agent 没有 parent/depth）
{
  const events = buildEvents({ turnCalls: 6 });
  const subAgent = { id: 'agent-sub', session: { id: 's-sub', log: events, header: { origin: 'subagent', delegationDepth: 1, parentSession: 'agent-1' } } };
  const ctx = makeCtx();
  apply(ctx, {});
  const handler = ctx.handlers['tools/post-execute'];
  const d = await handler({ name: 'read', arguments: {}, agent: subAgent }, null, next);
  check('真字段子代理不提醒', reminderText(d), null);
}
// 17) 2026-12-17：maxPerTurn=0 可关掉常规提醒（原来 0 被回落到默认 1）
{
  const { decision } = await run(buildEvents({ turnCalls: 8 }), { maxPerTurn: 0 });
  check('maxPerTurn=0 关闭常规提醒', reminderText(decision), null);
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);

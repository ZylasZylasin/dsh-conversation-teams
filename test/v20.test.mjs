/**
 * 0.20.0 回归测试：把工具实参带进审批票。
 *
 * 宿主 ApprovalRequest 刻意不带实参（callId 关联已呈现的工具调用），
 * 插件在 tools/pre-execute 按 callId 旁路缓存实参，broker 建票时取回。
 * 这里验证：缓存语义（TTL/上限/消费即删）+ 回填进票 + 不放宽拒绝口径
 * + index.js 的旁路注册特征（源码级）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createState, adoptConversation, createTeam, moveIn, setLead } from '../lib/core/model.js';
import { createApprovalBroker, createToolArgsCache, buildAskText } from '../lib/core/approval.js';

/* ---------- 缓存工厂 ---------- */

test('createToolArgsCache: remember/take 按 callId 精确匹配，消费即删', () => {
  const cache = createToolArgsCache();
  cache.remember('call-1', '{"command":"Get-Location"}', 'pwsh');
  assert.equal(cache.size(), 1);
  const got = cache.take('call-1');
  assert.equal(got.argsText, '{"command":"Get-Location"}');
  assert.equal(got.toolName, 'pwsh');
  // 消费即删：第二次取不到
  assert.equal(cache.take('call-1'), null);
  assert.equal(cache.size(), 0);
});

test('createToolArgsCache: TTL 过期取不到', () => {
  let t = 1000;
  const cache = createToolArgsCache({ now: () => t, ttlMs: 100 });
  cache.remember('c', 'args', 'tool');
  t += 101;
  assert.equal(cache.take('c'), null);
});

test('createToolArgsCache: 条目上限取 max（丢最旧）', () => {
  const cache = createToolArgsCache({ max: 2 });
  cache.remember('a', '1');
  cache.remember('b', '2');
  cache.remember('c', '3'); // 触发 prune，丢掉最旧的 a
  assert.equal(cache.size(), 2);
  assert.equal(cache.take('a'), null);
  assert.notEqual(cache.take('b'), null);
  assert.notEqual(cache.take('c'), null);
});

test('createToolArgsCache: 空 callId / 空 args 不写入', () => {
  const cache = createToolArgsCache();
  cache.remember('', 'args');
  cache.remember('c', '');
  assert.equal(cache.size(), 0);
});

/* ---------- broker 回填 ---------- */

function fixture() {
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  const teamId = createTeam(state, { name: '测试队' });
  moveIn(state, teamId, 'lead');
  moveIn(state, teamId, 'worker');
  setLead(state, teamId, 'lead');
  const sent = [];
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 30000, approvalPolicy: '' }),
    agents: { get: (id) => ({ id }) },
    send: async (input) => { sent.push(input); return { status: 'delivered' }; },
    unrefTimers: false,
  });
  return { state, broker, sent };
}

test('broker 建票时从旁路缓存回填实参，票正文显示真实命令', async () => {
  const cache = createToolArgsCache();
  cache.remember('call-xyz', '{\n  "command": "Remove-Item C:\\secret"\n}', 'pwsh');
  const { broker, state, sent } = fixture();
  // 重新建一个带缓存的 broker（fixture 的 broker 没接缓存）
  const teamId = state.teams[0].id;
  const withCache = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 30000, approvalPolicy: '' }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
    toolArgsCache: cache,
  });
  const p = withCache.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'call-xyz' });
  const ticket = state.approvals.at(-1);
  assert.equal(ticket.argsProvided, true);
  assert.equal(ticket.argsSource, 'pre-execute');
  assert.match(ticket.argsText, /Remove-Item/);
  const text = buildAskText(ticket, { policy: '' });
  assert.match(text, /工具实参（这是你核实的主要依据）/);
  assert.match(text, /Remove-Item/);
  // 缓存被消费
  assert.equal(cache.take('call-xyz'), null);
  withCache.release('test');
});

test('无缓存且载荷无实参时，票仍走「宿主未提供」口径（不误放行）', async () => {
  const { broker, state } = fixture();
  broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'no-cache' });
  const ticket = state.approvals.at(-1);
  assert.equal(ticket.argsProvided, false);
  assert.equal(ticket.argsSource, 'none');
  const text = buildAskText(ticket, { policy: '' });
  assert.match(text, /宿主没有提供这次调用的参数/);
  broker.release('test');
});

test('载荷自带实参优先于旁路缓存（兼容未来宿主）', async () => {
  const cache = createToolArgsCache();
  cache.remember('call-1', '{"from":"cache"}', 'pwsh');
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  const tid = createTeam(state, { name: 'T' });
  moveIn(state, tid, 'lead'); moveIn(state, tid, 'worker'); setLead(state, tid, 'lead');
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 30000, approvalPolicy: '' }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
    toolArgsCache: cache,
  });
  broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'call-1', argsText: '{"from":"payload"}', argsProvided: true });
  const ticket = state.approvals.at(-1);
  assert.equal(ticket.argsSource, 'payload');
  assert.match(ticket.argsText, /payload/);
  // 载荷优先时缓存未被消费（因为没 take）
  assert.notEqual(cache.take('call-1'), null);
  broker.release('test');
});

/* ---------- index.js 源码级旁路注册 ---------- */

test('index.js 注册 tools/pre-execute 旁路：global+prepend，纯 next 不改决策', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(src, /onEvent\.call\(ctx, 'tools\/pre-execute'/);
  assert.match(src, /tools\/pre-execute[\s\S]*?\{ global: true, prepend: true \}/);
  assert.match(src, /runtime\.rememberToolArgs\(callId, text/);
  // 旁路 handler 必须返回 next()，绝不能返回自定义决策
  const block = src.slice(src.indexOf("'tools/pre-execute'"), src.indexOf("'approval/request'"));
  assert.match(block, /return next\(\)/);
  assert.doesNotMatch(block, /return \{ kind: '(allow|deny|ask)' \}/);
});

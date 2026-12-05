/**
 * 0.22.0 回归测试：把实参里的 workdir 兜底进票的结构字段 cwd，并在裁决
 * 回写里一并带上。纯展示层 —— 不改变任何放行/拒绝语义。
 *
 * 覆盖：cwdFromArgs 的 JSON/转义/多键优先级/非对象/截断兜底/空串；
 * broker 链路回填（载荷优先、实参兜底）；buildAskText 渲染工作目录行；
 * writeAttribution 正文与 meta 带 cwd、无 cwd 时不臆造。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createState, adoptConversation, createTeam, moveIn, setLead } from '../lib/core/model.js';
import {
  createApprovalBroker,
  createToolArgsCache,
  cwdFromArgs,
  buildAskText,
} from '../lib/core/approval.js';
import { createApi } from '../lib/tools.js';

// ---------- cwdFromArgs：纯函数 ----------

test('从实参 JSON 的 workdir 挖出工作目录', () => {
  const args = JSON.stringify({ command: 'Get-ChildItem', workdir: 'C:\\Users\\dev\AppData\Local\Temp' });
  assert.equal(cwdFromArgs(args), 'C:\\Users\\dev\AppData\Local\Temp');
});

test('Windows 反斜杠经 JSON.parse 正确还原（不是双反斜杠）', () => {
  const args = '{"workdir":"C:\\\\work\\\\proj"}';
  const got = cwdFromArgs(args);
  assert.equal(got, 'C:\\work\\proj');
  assert.ok(!got.includes('\\\\'), '不应残留双反斜杠');
});

test('键优先级：workdir > cwd > workingDirectory', () => {
  assert.equal(cwdFromArgs(JSON.stringify({ workdir: '/a', cwd: '/b', workingDirectory: '/c' })), '/a');
  assert.equal(cwdFromArgs(JSON.stringify({ cwd: '/b', workingDirectory: '/c' })), '/b');
  assert.equal(cwdFromArgs(JSON.stringify({ workingDirectory: '/c' })), '/c');
});

test('三个键都没有 / 非字符串值 / 空实参 → 空串', () => {
  assert.equal(cwdFromArgs(JSON.stringify({ command: 'ls' })), '');
  assert.equal(cwdFromArgs(JSON.stringify({ workdir: 123 })), '');
  assert.equal(cwdFromArgs(''), '');
});

test('非对象 JSON（数组 / 标量）→ 空串', () => {
  assert.equal(cwdFromArgs('[1,2,3]'), '');
  assert.equal(cwdFromArgs('42'), '');
});

test('实参被截断导致 JSON 不完整时，窄正则仍能兜底挖出 workdir', () => {
  const truncated = '{"command":"很长的命令占位占位占位","workdir":"D:\\\\tmp\\\\w",…（实参已截断）';
  assert.equal(cwdFromArgs(truncated), 'D:\\tmp\\w');
});

test('转义引号不破坏正则兜底', () => {
  const truncated = '{"workdir":"C:\\\\a\\"b\\\\c",…（实参已截断）';
  assert.equal(cwdFromArgs(truncated), 'C:\\a"b\\c');
});

// ---------- fixture：走真实 broker / api 链路 ----------

function fixture({ silentStatus = 'delivered', withTransport = true } = {}) {
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  const tid = createTeam(state, { name: '测试队' });
  moveIn(state, tid, 'lead');
  moveIn(state, tid, 'worker');
  setLead(state, tid, 'lead');

  const writes = [];
  const transport = withTransport ? {
    deliverSilent: async (input) => { writes.push(input); return { status: silentStatus }; },
  } : null;

  const toolArgsCache = createToolArgsCache();
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 30000, approvalPolicy: '' }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
    toolArgsCache,
  });
  const { api } = createApi({ state, config: { settings: {} }, transport, broker });
  broker.__cache = toolArgsCache;
  return { state, broker, api, writes, tid };
}

test('建票走 pre-execute 旁路：实参 workdir 回填进 ticket.cwd', async () => {
  const { broker, state } = fixture();
  broker.__cache.remember('c-cwd', '{"command":"Get-Location","workdir":"C:\\\\Temp\\\\run"}', 'pwsh');
  const pending = broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'c-cwd' });
  const ticket = state.approvals.find((x) => x.status === 'pending');
  assert.equal(ticket.cwd, 'C:\\Temp\\run');
  assert.equal(ticket.argsSource, 'pre-execute');
  await broker.decide(ticket.id, 'deny');
  await pending;
});

test('载荷自带 cwd 时优先用载荷，不被实参覆盖', async () => {
  const { broker, state } = fixture();
  broker.__cache.remember('c-payload', '{"workdir":"C:\\\\from-args"}', 'pwsh');
  const pending = broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'c-payload', cwd: '/from/payload' });
  const ticket = state.approvals.find((x) => x.status === 'pending');
  assert.equal(ticket.cwd, '/from/payload');
  await broker.decide(ticket.id, 'deny');
  await pending;
});

test('实参无 workdir 时 ticket.cwd 保持空串，不臆造', async () => {
  const { broker, state } = fixture();
  broker.__cache.remember('c-none', '{"command":"ls"}', 'bash');
  const pending = broker.ask({ agentId: 'worker', toolName: 'bash', callId: 'c-none' });
  const ticket = state.approvals.find((x) => x.status === 'pending');
  assert.equal(ticket.cwd, '');
  await broker.decide(ticket.id, 'deny');
  await pending;
});

test('buildAskText 在 ticket.cwd 有值时渲染「工作目录」行，空值时整行不出现', () => {
  const withCwd = buildAskText(
    { id: 'x1', convName: 'worker', convId: 'worker', toolName: 'pwsh', cwd: 'C:\\Temp', leadId: 'lead', argsProvided: false, timeoutMs: 30000 },
    { policy: '' },
  );
  assert.match(withCwd, /工作目录：C:\\Temp/);

  const noCwd = buildAskText(
    { id: 'x2', convName: 'worker', convId: 'worker', toolName: 'pwsh', cwd: '', leadId: 'lead', argsProvided: false, timeoutMs: 30000 },
    { policy: '' },
  );
  assert.doesNotMatch(noCwd, /工作目录/);
});

// ---------- 回写带 cwd ----------

test('裁决回写正文与 meta 都带结构化 cwd', async () => {
  const { broker, api, writes, state } = fixture();
  broker.__cache.remember('c-ack', '{"command":"Set-Content","workdir":"E:\\\\project"}', 'pwsh');
  const pending = broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'c-ack' });
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  const r = await api.conv_teams_approval_decide({ ticketId, decision: 'deny', note: '工作区外' }, { channel: 'ui' });
  await pending;
  assert.equal(r.ok, true);
  assert.equal(writes.length, 1);
  assert.match(writes[0].text, /工作目录：E:\\project/);
  assert.equal(writes[0].meta.cwd, 'E:\\project');
});

test('无 cwd 时回写不臆造工作目录行，meta.cwd 为空串', async () => {
  const { broker, api, writes, state } = fixture();
  const pending = broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'c-ack2' });
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  await api.conv_teams_approval_decide({ ticketId, decision: 'deny' }, { channel: 'ui' });
  await pending;
  assert.doesNotMatch(writes[0].text, /工作目录/);
  assert.equal(writes[0].meta.cwd, '');
});

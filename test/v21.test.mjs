/**
 * 0.21.0 回归测试：裁决后自动静默回写归因到请求方上下文。
 *
 * 宿主对 rejected 只写通用文案「the user rejected」，成员看不到是谁裁的。
 * 裁决成功后，插件把 decidedBy / 票号 / 实参来源 / 理由静默 inject 回请求方。
 * 这里验证：回写被调用且内容正确、meta 带 silent-ack、parked/failed 不影响
 * 裁决结果、二次裁决不重复写、无 transport 时安全跳过。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createState, adoptConversation, createTeam, moveIn, setLead } from '../lib/core/model.js';
import { createApprovalBroker, createToolArgsCache } from '../lib/core/approval.js';
import { createApi } from '../lib/tools.js';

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
  broker.__cache = toolArgsCache; // 仅供本测试造 pre-execute 旁路数据
  return { state, broker, api, writes, tid };
}

/** 造一张来自 worker 的票（lead 为裁决人），带实参旁路来源。 */
function makeTicket(broker, { callId = 'call-1' } = {}) {
  // 走 V20 的真实路径：pre-execute 旁路缓存实参，ask 时不带载荷实参 →
  // broker 从缓存回填，argsSource='pre-execute'。
  broker.__cache.remember(callId, '{"command":"Get-Location"}', 'pwsh');
  return broker.ask({ agentId: 'worker', toolName: 'pwsh', callId });
}

test('裁决拒绝后回写被调用：正文含票号/decidedBy/argsSource/理由，meta 带 silent-ack', async () => {
  const { broker, api, writes, state } = fixture();
  const pending = makeTicket(broker);
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  const r = await api.conv_teams_approval_decide(
    { ticketId, decision: 'deny', note: '写系统目录，拒绝' },
    { channel: 'ui' },
  );
  await pending;
  assert.equal(r.ok, true);
  assert.equal(r.attribution.status, 'delivered');
  assert.equal(writes.length, 1);
  const w = writes[0];
  assert.equal(w.to, 'worker'); // 回写请求方，不是主指挥
  assert.match(w.text, /由主指挥裁决为「拒绝」/);
  assert.match(w.text, new RegExp(`票号 #${ticketId}`));
  assert.match(w.text, /decidedBy=lead/);
  assert.match(w.text, /argsSource=pre-execute/);
  assert.match(w.text, /这不是界面上的人为裁决/);
  assert.match(w.text, /写系统目录，拒绝/);
  assert.equal(w.meta.leg, 'silent-ack');
  assert.equal(w.meta.ticketId, ticketId);
  assert.equal(w.meta.verdict, '拒绝');
  assert.equal(w.meta.decidedBy, 'lead');
});

test('批准也回写（措辞为批准），decidedBy/args 同样可见', async () => {
  const { broker, api, writes, state } = fixture();
  const pending = makeTicket(broker);
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  const r = await api.conv_teams_approval_decide({ ticketId, decision: 'allow', note: '工作区内安装，允许' }, { channel: 'ui' });
  await pending;
  assert.equal(r.ok, true);
  assert.match(writes[0].text, /由主指挥裁决为「批准」/);
  assert.equal(writes[0].meta.verdict, '批准');
});

test('回写 parked / failed 不影响裁决结果（不回滚、不阻塞）', async () => {
  for (const status of ['parked', 'failed']) {
    const { broker, api, writes, state } = fixture({ silentStatus: status });
    const pending = makeTicket(broker);
    const ticketId = state.approvals.find((x) => x.status === 'pending').id;
    const r = await api.conv_teams_approval_decide({ ticketId, decision: 'deny', note: 'x' }, { channel: 'ui' });
    const outcome = await pending;
    assert.equal(r.ok, true, `${status}: 回写失败也返回裁决成功`);
    assert.equal(outcome, 'rejected', `${status}: 请求方仍收到拒绝`);
    assert.equal(writes.length, 1);
    assert.equal(r.attribution.status, status);
  }
});

test('二次裁决返回 finished，不会重复回写', async () => {
  const { broker, api, writes, state } = fixture();
  const pending = makeTicket(broker);
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  const first = await api.conv_teams_approval_decide({ ticketId, decision: 'deny' }, { channel: 'ui' });
  await pending;
  assert.equal(first.ok, true);
  assert.equal(writes.length, 1);
  const second = await api.conv_teams_approval_decide({ ticketId, decision: 'allow' }, { channel: 'ui' });
  assert.equal(second.ok, false);
  assert.match(second.reason, /已经结束/);
  assert.equal(writes.length, 1, '二次裁决不重复回写');
});

test('无 transport 时安全跳过，不影响裁决', async () => {
  const { broker, api, state } = fixture({ withTransport: false });
  const pending = makeTicket(broker);
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  const r = await api.conv_teams_approval_decide({ ticketId, decision: 'deny' }, { channel: 'ui' });
  await pending;
  assert.equal(r.ok, true);
  assert.equal(r.attribution.status, 'skipped');
});

test('实参未提供时正文写「实参未提供」，不谎称依据', async () => {
  const { broker, api, writes, state } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'pwsh', callId: 'c2' }); // 无实参
  const ticketId = state.approvals.find((x) => x.status === 'pending').id;
  const r = await api.conv_teams_approval_decide({ ticketId, decision: 'deny' }, { channel: 'ui' });
  await p;
  assert.equal(r.ok, true);
  assert.match(writes[0].text, /实参未提供/);
  assert.doesNotMatch(writes[0].text, /argsSource=pre-execute/);
});

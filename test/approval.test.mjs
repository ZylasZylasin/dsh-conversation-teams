/**
 * 主指挥代审批的核心语义测试（纯逻辑，不碰宿主）。
 *
 * 这一层的每一条都对应一个「会出事」的边界：
 *  - 开关关着时不能偷偷接管；
 *  - 主指挥自己发起的请求不能转给它自己（会死锁）；
 *  - 没主指挥 / 主指挥不在 / 消息没送到，一律交回界面，不能假装批了；
 *  - 并发超过上限要拒绝接管，否则整条工具链会被拖死。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApprovalBroker, buildAskText, DEFAULT_POLICY } from '../lib/core/approval.js';
import { createState, createTeam, adoptConversation, moveIn, setLead } from '../lib/core/model.js';
import * as settings from '../lib/core/settings.js';

function fixture({ on = true, fallback = 'reject', timeoutMs = 60, agents = true } = {}) {
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  adoptConversation(state, { id: 'other' });
  const teamId = createTeam(state, { name: '测试队' });
  moveIn(state, teamId, 'lead');
  moveIn(state, teamId, 'worker');
  setLead(state, teamId, 'lead');

  const sent = [];
  const live = {};
  if (agents) live.lead = { id: 'lead' }, live.worker = { id: 'worker' };

  const broker = createApprovalBroker({
    state,
    // 直接用原始值：settings.resolve() 会把 5s 以下抬到 120s（那是给用户输入
    // 的下限），单测要的是毫秒级超时。resolve 形态另有专门用例覆盖。
    settings: () => ({ autoApprove: on, approvalFallback: fallback, approvalTimeoutMs: timeoutMs, approvalPolicy: '' }),
    agents: { get: (id) => live[id] || null },
    send: async (input) => { sent.push(input); return { status: 'delivered' }; },
    now: () => Date.now(),
    unrefTimers: false,
  });
  return { state, broker, sent, teamId };
}

test('[排障] 四个静默退回分支现在都写 bypassed 流水，可定位门槛', async () => {
  // 1) 开关关闭
  {
    const { broker, state } = fixture({ on: false });
    assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next');
    const row = state.approvals.at(-1);
    assert.equal(row.status, 'bypassed');
    assert.equal(row.code, 'disabled');
  }
  // 2) 形状不对（agentId 或 toolName 为空）——最可疑的那条
  {
    const { broker, state } = fixture();
    assert.equal(await broker.ask({ agentId: '', toolName: 'write' }), 'next');
    const row = state.approvals.at(-1);
    assert.equal(row.status, 'bypassed');
    assert.equal(row.code, 'bad-shape');
    assert.match(row.diag, /agentId 为空=true/);
  }
  // 3) 不属于任何团队
  {
    const { broker, state } = fixture();
    assert.equal(await broker.ask({ agentId: 'other', toolName: 'write' }), 'next');
    assert.equal(state.approvals.at(-1).code, 'not-member');
  }
  // 4) 主指挥没打开
  {
    const { broker, state } = fixture({ agents: false });
    assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next');
    assert.equal(state.approvals.at(-1).code, 'lead-offline');
  }
});

test('开关关闭时完全不接管，返回 next', async () => {
  const { broker } = fixture({ on: false });
  assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next');
});

test('不在任何团队里的对话，交回界面', async () => {
  const { broker } = fixture();
  assert.equal(await broker.ask({ agentId: 'other', toolName: 'write' }), 'next');
});

test('主指挥自己是请求方时交回界面（否则自问自答死锁）', async () => {
  const { broker } = fixture();
  assert.equal(await broker.ask({ agentId: 'lead', toolName: 'write' }), 'next');
});

test('设置对象是 resolve() 形态（{on,disabled}）时也能识别开关', async () => {
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  const teamId = createTeam(state, { name: 'T' });
  moveIn(state, teamId, 'lead');
  moveIn(state, teamId, 'worker');
  setLead(state, teamId, 'lead');
  const broker = createApprovalBroker({
    state,
    settings: () => settings.resolve({ autoApprove: false }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
  });
  assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next', '关着就不能接管');
});

test('主指挥不在线（未打开）时交回界面', async () => {
  const { state, teamId } = fixture();
  adoptConversation(state, { id: 'ghost' });
  moveIn(state, teamId, 'ghost');
  setLead(state, teamId, 'ghost');
  const broker = createApprovalBroker({
    state,
    settings: () => ({ ...settings.resolve({ autoApprove: true }) }),
    agents: { get: () => null },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
  });
  assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next');
});

test('主指挥批准 → allowed-once，并记进流水', async () => {
  const { broker, sent, state } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'write', reason: '写 /tmp/out.txt' });
  // ask 里先入队再投递，等一拍让 send 落库
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sent.length, 1, '已经转达给主指挥');
  assert.match(sent[0].text, /审批请求 #/);

  const id = broker.pending()[0].id;
  const r = broker.decide(id, 'allow', '只写临时目录，放行');
  assert.equal(r.ok, true);
  assert.equal(await p, 'allowed-once');

  const last = state.approvals.at(-1);
  assert.equal(last.status, 'allowed');
  assert.equal(last.decidedBy, 'lead');
  assert.equal(last.decision, 'allow');
  assert.equal(broker.pending().length, 0);
});

test('主指挥拒绝 → rejected，理由留在流水里', async () => {
  const { broker, state } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'bash', reason: 'rm -rf ~/' });
  await new Promise((r) => setTimeout(r, 5));
  const id = broker.pending()[0].id;
  broker.decide(id, 'deny', '删用户数据，不行');
  assert.equal(await p, 'rejected');
  assert.equal(state.approvals.at(-1).note, '删用户数据，不行');
});

test('主指挥说别的词一律当拒绝（只认 allow）', async () => {
  const { broker } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await new Promise((r) => setTimeout(r, 5));
  broker.decide(broker.pending()[0].id, '也许可以');
  assert.equal(await p, 'rejected');
});

test('[P2#5] 票号带前导 # 也能命中（提示写「形如 #a1b2c3」）', async () => {
  const { broker } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await new Promise((r) => setTimeout(r, 5));
  const id = broker.pending()[0].id;
  const r = broker.decide('#' + id, 'allow');
  assert.equal(r.ok, true);
  assert.equal(await p, 'allowed-once');
});

test('[P2#5] 找不到的票号错误提示不重复拼 #', async () => {
  const { broker } = fixture();
  const r = broker.decide('#deadbeef', 'allow');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'not-found');
  assert.equal((r.reason.match(/#/g) || []).length, 1, r.reason);
});

test('超时按 fallback=reject 处理', async () => {
  const { broker, state } = fixture({ fallback: 'reject', timeoutMs: 5 });
  const out = await broker.ask({ agentId: 'worker', toolName: 'write' });
  assert.equal(out, 'rejected');
  assert.equal(state.approvals.at(-1).status, 'timeout-reject');
});

test('超时按 fallback=human 交回界面', async () => {
  const { broker } = fixture({ fallback: 'human', timeoutMs: 5 });
  assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next');
});

test('fallback=allow 已被移除：写进去也只会被当成拒绝', async () => {
  const { state, broker } = fixture({ fallback: 'allow', timeoutMs: 5 });
  assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'rejected',
    '绝不能出现「主指挥没答就自动放行」');
  assert.equal(state.approvals.at(-1).status, 'timeout-reject');
});

test('消息送不到主指挥时交回界面，绝不默认放行', async () => {
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  const teamId = createTeam(state, { name: 'T' });
  moveIn(state, teamId, 'lead');
  moveIn(state, teamId, 'worker');
  setLead(state, teamId, 'lead');
  const broker = createApprovalBroker({
    state,
    settings: () => ({ ...settings.resolve({ autoApprove: true }) }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'failed', reason: '没有投递通道' }),
    unrefTimers: false,
  });
  assert.equal(await broker.ask({ agentId: 'worker', toolName: 'write' }), 'next');
  assert.equal(state.approvals.at(-1).status, 'undelivered');
});

test('超过并发上限不再丢弃：第 13 条起排队，所有请求走同一条链路', async () => {
  const { broker, state } = fixture();
  const ps = [];
  for (let i = 0; i < 14; i += 1) ps.push(broker.ask({ agentId: 'worker', toolName: 'w' + i }));
  await new Promise((r) => setTimeout(r, 8));
  assert.equal(broker.pending().length, 14, '12 条在批 + 2 条排队，都能看到');
  assert.equal(broker.pending().filter((t) => t.status === 'queued').length, 2);
  // 前 12 条逐个裁决，排队的 2 条会自动补位，不会弹给用户
  for (let i = 0; i < 14; i += 1) {
    const open = broker.pending().find((t) => t.status === 'pending');
    if (open) broker.decide(open.id, 'deny', '测试');
  }
  const outs = await Promise.all(ps);
  assert.ok(outs.every((o) => o === 'rejected'), '没有一条被静默交回界面');
  assert.ok(state.approvals.length >= 14);
});

test('已结束的审批再答一次会被拒绝并说明原因', async () => {
  const { broker } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await new Promise((r) => setTimeout(r, 5));
  const id = broker.pending()[0].id;
  broker.decide(id, 'allow', '');
  await p;
  const again = broker.decide(id, 'allow', '');
  assert.equal(again.ok, false);
  assert.match(again.reason, /已经结束/);
});

test('卸载时把所有挂起的请求交回界面', async () => {
  const { broker, state } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await new Promise((r) => setTimeout(r, 5));
  broker.release('unloaded');
  assert.equal(await p, 'next');
  assert.equal(state.approvals.at(-1).status, 'unloaded');
});

test('转达文本带 ticketId、理由、实参和判定口径', () => {
  const text = buildAskText({
    id: 'abc123', convName: '前端', convId: 'sess-1', leadId: 'lead-1',
    toolName: 'write', reason: '写 /etc/hosts', argsProvided: true, argsText: '{"path":"/etc/hosts"}',
  }, { policy: DEFAULT_POLICY, timeoutMs: 120000, fallback: 'reject' });
  assert.match(text, /\/etc\/hosts/);
  assert.match(text, /工具实参/);
  assert.match(text, /abc123/);
  assert.match(text, /前端/);
  assert.match(text, /\/etc\/hosts/);
  assert.match(text, /conv_teams_approval_decide/);
  assert.match(text, /120 秒/);
  assert.match(text, /工具实参/, '审批请求必须带可核查的实参说明');
});

test('旧存档的 autoApprove=true 会被迁移成 false', async () => {
  const { resolveConfig } = await import('../lib/runtime.js');
  const cfg = resolveConfig({ settings: { autoApprove: true } });
  assert.equal(cfg.settings.autoApprove, false, '升级不能静默开启自动批准');
  assert.equal(cfg.settings.approvalMigration, 1);
  // 迁移过一次之后再显式打开，就不能再被压回去
  const again = resolveConfig({ settings: { autoApprove: true, approvalMigration: 1 } });
  assert.equal(again.settings.autoApprove, true);
});

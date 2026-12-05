/**
 * V13 专项测试：8 项行为契约 + 悬浮条联动 + 批量导入 + 主指挥置顶。
 * 每项契约都有对应断言，防止"改了但没闭环"。
 * 运行：node --test --test-force-exit test/v13.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../lib/runtime.js';
import { createRail } from '../lib/core/rail.js';
import * as hostdir from '../lib/core/hostdir.js';
import * as model from '../lib/core/model.js';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mkAgent = (id, extra = {}) => ({
  id, status: 'idle',
  session: { header: { version: 4, cwd: '/tmp' } },
  followup() {}, inject() {}, send() {},
  model: { select() {} },
  ...extra,
});

function makeRt(dir, agentsMap) {
  return createRuntime({
    config: {}, cwd: dir,
    agents: { get: (i) => agentsMap.get(i), list: () => [...agentsMap.values()] },
  });
}

/* ---------- 阻塞级 1：派活即开工（自动唤醒） ---------- */

test('[阻塞1] wakeSession 对已打开的会话直接返回 ok', async () => {
  const a = mkAgent('open');
  const r = await hostdir.wakeSession({ agents: { get: (id) => (id === 'open' ? a : null) }, id: 'open' });
  assert.equal(r.ok, true);
});

test('[阻塞1] wakeSession 调用 agents.resume 恢复未打开的会话', async () => {
  let resumed = null;
  const a = mkAgent('closed');
  let live = null;
  const agents = {
    get: (id) => live && id === 'closed' ? a : null,
    resume: async (o) => { resumed = o; live = a; return { agent: a }; },
  };
  const r = await hostdir.wakeSession({ agents, id: 'closed' });
  assert.equal(r.ok, true);
  assert.equal(resumed.resumeSessionId, 'closed');
});

test('[P0/0.16] wakeSession 读回会话 preset 并把 mount 作为 setup 传给 resume', async () => {
  let resumed = null;
  const a = mkAgent('closed');
  let live = null;
  const agents = {
    get: (id) => live && id === 'closed' ? a : null,
    resume: async (o) => { resumed = o; live = a; return { agent: a }; },
  };
  const sessionQuery = { observeSession: async (id, opts) => {
    assert.equal(id, 'closed');
    assert.equal(opts.projectionMode, 'all');
    return { projections: { values: { agentPreset: 'standard' } } };
  } };
  let mounted = null;
  const agentPresets = {
    resolve: async (wanted) => ({ id: wanted }),
    mount: async (agentCtx, pid) => { mounted = { agentCtx, pid }; },
  };
  const r = await hostdir.wakeSession({ agents, id: 'closed', sessionQuery, agentPresets });
  assert.equal(r.ok, true);
  assert.equal(resumed.resumeSessionId, 'closed');
  assert.equal(typeof resumed.setup, 'function');
  const sentinelCtx = { scoped: true };
  await resumed.setup(sentinelCtx);
  assert.deepEqual(mounted, { agentCtx: sentinelCtx, pid: 'standard' });
  assert.match(r.reason, /standard/);
});

test('[P0/0.16] preset 读取失败时降级为裸 resume，仍能叫醒', async () => {
  let resumed = null;
  const a = mkAgent('closed');
  let live = null;
  const agents = {
    get: (id) => live && id === 'closed' ? a : null,
    resume: async (o) => { resumed = o; live = a; return { agent: a }; },
  };
  const sessionQuery = { observeSession: async () => { throw new Error('读不到'); } };
  const agentPresets = { resolve: async () => ({}), mount: async () => {} };
  const r = await hostdir.wakeSession({ agents, id: 'closed', sessionQuery, agentPresets });
  assert.equal(r.ok, true);
  assert.equal(resumed.resumeSessionId, 'closed');
  assert.equal(resumed.setup, undefined);
  assert.match(r.reason, /工具可能不全/);
});

test('[阻塞1] 没有 resume 能力时如实失败，不假装成功', async () => {
  const r = await hostdir.wakeSession({ agents: { get: () => null }, id: 'gone' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /resume/);
});

test('[阻塞1] deliver 目标未打开时自动 wake，并回报 wake 结果', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-wake-'));
  try {
    const a = mkAgent('target');
    let live = null;
    const agents = {
      get: (id) => live && id === 'target' ? a : null,
      list: () => live ? [a] : [],
      resume: async () => { live = a; return { agent: a }; },
    };
    const rt = createRuntime({ config: {}, cwd: dir, agents });
    const r = await rt.transport.deliver({ to: 'target', from: 'x', text: '开工' });
    assert.equal(r.status, 'delivered');
    assert.equal(r.wake.resumed, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- 阻塞级 2：五个成员名字全空 ---------- */

test('[阻塞2] readTitles 用 readTitleSnapshots 批量读标题（含未打开）', async () => {
  const sq = {
    readTitleSnapshots: async (ids) => ids.map((sessionId) => ({
      sessionId, status: 'fulfilled', value: { title: { title: `标题-${sessionId}` } },
    })),
  };
  const t = await hostdir.readTitles(sq, ['a', 'b']);
  assert.equal(t.a, '标题-a');
  assert.equal(t.b, '标题-b');
});

test('[阻塞2] displayName 绝不退化成裸 36 位 UUID', () => {
  const id = 'session-c2235baf-1234-5678-9abc-def012345678';
  assert.equal(hostdir.displayName({}, id), 'session-c2235baf');
  assert.equal(hostdir.displayName({ name: '我的对话' }, id), '我的对话');
  assert.equal(hostdir.displayName({ title: '宿主标题' }, id), '宿主标题');
});

test('[阻塞2] whoami 返回真名而不是空串', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-name-'));
  try {
    const rt = makeRt(dir, new Map());
    rt.state.conversations['me'] = { id: 'me', name: '指挥官', title: '', createdAt: 1, model: '' };
    const r = await rt.api.conv_teams_whoami({}, { channel: 'agent', callerId: 'me' });
    assert.equal(r.ok, true);
    assert.equal(r.name, '指挥官');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[阻塞2] list_sessions 的名字是短 id，不再是空串', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-list-'));
  try {
    const a = mkAgent('session-abcdef-1234-5678');
    const rt = makeRt(dir, new Map([['session-abcdef-1234-5678', a]]));
    const r = await rt.api.conv_teams_list_sessions({});
    assert.equal(r.ok, true);
    assert.ok(r.sessions[0].name.length > 0, '名字非空');
    assert.ok(!/^session-abcdef-1234-5678-[0-9a-f]{12}$/.test(r.sessions[0].name), '不是裸 UUID');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- 送达信号 / 队列正文 / 发件箱 ---------- */

test('[摩擦5] 正常 send 在发件箱留痕（不只记伪造）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-outbox-'));
  try {
    const a = mkAgent('peer');
    const rt = makeRt(dir, new Map([['peer', a]]));
    const tid = model.createTeam(rt.state, { name: 'T' });
    model.adoptConversation(rt.state, { id: 'me', name: '我' });
    model.adoptConversation(rt.state, { id: 'peer', name: '同伴' });
    model.moveIn(rt.state, tid, 'me');
    model.moveIn(rt.state, tid, 'peer');
    const r = await rt.api.conv_teams_send(
      { teamId: tid, to: 'peer', text: '结论A' },
      { channel: 'agent', callerId: 'me' },
    );
    assert.equal(r.ok, true);
    assert.equal(rt.state.outbox.length, 1);
    assert.equal(rt.state.outbox[0].messageId, r.messageId);
    assert.equal(rt.state.outbox[0].fromName, '我');
    assert.ok(!rt.state.outbox[0].preview.includes('结论A') || rt.state.outbox[0].preview.length <= 160);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[摩擦3] message_status 区分 已送达未处理 / 暂存 / 已处理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-status-'));
  try {
    const rt = makeRt(dir, new Map());
    const tid = model.createTeam(rt.state, { name: 'T' });
    model.adoptConversation(rt.state, { id: 'me' });
    model.adoptConversation(rt.state, { id: 'peer' });
    model.moveIn(rt.state, tid, 'me');
    model.moveIn(rt.state, tid, 'peer');
    // 目标未打开 → parked
    const r = await rt.api.conv_teams_send({ teamId: tid, to: 'peer', text: 'hi' }, { channel: 'agent', callerId: 'me' });
    const s1 = await rt.api.conv_teams_message_status({ messageId: r.messageId });
    assert.match(s1.phase, /暂存/);
    // ack 后 → 已处理
    await rt.api.conv_teams_ack({ messageId: r.messageId, status: 'done' }, { channel: 'agent', callerId: 'peer' });
    const s2 = await rt.api.conv_teams_message_status({ messageId: r.messageId });
    assert.equal(s2.phase, '已处理');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[观察8] ack 只改台账，不投递消息、不唤醒对方', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-ack-'));
  try {
    let followups = 0;
    const a = mkAgent('peer', { followup() { followups += 1; } });
    const rt = makeRt(dir, new Map([['peer', a]]));
    const tid = model.createTeam(rt.state, { name: 'T' });
    model.adoptConversation(rt.state, { id: 'me' });
    model.adoptConversation(rt.state, { id: 'peer' });
    model.moveIn(rt.state, tid, 'me');
    model.moveIn(rt.state, tid, 'peer');
    const r = await rt.api.conv_teams_send({ teamId: tid, to: 'peer', text: 'hi' }, { channel: 'agent', callerId: 'me' });
    const before = followups;
    const ack = await rt.api.conv_teams_ack({ messageId: r.messageId, status: 'done' }, { channel: 'agent', callerId: 'peer' });
    assert.equal(ack.ok, true);
    // ack 走 deliverSilent（inject），不调用 followup
    assert.equal(followups, before, 'ack 没有触发 followup 唤醒');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[摩擦4] parkedDetail 带正文和 messageId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-parked-'));
  try {
    const rt = makeRt(dir, new Map());
    const r = await rt.transport.deliver({ to: 'x', from: 'me', fromName: '我', text: '要核对的正文', meta: { messageId: 'm1' } });
    assert.equal(r.status, 'parked');
    const detail = rt.transport.parkedDetail();
    assert.equal(detail.length, 1);
    assert.equal(detail[0].text, '要核对的正文');
    assert.equal(detail[0].messageId, 'm1');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- 稳定 teamId ---------- */

test('[摩擦6] 同名团队幂等，id 由名字确定性派生', () => {
  const s = model.createState();
  const id1 = model.createTeam(s, { name: '产品组' });
  const id2 = model.createTeam(s, { name: '产品组' });
  assert.equal(id1, id2, '同名幂等');
  const s2 = model.createState();
  assert.equal(model.createTeam(s2, { name: '产品组' }), id1, '跨状态重建 id 稳定');
});

test('[摩擦6] resolveTeam 认 id / 名字 / 前缀 / team:名字', () => {
  const s = model.createState();
  const id = model.createTeam(s, { name: '产品组' });
  assert.equal(model.resolveTeam(s, id)?.id, id);
  assert.equal(model.resolveTeam(s, '产品组')?.id, id);
  assert.equal(model.resolveTeam(s, 'team:产品组')?.id, id);
  assert.equal(model.resolveTeam(s, '产品')?.id, id, '唯一前缀');
  assert.equal(model.resolveTeam(s, '不存在'), null);
});

test('[观察7] 发件箱只存摘要，正文不落盘', () => {
  const s = model.createState();
  const long = '正文'.repeat(500);
  model.recordOutbox(s, { messageId: 'm', text: long });
  assert.ok(s.outbox[0].preview.length <= 160);
  assert.ok(!JSON.stringify(s.outbox).includes(long));
});

/* ---------- 新增功能 #11：批量导入 ---------- */

test('[#11] moveInBatch 逐条回报，部分成功不回滚', () => {
  const s = model.createState();
  const tid = model.createTeam(s, { name: 'T' });
  model.adoptConversation(s, { id: 'a' });
  model.adoptConversation(s, { id: 'b' });
  const r = model.moveInBatch(s, tid, ['a', 'b', 'b', '']);
  assert.equal(r.ok, true);
  assert.equal(r.added, 2);
  assert.equal(r.skipped, 1, 'b 第二次跳过');
  assert.equal(r.failed, 1, '空 id 失败');
  assert.equal(model.membersOf(s, tid).length, 2);
});

test('[#11] conv_teams_move_in_batch 工具走完整链路', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v13-batch-'));
  try {
    const rt = makeRt(dir, new Map());
    const tid = model.createTeam(rt.state, { name: 'T' });
    const r = await rt.api.conv_teams_move_in_batch({ teamId: tid, convIds: ['a', 'b'] });
    assert.equal(r.ok, true);
    assert.equal(r.added, 2);
    assert.equal(model.membersOf(rt.state, tid).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------- 主指挥置顶 ---------- */

test('[#1] snapshot 里主指挥排首位', () => {
  const s = model.createState();
  const tid = model.createTeam(s, { name: 'T' });
  model.adoptConversation(s, { id: 'a', createdAt: 1 });
  model.adoptConversation(s, { id: 'b', createdAt: 2 });
  model.adoptConversation(s, { id: 'c', createdAt: 3 });
  model.moveIn(s, tid, 'a');
  model.moveIn(s, tid, 'b');
  model.moveIn(s, tid, 'c');
  model.setLead(s, tid, 'c');
  const team = model.snapshot(s).teams[0];
  assert.equal(team.convs[0].id, 'c', '主指挥置顶');
  assert.equal(team.convs[0].lead, true);
});

/* ---------- 悬浮条联动 ---------- */

test('[rail] pushState/pushDelivery/pushLead 推三类事件到本地 HTTP 端口', async () => {
  const events = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { events.push(JSON.parse(body)); } catch {}
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const rail = createRail({ port, timeoutMs: 500 });
    rail.pushState({ teams: [{ id: 't', name: 'T', convs: [{ id: 'c', name: 'C', lead: true }] }] });
    rail.pushDelivery({ from: 'c', to: 'd', status: 'delivered', text: 'hi' });
    rail.pushLead('t', 'c');
    await new Promise((r) => setTimeout(r, 200));
    const types = events.map((e) => e.type).sort();
    assert.deepEqual(types, ['delivery', 'lead', 'state']);
    const stateEv = events.find((e) => e.type === 'state');
    assert.equal(stateEv.agents[0].name, 'C');
    assert.equal(stateEv.agents[0].lead, true);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('[rail] 悬浮条未启动时 push 静默失败，不抛异常', () => {
  const rail = createRail({ port: 1, timeoutMs: 50 });
  assert.doesNotThrow(() => rail.pushState({ teams: [] }));
  assert.doesNotThrow(() => rail.pushDelivery({ from: 'a', to: 'b' }));
});

test('[rail] 空 name 帧沿用上次真名，不让悬浮条首字被冲成 ?', async () => {
  const events = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try { events.push(JSON.parse(body)); } catch {}
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const rail = createRail({ port, timeoutMs: 500 });
    const mk = (name) => ({ teams: [{ id: 't', name: 'T', convs: [
      { id: 'c1', name }, { id: 'c2', title: name },
    ] }] });
    rail.pushState(mk('收机台'));                 // 首帧带中文真名
    await new Promise((r) => setTimeout(r, 120));
    rail.pushState(mk(''));                       // 定时刷新拿到空名
    await new Promise((r) => setTimeout(r, 120));
    const states = events.filter((e) => e.type === 'state');
    assert.ok(states.length >= 2, '至少两帧 state');
    const last = states[states.length - 1];
    assert.equal(last.agents[0].name, '收机台', '空帧沿用上次 name 而非空串');
    assert.equal(last.agents[1].name, '收机台', 'title 来源的真名同样被记住');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

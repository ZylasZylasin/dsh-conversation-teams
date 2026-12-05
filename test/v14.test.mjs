/**
 * V14 专项测试：0.13.0 实测 P1–P6 六条 bug 的修复契约。
 * 每条 P 都有对应断言，确保"该修的都修了"且不回退。
 * 运行：node --test --test-force-exit test/v14.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuntime } from '../lib/runtime.js';
import * as model from '../lib/core/model.js';
import { buildRelayText } from '../lib/core/transport.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 目标对话始终在线的 agent：inject 记录写进去了什么（用于验证 P1 方向 + P6 meta）
const mkAgent = (id, sink) => ({
  id, status: 'idle',
  session: { header: { version: 4, cwd: '/tmp' } },
  followup() {},
  inject(msg) { if (sink) sink.push(msg); },
  send(msg) { if (sink) sink.push(msg); return true; },
  model: { select() {} },
});

function makeRt(dir, agentsMap) {
  return createRuntime({
    config: {}, cwd: dir,
    agents: { get: (i) => agentsMap.get(i), list: () => [...agentsMap.values()] },
  });
}

function textOf(msg) {
  const parts = msg?.content || msg?.message?.content || [];
  return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n');
}

function setupTeam(rt, ids) {
  const tid = model.createTeam(rt.state, { name: 'T' });
  for (const id of ids) model.adoptConversation(rt.state, { id, name: `名-${id}` });
  for (const id of ids) model.moveIn(rt.state, tid, id);
  return tid;
}

/* ---------------- ack 静默通知方向 ---------------- */

test('[P1] ack 的静默确认写进「原消息发送方」的上下文，而不是回执人自己', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-p1-'));
  try {
    const senderSink = [];   // 原发送方 A 收到的
    const ackerSink = [];    // 回执人 B 收到的（应为空）
    const a = mkAgent('A', senderSink);
    const b = mkAgent('B', ackerSink);
    const rt = makeRt(dir, new Map([['A', a], ['B', b]]));
    const tid = setupTeam(rt, ['A', 'B']);
    // A 派活给 B
    const sent = await rt.api.conv_teams_send(
      { teamId: tid, to: 'B', text: '干活' },
      { channel: 'agent', callerId: 'A' },
    );
    assert.equal(sent.ok, true);
    // B 对这条回执 done
    const ack = await rt.api.conv_teams_ack(
      { messageId: sent.messageId, status: 'done', note: '已完成' },
      { channel: 'agent', callerId: 'B' },
    );
    assert.equal(ack.silent.status, 'delivered', '静默确认应投给在线的 A');
    assert.equal(senderSink.length, 1, '原发送方 A 应收到 1 条静默确认');
    assert.equal(ackerSink.length, 0, '回执人 B 不应收到（旧 bug 会发给 B 自己）');
    assert.match(textOf(senderSink[0]), /静默回执/);
    assert.match(textOf(senderSink[0]), new RegExp(sent.messageId));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- 静默回执带 meta ---------------- */

test('[P6] 静默回执消息带 [meta] 块，含 messageId / teamId / from / replyTo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-p6-'));
  try {
    const aSink = [];
    const rt = makeRt(dir, new Map([
      ['A', mkAgent('A', aSink)],
      ['B', mkAgent('B', null)],
    ]));
    const tid = setupTeam(rt, ['A', 'B']);
    const sent = await rt.api.conv_teams_send(
      { teamId: tid, to: 'B', text: '干活' }, { channel: 'agent', callerId: 'A' },
    );
    await rt.api.conv_teams_ack(
      { messageId: sent.messageId, status: 'done' }, { channel: 'agent', callerId: 'B' },
    );
    const t = textOf(aSink[0]);
    assert.match(t, /\[meta\]/, '必须有 [meta] 块');
    const meta = JSON.parse(t.match(/\[meta\]\s*(\{.*\})/)[1]);
    assert.equal(meta.teamId, tid);
    assert.equal(meta.replyTo, sent.messageId, 'replyTo 指回原消息');
    assert.ok(meta.messageId, '有自身 messageId');
    assert.equal(meta.from, 'B', 'from 是回执人');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[P6] buildRelayText 对 silent-ack 用明确 head，不冒充具体的人', () => {
  const t = buildRelayText({
    fromName: '对话团队', fromId: 'system', leg: 'silent-ack', text: '已处理',
    meta: { messageId: 'm1', replyTo: 'm0', teamId: 't1' },
  });
  assert.match(t, /静默回执.*不需回复/);
  assert.doesNotMatch(t, /直连/);
  assert.match(t, /\[meta\]/);
});

/* ---------------- deliveredAt ---------------- */

test('[P2] 在线投递后 outbox 的 deliveredAt 非 0（不再依赖回调时序）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-p2-'));
  try {
    const rt = makeRt(dir, new Map([['B', mkAgent('B', null)]]));
    const tid = setupTeam(rt, ['A', 'B']);
    const sent = await rt.api.conv_teams_send(
      { teamId: tid, to: 'B', text: '干活' }, { channel: 'agent', callerId: 'A' },
    );
    assert.equal(sent.ok, true);
    const rec = model.findMessage(rt.state, sent.messageId);
    assert.ok(rec.deliveredAt > 0, `deliveredAt 应 > 0，实际 ${rec.deliveredAt}`);
    const st = await rt.api.conv_teams_message_status({ messageId: sent.messageId });
    assert.ok(st.deliveredAt > 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[P2] 暂存（目标未打开）时 deliveredAt 保持 0，如实反映未送达', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-p2b-'));
  try {
    const rt = makeRt(dir, new Map()); // 没有在线 agent
    const tid = setupTeam(rt, ['A', 'B']);
    const sent = await rt.api.conv_teams_send(
      { teamId: tid, to: 'B', text: '干活' }, { channel: 'agent', callerId: 'A' },
    );
    const rec = model.findMessage(rt.state, sent.messageId);
    assert.equal(rec.deliveredAt, 0);
    assert.equal(rec.status, 'parked');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- outbox 按身份过滤 ---------------- */

test('[P3] agent 通道查 outbox 只返回「我派出的」，不混入别人发来的', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-p3-'));
  try {
    const rt = makeRt(dir, new Map([['B', mkAgent('B', null)], ['A', mkAgent('A', null)]]));
    const tid = setupTeam(rt, ['A', 'B']);
    // A 派给 B
    await rt.api.conv_teams_send({ teamId: tid, to: 'B', text: 'A派的活' }, { channel: 'agent', callerId: 'A' });
    // B 派给 A（对 A 来说是「来信」）
    await rt.api.conv_teams_send({ teamId: tid, to: 'A', text: 'B的来信' }, { channel: 'agent', callerId: 'B' });
    assert.equal(rt.state.outbox.length, 2, '底层台账两条都在');
    const mine = await rt.api.conv_teams_outbox({}, { channel: 'agent', callerId: 'A' });
    assert.equal(mine.scope, 'mine');
    assert.equal(mine.count, 1, 'A 只看到自己派的那 1 条');
    assert.equal(mine.messages[0].from, 'A');
    const all = await rt.api.conv_teams_outbox({ all: true }, { channel: 'agent', callerId: 'A' });
    assert.equal(all.count, 2, 'all:true 可看团队全量');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/* ---------------- 派活与回执配对 ---------------- */

test('[P4] 带 replyTo 的回执发送后，原派活消息自动标记为已回执', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'v14-p4-'));
  try {
    const rt = makeRt(dir, new Map([['B', mkAgent('B', null)], ['A', mkAgent('A', null)]]));
    const tid = setupTeam(rt, ['A', 'B']);
    const job = await rt.api.conv_teams_send(
      { teamId: tid, to: 'B', text: '派活' }, { channel: 'agent', callerId: 'A' },
    );
    // 派活当下：还没回执
    const s1 = await rt.api.conv_teams_message_status({ messageId: job.messageId });
    assert.match(s1.phase, /还没回执/);
    // B 用 replyTo 回执
    const reply = await rt.api.conv_teams_send(
      { teamId: tid, to: 'A', text: '干完了', replyTo: job.messageId },
      { channel: 'agent', callerId: 'B' },
    );
    assert.equal(reply.ok, true);
    const s2 = await rt.api.conv_teams_message_status({ messageId: job.messageId });
    // 自动关联成功：ackStatus 被回填（收到/已处理），且能反查到回执消息。
    // 不再是「已送达、对方还没回执」。
    assert.ok(s2.ackStatus, '原消息已被自动标记回执');
    assert.doesNotMatch(s2.phase, /还没回执/);
    assert.equal(s2.replyCount, 1);
    assert.equal(s2.replies[0].messageId, reply.messageId);
    // 回执消息本身带 replyTo 字段
    const replyRec = model.findMessage(rt.state, reply.messageId);
    assert.equal(replyRec.replyTo, job.messageId);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('[P4] repliesOf 按 replyTo 反查关联回执', () => {
  const s = model.createState();
  model.recordOutbox(s, { messageId: 'M1', from: 'A', text: '活' });
  model.recordOutbox(s, { messageId: 'M2', from: 'B', replyTo: 'M1', text: '回执' });
  assert.equal(model.repliesOf(s, 'M1').length, 1);
  assert.equal(model.repliesOf(s, 'M1')[0].messageId, 'M2');
  assert.equal(model.repliesOf(s, 'M2').length, 0);
});

/* ---------------- id 确定性 + stableRef 解析 ---------------- */

test('[P5] 同名团队 id 确定性，不随实例/重启变化', () => {
  const s1 = model.createState();
  const s2 = model.createState();
  const a = model.createTeam(s1, { name: '总指挥' });
  const b = model.createTeam(s2, { name: '总指挥' });
  assert.equal(a, b);
  assert.match(a, /^team-/);
});

test('[P5] 团队改名后，旧的 stableRef 仍能解析回同一团队', () => {
  const s = model.createState();
  const tid = model.createTeam(s, { name: '收机台' });
  model.renameTeam(s, tid, '总指挥群');
  const byOld = model.resolveTeam(s, '收机台');
  assert.ok(byOld, '旧名应仍能解析');
  assert.equal(byOld.id, tid);
  const byNew = model.resolveTeam(s, '总指挥群');
  assert.equal(byNew.id, tid);
});

test('[P5] hydrate 后自定义名不被宿主标题覆盖', () => {
  const s = model.createState();
  model.adoptConversation(s, { id: 'x', name: '宿主标题' });
  model.renameConversation(s, 'x', '总指挥');
  const h = model.hydrate(JSON.parse(JSON.stringify(s)));
  assert.equal(h.conversations.x.name, '总指挥');
  assert.equal(h.conversations.x.title, '宿主标题');
});

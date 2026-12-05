/**
 * v24：投递归因（channel / demoted）。
 *
 * 要解决的问题：v23 加了 steer 通道，但「urgent=true 却没走成 steer」和
 * 「压根没要求 steer」在返回值上长得一模一样。这样真机测出「对方下一步看到了」
 * 就无法归因——可能是 steer 生效，也可能只是那一轮很短。测试就失去鉴别力。
 *
 * 钉住四件事：
 *  1. 走了 steer → channel='steer'，不带 demoted；
 *  2. 要求了 steer 但宿主没能力 → channel='followup' + demoted='no-steer'；
 *  3. 没要求 steer → channel='followup'，**不带 demoted**（与 2 必须可分）；
 *  4. 调 steer 抛错 → demoted='steer-error'。
 * 另外台账要能事后回查 channel/demoted，否则测完证据就丢了。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTransport } from '../lib/core/transport.js';
import { createState, recordOutbox, outboxOf } from '../lib/core/model.js';

const makeMessage = ({ content, source }) => Object.freeze({
  id: `msg_${Math.random().toString(36).slice(2, 10)}`,
  role: 'user',
  content: Object.freeze(content),
  source: Object.freeze(source),
});

function makeAgent(id, { status = 'idle', steer = true, steerThrows = false, followup = true, send = true } = {}) {
  const box = [];
  const agent = { id, status, session: { header: { version: 4, cwd: '/tmp', title: id } } };
  if (followup) agent.followup = (m) => { box.push({ via: 'followup', message: m }); };
  if (send) agent.send = (m, target, wakeup) => { box.push({ via: 'send', target, wakeup, message: m }); };
  agent.inject = (m) => { box.push({ via: 'inject', message: m }); };
  if (steer) {
    agent.steer = (m) => {
      if (steerThrows) throw new Error('steer 不支持');
      box.push({ via: 'steer', message: m });
    };
  }
  return { agent, box };
}

function fixture(opts = {}) {
  const { agent, box } = makeAgent('to-1', opts);
  const events = [];
  const transport = createTransport({
    agents: { get: (id) => (id === 'to-1' ? agent : null), list: () => [agent] },
    makeMessage,
    silentDeliver: (a, m) => { try { a.inject(m); return true; } catch { return false; } },
    onDelivery: (e) => events.push(e),
  });
  return { transport, agent, box, events };
}

const base = (over = {}) => ({
  to: 'to-1', from: 'from-1', fromName: '发送方', text: '一条结论',
  meta: { messageId: over.messageId || 'm-v24' }, ...over,
});

// ---------- 四种情况必须两两可分 ----------

test('V24-1 有 steer 能力 + urgent → channel=steer，不带 demoted', async () => {
  const { transport, box } = fixture({ status: 'running', steer: true });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.channel, 'steer');
  assert.equal(r.via, 'next-step');
  assert.equal(r.demoted, undefined, '真正走了 steer 就不该有 demoted');
  assert.equal(r.requested, undefined);
  assert.deepEqual(box.map((b) => b.via), ['steer']);
});

test('V24-2 无 steer 能力 + urgent → channel=followup 且 demoted=no-steer', async () => {
  const { transport, box } = fixture({ status: 'running', steer: false });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.channel, 'followup', '没能力就只能回落');
  assert.equal(r.demoted, 'no-steer', '必须留下回落原因，否则无法归因');
  assert.equal(r.requested, 'steer', '要能看出「我要求过」');
  assert.deepEqual(box.map((b) => b.via), ['followup']);
});

test('V24-3 未要求 urgent + 无 steer 能力 → channel=followup，不带 demoted', async () => {
  // 这条是鉴别力的核心：它与 V24-2 的返回必须不同，否则「回落」和「本来如此」分不开。
  const { transport } = fixture({ status: 'idle', steer: false });
  const r = await transport.deliver(base());
  assert.equal(r.channel, 'followup');
  assert.equal(r.demoted, undefined, '没要求过 steer 就不该出现 demoted');
  assert.equal(r.requested, undefined);
});

test('V24-4 steer 调用抛错 → 回落 followup 且 demoted=steer-error', async () => {
  const { transport, box } = fixture({ status: 'running', steer: true, steerThrows: true });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.channel, 'followup');
  assert.equal(r.demoted, 'steer-error', '抛错与「没有能力」要分开，排障方向不同');
  assert.equal(r.requested, 'steer');
  assert.deepEqual(box.map((b) => b.via), ['followup']);
});

test('V24-5 老宿主只有 send（无 steer）+ urgent → demoted 同样保留', async () => {
  const { transport, box } = fixture({ status: 'running', steer: false, followup: false, send: true });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.channel, 'followup');
  assert.equal(r.via, 'send');
  assert.equal(r.demoted, 'no-steer');
  assert.deepEqual(box.map((b) => b.via), ['send']);
});

test('V24-6 delivery 事件里也带 channel/demoted，日志侧能归因', async () => {
  const { transport, events } = fixture({ status: 'running', steer: false });
  await transport.deliver({ ...base({ messageId: 'm-evt' }), urgent: true });
  assert.equal(events.length, 1);
  assert.equal(events[0].channel, 'followup');
  assert.equal(events[0].demoted, 'no-steer');
});

// ---------- 台账必须能事后回查 ----------

test('V24-7 recordOutbox 保存 channel/demoted，outboxOf 可原样查回', () => {
  const state = createState();
  recordOutbox(state, {
    messageId: 'm-ledger', from: 'a', fromName: 'A', to: 'b', toName: 'B',
    teamId: 't', teamName: '团队', text: '正文', status: 'queued',
    deliveredCount: 0, parkedCount: 0, failedCount: 0,
    channel: 'followup', demoted: 'no-steer',
  });
  const [rec] = outboxOf(state, { limit: 10 });
  assert.equal(rec.channel, 'followup');
  assert.equal(rec.demoted, 'no-steer');
});

test('V24-8 未传 channel/demoted 时落为空串，不产生 undefined 脏字段', () => {
  const state = createState();
  recordOutbox(state, { messageId: 'm-plain', to: 'b', text: 'x', status: 'delivered' });
  const [rec] = outboxOf(state, { limit: 10 });
  assert.equal(rec.channel, '');
  assert.equal(rec.demoted, '');
});

// ---------- 顶层透出：note 不能自相矛盾 ----------

test('V24-9 note 区分「请带 urgent 重发」与「重发也没用」', async () => {
  const { createRuntime } = await import('../lib/runtime.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const dir = mkdtempSync(join(tmpdir(), 'v24-'));
  try {
    const boxes = new Map();
    const agents = new Map();
    const mk = (id, status) => {
      boxes.set(id, []);
      const a = {
        id, status, session: { header: { version: 4, cwd: '/tmp', title: id } },
        followup(m) { boxes.get(id).push({ via: 'followup', message: m }); },
        model: { select() {} },
      };
      agents.set(id, a);
      return a;
    };
    mk('A', 'idle'); const b = mk('B', 'running');
    const rt = createRuntime({
      config: {}, cwd: dir,
      agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
      llm: null,
    });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'A' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'B' });

    // B 没有 steer 能力，却要求 urgent：不能再劝「带 urgent 重发」
    const r1 = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '紧急', urgent: true });
    assert.equal(r1.demotedCount, 1);
    assert.match(r1.note, /重发也不会变/, '要求了但宿主不支持，必须说清重发无用');
    assert.doesNotMatch(r1.note, /请带 urgent=true 重发/, '不能自相矛盾地劝用户重发');

    // 没传 urgent：这才该提示「带 urgent 重发」
    const r2 = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '普通' });
    assert.equal(r2.demotedCount, 0);
    assert.match(r2.note, /请带 urgent=true 重发/);

    // 给 B 装上 steer：真的走成 steer，顶层计数跟上
    b.steer = (m) => boxes.get('B').push({ via: 'steer', message: m });
    const r3 = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '紧急2', urgent: true });
    assert.deepEqual(r3.channelCounts, { steer: 1, followup: 0 });
    assert.equal(r3.demotedCount, 0);
    assert.ok(boxes.get('B').some((x) => x.via === 'steer'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

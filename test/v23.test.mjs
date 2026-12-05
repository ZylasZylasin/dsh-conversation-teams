/**
 * v23：AI 间消息的及时性。
 *
 * 三件事必须用测试钉住，否则又会退化成「看起来送达、其实排在下一轮」：
 *  A. urgent → steer（next-step）；默认 → followup（next-turn）；无 steer 能力时回落。
 *  B. 目标正忙时同链路消息合并成一个队列位；空闲时、urgent、补投都不合并。
 *  D. 目标忙时状态是 queued（含 arrival:'turn-end'），不是 delivered。
 *
 * 假 Agent 严格照 dsh-agent 的类型声明来：send / followup / steer / inject，
 * status 为 'running' 表示正忙。makeMessage 形状与 dsh-llm 一致。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTransport } from '../lib/core/transport.js';

const makeMessage = ({ content, source }) => Object.freeze({
  id: `msg_${Math.random().toString(36).slice(2, 10)}`,
  role: 'user',
  content: Object.freeze(content),
  source: Object.freeze(source),
});

function makeAgent(id, { status = 'idle', steer = true } = {}) {
  const box = [];
  const agent = {
    id,
    status,
    session: { header: { version: 4, cwd: '/tmp', title: id } },
    followup(m) { box.push({ via: 'followup', message: m }); },
    send(m, target, wakeup) { box.push({ via: 'send', target, wakeup, message: m }); },
    inject(m) { box.push({ via: 'inject', message: m }); },
  };
  if (steer) agent.steer = (m) => { box.push({ via: 'steer', message: m }); };
  return { agent, box };
}

function fixture(opts = {}) {
  const { agent, box } = makeAgent('to-1', opts);
  const transport = createTransport({
    agents: { get: (id) => (id === 'to-1' ? agent : null), list: () => [agent] },
    makeMessage,
    // 与 runtime 一致：静默投递由 hostdir.silentDeliver 注入（优先 inject）
    silentDeliver: (a, m) => { try { a.inject(m); return true; } catch { return false; } },
  });
  return { transport, agent, box };
}

const base = (over = {}) => ({
  to: 'to-1', from: 'from-1', fromName: '发送方', text: '一条结论',
  meta: { messageId: over.messageId || 'm-1' }, ...over,
});

// ---------- A：通道选择 ----------

test('A1 urgent=true 且目标正忙 → 走 steer，落在 next-step', async () => {
  const { transport, box } = fixture({ status: 'running' });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.status, 'delivered');
  assert.equal(r.channel, 'steer');
  assert.equal(r.via, 'next-step');
  assert.equal(r.arrival, 'next-step');
  assert.equal(r.queued, false);
  assert.deepEqual(box.map((b) => b.via), ['steer'], '只走 steer，不再额外 followup');
});

test('A2 默认投递仍走 followup，语义不被 urgent 污染', async () => {
  const { transport, box } = fixture({ status: 'idle' });
  const r = await transport.deliver(base());
  assert.equal(r.channel, 'followup');
  assert.equal(r.via, 'followup');
  assert.equal(r.arrival, 'immediate');
  assert.deepEqual(box.map((b) => b.via), ['followup']);
});

test('A3 宿主没有 steer 时回落 followup，并如实标注通道', async () => {
  const { transport, box } = fixture({ status: 'running', steer: false });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.channel, 'followup', '不能假装插话成功');
  assert.equal(r.status, 'queued');
  assert.deepEqual(box.map((b) => b.via), ['followup']);
});

test('A4 delivery=steer 与 urgent=true 等价', async () => {
  const { transport } = fixture({ status: 'running' });
  const r = await transport.deliver({ ...base(), delivery: 'steer' });
  assert.equal(r.channel, 'steer');
});

// ---------- D：诚实语义 ----------

test('D1 目标正忙 + followup → queued，带 turn-end 与原因', async () => {
  const { transport } = fixture({ status: 'running' });
  const r = await transport.deliver(base());
  assert.equal(r.status, 'queued');
  assert.equal(r.arrival, 'turn-end');
  assert.equal(r.queued, true);
  assert.match(r.reason, /next-turn/);
});

test('D2 目标空闲 + followup → delivered + immediate', async () => {
  const { transport } = fixture({ status: 'idle' });
  const r = await transport.deliver(base());
  assert.equal(r.status, 'delivered');
  assert.equal(r.queued, false);
});

test('D3 steer 在目标空闲时也是 delivered + immediate（wakeup 会开新轮）', async () => {
  const { transport, box } = fixture({ status: 'idle' });
  const r = await transport.deliver({ ...base(), urgent: true });
  assert.equal(r.status, 'delivered');
  assert.equal(r.arrival, 'immediate');
  assert.deepEqual(box.map((b) => b.via), ['steer']);
});

// ---------- B：合并窗口 ----------

test('B1 目标正忙：同链路两条合并成一次投递，各自保留 messageId', async () => {
  const { transport, box } = fixture({ status: 'running' });
  const p1 = transport.deliver({ ...base({ messageId: 'm-a', text: '第一条' }) });
  const p2 = transport.deliver({ ...base({ messageId: 'm-b', text: '第二条' }) });
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(box.length, 1, '两条只产生一次真实投递');
  assert.equal(r1.merged, true);
  assert.equal(r2.merged, true);
  assert.equal(r1.mergedCount, 2);
  assert.equal(r1.messageId, 'm-a', '每条保留自己的 id，台账才对得上');
  assert.equal(r2.messageId, 'm-b');

  const text = box[0].message.content[0].text;
  assert.match(text, /2 条合并投递/);
  assert.match(text, /第一条/);
  assert.match(text, /第二条/);
  assert.ok(text.indexOf('第一条') < text.indexOf('第二条'), '按时间顺序');
});

test('B2 目标空闲：不合并，两条各投一次（不白加延迟）', async () => {
  const { transport, box } = fixture({ status: 'idle' });
  const [r1, r2] = await Promise.all([
    transport.deliver({ ...base({ messageId: 'm-1', text: 'A' }) }),
    transport.deliver({ ...base({ messageId: 'm-2', text: 'B' }) }),
  ]);
  assert.equal(box.length, 2);
  assert.equal(r1.merged, undefined);
  assert.equal(r2.merged, undefined);
});

test('B3 urgent 永不合并：忙目标连发两条 urgent → 两次 steer', async () => {
  const { transport, box } = fixture({ status: 'running' });
  const [r1, r2] = await Promise.all([
    transport.deliver({ ...base({ messageId: 'm-u1' }), urgent: true }),
    transport.deliver({ ...base({ messageId: 'm-u2' }), urgent: true }),
  ]);
  assert.equal(box.length, 2);
  assert.deepEqual(box.map((b) => b.via), ['steer', 'steer']);
  assert.equal(r1.channel, 'steer');
  assert.equal(r2.channel, 'steer');
});

test('B4 补投（park:false）不合并，立即走', async () => {
  const { transport, box } = fixture({ status: 'running' });
  const r = await transport.deliver({ ...base(), park: false, wakeMe: false });
  assert.equal(box.length, 1);
  assert.equal(r.status, 'queued');
  assert.equal(transport.pendingMerges(), 0);
});

test('B5 flushMerges 收尾：窗口内未到期的消息立即投出，Promise 全部落地', async () => {
  const { transport, box } = fixture({ status: 'running' });
  const p1 = transport.deliver({ ...base({ messageId: 'm-x', text: 'X' }) });
  const p2 = transport.deliver({ ...base({ messageId: 'm-y', text: 'Y' }) });
  assert.equal(transport.pendingMerges(), 1, '同一链路只有一个合并槽');
  const n = await transport.flushMerges();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(n, 1);
  assert.equal(box.length, 1);
  assert.equal(r1.mergedCount, 2);
  assert.equal(transport.pendingMerges(), 0, '收尾后不留悬挂槽');
});

// ---------- 回归：原有语义不变 ----------

test('R1 目标不在 registry → parked，不因为新通道误投', async () => {
  const transport = createTransport({ agents: { get: () => null, list: () => [] }, makeMessage });
  const r = await transport.deliver({ ...base({ to: 'ghost' }) });
  assert.equal(r.status, 'parked');
  assert.equal(transport.parkedCount(), 1);
});

test('R2 deliverSilent 仍走 inject，不受 steer/followup 影响', async () => {
  const { transport, box } = fixture({ status: 'running' });
  const r = await transport.deliverSilent({ to: 'to-1', text: '已收到', meta: { fromName: '对话团队' } });
  assert.equal(r.status, 'delivered');
  assert.equal(r.silent, true);
  assert.deepEqual(box.map((b) => b.via), ['inject']);
});

test('R3 stats 记账：steered / queued / merged 都有数', async () => {
  const { transport } = fixture({ status: 'running' });
  await transport.deliver({ ...base({ messageId: 'm-s1' }), urgent: true });
  await transport.deliver({ ...base({ messageId: 'm-s2' }) });
  const s = transport.stats();
  assert.equal(s.steered, 1);
  assert.equal(s.queued, 1);
  assert.equal(s.merged, 0);
});

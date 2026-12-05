/**
 * v25：审批不再系统性地丢票。
 *
 * 现场症状：子对话发起了授权请求，主指挥却没收到，所以既不能允许也不能拒绝。
 * 三个真实成因，每个都被一条测试钉住：
 *
 *  1. **queued 被判成失败（V24 引入的回归）**。目标正忙时 transport 按诚实语义
 *     返回 status:'queued'（已排进它的 next-turn）。approval.start() 只白名单了
 *     delivered/parked，于是票被自己判成 undelivered、立刻放弃等待。消息其实会
 *     送到，但主指挥再调 decide 只能得到「已经结束」——双方状态就这样错位了。
 *  2. **排队时间吃掉审批窗口**。计时和建票同时开始，主指挥一轮长任务就超过
 *     120 秒，票在它看到之前已过期。
 *  3. **审批票被合并窗口吞掉**。900ms 内两张票会被压成一条，票面结构毁掉、
 *     状态共享，无法逐张裁决。
 *
 * 另外补两件「让故障可定位」的事：投递归因写进票面（delivery）、结束时按
 * timeout / undelivered / finished 给不同的 code，而不是一律「已经结束」。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { createApprovalBroker, buildAskText } from '../lib/core/approval.js';
import { createState, createTeam, adoptConversation, moveIn, setLead } from '../lib/core/model.js';
import { createTransport } from '../lib/core/transport.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fixture({
  timeoutMs = 400,
  fallback = 'reject',
  reply = () => ({ status: 'delivered' }),
  leadLive = true,
  wake = null,
} = {}) {
  const state = createState();
  adoptConversation(state, { id: 'lead', name: '主指挥' });
  adoptConversation(state, { id: 'worker', name: '子对话' });
  const teamId = createTeam(state, { name: '测试队' });
  moveIn(state, teamId, 'lead');
  moveIn(state, teamId, 'worker');
  setLead(state, teamId, 'lead');
  const sent = [];
  const live = { lead: leadLive };
  const wakeCalls = [];
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: fallback, approvalTimeoutMs: timeoutMs, approvalPolicy: '' }),
    agents: {
      get: (id) => {
        if (id === 'worker') return { id };
        if (id === 'lead') return live.lead ? { id } : null;
        return null;
      },
    },
    wake: wake ? async (id) => {
      wakeCalls.push(id);
      const r = await wake(id);
      if (r && r.ok) live.lead = true;
      return r;
    } : null,
    send: async (input) => { sent.push(input); return reply(input, sent.length); },
    now: () => Date.now(),
    unrefTimers: false,
  });
  return { state, broker, sent, live, wakeCalls, teamId };
}

const ticketOf = (state) => state.approvals.at(-1);

/* ── 1. 核心回归：queued 是「已排进对方队列」，不是失败 ───────────────── */

test('V25-1 投递返回 queued 时票必须继续活着，主指挥仍能裁决', async () => {
  const { state, broker } = fixture({
    reply: () => ({ status: 'queued', channel: 'followup', via: 'followup', arrival: 'turn-end', reason: '目标正忙' }),
  });
  const p = broker.ask({ agentId: 'worker', toolName: 'write', reason: '写 /tmp/a' });
  await sleep(10);

  const t = ticketOf(state);
  assert.equal(t.status, 'pending', 'queued 不等于没送到，票不能死');
  assert.equal(broker.pending().length, 1, '主指挥的待批列表里必须能看到它');

  const r = broker.decide(t.id, 'allow', '只是临时目录');
  assert.equal(r.ok, true, `裁决必须成功，实际：${r.reason}`);
  assert.equal(await p, 'allowed-once');
});

test('V25-2 票面记下投递归因（channel / via / demoted）', async () => {
  const { state, broker } = fixture({
    reply: () => ({ status: 'delivered', channel: 'steer', via: 'next-step', arrival: 'next-step', messageId: 'm1' }),
  });
  broker.ask({ agentId: 'worker', toolName: 'bash' });
  await sleep(10);
  const t = ticketOf(state);
  assert.equal(t.delivery.channel, 'steer');
  assert.equal(t.delivery.via, 'next-step');
  assert.equal(t.delivery.messageId, 'm1');
});

test('V25-3 宿主没有 steer 时降级也要留痕（demoted=no-steer）', async () => {
  const { state, broker } = fixture({
    reply: () => ({ status: 'delivered', channel: 'followup', via: 'followup', demoted: 'no-steer' }),
  });
  broker.ask({ agentId: 'worker', toolName: 'bash' });
  await sleep(10);
  assert.equal(ticketOf(state).delivery.demoted, 'no-steer');
});

/* ── 2. 计时窗口：从「送达」起算，不是从「建票」起算 ───────────────────── */

test('V25-4 投递慢时，超时也从送达时刻起算（不吞排队时间）', async () => {
  const { broker } = fixture({
    timeoutMs: 150,
    reply: async () => { await sleep(80); return { status: 'delivered' }; },
  });
  broker.ask({ agentId: 'worker', toolName: 'write' });
  // 旧实现：150ms 就超时了。新实现：80ms 送达 + 150ms 窗口 = 230ms 才到期。
  await sleep(200);
  assert.equal(broker.pending().length, 1, '200ms 时票还该活着（排队时间不该扣窗口）');
});

test('V25-5 送达后确实按 timeoutMs 到期，且按兜底策略拒绝', async () => {
  const { broker } = fixture({ timeoutMs: 100, reply: () => ({ status: 'delivered' }) });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  assert.equal(await p, 'rejected');
});

test('V25-6 fallback=human 时超时交回用户，不替人做决定', async () => {
  const { broker } = fixture({ timeoutMs: 100, fallback: 'human' });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  assert.equal(await p, 'next');
});

/* ── 3. 催办：把「没看见」压成「看见了没答」 ──────────────────────────── */

test('V25-7 窗口走完约 65% 时补一条催办，且不产生第二张票', async () => {
  const { state, broker, sent } = fixture({ timeoutMs: 1200 });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  // 催办延迟 = max(1000, 1200*0.65) = 1000ms，留 150ms 余量
  await sleep(1150);
  assert.equal(sent.length, 2, `应有一条票面 + 一条催办，实际 ${sent.length} 条`);
  assert.match(sent[1].text, /审批催办/);
  assert.match(sent[1].text, /conv_teams_approval_decide/);
  assert.equal(broker.pending().length, 1, '催办不是新票');
  broker.decide(ticketOf(state).id, 'deny', '测试收尾');
  await p;
});

test('V25-8 票已答掉后不再发催办', async () => {
  const { state, broker, sent } = fixture({ timeoutMs: 1200 });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(20);
  broker.decide(ticketOf(state).id, 'allow');
  await p;
  await sleep(900);
  assert.equal(sent.length, 1, '已结束的票不该再骚扰主指挥');
});

/* ── 4. 结束原因必须可分：timeout / undelivered / finished ───────────── */

test('V25-9 超时后再裁决 → code=timeout，并给可执行的补救建议', async () => {
  const { state, broker } = fixture({ timeoutMs: 80 });
  await broker.ask({ agentId: 'worker', toolName: 'write' });
  const t = ticketOf(state);
  const r = broker.decide(t.id, 'allow');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'timeout');
  assert.match(r.reason, /已超时/);
  assert.match(r.reason, /重新发起/);
  assert.ok(!/已经结束（timeout-reject）/.test(r.reason), '不能再给那句分不清死因的通用文案');
});

test('V25-10 没送到 → code=undelivered，明确说是投递故障', async () => {
  const { state, broker } = fixture({ reply: () => ({ status: 'failed', reason: '宿主未提供消息工厂' }) });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  assert.equal(await p, 'next');
  const t = ticketOf(state);
  assert.equal(t.status, 'undelivered');
  const r = broker.decide(t.id, 'allow');
  assert.equal(r.code, 'undelivered');
  assert.match(r.reason, /投递故障/);
});

test('V25-11 send 抛错 → undelivered，请求方拿 next（不假装批）」', async () => {
  const { state, broker } = fixture({ reply: () => { throw new Error('registry 卡死'); } });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  assert.equal(await p, 'next');
  assert.equal(ticketOf(state).status, 'undelivered');
  assert.match(ticketOf(state).note, /registry 卡死/);
});

test('V25-12 已裁决后再答 → code=finished，且不覆盖原结果', async () => {
  const { state, broker } = fixture();
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(10);
  const id = ticketOf(state).id;
  broker.decide(id, 'allow');
  await p;
  const again = broker.decide(id, 'deny');
  assert.equal(again.code, 'finished');
  assert.equal(ticketOf(state).status, 'allowed');
});

test('V25-13 裁决后超时定时器不再改写流水（竞态只生效一次）', async () => {
  const { state, broker } = fixture({ timeoutMs: 120 });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(10);
  broker.decide(ticketOf(state).id, 'allow');
  await p;
  await sleep(200);
  assert.equal(ticketOf(state).status, 'allowed', '超时不能再把票改成 timeout-reject');
});

/* ── 5. transport 侧：审批票必须走 steer、且永不合并 ─────────────────── */

function makeAgent(id, { status = 'running' } = {}) {
  const box = [];
  const agent = { id, status, session: { header: { version: 4, cwd: '/tmp', title: id } } };
  agent.steer = (m) => { box.push({ via: 'steer', message: m }); };
  agent.followup = (m) => { box.push({ via: 'followup', message: m }); };
  agent.send = (m, t, w) => { box.push({ via: 'send', target: t, wakeup: w, message: m }); };
  agent.inject = (m) => { box.push({ via: 'inject', message: m }); };
  return { agent, box };
}

const makeMessage = ({ content, source }) => Object.freeze({
  id: `msg_${Math.random().toString(36).slice(2, 10)}`,
  role: 'user',
  content: Object.freeze(content),
  source: Object.freeze(source),
});

test('V25-14 审批投递要求 steer 时真的走 next-step', async () => {
  const { agent, box } = makeAgent('lead-1');
  const transport = createTransport({
    agents: { get: () => agent, list: () => [agent] },
    makeMessage,
  });
  const r = await transport.deliver({
    to: 'lead-1', from: 'approval', fromName: '对话团队', leg: 'approval',
    relay: true, text: '票面', urgent: true, delivery: 'steer',
  });
  assert.equal(r.channel, 'steer');
  assert.equal(box.length, 1);
  assert.equal(box[0].via, 'steer');
});

test('V25-15 两张审批票在 900ms 内不会被合并成一条', async () => {
  const { agent, box } = makeAgent('lead-1');
  const transport = createTransport({
    agents: { get: () => agent, list: () => [agent] },
    makeMessage,
  });
  const p1 = transport.deliver({
    to: 'lead-1', from: 'approval', fromName: '对话团队', leg: 'approval', relay: true,
    text: '票 A', meta: { messageId: 'a' },
    // 故意不带 urgent：模拟调用方漏传，合并逻辑也必须自己排除审批
  });
  const p2 = transport.deliver({
    to: 'lead-1', from: 'approval', fromName: '对话团队', leg: 'approval', relay: true,
    text: '票 B', meta: { messageId: 'b' },
  });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(box.length, 2, `两张票必须各投一次，实际 ${box.length} 次`);
  // 各自是独立的一条消息，正文没被折叠成「N 条合并」
  const texts = box.map((b) => b.message.content[0].text);
  assert.match(texts[0], /票 A/);
  assert.match(texts[1], /票 B/);
  assert.ok(!/合并投递/.test(texts.join('')), '审批正文不该出现合并包裹');
  assert.notEqual(r1.messageId, r2.messageId);
  // 目标忙 + 故意不带 urgent → 各自独立地排进 next-turn（queued），
  // 这正是 V25-1 的现场：两条票都在路上，谁也不该被合并掉。
  assert.equal(r1.status, 'queued');
  assert.equal(r2.status, 'queued');
  assert.ok(!r1.merged && !r2.merged, '不能出现 merged 标记');
});

test('V25-16 过期票补投被丢弃，并计入 expired 统计', async () => {
  const { agent, box } = makeAgent('lead-1');
  let live = null;
  const transport = createTransport({
    agents: { get: () => live, list: () => (live ? [live] : []) },
    makeMessage,
  });
  const r = await transport.deliver({
    to: 'lead-1', from: 'approval', fromName: '对话团队', leg: 'approval', relay: true,
    text: '票面', urgent: true, delivery: 'steer',
    expiresAt: Date.now() + 30,
  });
  assert.equal(r.status, 'parked');
  await sleep(80);
  live = agent;
  const flushed = await transport.flush('lead-1');
  assert.equal(flushed.delivered, 0, '死票不能补投');
  assert.equal(flushed.expired, 1);
  assert.equal(box.length, 0);
  assert.equal(transport.stats().expired, 1);
});

/* ── 6. 正文与 pending 的可核对信息 ─────────────────────────────────── */

test('V25-17 票面写「从你收到起 N 秒」，不是一句无法定位的「超过 N 秒」', () => {
  const text = buildAskText({
    id: 'k1', convName: '子对话', convId: 'worker', toolName: 'write',
    cwd: '', reason: '', argsProvided: true, argsText: '{}', leadId: 'lead',
  }, { timeoutMs: 120000, fallback: 'reject', policy: 'p' });
  assert.match(text, /有效期：从你收到这条消息起 120 秒/);
  assert.match(text, /不会自动放行/);
});

test('V25-18 pending 带剩余毫秒，双方对同一张票的剩余时间一致', async () => {
  const { broker } = fixture({ timeoutMs: 800 });
  broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(20);
  const [t] = broker.pending();
  assert.ok(typeof t.leftMs === 'number' && t.leftMs > 0 && t.leftMs <= 800, `leftMs=${t.leftMs}`);
  assert.ok(t.deadline > 0);
});

/* ── 7. 源码守卫：runtime 的审批投递必须带 urgent ───────────────────── */

test('V25-19 runtime 里的审批投递必须显式要求 steer（防止再退回 followup）', async () => {
  const src = await readFile(new URL('../lib/runtime.js', import.meta.url), 'utf8');
  const at = src.indexOf("leg: 'approval'");
  assert.ok(at > 0, '找不到审批投递点');
  const block = src.slice(at, at + 700);
  assert.match(block, /urgent:\s*true/, '审批必须 urgent=true，否则目标忙时会排到整轮结束');
  assert.match(block, /delivery:\s*'steer'/, '审批必须显式走 steer');
  assert.match(block, /expiresAt/, '审批必须带 expiresAt，暂存队列才能丢死票');
});

/* ── 8. 主指挥不在时先唤醒，而不是直接把票退回界面 ──────────────────── */

test('V25-20 主指挥未注册但能唤醒 → 票照常送达并可裁决', async () => {
  const { state, broker, wakeCalls } = fixture({
    leadLive: false,
    wake: async () => ({ ok: true, agent: { id: 'lead' } }),
  });
  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(20);
  assert.deepEqual(wakeCalls, ['lead'], '应该尝试唤醒一次');
  const t = ticketOf(state);
  assert.equal(t.status, 'pending');
  assert.equal(broker.decide(t.id, 'allow').ok, true);
  assert.equal(await p, 'allowed-once');
});

test('V25-21 唤醒失败才认输：bypass lead-offline，并记录是否试过唤醒', async () => {
  const { state, broker } = fixture({
    leadLive: false,
    wake: async () => ({ ok: false, reason: '会话已被删除' }),
  });
  const outcome = await broker.ask({ agentId: 'worker', toolName: 'write' });
  assert.equal(outcome, 'next');
  const row = state.approvals.at(-1);
  assert.equal(row.code, 'lead-offline');
  assert.equal(row.triedWake, true);
  assert.match(row.note, /唤醒失败/);
});

test('V25-22 同一主指挥的并发票只唤醒一次（不把 resume 打成一串）', async () => {
  const { broker, wakeCalls } = fixture({
    leadLive: false,
    wake: async () => { await sleep(30); return { ok: true, agent: { id: 'lead' } }; },
  });
  const ps = [
    broker.ask({ agentId: 'worker', toolName: 'write' }),
    broker.ask({ agentId: 'worker', toolName: 'bash' }),
    broker.ask({ agentId: 'worker', toolName: 'pwsh' }),
  ];
  await sleep(60);
  assert.equal(wakeCalls.length, 1, `并发唤醒次数应为 1，实际 ${wakeCalls.length}`);
  broker.pending().forEach((t) => broker.decide(t.id, 'deny'));
  await Promise.all(ps);
});

/* ── 9. 审批票打到真实 transport 上：steer + expiresAt 都要到位 ────────── */

test('V25-23 审批票经真实 transport：走 steer，且票面带 expiresAt 交给暂存队列', async () => {
  const { state, teamId } = (() => {
    const st = createState();
    adoptConversation(st, { id: 'lead' });
    adoptConversation(st, { id: 'worker' });
    const tid = createTeam(st, { name: '队' });
    moveIn(st, tid, 'lead');
    moveIn(st, tid, 'worker');
    setLead(st, tid, 'lead');
    return { state: st, teamId: tid };
  })();

  const { agent, box } = makeAgent('lead', { status: 'running' });
  const transport = createTransport({ agents: { get: () => agent, list: () => [agent] }, makeMessage });
  const seen = [];
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 5000, approvalPolicy: '' }),
    agents: { get: () => agent },
    send: async (input) => {
      seen.push(input);
      return transport.deliver({
        to: input.to, from: 'approval', fromName: '对话团队', leg: 'approval', relay: true,
        text: input.text, urgent: true, delivery: 'steer',
        ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      });
    },
    unrefTimers: false,
  });

  const p = broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(15);
  assert.equal(seen[0].expiresAt > Date.now(), true, 'broker 必须把 expiresAt 交给投递层');
  assert.equal(box.length, 1);
  assert.equal(box[0].via, 'steer', '审批在忙碌目标上必须走 next-step');
  broker.decide(state.approvals.at(-1).id, 'allow');
  await p;
});

test('V25-24 主指挥未打开时票进暂存队列，条目本身带 expiresAt', async () => {
  const state = createState();
  adoptConversation(state, { id: 'lead' });
  adoptConversation(state, { id: 'worker' });
  const tid = createTeam(state, { name: '队' });
  moveIn(state, tid, 'lead');
  moveIn(state, tid, 'worker');
  setLead(state, tid, 'lead');

  const transport = createTransport({ agents: { get: () => null, list: () => [] }, makeMessage });
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 60000, approvalPolicy: '' }),
    agents: { get: () => ({ id: 'lead' }) },
    send: (input) => transport.deliver({
      to: input.to, from: 'approval', fromName: '对话团队', leg: 'approval', relay: true,
      text: input.text, urgent: true, delivery: 'steer', expiresAt: input.expiresAt,
    }),
    unrefTimers: false,
  });
  broker.ask({ agentId: 'worker', toolName: 'write' });
  await sleep(15);
  const parked = transport.parkedOf('lead');
  assert.equal(parked.length, 1);
  assert.ok(parked[0].expiresAt > Date.now(), `stored expiresAt=${parked[0].expiresAt}`);
  broker.pending().forEach((t) => broker.decide(t.id, 'deny'));
});

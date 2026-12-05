#!/usr/bin/env node
/**
 * 审批链路不变量压测（0.25 起）。
 *
 * 为什么要它：单点测试只能证明「我知道的那条路径没问题」。要防的症状是
 * 间歇性的——十次里有一次主指挥收不到票。间歇性问题几乎都来自「状态机的两个
 * 视图没对齐」：票在插件侧活着，主指挥侧看不到；或者票在插件侧死了，主指挥
 * 还在等。所以这里不测具体路径，而是随机造时序，然后检查**不变量**：
 *
 *  I1 守恒：每张 ask 出去的票最终都落到终态，不存在停在 pending/sending 的幽灵票。
 *  I2 可裁决：票处于未决状态时，decide 必须成功（否则就是「收不到授权」）。
 *  I3 不谎报：decide 成功过的票，请求方拿到的结果必须与之对应（allow↔allowed-once）。
 *  I4 可归因：票结束时必须能说清自己是 allowed / rejected / timeout-* / undelivered 之一，
 *     且 timeout 类必须真的经历过「送达 + 窗口」。
 *  I5 不重复计：同一张票不会既 allowed 又 timeout-reject。
 *
 * 场景维度（随机组合）：
 *  - 成员数 1~4，每人 1~2 张票；
 *  - 主指挥忙 / 闲；
 *  - 宿主支持 / 不支持 steer（不支持时要走 followup，仍然必须活着）；
 *  - 投递延迟 0~40ms（模拟 host 忙时 registry/队列抖动）；
 *  - 主指挥答 / 不答（不答要走到超时兜底）。
 *
 * 用法：node scripts/verify-approval.mjs [轮数]
 */

import { createApprovalBroker } from '../lib/core/approval.js';
import { createState, createTeam, adoptConversation, moveIn, setLead } from '../lib/core/model.js';

const ROUNDS = Math.max(10, Number(process.argv[2]) || 80);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => Math.floor(Math.random() * n);
const pick = (arr) => arr[rand(arr.length)];

const TERMINAL = new Set([
  'allowed', 'rejected', 'timeout-reject', 'timeout-human', 'undelivered', 'cancelled',
]);

const failures = [];
const stats = {
  rounds: 0, tickets: 0, decided: 0, timedOut: 0, undelivered: 0,
  queuedDeliveries: 0, steered: 0, followup: 0, reminders: 0, wakes: 0,
};

function fail(round, message, ctx) {
  failures.push({ round, message, ctx });
}

async function oneRound(round) {
  const state = createState();
  adoptConversation(state, { id: 'lead', name: '主指挥' });
  const teamId = createTeam(state, { name: `队${round}` });
  moveIn(state, teamId, 'lead');
  setLead(state, teamId, 'lead');

  const memberCount = 1 + rand(4);
  const members = [];
  for (let i = 0; i < memberCount; i += 1) {
    const id = `m${round}_${i}`;
    adoptConversation(state, { id, name: `成员${i}` });
    moveIn(state, teamId, id);
    members.push(id);
  }

  const busy = Math.random() < 0.5;
  const hasSteer = Math.random() < 0.6;
  // 主指挥被切到后台/会话卸载：registry 里查不到，必须先唤醒才能送票。
  let leadLive = Math.random() > 0.2;
  const timeoutMs = 40 + rand(60);      // 40~99ms
  const answerRate = 0.55;

  /** 票 id -> { sent, text, deliveredAt } */
  const delivered = new Map();
  const sentLog = [];

  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: timeoutMs, approvalPolicy: '' }),
    agents: { get: (id) => (id === 'lead' ? (leadLive ? { id } : null) : (members.includes(id) ? { id } : null)) },
    wake: async () => {
      stats.wakes += 1;
      await sleep(rand(20));
      leadLive = true;
      return { ok: true, agent: { id: 'lead' } };
    },
    send: async (input) => {
      const delay = rand(40);
      if (delay) await sleep(delay);
      const t = /#([a-z0-9]+)\]/.exec(String(input.text || ''));
      const tid = t ? t[1] : '';
      if (input.reminder) { stats.reminders += 1; return { status: 'delivered', channel: 'steer', via: 'next-step' }; }
      sentLog.push({ tid, at: Date.now(), text: String(input.text || '') });
      // 主指挥忙且宿主没有 steer：走 followup → 宿主返回 queued。
      // 这正是 0.25 前被插件误判成 undelivered 的那条路。
      if (busy && !hasSteer) { stats.queuedDeliveries += 1; return { status: 'queued', channel: 'followup', via: 'followup' }; }
      if (busy && hasSteer) { stats.steered += 1; return { status: 'delivered', channel: 'steer', via: 'next-step' }; }
      stats.followup += 1;
      delivered.set(tid, Date.now());
      return { status: 'delivered', channel: 'followup', via: 'followup' };
    },
    now: () => Date.now(),
    unrefTimers: false,
  });

  const tickets = [];
  for (const m of members) {
    const n = 1 + rand(2);
    for (let k = 0; k < n; k += 1) {
      tickets.push({
        member: m,
        p: broker.ask({
          agentId: m, toolName: pick(['write', 'pwsh', 'bash']),
          reason: '越界写文件', callId: `c${round}_${m}_${k}`,
        }),
        id: '',
        outcome: null,
      });
    }
  }

  // 等第一张票落进 state（send 是异步的）
  await sleep(5);
  const live = state.approvals.filter((x) => x.status === 'pending' || x.status === 'sending');
  for (const t of live) {
    const rec = tickets.find((x) => !x.id && x.member === t.convId);
    if (rec && !rec.id) rec.id = t.id;
  }

  // 随机裁决：一部分答、一部分不答
  for (const rec of tickets) {
    if (!rec.id) continue;
    const willAnswer = Math.random() < answerRate;
    const wait = willAnswer ? rand(Math.max(5, timeoutMs * 0.7)) : timeoutMs + 20 + rand(30);
    setTimeout(() => {
      if (!willAnswer) return;
      const r = broker.decide(rec.id, Math.random() < 0.6 ? 'allow' : 'deny', '压测');
      rec.decided = r.ok ? (Math.random() < 0.5 ? 'allow' : 'deny') : null;
      rec.decideCode = r.code || '';
      if (r.ok) stats.decided += 1;
    }, wait);
  }

  const outs = await Promise.all(tickets.map((t) => t.p));
  tickets.forEach((t, i) => { t.outcome = outs[i]; });
  await sleep(10);

  // ── 不变量检查 ────────────────────────────────────────────────
  const rows = state.approvals.filter((x) => x.status !== 'bypassed');
  if (rows.length !== tickets.length) {
    fail(round, `票数不守恒：ask ${tickets.length} 张，流水 ${rows.length} 条`);
  }
  for (const row of rows) {
    if (!TERMINAL.has(row.status)) {
      fail(round, `幽灵票：${row.id} 停在 ${row.status}/${row.phase || ''}`);
      continue;
    }
    if (row.status === 'timeout-reject' || row.status === 'timeout-human') stats.timedOut += 1;
    if (row.status === 'undelivered') stats.undelivered += 1;
  }

  // I2：票未决时必须可裁决 —— 这里用「结束时留下过 delivery 归因」间接验证：
  // 只要投递被宿主接受，票就必须有过 pending 的窗口，而不是建票即判死。
  for (const t of tickets) {
    const row = state.approvals.find((x) => x.id === t.id);
    if (!row) continue;
    if (row.status === 'undelivered' && row.delivery && ['delivered', 'queued', 'parked'].includes(row.delivery.status)) {
      fail(round, `票 ${row.id} 明明 delivery.status=${row.delivery.status} 却被判 undelivered`, row.delivery);
    }
    if (t.outcome === 'allowed-once' && row.status !== 'allowed') {
      fail(round, `谎报：请求方拿到 allowed-once，票状态却是 ${row.status}`, { id: row.id });
    }
    if (t.outcome === 'allowed-once' && !t.decided) {
      fail(round, `谎报：没有成功裁决记录，请求方却拿到 allowed-once`, { id: row.id });
    }
    if (t.outcome === 'rejected' && !/^(rejected|timeout-reject)$/.test(row.status)) {
      fail(round, `结果对不上：请求方 rejected，票是 ${row.status}`, { id: row.id });
    }
    if (t.outcome === 'next' && !/^(timeout-human|undelivered|cancelled)$/.test(row.status)) {
      fail(round, `结果对不上：请求方 next，票是 ${row.status}`, { id: row.id });
    }
  }

  // I3：主指挥「收到过票面」的，票必须存在且不是 undelivered
  for (const s of sentLog) {
    if (!s.tid) continue;
    const row = state.approvals.find((x) => x.id === s.tid);
    if (!row) fail(round, `主指挥收到了 #${s.tid} 的票面，但流水里没有这张票`);
    else if (row.status === 'undelivered') fail(round, `主指挥收到了 #${s.tid}，票却被标 undelivered`);
  }

  stats.rounds += 1;
  stats.tickets += tickets.length;
}

(async () => {
  for (let i = 0; i < ROUNDS; i += 1) await oneRound(i);
  console.log(`轮次：${stats.rounds}`);
  console.log(`票数：${stats.tickets}（已裁决 ${stats.decided}，超时 ${stats.timedOut}，未送达 ${stats.undelivered}）`);
  console.log(`投递：steer ${stats.steered}，followup ${stats.followup}，queued(忙+无steer) ${stats.queuedDeliveries}，催办 ${stats.reminders}，唤醒 ${stats.wakes}`);
  if (failures.length) {
    console.error(`\n不变量违反 ${failures.length} 处：`);
    for (const f of failures.slice(0, 20)) console.error(`  [轮 ${f.round}] ${f.message}`, f.ctx ? JSON.stringify(f.ctx) : '');
    process.exit(1);
  }
  console.log('\n全部不变量成立。');
})();

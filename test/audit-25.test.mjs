/**
 * V12 契约回归：25 项行为契约。
 *
 * 只测「纯逻辑层 + 调用者身份」，不依赖真宿主 / npm install。
 * 每条断言对应一项契约，改坏了会直接指出来。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime, resolveConfig, usageSection } from '../lib/runtime.js';
import { createApi, normalizeCaller, TOOL_SPECS, HARD_TEXT_LIMIT } from '../lib/tools.js';
import { createState, createTeam, adoptConversation, moveIn, setLead, forgetConversation } from '../lib/core/model.js';
import * as settings from '../lib/core/settings.js';
import { createApprovalBroker, buildAskText, FALLBACKS } from '../lib/core/approval.js';
import { createTransport } from '../lib/core/transport.js';
import { installWebRoutes, ROUTE_STATE, ROUTE_ACTION, TOKEN_HEADER } from '../lib/web.js';
import { buildToolDefinitions } from '../lib/index.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'dshct-v12-'));
const AGENT = (id, opts = {}) => ({ channel: 'agent', callerId: id, callId: 'call-' + id, ...opts });
const UI = { channel: 'ui' };

function host() {
  const agents = new Map();
  const boxes = new Map();
  const registry = {
    get: (id) => agents.get(id) || null,
    list: () => [...agents.values()],
  };
  const make = (id) => {
    agents.set(id, {
      id, status: 'idle', session: { header: { version: 4, cwd: '/tmp/ws' } },
      model: { select() {} },
      followup(m) { (boxes.get(id) || boxes.set(id, []).get(id)).push({ message: m }); },
    });
  };
  return { registry, make, boxes };
}

async function fixture(config = {}) {
  const dir = tmp();
  const h = host();
  const rt = createRuntime({ config, cwd: dir, agents: h.registry });
  const { teamId } = await rt.api.conv_teams_create_team({ mode: 'hub' });
  for (const id of ['A', 'B', 'C']) { h.make(id); await rt.api.conv_teams_move_in({ teamId, convId: id }); }
  // 默认主指挥是第一个移入的 A
  return { dir, rt, h, teamId, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/* ============ 一、身份与权限 ============ */

test('[1] agent 通道的 from 被宿主身份覆盖，伪造被记账', async () => {
  const f = await fixture();
  try {
    const r = await f.rt.api.conv_teams_send(
      { teamId: f.teamId, from: 'A', to: 'B', text: '冒充主指挥' },
      AGENT('C'),
    );
    assert.equal(r.ok, true);
    assert.equal(r.identifiedFrom, 'C', '真实调用者是 C，不是参数里的 A');
    assert.deepEqual(r.spoofBlocked, { claimed: 'A', real: 'C' });
    assert.ok(f.rt.state.audit.some((a) => a.reason === 'from-spoof'), '伪造尝试进了审计');
    const text = f.h.boxes.get('A')[0].message.content[0].text;
    assert.match(text, /「C」/, '收件方看到的是真实发送者');
  } finally { f.cleanup(); }
});

test('[1] 宿主没给身份时高危调用 fail-closed', async () => {
  const f = await fixture();
  try {
    const r = await f.rt.api.conv_teams_send(
      { teamId: f.teamId, to: 'B', text: 'x' },
      { channel: 'agent', callerId: '' },
    );
    assert.equal(r.ok, false);
    assert.match(r.reason, /fail-closed|没有提供调用者身份/);
  } finally { f.cleanup(); }
});

test('[2] 模型侧不能换主指挥 / 删团队 / 改设置，界面可以', async () => {
  const f = await fixture();
  try {
    const a = await f.rt.api.conv_teams_set_lead({ teamId: f.teamId, convId: 'C' }, AGENT('C'));
    assert.equal(a.ok, false, 'C 不能自己夺权');
    const b = await f.rt.api.conv_teams_delete_team({ teamId: f.teamId }, AGENT('C'));
    assert.equal(b.ok, false);
    const c = await f.rt.api.conv_teams_settings({ set: { autoApprove: true } }, AGENT('C'));
    assert.equal(c.ok, false, '模型不能自己打开代审批');
    assert.notEqual(f.rt.userSettings().autoApprove, true, '设置根本没被改');
    // 界面（用户本人）放行
    const d = await f.rt.api.conv_teams_set_lead({ teamId: f.teamId, convId: 'C' }, UI);
    assert.equal(d.ok, true);
    assert.equal(d.leadId, 'C');
  } finally { f.cleanup(); }
});

test('[2] 只有该票的主指挥能裁决审批', async () => {
  const state = createState();
  for (const id of ['lead', 'worker', 'stranger']) adoptConversation(state, { id });
  const tid = createTeam(state, { name: 'T' });
  moveIn(state, tid, 'lead'); moveIn(state, tid, 'worker');
  setLead(state, tid, 'lead');
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 60000 }),
    agents: { get: (id) => (id === 'lead' ? { id } : null) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
  });
  const p = broker.ask({ agentId: 'worker', toolName: 'write', argsProvided: true, argsText: '{"path":"/tmp/a"}' });
  await new Promise((r) => setTimeout(r, 5));
  const id = broker.pending()[0].id;
  const bad = broker.decide(id, 'allow', '', { callerId: 'stranger', enforceLead: true });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'not-lead');
  const good = broker.decide(id, 'allow', '', { callerId: 'lead', enforceLead: true });
  assert.equal(good.ok, true);
  assert.equal(await p, 'allowed-once');
});

test('[8] whoami 返回可信身份与团队角色', async () => {
  const f = await fixture();
  try {
    const a = await f.rt.api.conv_teams_whoami({}, AGENT('A'));
    assert.equal(a.sessionId, 'A');
    assert.equal(a.isLead, true);
    const c = await f.rt.api.conv_teams_whoami({}, AGENT('C'));
    assert.equal(c.sessionId, 'C');
    assert.equal(c.isLead, false);
    assert.equal(c.teams[0].teamId, f.teamId);
  } finally { f.cleanup(); }
});

test('[index] buildToolDefinitions 把 exec.agent.id 传成 callerId', async () => {
  let seen = null;
  const api = { conv_teams_whoami: async (_p, call) => { seen = call; return { ok: true }; } };
  // 只取 whoami 那条定义
  const def = { name: 'conv_teams_whoami', description: 'x', parameters: {} };
  const orig = TOOL_SPECS.slice();
  TOOL_SPECS.splice(0, TOOL_SPECS.length, def);
  try {
    const [d] = buildToolDefinitions(api);
    await d.execute({}, { agent: { id: 'sess-9' }, callId: 'c-1' });
    assert.deepEqual(seen, { channel: 'agent', callerId: 'sess-9', callId: 'c-1' });
  } finally { TOOL_SPECS.splice(0, TOOL_SPECS.length, ...orig); }
});

/* ============ 二、审批链路 ============ */

test('[3] 审批请求带工具实参，主指挥看得到路径', () => {
  const text = buildAskText({
    id: 'tk1', convName: '商家端', convId: 's2', leadId: 'lead',
    toolName: 'write', reason: '写配置', cwd: '/srv/proj',
    argsProvided: true, argsText: '{"path":"/etc/hosts","content":"x"}',
  }, { policy: '看实参', timeoutMs: 60000, fallback: 'reject' });
  assert.match(text, /工具实参/);
  assert.match(text, /\/etc\/hosts/);
  assert.match(text, /\/srv\/proj/);
});

test('[3] 实参缺失时明确要求拒绝，不假装能核实', () => {
  const text = buildAskText({
    id: 'tk2', convName: 'X', convId: 'x', leadId: 'lead', toolName: 'bash', argsProvided: false,
  }, { policy: '看实参', timeoutMs: 60000, fallback: 'reject' });
  assert.match(text, /没有提供/);
  assert.match(text, /应当拒绝/);
});

test('[4] allow 档已从取值域移除，写入被降级成 reject', () => {
  assert.ok(!FALLBACKS.includes('allow'));
  const a = settings.assign({}, { approvalFallback: 'allow' });
  assert.equal(a.approvalFallback, 'reject');
  const b = settings.migrate({ approvalFallback: 'allow', approvalMigration: 1 });
  assert.equal(b.approvalFallback, 'reject');
  const c = settings.resolve({ approvalFallback: 'allow' });
  assert.equal(c.approvalFallback, 'reject');
});

test('[5] 超限排队而非丢弃，请求方看得到 queued', async () => {
  const state = createState();
  for (const id of ['lead', 'w']) adoptConversation(state, { id });
  const tid = createTeam(state, { name: 'T' });
  moveIn(state, tid, 'lead'); moveIn(state, tid, 'w'); setLead(state, tid, 'lead');
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 60000 }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
  });
  const ps = Array.from({ length: 15 }, (_, i) => broker.ask({ agentId: 'w', toolName: 't' + i }));
  await new Promise((r) => setTimeout(r, 8));
  assert.equal(broker.pending().length, 15);
  assert.ok(broker.pending().some((t) => t.status === 'queued'));
  broker.release('test');
  await Promise.all(ps);
});

test('[23] 超时 / 卸载等状态变更都触发落盘回调', async () => {
  const state = createState();
  for (const id of ['lead', 'w']) adoptConversation(state, { id });
  const tid = createTeam(state, { name: 'T' });
  moveIn(state, tid, 'lead'); moveIn(state, tid, 'w'); setLead(state, tid, 'lead');
  let writes = 0;
  const broker = createApprovalBroker({
    state,
    settings: () => ({ autoApprove: true, approvalFallback: 'reject', approvalTimeoutMs: 10 }),
    agents: { get: (id) => ({ id }) },
    send: async () => ({ status: 'delivered' }),
    unrefTimers: false,
    onChange: () => { writes += 1; },
  });
  assert.equal(await broker.ask({ agentId: 'w', toolName: 'w' }), 'rejected');
  assert.ok(writes >= 2, `建票 + 超时至少两次落盘，实际 ${writes}`);
});

/* ============ 三、通信语义 ============ */

test('[6/7] hub 第一段不再诱导重复转发，第二段不冒充主指挥', async () => {
  const f = await fixture();
  try {
    await f.rt.api.conv_teams_send({ teamId: f.teamId, from: 'C', to: 'B', text: '结论' });
    const toLead = f.h.boxes.get('A')[0].message.content[0].text;
    assert.match(toLead, /不需要、也不应该再转发一次/);
    const toB = f.h.boxes.get('B')[0].message.content[0].text;
    assert.match(toB, /不是主指挥本人发出/);
    assert.doesNotMatch(toB, /经主指挥「A」转发/);
  } finally { f.cleanup(); }
});

test('[10] 正文带 from / teamId / messageId 元数据', async () => {
  const f = await fixture();
  try {
    const r = await f.rt.api.conv_teams_send({ teamId: f.teamId, from: 'A', to: 'B', text: 'x' });
    assert.ok(r.messageId);
    const text = f.h.boxes.get('B')[0].message.content[0].text;
    assert.match(text, /\[meta\]/);
    assert.match(text, /"messageId"/);
    assert.match(text, /"teamId"/);
    assert.match(text, new RegExp(r.messageId));
  } finally { f.cleanup(); }
});

test('[11] 超长正文直接拒绝，不塞进目标对话', async () => {
  const f = await fixture({ hardTextLimit: 200 });
  try {
    const r = await f.rt.api.conv_teams_send({ teamId: f.teamId, from: 'A', to: 'B', text: 'x'.repeat(500) });
    assert.equal(r.ok, false);
    assert.match(r.reason, /超过上限/);
    assert.equal((f.h.boxes.get('B') || []).length, 0, '一条都没投');
  } finally { f.cleanup(); }
});

test('[11] 默认硬上限是 HARD_TEXT_LIMIT', () => {
  assert.equal(resolveConfig({}).hardTextLimit, HARD_TEXT_LIMIT);
});

test('[12] conclusionOnly 关掉时附带上下文，开着时只送结论', async () => {
  const f = await fixture();
  try {
    await f.rt.api.conv_teams_settings({ set: { conclusionOnly: false } }, UI);
    await f.rt.api.conv_teams_send({ teamId: f.teamId, from: 'A', to: 'B', text: '带上下文' });
    assert.match(f.h.boxes.get('B').at(-1).message.content[0].text, /\[context\]/);
    await f.rt.api.conv_teams_settings({ set: { conclusionOnly: true } }, UI);
    await f.rt.api.conv_teams_send({ teamId: f.teamId, from: 'A', to: 'B', text: '纯结论' });
    assert.doesNotMatch(f.h.boxes.get('B').at(-1).message.content[0].text, /\[context\]/);
  } finally { f.cleanup(); }
});

test('[13] rename 描述不再声称改宿主会话标题', () => {
  const spec = TOOL_SPECS.find((s) => s.name === 'conv_teams_rename_conversation');
  assert.match(spec.description, /不会改宿主原生会话标题|只改本插件/);
});

test('[14] 两种设置返回结构统一，effective 不报假象', async () => {
  const f = await fixture();
  try {
    // autoApprove 关时，approvalLogInUi 用户值 true 但被置灰
    const s = await f.rt.api.conv_teams_settings({}, UI);
    assert.equal(s.values.approvalLogInUi, true, '用户值仍是 true');
    assert.equal(s.effective.approvalLogInUi, false, '实际生效是 false，不再骗模型');
    assert.equal(s.resolved.approvalLogInUi.disabled, true);
    const snap = await f.rt.api.conv_teams_snapshot();
    assert.deepEqual(snap.settings, (await f.rt.api.conv_teams_settings({}, UI)).resolved,
      'snapshot.settings 与工具返回的 resolved 是同一结构');
    assert.equal(snap.settingsEffective.approvalLogInUi, false);
  } finally { f.cleanup(); }
});

test('[15] set_model 不传 provider 不再报 ok:true', async () => {
  const f = await fixture();
  try {
    const r = await f.rt.api.conv_teams_set_model({ convId: 'A', model: 'x' });
    assert.equal(r.ok, false);
    assert.equal(r.applied, false);
    assert.equal(r.recorded, true);
  } finally { f.cleanup(); }
});

test('[16] 元数据数字与实现一致', async () => {
  const { readFileSync: rf } = await import('node:fs');
  const bools = settings.FEATURES.length;
  const settingsSpec = TOOL_SPECS.find((s) => s.name === 'conv_teams_settings');
  assert.match(settingsSpec.description, new RegExp(`${bools} 个布尔开关`));
  assert.ok(!/18 个 conv_teams/.test(rf(new URL('../lib/tools.js', import.meta.url), 'utf8')));
});

test('[24] 没有团队时系统提示为空串（不烧 token）', () => {
  const state = createState();
  assert.equal(usageSection({ state, transport: { hasRegistry: () => true }, config: { settings: {} } }), '');
  const tid = createTeam(state, { name: 'T' });
  assert.ok(tid);
  assert.match(usageSection({ state, transport: { hasRegistry: () => true }, config: { settings: {} } }), /对话团队/);
});

/* ============ 四、状态与生命周期 ============ */

test('[18] parked 明细暴露「哪条等哪条」，并可跨实例恢复', async () => {
  const t = createTransport({ agents: { get: () => null }, makeMessage: ({ content }) => ({ id: 'm', content }) });
  await t.deliver({ to: 'Z', from: 'A', text: '等 Z 打开' });
  const d = t.parkedDetail();
  assert.equal(d.length, 1);
  assert.equal(d[0].to, 'Z');
  assert.equal(d[0].from, 'A');
  const t2 = createTransport({
    agents: { get: () => null }, makeMessage: ({ content }) => ({ id: 'm', content }),
    initialParked: t.exportParked(),
  });
  assert.equal(t2.parkedCount(), 1, '从落盘快照恢复');
});

test('[19] flush 失败不静默：返回明细并累计 stats.failed', async () => {
  // 目标在，但没有 followup/send → deliver 返回 failed
  const t = createTransport({
    agents: { get: (id) => (id === 'X' ? { id: 'X', status: 'idle' } : null) },
    makeMessage: ({ content }) => ({ id: 'm', content }),
  });
  // 先让目标「未打开」以暂存；再改成在但无投递能力
  let opened = false;
  const t2 = createTransport({
    agents: { get: (id) => (opened ? { id, status: 'idle', session: { header: { version: 4 } } } : null) },
    makeMessage: ({ content }) => ({ id: 'm', content }),
  });
  await t2.deliver({ to: 'X', from: 'Y', text: 'a' });
  opened = true;
  const res = await t2.flush('X');
  assert.equal(res.ok, false);
  assert.equal(res.failed.length, 1);
  assert.ok(t2.stats().failed >= 1, '统计要涨，不能静默跳过');
});

test('[22] 删掉主指挥后递补规则唯一（最早加入者）', () => {
  const state = createState();
  for (const id of ['a', 'b', 'c']) adoptConversation(state, { id });
  const tid = createTeam(state, { name: 'T' });
  moveIn(state, tid, 'a'); moveIn(state, tid, 'b'); moveIn(state, tid, 'c');
  setLead(state, tid, 'b');
  forgetConversation(state, 'b');
  const t = state.teams[0];
  assert.equal(t.leadId, 'a', 'createdAt 最早的 a 继任，不是 convIds[0] 的 c');
});

test('[25] /action 必须带 /state 下发的 token', async () => {
  const f = await fixture();
  try {
    const routes = new Map();
    const handlers = new Map();
    const ctx = {
      webServer: { register: (r) => { routes.set(r.path, r); handlers.set(r.path, r.handler); return () => {}; } },
      get(k) { return k === 'webServer' ? this.webServer : undefined; },
      on: () => () => {},
    };
    const web = installWebRoutes(ctx, f.rt, ['conv_teams_snapshot']);
    assert.ok(routes.has(ROUTE_STATE) && routes.has(ROUTE_ACTION));
    const mkReq = (method, extra = {}) => ({
      method, socket: { remoteAddress: '127.0.0.1' }, headers: {},
      on(ev, cb) { if (ev === 'data') this._d = cb; if (ev === 'end') setImmediate(() => this._e?.()); if (ev === 'error') this._err = cb; this._e = this._e || cb; },
      ...extra,
    });
    // 简化：直接用一个带 data/end 的假请求
    const call = (method, path, body, token) => new Promise((resolve) => {
      const chunks = [];
      const req = {
        method, socket: { remoteAddress: '127.0.0.1' },
        headers: token ? { [TOKEN_HEADER]: token } : {},
        on(ev, cb) {
          if (ev === 'data') setImmediate(() => { if (body !== undefined) cb(Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))); });
          if (ev === 'end') setImmediate(cb);
        },
      };
      const res = {
        status: 0, payload: null,
        writeHead(s) { this.status = s; },
        end(b) { this.payload = JSON.parse(b); resolve(this); },
      };
      handlers.get(path)(req, res);
    });
    const state = await call('GET', ROUTE_STATE, undefined);
    assert.equal(state.status, 200);
    assert.ok(state.payload.actionToken, '/state 下发令牌');

    const noTok = await call('POST', ROUTE_ACTION, { name: 'conv_teams_snapshot', params: {} });
    assert.equal(noTok.status, 401, '裸 POST 被拒');
    const okRes = await call('POST', ROUTE_ACTION, { name: 'conv_teams_snapshot', params: {} }, state.payload.actionToken);
    assert.equal(okRes.status, 200);
    assert.equal(okRes.payload.ok, true);
    web.dispose();
  } finally { f.cleanup(); }
});

test('[17] bundle 由构建脚本生成，源码改动后可重建', async () => {
  const { readFileSync } = await import('node:fs');
  const bundle = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  assert.match(bundle, /由 scripts\/build-client\.mjs 生成/);
  assert.match(bundle, /conv_teams_whoami/, 'bundle 里要有新增工具');
});

test('[9] 标题回退路径包含 projection / displayName', async () => {
  const dir = tmp();
  try {
    const agents = new Map();
    agents.set('s1', {
      id: 's1', status: 'idle', session: { header: { version: 4 }, projection: { title: '验机端' } },
      followup() {},
    });
    const rt = createRuntime({ config: {}, cwd: dir, agents: { get: (i) => agents.get(i), list: () => [...agents.values()] } });
    const r = await rt.api.conv_teams_list_sessions({});
    assert.equal(r.sessions[0].name, '验机端', '从 projection 读到真标题');
    rmSync(dir, { recursive: true, force: true });
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
});

test('[20] pruneGhosts 在 workspaceRegistry 返回空时不删任何记录', async () => {
  const dir = tmp();
  try {
    const agents = new Map();
    const ctx = {
      agents: { get: (i) => agents.get(i) || null, list: () => [...agents.values()] },
      inject(names, cb) { if (names[0] === 'workspaceRegistry') cb({ workspaceRegistry: { list: () => [] } }); },
      on: () => () => {},
    };
    const rt = createRuntime({ config: {}, cwd: dir, ctx });
    adoptConversation(rt.state, { id: 'real' });
    const n = await rt.pruneGhosts();
    assert.equal(n, 0);
    assert.ok(rt.state.conversations.real, '真实记录没被误删');
    rmSync(dir, { recursive: true, force: true });
  } catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
});

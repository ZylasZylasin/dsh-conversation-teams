/**
 * 集成测试：把「宿主接进来」这条链路走通。
 *
 * 这里不 import 任何 @deepseek-ai 包 —— 发布包里没有 node_modules，测试要能在
 * 干净目录里跑。真实 defineTool 编译由 scripts/verify-real.mjs 在开发覆盖。
 * 假 Agent 只实现 dsh-agent 声明过的方法（followup / send / model.select），
 * 不额外发明接口。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TOOL_SPECS, TOOL_NAMES, createApi } from '../lib/tools.js';
import { createRuntime } from '../lib/runtime.js';
import * as model from '../lib/core/model.js';
import { createTransport } from '../lib/core/transport.js';

/** 假宿主：boxes 记录每个对话收到的消息 */
function makeHost() {
  const boxes = new Map();
  const agents = new Map();
  const make = (id, status = 'idle') => {
    boxes.set(id, []);
    const agent = {
      id,
      status,
      session: { header: { version: 4, cwd: '/tmp', title: `${id}` } },
      followup(m) { boxes.get(id).push({ via: 'followup', message: m }); },
      send(m, target, wakeup) { boxes.get(id).push({ via: 'send', target, wakeup, message: m }); },
      model: { select() {} },
    };
    agents.set(id, agent);
    return agent;
  };
  const registry = {
    list: () => [...agents.values()],
    get: (id) => agents.get(id),
    create: async ({ sessionId, agentOptions }) => {
      const a = make(sessionId);
      a.model = { select() {}, last: agentOptions };
      return { agent: a };
    },
  };
  return { boxes, agents, make, registry };
}

/** 假的消息工厂：形状与 dsh-llm 的 createUserMessage 一致 */
const makeMessage = ({ content, source }) => Object.freeze({
  id: `msg_${Math.random().toString(36).slice(2, 10)}`,
  role: 'user',
  content: Object.freeze(content),
  source: Object.freeze(source),
});

function tmp() {
  return mkdtempSync(join(tmpdir(), 'ct-'));
}

test('工具规格齐全，28 个 conv_teams_* 工具', () => {
  assert.equal(TOOL_SPECS.length, 28);
  assert.equal(new Set(TOOL_NAMES).size, 28, '工具名不重复');
  for (const s of TOOL_SPECS) {
    assert.ok(s.name.startsWith('conv_teams_'), `${s.name} 前缀`);
    assert.ok(s.description && s.description.length > 4, `${s.name} 有描述`);
    assert.equal(typeof s.parameters, 'object');
  }
});

test('每个工具的实现都挂在 api 上，没有只声明不实现的空壳', () => {
  const { api } = createApi({ state: model.createState(), config: {} });
  for (const name of TOOL_NAMES) {
    assert.equal(typeof api[name], 'function', `${name} 缺实现`);
  }
});

test('消息真的进目标 Agent，返回的是投递结果而不是一份待办清单', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('A');
    host.make('B');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry, llm: null });
    assert.equal(rt.transport.canDeliver(), true);

    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'A' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'B' });

    const r = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '按 v2 开工' });
    assert.equal(r.ok, true);
    assert.equal(r.deliveredCount, 1);
    assert.equal(host.boxes.get('B').length, 1);
    const msg = host.boxes.get('B')[0].message;
    assert.equal(msg.role, 'user');
    assert.equal(msg.source.kind, 'conversation-teams');
    assert.match(msg.content[0].text, /按 v2 开工/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hub 档：两段都投递，每段都经主指挥，端↔端直连 0 条', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('A');
    host.make('B');
    host.make('C');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });

    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'hub' });
    for (const id of ['A', 'B', 'C']) await rt.api.conv_teams_move_in({ teamId, convId: id });

    const r = await rt.api.conv_teams_send({ teamId, from: 'C', to: 'B', text: '字段顺序要你确认' });
    assert.equal(r.mode, 'hub');
    assert.equal(r.peerDirect, false);
    assert.equal(r.segments.length, 2);
    for (const seg of r.segments) {
      assert.ok(seg.from === 'A' || seg.to === 'A', `段 ${seg.from}->${seg.to} 必须经主指挥 A`);
    }
    // C→A 一段，A→B 一段
    assert.equal(host.boxes.get('A').length, 1);
    assert.equal(host.boxes.get('B').length, 1);
    // 主指挥收到的是「抄送」，明确写了插件已代投、不要重复转发。
    const toLead = host.boxes.get('A')[0].message.content[0].text;
    assert.match(toLead, /抄送主指挥/);
    assert.match(toLead, /不需要、也不应该再转发一次/);
    assert.match(toLead, /来自「C」/);
    assert.match(toLead, /\[meta\]/, '正文带结构化元数据，回信不必反查 snapshot');
    assert.match(toLead, /自动投递给「B」/, '抄送里说清最终收件人');
    // 不再冒充「主指挥转发」，如实说是插件按拓扑自动投递
    const toTarget = host.boxes.get('B')[0].message.content[0].text;
    assert.match(toTarget, /插件自动转发/);
    assert.match(toTarget, /不是主指挥本人发出/);
    assert.match(toTarget, /「C」/, '保留原始发送人');
    assert.doesNotMatch(toTarget, /经主指挥「A」转发/, '不能谎称主指挥发过');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hub 档：主指挥自己发 / 发给主指挥，都只走一段且不被说成「经自己转发」', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('A');
    host.make('B');
    host.make('C');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'hub' });
    for (const id of ['A', 'B', 'C']) await rt.api.conv_teams_move_in({ teamId, convId: id });

    // 主指挥 A 自己发给 B
    let r = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '我直接安排' });
    assert.equal(r.segments.length, 1, '主指挥自发只有一段');
    assert.equal(r.segments[0].leg, 'lead-direct');
    assert.equal(r.segments[0].relay, false);
    const selfText = host.boxes.get('B').at(-1).message.content[0].text;
    assert.match(selfText, /主指挥发出/);
    assert.doesNotMatch(selfText, /经主指挥「A」转发/, '不能出现「经自己转发」');

    // C 发给主指挥 A：一段，语义是「直接发给主指挥」
    r = await rt.api.conv_teams_send({ teamId, from: 'C', to: 'A', text: '只汇报给主指挥' });
    assert.equal(r.segments.length, 1, '发给主指挥只有一段');
    assert.equal(r.segments[0].leg, 'to-lead-final');
    assert.equal(r.segments[0].relayTo, '');
    const finalText = host.boxes.get('A').at(-1).message.content[0].text;
    assert.match(finalText, /直接发给主指挥/);
    assert.match(finalText, /来自「C」/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('目标未打开 → 暂存并如实报告，等它打开再补投', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('A');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'A' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'Z' });

    const r = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'Z', text: 'Z 还没开' });
    assert.equal(r.deliveredCount, 0);
    assert.equal(r.parkedCount, 1);
    assert.equal(rt.transport.parkedCount(), 1);

    host.make('Z');
    assert.equal((await rt.transport.flush('Z')).delivered, 1);
    assert.equal(host.boxes.get('Z').length, 1);
    assert.equal(rt.transport.parkedCount(), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('没接宿主就明确失败，不假装送达', async () => {
  const dir = tmp();
  try {
    const rt = createRuntime({ config: {}, cwd: dir });
    assert.equal(rt.transport.canDeliver(), false);
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'p' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'q' });
    const r = await rt.api.conv_teams_send({ teamId, from: 'p', to: 'q', text: 'hi' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /未接入宿主运行时|ctx\.agents/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('状态落盘：改完就在磁盘上，重启后团队与归属还在', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('s1');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ name: '团队一', mode: 'free' });
    await rt.api.conv_teams_move_in({ teamId, convId: 's1' });
    await rt.api.conv_teams_set_lead({ teamId, convId: 's1' });

    const file = join(dir, '.dsh-conversation-teams', 'teams.json');
    assert.equal(existsSync(file), true, '状态文件应立即写出');

    const again = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    assert.equal(again.state.teams.length, 1);
    assert.equal(again.state.teams[0].name, '团队一');
    assert.deepEqual(again.state.teams[0].convIds, ['s1']);
    assert.equal(again.state.teams[0].mode, 'free');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('损坏的状态文件不会拖垮启动', async () => {
  const dir = tmp();
  try {
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(dir, '.dsh-conversation-teams'), { recursive: true });
    writeFileSync(join(dir, '.dsh-conversation-teams', 'teams.json'), '{ 这不是 json');
    const rt = createRuntime({ config: {}, cwd: dir });
    assert.deepEqual(rt.state.teams, [], '按空状态启动');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('团队内新建对话不再伪造会话，返回 uiAction 让界面去建', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    const r = await rt.api.conv_teams_new_conversation_in_team({ teamId, name: '新成员' });
    assert.equal(r.ok, false, '宿主没给建会话的接口，就不能装作建成了');
    assert.equal(r.uiAction, 'new-session');
    assert.match(r.reason, /新会话|创建会话/);
    assert.deepEqual(rt.state.teams[0].convIds, [], '不留下任何幽灵记录');
    assert.equal(Object.keys(rt.state.conversations).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('清掉宿主里已不存在的对话记录（幽灵记录）', async () => {
  const dir = tmp();
  try {
    const rt = createRuntime({ config: {}, cwd: dir });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    // 直接塞一条宿主根本不存在的记录，模拟旧版本造出来的东西
    model.adoptConversation(rt.state, { id: 'sess_ghost_0001' });
    model.moveIn(rt.state, teamId, 'sess_ghost_0001');
    assert.equal(rt.state.teams[0].convIds.length, 1);
    const r = await rt.api.conv_teams_forget_conversation({ convId: 'sess_ghost_0001' });
    assert.equal(r.ok, true);
    assert.deepEqual(rt.state.teams[0].convIds, []);
    assert.equal(rt.state.teams[0].leadId, null, '主指挥被摘掉后不能悬空');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('conv_teams_new_conversation 同样不造会话，只给 uiAction', async () => {
  const dir = tmp();
  try {
    const rt = createRuntime({ config: {}, cwd: dir });
    const r = await rt.api.conv_teams_new_conversation({ name: 'X' });
    assert.equal(r.ok, false);
    assert.equal(r.uiAction, 'new-session');
    assert.equal(Object.keys(rt.state.conversations).length, 0);
    assert.deepEqual(rt.state.plain, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('切模型：传了 provider 才真让宿主切，否则只记录并说明', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('m1');
    let selected = null;
    host.agents.get('m1').model = { select(s) { selected = s; } };
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });

    const onlyRecord = await rt.api.conv_teams_set_model({ convId: 'm1', model: 'deepseek-v3' });
    // 以前 ok:true 与「没切成」同时出现，现在如实报 ok:false
    assert.equal(onlyRecord.ok, false);
    assert.equal(onlyRecord.applied, false);
    assert.equal(onlyRecord.recorded, true);
    assert.equal(selected, null, '没传 provider 不该乱切');

    const real = await rt.api.conv_teams_set_model({ convId: 'm1', model: 'deepseek-v3', provider: 'deepseek' });
    assert.equal(real.applied, true);
    assert.deepEqual(selected, { provider: 'deepseek', model: 'deepseek-v3' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('list_sessions 反映宿主真实活会话', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('L1');
    host.make('L2', 'running');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const r = await rt.api.conv_teams_list_sessions();
    assert.equal(r.ok, true);
    assert.equal(r.count, 2);
    assert.equal(r.sessions.find((s) => s.sessionId === 'L2').status, 'busy');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('transport 在没有消息工厂时不假装投递', async () => {
  const t = createTransport({ agents: { get: () => ({ id: 'x', followup() {} }) }, makeMessage: null });
  const r = await t.deliver({ to: 'x', from: 'y', text: 'hi' });
  assert.equal(r.status, 'failed');
  assert.match(r.reason, /消息工厂/);
});

test('老会话格式（v2）回落 {kind:plugin}，新格式用 producer-owned kind', async () => {
  const { sourceFor } = await import('../lib/core/transport.js');
  assert.deepEqual(sourceFor({ session: { header: { version: 4 } } }), { kind: 'conversation-teams', form: 'relay' });
  assert.deepEqual(sourceFor({ session: { header: { version: 2 } } }), { kind: 'plugin', plugin: 'dsh-conversation-teams' });
  assert.deepEqual(sourceFor(undefined), { kind: 'conversation-teams', form: 'relay' });

  const sent = [];
  const t = createTransport({
    agents: { get: () => ({ id: 'x', session: { header: { version: 2 } }, followup: (m) => sent.push(m) }) },
    makeMessage,
  });
  await t.deliver({ to: 'x', from: 'y', text: 'hi' });
  assert.equal(sent[0].source.kind, 'plugin', '老格式上真的用 plugin 来源');
});

test('transport 对老宿主回落到 send(message, next-turn, wakeup)', async () => {
  const calls = [];
  const t = createTransport({
    agents: { get: () => ({ id: 'x', send: (...args) => calls.push(args) }) },
    makeMessage,
  });
  const r = await t.deliver({ to: 'x', from: 'y', text: 'hi' });
  assert.equal(r.status, 'delivered');
  assert.equal(r.via, 'send');
  assert.equal(calls[0][1], 'next-turn');
  assert.equal(calls[0][2], true);
});

/* ---------------- 回归：本轮排查出的具体缺陷 ---------------- */

test('move_to 传空串 / 空白串 = 移回普通列表（描述与实现必须一致）', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('X');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ name: 'T' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'X' });

    const r = await rt.api.conv_teams_move_to({ teamId, convId: 'X', targetTeamId: '' });
    assert.equal(r.ok, true, '空串应视为「回普通列表」，不能失败');
    assert.ok(rt.state.plain.includes('X'));
    assert.equal(model.teamById(rt.state, teamId).convIds.length, 0);

    // 再移回去，然后用纯空白串验证一次
    await rt.api.conv_teams_move_in({ teamId, convId: 'X' });
    const r2 = await rt.api.conv_teams_move_to({ teamId, convId: 'X', targetTeamId: '   ' });
    assert.equal(r2.ok, true);
    assert.ok(rt.state.plain.includes('X'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('set_model：宿主拒绝时不改记录，避免「显示已换、实际没换」', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    const agent = host.make('X');
    agent.model = { select() { throw new Error('provider 不支持'); } };
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    await rt.api.conv_teams_move_in({ teamId: (await rt.api.conv_teams_create_team({})).teamId, convId: 'X' });

    const r = await rt.api.conv_teams_set_model({ convId: 'X', model: 'v4', provider: 'nope' });
    assert.equal(r.ok, false);
    assert.equal(r.applied, false);
    assert.equal(rt.state.conversations.X.model, '', '宿主拒绝后记录必须保持原值');
    assert.match(r.reason, /provider 不支持/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('set_model：宿主接受后才写记录', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    const seen = [];
    const agent = host.make('X');
    agent.model = { select(s) { seen.push(s); } };
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    await rt.api.conv_teams_move_in({ teamId: (await rt.api.conv_teams_create_team({})).teamId, convId: 'X' });

    const r = await rt.api.conv_teams_set_model({ convId: 'X', model: 'v4', provider: 'deepseek' });
    assert.equal(r.ok, true);
    assert.equal(r.applied, true);
    assert.deepEqual(seen, [{ provider: 'deepseek', model: 'v4' }]);
    assert.equal(rt.state.conversations.X.model, 'v4');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('关掉「对话之间互发消息」后，send 必须拒绝，而不是照发', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('A'); host.make('B');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'hub' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'A' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'B' });

    await rt.api.conv_teams_settings({ set: { messaging: false } });
    const r = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '不该发出去' });
    assert.equal(r.ok, false);
    assert.match(r.reason, /已.*关闭/);
    assert.equal(host.boxes.get('B').length, 0, '关掉后不能真的投递');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('关掉「目标忙时排队」后，忙的目标直接失败而不是悄悄排队', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('A');
    const b = host.make('B', 'running');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ mode: 'free' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'A' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'B' });

    const r = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '忙时别插队' });
    assert.equal(r.ok, true, '默认开着排队 → 能投');
    assert.equal(b.followup !== undefined, true);

    await rt.api.conv_teams_settings({ set: { busyQueue: false } });
    const r2 = await rt.api.conv_teams_send({ teamId, from: 'A', to: 'B', text: '再试一次' });
    assert.equal(r2.ok, false);
    assert.match(r2.reason, /正忙/);
    assert.equal(r2.deliveries[0].status, 'failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('关掉「新建团队」开关后，create_team 被拒绝', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    await rt.api.conv_teams_settings({ set: { teamCrud: false } });
    const r = await rt.api.conv_teams_create_team({ name: '不该建出来' });
    assert.equal(r.ok, false);
    assert.equal(rt.state.teams.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rename 空名被拒绝，不会把团队/对话改成空字符串', async () => {
  const dir = tmp();
  try {
    const host = makeHost();
    host.make('X');
    const rt = createRuntime({ config: {}, cwd: dir, agents: host.registry });
    const { teamId } = await rt.api.conv_teams_create_team({ name: '原名' });
    await rt.api.conv_teams_move_in({ teamId, convId: 'X' });

    const a = await rt.api.conv_teams_rename_team({ teamId, name: '   ' });
    assert.equal(a.ok, false);
    assert.equal(model.teamById(rt.state, teamId).name, '原名');

    const b = await rt.api.conv_teams_rename_conversation({ convId: 'X', name: '' });
    assert.equal(b.ok, false);
    assert.equal(rt.state.conversations.X.title, 'X');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** 纯逻辑层单测：node --test test/*.test.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as model from '../lib/core/model.js';
import * as router from '../lib/core/router.js';
import * as settings from '../lib/core/settings.js';
import * as path from '../lib/core/path.js';

/* ---------------- 团队与对话 ---------------- */

test('新建团队默认名 团队一 / 团队二，默认拓扑 只经主指挥', () => {
  const s = model.createState();
  const t1 = model.createTeam(s);
  const t2 = model.createTeam(s);
  assert.equal(model.teamById(s, t1).name, '团队一');
  assert.equal(model.teamById(s, t2).name, '团队二');
  assert.equal(model.teamById(s, t1).mode, model.MODES.HUB);
});

test('第一个加入的对话自动当主指挥', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  model.moveIn(s, t, a);
  assert.equal(model.teamById(s, t).leadId, a);
  assert.equal(model.isLead(s, t, a), true);
});

test('右键换主指挥：旧自动降为普通对话', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  const b = model.createConversation(s, { name: 'B' });
  model.moveIn(s, t, a); model.moveIn(s, t, b);
  assert.equal(model.setLead(s, t, b), true);
  assert.equal(model.teamById(s, t).leadId, b);
  assert.equal(model.isLead(s, t, a), false);
});

test('主指挥移走 → 自动递补最久的对话；团队空 → 无主指挥', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  const b = model.createConversation(s, { name: 'B' });
  model.moveIn(s, t, a); model.moveIn(s, t, b);
  model.moveOut(s, t, a);
  assert.equal(model.teamById(s, t).leadId, b, '递补到剩下的最早对话');
  model.moveOut(s, t, b);
  assert.equal(model.teamById(s, t).leadId, null);
});

test('删除团队 → 下方对话全部回普通列表，本体不删', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  model.moveIn(s, t, a);
  assert.equal(s.plain.includes(a), false);
  assert.equal(model.deleteTeam(s, t), true);
  assert.equal(s.plain.includes(a), true);
  assert.ok(s.conversations[a], '对话本体仍在');
});

test('移入 / 移出 / 移动只换归属，不复制对话', () => {
  const s = model.createState();
  const t1 = model.createTeam(s), t2 = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  model.moveIn(s, t1, a);
  model.moveTo(s, t1, a, t2);
  assert.equal(model.teamById(s, t2).convIds.includes(a), true);
  assert.equal(model.teamById(s, t1).convIds.includes(a), false);
  assert.equal(Object.keys(s.conversations).length, 1, '始终只有一个对话本体');
});

test('改对话名 = 改 DSH 原生对话本体，所有视图同步', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  const a = model.createConversation(s, { name: '旧名' });
  model.moveIn(s, t, a);
  model.renameConversation(s, a, '新名');
  assert.equal(s.conversations[a].name, '新名');
  assert.equal(model.snapshot(s).teams[0].convs[0].name, '新名');
});

test('换模型不改身份（id / 名字不变）', () => {
  const s = model.createState();
  const a = model.createConversation(s, { name: 'A', model: 'M1' });
  model.setModel(s, a, 'M2');
  assert.equal(s.conversations[a].id, a);
  assert.equal(s.conversations[a].name, 'A');
  assert.equal(s.conversations[a].model, 'M2');
});

test('团队内可直接新建对话（解决空团队死结）', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  assert.equal(model.teamById(s, t).convIds.length, 0);
  const a = model.newConversationInTeam(s, t, { name: '直接新建' });
  assert.equal(model.teamById(s, t).convIds[0], a);
  assert.equal(model.teamById(s, t).leadId, a);
  assert.equal(s.plain.includes(a), false);
});

test('右键通信模式切换在两档之间来回', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  assert.equal(model.toggleMode(s, t), model.MODES.FREE);
  assert.equal(model.toggleMode(s, t), model.MODES.HUB);
});

/* ---------------- 路由 ---------------- */

test('只经主指挥 = 硬路由：强制两段，端↔端直连 0 条', () => {
  const s = model.createState();
  const t = model.createTeam(s, { mode: model.MODES.HUB });
  const lead = model.createConversation(s, { name: '主指挥' });
  const a = model.createConversation(s, { name: 'A' });
  const b = model.createConversation(s, { name: 'B' });
  [lead, a, b].forEach((id) => model.moveIn(s, t, id));
  const r = router.route(s, t, a, b);
  assert.equal(r.ok, true);
  assert.equal(r.segments.length, 2);
  assert.deepEqual(r.segments.map((x) => x.from + '>' + x.to), [a + '>' + lead, lead + '>' + b]);
  assert.equal(router.hasPeerDirect(s, t, r), false, '不允许端↔端直连');
});

test('自由互通 = 任意两对话直连，不经主指挥', () => {
  const s = model.createState();
  const t = model.createTeam(s, { mode: model.MODES.FREE });
  const lead = model.createConversation(s, { name: '主指挥' });
  const a = model.createConversation(s, { name: 'A' });
  const b = model.createConversation(s, { name: 'B' });
  [lead, a, b].forEach((id) => model.moveIn(s, t, id));
  const r = router.route(s, t, a, b);
  assert.equal(r.segments.length, 1);
  assert.equal(r.segments[0].from, a);
  assert.equal(r.segments[0].to, b);
});

test('团队之间不通信：跨团队直接拒绝', () => {
  const s = model.createState();
  const t1 = model.createTeam(s), t2 = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  const b = model.createConversation(s, { name: 'B' });
  model.moveIn(s, t1, a); model.moveIn(s, t2, b);
  const r = router.route(s, t1, a, b);
  assert.equal(r.ok, false);
  assert.match(r.reason, /团队/);
});

test('hub 档无主指挥 → 暂停发消息并给出原因', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  const a = model.createConversation(s, { name: 'A' });
  const b = model.createConversation(s, { name: 'B' });
  model.moveIn(s, t, a); model.moveIn(s, t, b);
  model.moveOut(s, t, a); model.moveOut(s, t, b); // 团队空
  const r = router.route(s, t, a, b);
  assert.equal(r.ok, false);
});

test('一条结论：纯文本、带来源、软字数提示、不硬截断', () => {
  const long = 'x'.repeat(1000);
  const c = router.makeConclusion({ source: 'c1', name: 'A', text: long, softLimit: 800 });
  assert.equal(c.kind, 'conclusion');
  assert.equal(c.source, 'c1');
  assert.equal(c.text.length, 1000, '不截断');
  assert.equal(c.tooLong, true, '只给提示');
});

test('目标忙时消息进队列，不丢弃', () => {
  const q = [];
  router.enqueue(q, { to: 'b', text: '结论' });
  assert.equal(q.length, 1);
  assert.equal(router.dequeue(q).text, '结论');
  assert.equal(router.dequeue(q), null);
});

/* ---------------- 设置 ---------------- */

test('所有功能各有独立开关；无「启用插件」总开关', () => {
  const d = settings.defaultSettings();
  assert.equal(d.enablePlugin, undefined);
  for (const f of settings.FEATURES) {
    if (f.implemented === false) continue;
    assert.equal(typeof d[f.key], 'boolean', f.key + ' 应有独立开关');
  }
  assert.equal(d.newTeamDefaultMode, 'hub');
});

test('依赖链：显示项依赖「侧边栏团队区」', () => {
  assert.deepEqual(settings.DEPENDENCY_CHAIN, ['teamPanel']);
});

test('关掉团队区 → 下游显示项置灰并显示原因；前置恢复即自动可用', () => {
  const s = settings.resolve({ teamPanel: false });
  assert.equal(s.autoHideOfficial.disabled, true);
  assert.equal(s.showModelTag.disabled, true);
  assert.equal(s.showCount.disabled, true);
  assert.match(s.autoHideOfficial.reason, /侧边栏团队区/);
  assert.equal(s.autoHideOfficial.on, true, '保留原勾选值，不强迫重新勾选');
  const back = settings.resolve({ teamPanel: true });
  assert.equal(back.autoHideOfficial.disabled, false);
  assert.equal(back.autoHideOfficial.on, true);
});

test('置灰项不可点；配额百分比不实现、不是默认关', () => {
  const keys = settings.FEATURES.map((f) => f.key);
  assert.equal(keys.includes('quota'), false);
  assert.equal(keys.includes('remoteCard'), false);
  const off = settings.toggle({}, 'teamPanel');
  const next = settings.toggle(off, 'autoHideOfficial'); // 此时已置灰
  assert.equal(next.autoHideOfficial, true, '置灰不可改');
});

test('teamToTeam 明确标记为不实现', () => {
  const r = settings.resolve();
  assert.equal(r.teamToTeam.implemented, false);
  assert.equal(r.teamToTeam.disabled, true);
});

/* ---------------- 实时路径 ---------------- */

test('路径每帧按两端真实坐标算：改坐标 → 轨迹 d 变化', () => {
  const A = { x: 40, y: 200 }, B = { x: 40, y: 400 };
  const d1 = path.buildRoute(A, B, 1440);
  const d2 = path.buildRoute({ x: 40, y: 340 }, B, 1440); // 布局下移 140px
  assert.notEqual(d1, d2, '写死的路径做不到这个');
});

test('窗口宽度变化会改变弧高（按实时视口算）', () => {
  const A = { x: 40, y: 200 }, B = { x: 40, y: 400 };
  const narrow = path.livePoints(A, B, 600);
  const wide = path.livePoints(A, B, 1920);
  assert.notEqual(narrow.bulge, wide.bulge);
});

test('帧位置随进度推进且角度有限', () => {
  const A = { x: 40, y: 200 }, B = { x: 40, y: 400 };
  const p0 = path.framePoint(A, B, 0, 1440);
  const p1 = path.framePoint(A, B, 1, 1440);
  assert.ok(Math.abs(p1.y - p0.y) > 100);
  assert.ok(Number.isFinite(p0.angle) && Number.isFinite(p1.angle));
});

/* ---------------- 圆环切换器 ---------------- */

test('默认跟随最新调用；手动选团队后锁定；选回跟随即解锁；复位', () => {
  const sw = path.createSwitcher();
  assert.equal(sw.follow, true);
  path.markLatest(sw, 't1');
  assert.equal(path.activeTeam(sw), 't1');
  path.markLatest(sw, 't2');
  assert.equal(path.activeTeam(sw), 't2', '跟随最新');
  path.chooseTeam(sw, 't1');
  path.markLatest(sw, 't2');
  assert.equal(path.activeTeam(sw), 't1', '锁定后不被抢走');
  path.markActivity(sw, 't2');
  assert.equal(sw.activity.t2, 1, '只记活动，不抢焦点');
  path.followLatest(sw);
  assert.equal(path.activeTeam(sw), 't2');
  path.resetSwitcher(sw);
  assert.equal(sw.follow, true);
  assert.equal(sw.lockedTeam, null);
});

/* ---------------- 回归：重启序号 / 脏状态 ---------------- */

test('hydrate 把序号放回水位之上：重启后新加入的对话不会抢主指挥', () => {
  const s = model.createState();
  const t = model.createTeam(s);
  // 模拟「上次运行已经建了很多对话」，createdAt 已经跑到 9
  s.conversations.old = { id: 'old', name: '老对话', model: '', createdAt: 9 };
  s.teams[0].convIds.push('old');
  s.teams[0].leadId = null;

  // 模拟进程重启：模块级 _seq 归零（这里只能通过「新建对话的 createdAt 是否 > 9」间接验证）
  model.hydrate(s);
  const id = model.createConversation(s, { name: '新对话' });
  assert.ok(s.conversations[id].createdAt > 9, '新对话 createdAt 必须大于持久化水位');

  model.moveIn(s, t, id);
  // 主指挥应是加入最早的 old，而不是序号更小的新对话
  assert.equal(model.teamById(s, t).leadId, 'old');
});

test('hydrate 清掉悬空引用与重复归属，snapshot 不再产出空对象', () => {
  const s = {
    conversations: { a: { id: 'a', name: 'A', model: '', createdAt: 1 }, bad: { name: '没有 id' } },
    plain: ['a', 'ghost', 'a'],
    teams: [{ id: 't', name: 'T', folded: false, mode: 'hub', convIds: ['a', 'ghost', 'a'], leadId: 'ghost' }],
  };
  model.hydrate(s);
  assert.deepEqual(Object.keys(s.conversations), ['a']);
  assert.deepEqual(s.plain, []);
  assert.deepEqual(s.teams[0].convIds, ['a']);
  assert.equal(s.teams[0].leadId, 'a', '悬空主指挥要重新选举');

  const snap = model.snapshot(s);
  assert.ok(snap.teams[0].convs.every((c) => typeof c.id === 'string' && c.id));
  assert.ok(snap.plain.every((c) => typeof c.id === 'string' && c.id));
});

test('hydrate 修正非法模式与 folded 类型', () => {
  const s = {
    conversations: { a: { id: 'a', name: 'A', model: '', createdAt: 1 } },
    plain: [],
    teams: [{ id: 't', name: 'T', folded: 'yes', mode: 'weird', convIds: ['a'], leadId: 'a' }],
  };
  model.hydrate(s);
  assert.equal(s.teams[0].mode, 'hub');
  assert.equal(s.teams[0].folded, false);
});

/* ---------------- 回归：设置白名单 ---------------- */

test('toggle 不接受非布尔键，避免把 newTeamDefaultMode 翻成 false', () => {
  const u = settings.defaultSettings();
  const next = settings.toggle(u, 'newTeamDefaultMode');
  assert.equal(next.newTeamDefaultMode, 'hub');
  const next2 = settings.toggle(u, 'passLimitN');
  assert.equal(next2.passLimitN, 10);
  const next3 = settings.toggle(u, '不存在的键');
  assert.equal(next3['不存在的键'], undefined);
});

test('assign 只写入已知键与正确类型', () => {
  const u = settings.defaultSettings();
  const next = settings.assign(u, {
    messaging: false,
    teamPanel: 'yes',          // 类型错，忽略
    乱写: true,                // 未知键，忽略
    newTeamDefaultMode: 'free',
    passLimitN: 3,
  });
  assert.equal(next.messaging, false);
  assert.equal(next.teamPanel, true, '类型错误的赋值应被忽略，保留默认');
  assert.equal(next['乱写'], undefined);
  assert.equal(next.newTeamDefaultMode, 'free');
  assert.equal(next.passLimitN, 3);
});

/* ---------------- 回归：投递队列守恒 ---------------- */

test('flush 中途目标再次关闭：不重复入队、不丢后续消息', async () => {
  const { createTransport } = await import('../lib/core/transport.js');
  let calls = 0;
  const agent = {
    id: 'g',
    status: 'idle',
    session: { header: { version: 4 } },
    followup() { /* 投递成功 */ },
  };
  const t = createTransport({
    // 前 3 次 lookup（三次 deliver）都拿不到 → 全部暂存；
    // 第 4 次（flush 第一条）拿到 → 投递成功；第 5 次又拿不到 → 剩余整体放回。
    agents: { get() { calls += 1; return calls === 4 ? agent : null; } },
    makeMessage: ({ content, source }) => ({ id: 'm' + calls, content, source }),
  });
  await t.deliver({ to: 'g', from: 'x', text: '1' });
  await t.deliver({ to: 'g', from: 'x', text: '2' });
  await t.deliver({ to: 'g', from: 'x', text: '3' });
  assert.equal(t.parkedCount(), 3);

  const res = await t.flush('g');
  const ok = res.delivered;                 // V12：flush 返回明细而不是裸数字
  const left = t.parkedCount();
  assert.equal(ok, 1, '只投出第一条');
  assert.equal(res.ok, true, '没有 failed 就算成功');
  assert.equal(res.parked, 2, '剩下的 2 条如实回报');
  assert.equal(ok + left, 3, `队列必须守恒：投了 ${ok}，剩 ${left}，总数应为 3`);
  assert.deepEqual(t.parkedOf('g').map((x) => x.text), ['2', '3'], '剩余消息顺序不能乱');
});

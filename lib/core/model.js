/**
 * 团队 / 对话领域模型（纯逻辑，零宿主依赖，可独立运行与单元测试）。
 *
 * 已锁定的语义：
 *  - 对话是 DSH 原生对象本体：这里只保存 id 引用，不复制。
 *    改名、切模型会反映到所有引用它的团队与「普通对话列表」。
 *  - 团队只是分组视图：删除团队 / 移出 / 移动都只改归属，不删对话本体。
 *  - 主指挥 = 团队里被标星的那一个对话，不是独立角色。
 *  - 团队之间不通信（在 router.js 里强制）。
 */

export const MODES = { HUB: 'hub', FREE: 'free' };
export const MODE_LABEL = { hub: '只经主指挥', free: '自由互通' };

const CN_NUM = ['一', '二', '三', '四', '五', '六', '七', '八', '九', '十'];
let _seq = 0;
const uid = (p) => `${p}-${(_seq++).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

/**
 * 团队 id 稳定化（team-2-8fr1 → team-9-mic6，旧 id 直接失效）。
 *
 * 旧 uid() 用「全局自增序号 + 随机数」，进程重启 / 状态文件重建后必然变。
 * 现在改成由团队名派生的确定性短 id：同名团队永远拿到同一个 id，即使
 * teams.json 丢了、用户按同名重建，写进提示词 / 文档里的引用也不会断。
 * 纯 JS 实现 FNV-1a，零依赖；冲突时追加 -2/-3 后缀。
 */
function nameHash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36).padStart(7, '0').slice(0, 7);
}

/**
 * 统一团队引用解析：id 精确匹配 → 名字精确 → 名字去空格/大小写不敏感 →
 * `team:名字` 前缀 → 名字前缀唯一匹配。让「把 teamId 固化进提示词」不再脆弱。
 * @returns {object|null} 团队对象
 */
export function resolveTeam(state, ref) {
  if (!ref) return null;
  const raw = String(ref).trim();
  if (!raw) return null;
  const teams = Array.isArray(state?.teams) ? state.teams : [];
  let t = teams.find((x) => x.id === raw);
  if (t) return t;
  const name = raw.replace(/^team:/i, '').trim();
  t = teams.find((x) => x.name === name);
  if (t) return t;
  // stableRef 是团队改名前的稳定引用。改名后提示词/文档里固化的旧名字
  // 仍能解析回同一团队，不必因一次 rename 就整条失效。
  t = teams.find((x) => x.stableRef && x.stableRef === name);
  if (t) return t;
  const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
  t = teams.find((x) => norm(x.name) === norm(name));
  if (t) return t;
  t = teams.find((x) => x.stableRef && norm(x.stableRef) === norm(name));
  if (t) return t;
  const pref = teams.filter((x) => norm(x.name).startsWith(norm(name)));
  return pref.length === 1 ? pref[0] : null;
}

/** 发件箱上限：只留元数据 + 摘要，绝不让 teams.json 变成「消息库」。 */
export const OUTBOX_MAX = 200;
const OUTBOX_PREVIEW = 160;

/**
 * 记一条正常发送（audit 只记伪造，正常派活查不到）。
 * 只存元数据 + 正文前 160 字摘要；全文不落盘。
 */
export function recordOutbox(state, entry) {
  if (!Array.isArray(state.outbox)) state.outbox = [];
  const e = entry && typeof entry === 'object' ? entry : {};
  const rec = {
    messageId: String(e.messageId || ''),
    at: Number(e.at) || Date.now(),
    from: String(e.from || ''), fromName: String(e.fromName || ''),
    to: String(e.to || ''), toName: String(e.toName || ''),
    teamId: String(e.teamId || ''), teamName: String(e.teamName || ''),
    preview: String(e.text || '').slice(0, OUTBOX_PREVIEW),
    length: String(e.text || '').length,
    status: String(e.status || 'unknown'),
    segments: Array.isArray(e.segments) ? e.segments.slice(0, 4) : [],
    deliveredCount: Number(e.deliveredCount) || 0,
    parkedCount: Number(e.parkedCount) || 0,
    failedCount: Number(e.failedCount) || 0,
    // V24 归因：这条消息实际走了哪条通道（steer / followup），以及是否发生过降级。
    // 不记录的话，事后从 outbox 回查只剩「delivered/queued」，通道信息永久丢失，
    // 测「urgent 有没有真的走 steer」时无法证伪。
    channel: String(e.channel || ''),
    demoted: String(e.demoted || ''),
    ackedAt: 0, ackStatus: '', ackNote: '',
    // deliveredAt 必须由发送方在投递完成后直接写入。旧版恒为 0，是因为
    // 靠 transport 的 onDelivery 回调回填，而回调早于本记录写入（找不到记录）。
    deliveredAt: Number(e.deliveredAt) || 0,
    // 回执关联的原 messageId。A 派活 M1，B 带 replyTo=M1 回执时，
    // 这条记录指回 M1，M1 的状态即可自动关联到回执。
    replyTo: String(e.replyTo || ''),
  };
  state.outbox.push(rec);
  if (state.outbox.length > OUTBOX_MAX) state.outbox.splice(0, state.outbox.length - OUTBOX_MAX);
  return rec;
}

/**
 * 静默回执：接收方确认「收到 / 已处理」时改台账，并把一条「已处理」静默确认
 * inject 进原消息发送方的上下文（不唤醒对方）。不是「不投递任何消息」。
 * 「无需回复」如果只靠文字约定，接收方仍会发一条回执，把发送方白白唤醒一轮。ack 不产生 followup，因此不打扰任何人。
 */
export function ackMessage(state, messageId, status = 'received', note = '') {
  if (!Array.isArray(state.outbox)) return null;
  const rec = [...state.outbox].reverse().find((m) => m.messageId === String(messageId || ''));
  if (!rec) return null;
  const s = String(status);
  rec.ackStatus = (s === 'done' || s === 'processed' || s === 'failed') ? s : 'received';
  rec.ackedAt = Date.now();
  rec.ackNote = String(note || '').slice(0, 300);
  return rec;
}

/**
 * 按 replyTo 自动把「原派活消息」标记为已回执。
 * 对方回执时只带 replyTo=<原 messageId>（见 conv_teams_send），不必也做不到
 * 主动调用 ack。这里在收到回执的那一端把原消息 ackStatus 落好，查状态时
 * 就能从「已送达、对方还没回执」流转到「对方已回执」。
 * @returns {object|null} 被标记的原消息
 */
export function ackByReplyTo(state, replyTo, status = 'received', note = '') {
  const id = String(replyTo || '');
  if (!id || !Array.isArray(state.outbox)) return null;
  const rec = [...state.outbox].reverse().find((m) => m.messageId === id);
  if (!rec) return null;
  const s = String(status);
  rec.ackStatus = (s === 'done' || s === 'processed' || s === 'failed') ? s : 'received';
  rec.ackedAt = Date.now();
  rec.ackNote = String(note || '').slice(0, 300);
  return rec;
}

/** 找出所有 replyTo 指向 messageId 的回执消息。 */
export function repliesOf(state, messageId) {
  const id = String(messageId || '');
  if (!id || !Array.isArray(state.outbox)) return [];
  return state.outbox.filter((m) => m && m.replyTo === id);
}

/** 按 messageId 查一条台账，供 conv_teams_message_status 用。 */
export function findMessage(state, messageId) {
  if (!Array.isArray(state.outbox)) return null;
  return state.outbox.find((m) => m.messageId === String(messageId || '')) || null;
}

/**
 * 发件箱查询：最近 N 条，可按状态过滤。
 * 新增 from 过滤——「我派出去的」只应含 from === 当前调用者。
 * 不传 from 时保持旧行为（团队全量），供 UI/管理视角使用。
 */
export function outboxOf(state, { limit = 30, status = '', from = '' } = {}) {
  const all = Array.isArray(state.outbox) ? state.outbox : [];
  let filtered = all;
  if (status) filtered = filtered.filter((m) => m.status === status || m.ackStatus === status);
  if (from) filtered = filtered.filter((m) => m.from === from);
  return filtered.slice(-Math.max(1, Math.min(200, Number(limit) || 30))).reverse();
}

export function createState() {
  return {
    conversations: {}, // id -> { id, name, model, createdAt }
    plain: [],         // 普通对话列表（DSH 原有会话）
    teams: [],         // [{ id, name, folded, mode, convIds, leadId, createdAt, stableRef }]
    approvals: [],     // 审批代理的流水（最近 200 条，见 core/approval.js）
    settings: {},      // 用户改过的设置项（与 config 默认值合并后生效）
    parked: {},        // 未送达消息的暂存队列（随盘恢复，见 core/transport.js）
    audit: [],         // 伪造 / 越权尝试的审计记录（最近 50 条）
    outbox: [],        // 发件箱 / 消息台账（正常派活留痕，只存元数据+摘要）
  };
}

/* ---------------- 对话本体 ---------------- */

/**
 * 登记一个对话。
 *
 * 关键：真实运行时 id 必须就是 DSH 的 sessionId —— 团队只是一层分组视图，
 * 通信要靠这个 id 去 ctx.agents.get(id) 找活 Agent。纯逻辑单测里可以不给 id，
 * 由 uid() 生成一个本地假 id。
 */
export function createConversation(state, { id: given, name, model } = {}) {
  const id = given || uid('conv');
  if (state.conversations[id]) return id; // 已登记（例如宿主重启后重新发现），不覆盖
  state.conversations[id] = {
    id,
    // name 是「用户自定义显示名」，title 是「宿主会话标题」。两者分开存：
    // 以前只有一个 name 且被宿主标题反复覆盖，用户改的名会被冲掉，
    // 侧边栏里所有会话还会一起变成「对话 1 / 对话 2」。
    name: name || '',
    title: '',
    model: model || '',
    createdAt: ++_seq,
  };
  state.plain.push(id); // 新建对话先落在普通列表（DSH 原生行为）
  return id;
}

/**
 * 把宿主里已经存在的会话纳入模型（不新建、不改名）。
 * 用于启动时把 DSH 现有会话同步进来，以及「把普通对话移进团队」时补登记。
 */
export function adoptConversation(state, { id, name, model } = {}) {
  if (!id) return null;
  const known = state.conversations[id];
  if (known) {
    // 已登记：宿主标题进 title，绝不覆盖用户自定义的 name
    if (name && name !== known.title) known.title = name;
    if (model && model !== known.model) known.model = model;
    return id;
  }
  createConversation(state, { id, name: '', model });
  if (name) state.conversations[id].title = name;
  return id;
}

/** 把模型里所有会话 id 摊平，用于和宿主 registry 对账。 */
export function allConversationIds(state) {
  return Object.keys(state.conversations);
}

export function renameConversation(state, id, name) {
  const c = state.conversations[id];
  if (!c) return false;
  c.name = name; // 改本体 → 所有引用处同步
  return true;
}

export function setModel(state, id, model) {
  const c = state.conversations[id];
  if (!c) return false;
  c.model = model; // 换模型不改身份
  return true;
}

/**
 * 所有工具取团队都走这里。V13 起放宽为 resolveTeam：既认精确 id，也认团队名、
 * `team:名字`、去空格/大小写不敏感、唯一名字前缀。这样用户把「团队名」或旧 id
 * 写进提示词时不会因为 id 重建而整条失效。
 */
export const teamById = (state, tid) => resolveTeam(state, tid);

/* ---------------- 团队 ---------------- */

export function createTeam(state, { name, mode } = {}) {
  const n = state.teams.length;
  const finalName = String(name || '').trim() || `团队${CN_NUM[n] || n + 1}`;
  // 同名幂等：重复「新建同名团队」不再造出一个 id 不同的空团队，
  // 模型/用户按名字重建时直接拿回原来的团队，旧提示词引用不会失效。
  const existing = state.teams.find((t) => t.name === finalName);
  if (existing) return existing.id;
  // 确定性 id：由名字派生，跨重启/重建稳定。
  const base = `team-${nameHash(finalName)}`;
  let id = base;
  let k = 2;
  while (state.teams.some((t) => t.id === id)) { id = `${base}-${k}`; k += 1; }
  state.teams.push({
    id,
    name: finalName,
    stableRef: finalName,   // 供提示词/文档引用的稳定名字
    folded: false,
    mode: mode || MODES.HUB, // 由 settings.newTeamDefaultMode 传入
    convIds: [],
    leadId: null,
    createdAt: n,
  });
  return id;
}

/** 批量导入 / 移动多个会话进团队（新增功能 #11）。逐条返回，部分成功不回滚。 */
export function moveInBatch(state, tid, convIds) {
  const t = teamById(state, tid);
  if (!t) return { ok: false, reason: '团队不存在', results: [] };
  const ids = Array.isArray(convIds) ? convIds : [];
  const results = [];
  for (const raw of ids) {
    const id = String(raw ?? '').trim();
    if (!id) { results.push({ convId: id, ok: false, reason: '空 id' }); continue; }
    if (t.convIds.includes(id)) { results.push({ convId: id, ok: true, skipped: true, reason: '已在该团队' }); continue; }
    if (!state.conversations[id]) adoptConversation(state, { id });
    const ok = moveIn(state, tid, id);
    results.push({ convId: id, ok, ...(ok ? {} : { reason: '移入失败' }) });
  }
  const added = results.filter((r) => r.ok && !r.skipped).length;
  return { ok: true, teamId: tid, added, skipped: results.filter((r) => r.skipped).length,
    failed: results.filter((r) => !r.ok).length, results, leadId: t.leadId };
}

export function renameTeam(state, tid, name) {
  const t = teamById(state, tid);
  if (!t) return false;
  t.name = name;
  return true;
}

export function foldTeam(state, tid, folded) {
  const t = teamById(state, tid);
  if (!t) return false;
  t.folded = folded === undefined ? !t.folded : !!folded;
  return true;
}

/** 删除团队：对话全部回普通列表，本体不删。 */
export function deleteTeam(state, tid) {
  const i = state.teams.findIndex((t) => t.id === tid);
  if (i < 0) return false;
  const t = state.teams[i];
  for (const cid of t.convIds) {
    if (!state.plain.includes(cid)) state.plain.push(cid);
  }
  state.teams.splice(i, 1);
  return true;
}

export function setMode(state, tid, mode) {
  const t = teamById(state, tid);
  if (!t || (mode !== MODES.HUB && mode !== MODES.FREE)) return false;
  t.mode = mode;
  return true;
}

/** 右键菜单最下面那一项：点一下在两档之间切。 */
export function toggleMode(state, tid) {
  const t = teamById(state, tid);
  if (!t) return null;
  t.mode = t.mode === MODES.HUB ? MODES.FREE : MODES.HUB;
  return t.mode;
}

/* ---------------- 归属 ---------------- */

/** 主指挥递补：团队里加入最早的对话；团队空 → leadId=null（hub 档暂停发消息）。 */
function electLead(state, t) {
  const at = (id) => (state.conversations[id]?.createdAt ?? Number.MAX_SAFE_INTEGER);
  const sorted = t.convIds.slice().sort((a, b) => at(a) - at(b));
  t.leadId = sorted.length ? sorted[0] : null;
}

function detach(state, cid) {
  const pi = state.plain.indexOf(cid);
  if (pi >= 0) state.plain.splice(pi, 1);
  for (const t of state.teams) {
    const i = t.convIds.indexOf(cid);
    if (i >= 0) {
      t.convIds.splice(i, 1);
      if (t.leadId === cid) electLead(state, t); // 主指挥移走 → 自动递补
    }
  }
}

/** 移入 / 添加：把外部对话搬进团队。团队右键「移动」＝这个动作，与「添加对话」合并。 */
export function moveIn(state, tid, cid) {
  const t = teamById(state, tid);
  if (!t || !state.conversations[cid] || t.convIds.includes(cid)) return false;
  detach(state, cid);
  t.convIds.push(cid);
  if (!t.leadId) t.leadId = cid; // 第一个加入的自动当主指挥
  return true;
}

/** 团队内直接新建对话（解决「普通列表为空 ⇒ 永远空团队」的死结）。 */
export function newConversationInTeam(state, tid, opts) {
  const t = teamById(state, tid);
  if (!t) return null;
  const cid = createConversation(state, opts);
  moveIn(state, tid, cid);
  return cid;
}

/** 移出团队 → 回普通列表。 */
export function moveOut(state, tid, cid) {
  const t = teamById(state, tid);
  if (!t || !t.convIds.includes(cid)) return false;
  detach(state, cid);
  state.plain.push(cid);
  return true;
}

/**
 * 把一条对话记录彻底摘掉（不碰宿主的会话文件）。
 *
 * 用在「宿主里根本没有这个会话」的记录上：V9 之前插件自己造过会话，
 * 那些 id 在宿主侧要么不存在、要么没挂进任何工作区，点开就是
 * 「这个对话不在当前实例列表里」。留着它们只会让人以为功能坏了。
 */
export function forgetConversation(state, id) {
  if (!id || !state.conversations[id]) return false;
  delete state.conversations[id];
  state.plain = state.plain.filter((x) => x !== id);
  for (const t of state.teams) {
    const before = t.convIds.length;
    t.convIds = t.convIds.filter((x) => x !== id);
    // 以前这里用 convIds[0]（最后加入的那个），detach/electLead
    // 用 createdAt 最早的那个，删掉主指挥后两套规则会选出不同继任者。
    // 统一走 electLead，全仓库只剩一条递补规则。
    if (t.convIds.length !== before && t.leadId === id) electLead(state, t);
  }
  return true;
}

/** 对话右键「移动到…」：目标团队 id，或 null = 普通列表。 */
export function moveTo(state, fromTid, cid, targetTid) {
  if (!state.conversations[cid]) return false;
  if (targetTid === null || targetTid === undefined) return moveOut(state, fromTid, cid);
  if (targetTid === fromTid || !teamById(state, targetTid)) return false;
  detach(state, cid);
  const t = teamById(state, targetTid);
  t.convIds.push(cid);
  if (!t.leadId) t.leadId = cid;
  return true;
}

/** 右键「设为主指挥」：换人，旧自动降为普通对话。 */
export function setLead(state, tid, cid) {
  const t = teamById(state, tid);
  if (!t || !t.convIds.includes(cid)) return false;
  t.leadId = cid;
  return true;
}

export const isLead = (state, tid, cid) => teamById(state, tid)?.leadId === cid;
export const membersOf = (state, tid) => teamById(state, tid)?.convIds.slice() || [];

/**
 * 从磁盘读回状态后做一次「体检 + 修序号」。
 *
 * 两个必须做这件事的理由：
 *  1. 进程重启后模块级 _seq 归零。若不放回水位，新加入对话的 createdAt 可能
 *     小于老对话，electLead 按 createdAt 选最早 → 主指挥会被选错人。
 *  2. teams.json 是用户可手改的文本文件，也可能是旧版本写的。悬空的 convId
 *     会让 snapshot 产出 `{...undefined}` 这种没有 id 的幽灵条目，UI 直接崩。
 *
 * 只清理「引用了不存在的对话」的归属，不删除对话本体 —— 会话可能只是没打开。
 */
export function hydrate(state) {
  if (!state || typeof state !== 'object') return createState();
  if (!state.conversations || typeof state.conversations !== 'object') state.conversations = {};
  if (!Array.isArray(state.plain)) state.plain = [];
  if (!Array.isArray(state.teams)) state.teams = [];
  if (!Array.isArray(state.approvals)) state.approvals = [];
  if (!state.settings || typeof state.settings !== 'object' || Array.isArray(state.settings)) state.settings = {};
  if (!state.parked || typeof state.parked !== 'object' || Array.isArray(state.parked)) state.parked = {};
  // 暂存的正文不该无限膨胀：单条限长、单队限深，防止旧存档把内存吃满。
  for (const [id, list] of Object.entries(state.parked)) {
    if (!Array.isArray(list)) { delete state.parked[id]; continue; }
    state.parked[id] = list.slice(-50).map((m) => (m && typeof m === 'object'
      ? { ...m, text: String(m.text ?? '').slice(0, 8000) } : null)).filter(Boolean);
    if (!state.parked[id].length) delete state.parked[id];
  }
  if (!Array.isArray(state.audit)) state.audit = [];
  if (state.audit.length > 50) state.audit.splice(0, state.audit.length - 50);
  // 发件箱体检：只留元数据+摘要，坏条目/超长 preview 一律裁掉，
  // 上限 OUTBOX_MAX，确保 teams.json 不会因为正文持久化变成「消息库」。
  if (!Array.isArray(state.outbox)) state.outbox = [];
  state.outbox = state.outbox.filter((m) => m && typeof m === 'object' && m.messageId)
    .slice(-OUTBOX_MAX).map((m) => ({
      ...m,
      preview: String(m.preview ?? '').slice(0, 160),
      length: Number(m.length) || 0,
      status: String(m.status || 'unknown'),
      segments: Array.isArray(m.segments) ? m.segments.slice(0, 4) : [],
    }));

  // 丢掉没有 id 的坏条目
  for (const key of Object.keys(state.conversations)) {
    const c = state.conversations[key];
    if (!c || typeof c !== 'object' || !c.id) delete state.conversations[key];
  }

  // 旧存档只有 name（而且被宿主标题覆写过）：补 title 字段，并把
  // 「对话 N」这种自动名清空 —— 留着只会让用户以为它们真的叫这个。
  for (const c of Object.values(state.conversations)) {
    if (typeof c.title !== 'string') c.title = '';
    if (typeof c.name !== 'string') c.name = '';
    if (/^对话\s*\d+$/.test(c.name)) c.name = '';
  }

  let max = 0;
  for (const c of Object.values(state.conversations)) {
    if (typeof c.createdAt !== 'number' || !Number.isFinite(c.createdAt)) {
      c.createdAt = ++max;
    } else if (c.createdAt > max) {
      max = c.createdAt;
    }
  }
  // 关键：把序号放回已持久化的水位之上，新对话一定排得更晚
  if (max > _seq) _seq = max;

  const seenPlain = new Set();
  state.plain = state.plain.filter((id) => {
    if (!state.conversations[id] || seenPlain.has(id)) return false;
    seenPlain.add(id);
    return true;
  });

  // 团队层面先做一次清洗：id 必须唯一（重复的只留第一个），名字必须有且不能是超长垃圾。
  // 重复 id 会让「点 A 却操作到 B」，超长名字会把侧边栏和落盘都撑坏。
  const seenTeam = new Set();
  state.teams = state.teams.filter((t) => {
    if (!t || typeof t !== 'object' || !t.id || seenTeam.has(t.id)) return false;
    seenTeam.add(t.id);
    return true;
  });
  state.teams.forEach((t, i) => {
    if (typeof t.name !== 'string' || !t.name.trim()) t.name = `团队${CN_NUM[i] || i + 1}`;
    t.name = t.name.trim().slice(0, 64);
    // 老版本团队没有 stableRef：补上，之后按名字引用即使 id 变化也能解析到。
    if (!t.stableRef) t.stableRef = t.name;
  });

  // 跨团队去重：一个对话只能属于一个团队。手改文件 / 旧版本写坏时会出现
  // 同一条对话挂在两个团队里 → UI 里出现两份、路由也说不清该走谁。
  const claimed = new Set();

  for (const t of state.teams) {
    if (!Array.isArray(t.convIds)) t.convIds = [];
    const seen = new Set();
    t.convIds = t.convIds.filter((id) => {
      if (!state.conversations[id] || seen.has(id) || claimed.has(id)) return false;
      seen.add(id);
      claimed.add(id);
      return true;
    });
    state.plain = state.plain.filter((id) => !seen.has(id)); // 团队里的不该同时挂在普通列表
    if (!t.mode || (t.mode !== MODES.HUB && t.mode !== MODES.FREE)) t.mode = MODES.HUB;
    if (typeof t.folded !== 'boolean') t.folded = false;
    if (!t.leadId || !seen.has(t.leadId)) electLead(state, t);
  }
  return state;
}

/** 快照：给客户端 UI 渲染用。 */
export function snapshot(state) {
  const conv = (id) => {
    const c = state.conversations[id];
    return c ? { ...c } : null; // 悬空 id 直接不产出，避免 UI 拿到无 id 的空对象
  };
  const approvals = Array.isArray(state.approvals) ? state.approvals.slice(-40) : [];
  return {
    approvals,
    plain: state.plain.map(conv).filter(Boolean),
    teams: state.teams.map((t) => ({
      id: t.id,
      name: t.name,
      folded: t.folded,
      mode: t.mode,
      leadId: t.leadId,
      createdAt: t.createdAt,
      // 主指挥置顶。快照里把 leadId 排到团队首位，其余保持原序。
      // 一处改动让侧边栏 UI 与桌面悬浮条同时生效；不改 t.convIds 本身，
      // 避免动到归属/递补的真实数据。
      convs: t.convIds
        .slice()
        .sort((a, b) => {
          if (a === t.leadId) return -1;
          if (b === t.leadId) return 1;
          return 0;
        })
        .map((id) => {
          const c = conv(id);
          return c ? { ...c, lead: id === t.leadId } : null;
        })
        .filter(Boolean),
    })),
  };
}

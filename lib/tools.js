/**
 * 工具层：conv_teams_* 工具的真实规格 + 实现。
 *
 * 分两层，理由是可测试性：
 *  - TOOL_SPECS：纯数据（name / description / parameters / outputSchema）。
 *    host 层用 @deepseek-ai/dsh-tools 的 defineTool() 把它组装成宿主认识的
 *    ToolDefinition 再 ctx.tools.register()，核心层不 import 宿主包。
 *  - createApi()：每个工具的实现。宿主能力通过参数注入（transport / agents），
 *    缺能力时返回明确的 ok:false + reason，不静默假装成功。
 *
 * 调用者身份（V12）：
 *  宿主 defineTool 的 execute(args, exec) 第二参数带 exec.agent —— 由 agent loop
 *  设置，模型改不了。index.js 把它抽成 callCtx 传给每个 handler。
 *  只有 channel='agent' 的调用受门禁；channel='ui'（浏览器界面，用户本人）与
 *  'internal'（单测 / 插件内部）放行，兼容既有测试与设置面板。
 *
 * parameters 采用 dsh-tools 的 ParameterSchemaSpec 形态：
 * 顶层是「隐式对象」，每个键是一个属性，必填用 required: true。
 */

import * as model from './core/model.js';
import * as router from './core/router.js';
import * as settings from './core/settings.js';

const S = (description) => ({ type: 'string', description });
const SReq = (description) => ({ type: 'string', required: true, description });
const B = (description) => ({ type: 'boolean', description });

/** 输出 schema：统一宽松对象。工具返回值形态多样，严格 schema 只会误伤。 */
const OUT = { type: 'object', additionalProperties: true };

const MODE_ENUM = { type: 'string', enum: ['hub', 'free'], description: 'hub=只经主指挥（硬路由），free=自由互通' };

/**
 * 工具规格表。顺序即模型看到的顺序。
 */
export const TOOL_SPECS = [
  {
    name: 'conv_teams_create_team',
    description: '新建一个对话团队（侧边栏里的分组）。团队只是分组视图，不复制对话本体。',
    parameters: {
      name: S('团队名，缺省按「团队一、团队二」自动编号'),
      mode: MODE_ENUM,
    },
  },
  {
    name: 'conv_teams_rename_team',
    description: '重命名团队。',
    parameters: { teamId: SReq('团队 id'), name: SReq('新名字') },
  },
  {
    name: 'conv_teams_delete_team',
    description: '删除团队。团队里的对话全部回到普通对话列表，对话本体与历史不删。',
    parameters: { teamId: SReq('团队 id') },
  },
  {
    name: 'conv_teams_fold_team',
    description: '展开或折叠侧边栏里的团队区。',
    parameters: { teamId: SReq('团队 id'), folded: B('true=折叠，false=展开，省略则切换') },
  },
  {
    name: 'conv_teams_set_mode',
    description: '设置团队通信拓扑。hub=只经主指挥（程序强制拆成两段，禁止端↔端直连）；free=自由互通。',
    parameters: { teamId: SReq('团队 id'), mode: { ...MODE_ENUM, required: true } },
  },
  {
    name: 'conv_teams_toggle_mode',
    description: '在两档通信拓扑之间切换（右键菜单最下面那一项）。',
    parameters: { teamId: SReq('团队 id') },
  },
  {
    name: 'conv_teams_new_conversation',
    description: '（已停用）插件无法替宿主创建会话；调用返回 uiAction=new-session，提示用户在侧边栏新建后自动归档。',
    parameters: { name: S('对话名'), model: S('模型 id') },
  },
  {
    name: 'conv_teams_new_conversation_in_team',
    description: '（已停用）插件无法替宿主创建会话；返回 uiAction=new-session，让用户点侧边栏「新会话」后自动归档。',
    parameters: { teamId: SReq('团队 id'), name: S('对话名'), model: S('模型 id') },
  },
  {
    name: 'conv_teams_move_in',
    description: '把一个已有对话移入团队。移入后若团队还没有主指挥，它就是主指挥。',
    parameters: { teamId: SReq('团队 id'), convId: SReq('对话 id（DSH sessionId）') },
  },
  {
    name: 'conv_teams_move_out',
    description: '把对话移出团队，回到普通对话列表。',
    parameters: { teamId: SReq('团队 id'), convId: SReq('对话 id') },
  },
  {
    name: 'conv_teams_move_to',
    description: '把对话移动到另一个团队；targetTeamId 省略或为空表示移回普通对话列表。',
    parameters: { teamId: SReq('当前团队 id'), convId: SReq('对话 id'), targetTeamId: S('目标团队 id，空=普通列表') },
  },
  {
    name: 'conv_teams_forget_conversation',
    description: '移除一条分组记录（不删除宿主里的会话）。用于清理宿主里已不存在、点开报错的对话。',
    parameters: { convId: SReq('对话 id') },
  },
  {
    name: 'conv_teams_rename_conversation',
    description: '给对话改一个「插件内显示名」。只改本插件的 teams.json（团队分组视图与消息署名），不会改宿主原生会话标题；官方列表里的名字保持原样。',
    parameters: { convId: SReq('对话 id'), name: SReq('新名字') },
  },
  {
    name: 'conv_teams_set_model',
    description: '给单个对话切换模型。传了 provider 才会真正让宿主切模型，否则只更新分组记录。',
    parameters: {
      convId: SReq('对话 id'),
      model: SReq('模型 id'),
      provider: S('provider 路由名，如 deepseek；不传则只记录不切换'),
    },
  },
  {
    name: 'conv_teams_set_lead',
    description: '指定团队的主指挥（右键换人）。旧主指挥自动降为普通对话。',
    parameters: { teamId: SReq('团队 id'), convId: SReq('对话 id') },
  },
  {
    name: 'conv_teams_whoami',
    description: '回答「我是谁」：返回当前调用这条工具的对话 id、真实名字、所属团队、是不是主指挥。别再从 list_sessions 里靠「哪条 busy」猜自己。',
    parameters: {},
  },
  {
    name: 'conv_teams_move_in_batch',
    description: '批量把多个已有对话移入同一团队（或按名字引用团队）。一次传入 convIds 数组，逐条返回成功/跳过/失败，部分成功不回滚。移入后若团队还没有主指挥，第一个成功移入的就是主指挥。',
    parameters: {
      teamId: SReq('目标团队 id 或团队名（支持名字/别名，不必固化随机 id）'),
      convIds: { type: 'array', required: true, description: '要移入的对话 id（DSH sessionId）数组，最多 100 条' },
    },
  },
  {
    name: 'conv_teams_resolve_team',
    description: '按团队名或旧引用解析出当前稳定的团队 id。当提示词/文档里固化了旧 teamId、或只记得团队名时用这个，避免「团队不存在」。',
    parameters: { team: SReq('团队 id 或团队名（支持去空格、大小写不敏感、唯一名字前缀、team:名字）') },
  },
  {
    name: 'conv_teams_outbox',
    description: '发件箱：查我（本插件）派出去的消息台账，含 messageId / 从谁到谁 / 摘要 / 状态 / 是否已处理。正常发送都会留痕，不只记异常。默认只列当前对话派出去的（模型侧按可信 callerId 过滤）；传 all:true 看团队全量（排障用）。',
    parameters: {
      limit: { type: 'number', description: '返回条数，默认 30' },
      status: S('按状态过滤：delivered/queued/parked/failed/received/done。queued=已进对方 next-turn 但对方正忙、还没读到'),
      all: { type: 'boolean', description: 'true=返回团队全部消息（含别人发来的）；默认 false 只列当前调用者派出去的' },
    },
  },
  {
    name: 'conv_teams_message_status',
    description: '按 messageId 查一条消息的送达与处理状态。区分「还在想（已送达未处理）」「没收到（暂存/失败）」「已处理（对方 ack）」。',
    parameters: { messageId: SReq('发消息时返回的 messageId') },
  },
  {
    name: 'conv_teams_ack',
    description: '静默回执：确认「已收到 / 已处理」一条消息。回执写入台账后，会把一条「已处理」的静默确认写回原消息发送方的上下文（inject，不唤醒对方）；不会把确认写回给你自己。对方说「无需回复」时用这个，不要再发一条 send 把对方白白唤醒一轮。',
    parameters: {
      messageId: S('要确认的 messageId；与 replyTo 二选一，都不填则报错'),
      status: { type: 'string', enum: ['received', 'done', 'failed'], description: 'received=收到；done=已处理；failed=处理失败' },
      note: S('一句话备注（可选）'),
      replyTo: S('（回执约定用）原派活消息的 messageId。填了它就能按 replyTo 关联原消息，不必再单独记 messageId；与 messageId 同时填时以 replyTo 为准'),
    },
  },
  {
    name: 'conv_teams_send',
    description: '给同一团队里的另一个对话发一条结论。发送方身份由宿主自动识别（exec.agent.id），不信任参数里的 from：模型侧调用时 from 一律被覆盖成真实调用者，填别的会被记为伪造尝试。正文有长度上限，超长直接拒绝。',
    parameters: {
      teamId: SReq('团队 id'),
      from: S('（已忽略）发送方对话 id。模型侧由宿主身份覆盖；只有界面/内部调用才用它'),
      to: SReq('接收方对话 id'),
      text: SReq('一条结论的正文，不是完整会话；超过上限会被拒绝，请先自行摘要'),
      replyTo: S('（回执时用）回执针对的原消息 messageId。填了它，对方派的那条活会自动标记为「对方已回执」，无需再单独调用 ack'),
      urgent: B('紧急插话：true 时走宿主 next-step 通道，对方当前轮的下一个步骤就能看到（不打断它正在做的事，但会改变它的下一步计划）。用于追问、纠偏、紧急同步；派长任务不要用，派活请留空走默认的 next-turn'),
    },
  },
  {
    name: 'conv_teams_settings',
    description: '读写插件设置（20 个布尔开关 + 4 个取值项；其中 3 个开关明确未实现）。toggle 翻转一个，set 批量赋值。模型侧只允许读，写操作需在界面上进行。',
    parameters: {
      toggle: S('要翻转的开关 key'),
      set: { type: 'object', additionalProperties: true, description: '批量设置：{ key: boolean }' },
    },
  },
  {
    name: 'conv_teams_list_sessions',
    description: '列出宿主当前活着的对话（sessionId + 是否忙），用于决定把哪个对话移进团队。',
    parameters: {},
  },
  {
    name: 'conv_teams_approval_pending',
    description: '列出当前等着主指挥裁决的审批请求（工作区外修改被宿主拦下的那些）。主指挥用这个看该处理哪一条。',
    parameters: {},
  },
  {
    name: 'conv_teams_approval_decide',
    description: '以主指挥身份批准或拒绝一条审批请求。批准只对这一次操作生效（allowed-once），不会放宽后续动作。',
    parameters: {
      ticketId: SReq('审批 id（形如 #a1b2c3，来自审批请求消息或 conv_teams_approval_pending）'),
      decision: { type: 'string', enum: ['allow', 'deny'], required: true, description: 'allow=放行这一次；deny=拒绝' },
      note: S('一句话理由。会记进审批日志，用户能看见你为什么这么判'),
    },
  },
  {
    name: 'conv_teams_approval_log',
    description: '查看最近的审批流水：谁请求的、什么工具、主指挥怎么判、耗时多少。',
    parameters: { limit: { type: 'number', description: '返回条数，默认 20' } },
  },
  {
    name: 'conv_teams_snapshot',
    description: '读取完整的团队视图快照（团队、成员、主指挥、模式、设置、投递统计），给客户端 UI 或模型自己看。',
    parameters: {},
  },
];

export const TOOL_NAMES = TOOL_SPECS.map((t) => t.name);

/**
 * 调用者上下文。
 *
 * 宿主 defineTool 的 execute(args, exec) 里，exec.agent 由 agent loop 设置，
 * 是模型改不了的身份。index.js 把它抽成 callCtx 传进来；web.js 的 /action
 * 用 channel='ui'；单测直接调 api 时没有第二参数，按 internal 处理。
 *
 * 三条通道的权限不同：
 *  - agent  ：模型侧调用，不可信。身份缺失时高危操作一律 fail-closed。
 *  - ui     ：浏览器设置面板，用户本人点的，放行（但要过 /action 的 token）。
 *  - internal：插件内部 / 单元测试，放行，保持既有行为。
 */
export function normalizeCaller(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const channel = (c.channel === 'agent' || c.channel === 'ui') ? c.channel : 'internal';
  const callerId = typeof c.callerId === 'string' && c.callerId.trim() ? c.callerId.trim() : '';
  return { channel, callerId, callId: typeof c.callId === 'string' ? c.callId : '' };
}

/** 一条伪造/越权尝试的审计记录（最近 50 条，随 teams.json 落盘）。 */
export function audit(state, entry) {
  if (!Array.isArray(state.audit)) state.audit = [];
  state.audit.push({ at: Date.now(), ...entry });
  if (state.audit.length > 50) state.audit.splice(0, state.audit.length - 50);
}

/** 消息正文的硬上限，超过直接拒绝而不是悄悄塞进目标对话。 */
export const HARD_TEXT_LIMIT = 8000;

/**
 * 名字回退（阻塞级 2）：用户自定义名 > 宿主标题 > 短 id。
 * 绝不把裸 36 位 UUID 当「名字」署名——那是用户看到「五个成员全空、
 * 回执署名是裸 sessionId」的根因之一。runtime 的 refreshTitles 会把真名
 * 异步写进 state.conversations[id].title，这里再加一层兜底，双保险。
 */
function nameOf(state, id) {
  const rec = state?.conversations?.[id] || {};
  const name = String(rec.name || rec.title || '').trim();
  if (name) return name;
  const s = String(id || '');
  return s.length > 16 ? `${s.slice(0, 16)}…` : (s || '未命名对话');
}

/**
 * @param {object} opts
 * @param {object} opts.state      model.createState() 的结果
 * @param {object} opts.config     已解析 config
 * @param {object} [opts.transport] lib/core/transport.js 的实例；缺省则发消息直接报错
 * @param {object} [opts.host]     宿主能力：{ createSession, selectModel, listSessions }
 * @param {()=>void} [opts.onChange] 任何状态变更后调用（host 层用来触发落盘 + 通知 UI）
 */
export function createApi({ state, config, transport = null, host = {}, onChange = null, broker = null, rail = null, statusOf = null } = {}) {
  // 设置要落盘：以前只改内存里的 userSettings，重启回到 config 默认，
  // 用户「关了又开」的现象就是这么来的。state.settings 是唯一的用户值来源。
  const userSettings = { ...(config.settings || {}), ...(state.settings || {}) };
  const softLimit = config.softLimit ?? 800;
  const hardLimit = Number.isFinite(config.hardTextLimit) && config.hardTextLimit > 0
    ? config.hardTextLimit : HARD_TEXT_LIMIT;
  const defaultMode = config.newTeamDefaultMode || settings.NEW_TEAM_DEFAULT_MODE;

  const touch = () => {
    try { state.settings = { ...userSettings }; } catch { /* 只读 state 时忽略 */ }
    try { onChange?.(); } catch { /* 落盘失败不影响工具结果 */ }
    // 悬浮条联动：设置项 railBridge 直接控制运行时开关（关掉后 push 全变 no-op）。
    try { rail?.setEnabled(userSettings.railBridge !== false && userSettings.rail !== false); } catch { /* noop */ }
    // 成员/主指挥/团队视图变更后推一帧，让桌面悬浮条跟着刷新。
    // 未启动悬浮条时 pushState 内部静默失败，不影响这里。
    // statusOf 让状态环在这帧就是真实的（成员变更/换主指挥当下即对）。
    try { rail?.pushState(model.snapshot(state), statusOf ? { statusOf } : undefined); } catch { /* noop */ }
  };

  /**
   * 0.21.0：裁决归因静默回写。
   *
   * 宿主对任何 rejected 都只写一句通用文案「the user rejected」，请求方成员
   * 看不出是界面上的人拒绝、还是团队主指挥代批拒绝。台账里其实有 decidedBy /
   * 票号 / 实参来源，但成员看不到。裁决成功后，把事实静默 inject 回请求方
   * 上下文（不唤醒），归因闭环。deliverSilent 内部会加「静默回执 · 不需回复」
   * 头与 [meta]，不会被当成某个具体的人发的普通消息。
   *
   * 绝不改变裁决结果：成员没打开（parked）或宿主不支持 inject（failed）时，
   * 只把状态记进返回值，台账仍可查，不阻塞、不回滚 decide。
   * @param {object} ticket broker.decide 返回的已裁决票（含 id/decidedBy/decision/ms/argsSource...）
   * @param {string} decision 'allow' | 'deny'
   * @returns {Promise<{status:string, reason?:string}>}
   */
  const writeAttribution = async (ticket, decision) => {
    if (!transport || typeof transport.deliverSilent !== 'function') {
      return { status: 'skipped', reason: '宿主未提供静默投递能力' };
    }
    const to = String(ticket?.convId || '');
    if (!to) return { status: 'skipped', reason: '票里没有请求方会话 id' };
    const allowed = decision === 'allow';
    const verdict = allowed ? '批准' : '拒绝';
    const by = String(ticket?.decidedBy || 'lead');
    const ms = Number(ticket?.ms);
    const dur = Number.isFinite(ms) && ms >= 0 ? `${(ms / 1000).toFixed(2)}s` : '未知';
    const src = String(ticket?.argsSource || 'none');
    const argsLine = ticket?.argsProvided
      ? `依据：实参已提供（argsSource=${src}，完整 command 见主指挥票 #${ticket.id}）。`
      : '依据：实参未提供，主指挥按口径保守处理。';
    const reasonLine = String(ticket?.note || '').trim()
      ? `理由：${String(ticket.note).slice(0, 300)}`
      : '';
    // 0.22.0：结构化 cwd 一并回写。票里的 cwd 由实参 workdir 兜底回填，
    // 请求方从此能读到工作目录，不必再从主指挥 note 的自然语言里挖。
    const cwd = String(ticket?.cwd || '').slice(0, 400);
    const cwdLine = cwd ? `工作目录：${cwd}` : '';
    const text = [
      `[审批裁决] 你的提权请求（工具 ${String(ticket?.toolName || '')}）已由主指挥裁决为「${verdict}」。`,
      `票号 #${String(ticket?.id || '')}，decidedBy=${by}，耗时 ${dur}；${argsLine}`,
      '这不是界面上的人为裁决，是团队主指挥代批。',
      ...(reasonLine ? [reasonLine] : []),
      ...(cwdLine ? [cwdLine] : []),
    ].join('\n');
    try {
      return await transport.deliverSilent({
        to,
        text,
        meta: {
          from: 'approval', fromName: '对话团队', to,
          teamId: String(ticket?.teamId || ''), teamName: String(ticket?.teamName || ''),
          messageId: `approval-${String(ticket?.id || '')}`,
          replyTo: String(ticket?.callId || ''),
          leg: 'silent-ack', ticketId: String(ticket?.id || ''), verdict, decidedBy: by,
          cwd,
        },
      });
    } catch (error) {
      return { status: 'failed', reason: String(error) };
    }
  };

  /**
   * 开关必须真的拦住功能，否则「插件设置里关掉」就是装饰。
   * 这里读的是 resolve 后的状态：前置关闭导致 disabled 时，on 也不算数。
   */
  const feature = (key) => {
    const r = settings.resolve(userSettings)[key];
    return !!r && r.on && !r.disabled;
  };

  /** 模型侧「谁在调用」的门禁。返回 null 表示放行，否则是可直接返回的错误对象。 */
  const gate = (call, action, { needIdentity = true } = {}) => {
    if (call.channel !== 'agent') return null;
    if (needIdentity && !call.callerId) {
      audit(state, { action, reason: 'no-identity', channel: call.channel });
      return { ok: false, reason: `宿主没有提供调用者身份，无法核实「${action}」的权限，已拒绝（fail-closed）` };
    }
    return null;
  };

  /** 这三个操作属于用户所有权，模型侧一律不许做（一次 set_lead 就能夺权）。 */
  const USER_ONLY = new Set(['conv_teams_set_lead', 'conv_teams_delete_team', 'conv_teams_settings_write']);
  const userOnly = (call, action) => {
    if (call.channel !== 'agent') return null;
    audit(state, { action, reason: 'user-only', callerId: call.callerId, channel: call.channel });
    return { ok: false, reason: `「${action}」属于用户所有权，只能在界面上操作；模型侧调用已拒绝。这是刻意的安全边界。` };
  };

  const api = {
    conv_teams_create_team: async (p = {}) => {
      if (!feature('teamCrud')) return { ok: false, reason: '「新建 / 重命名 / 折叠 / 删除团队」已在插件设置中关闭' };
      const teamId = model.createTeam(state, { name: p.name, mode: p.mode || defaultMode });
      touch();
      return { ok: true, teamId, mode: model.teamById(state, teamId)?.mode };
    },

    conv_teams_rename_team: async (p) => {
      if (!feature('teamCrud')) return { ok: false, reason: '「新建 / 重命名 / 折叠 / 删除团队」已在插件设置中关闭' };
      const name = String(p.name ?? '').trim();
      if (!name) return { ok: false, reason: '团队名不能为空' };
      const ok = model.renameTeam(state, p.teamId, name);
      if (ok) touch();
      return { ok, teamId: p.teamId, name: p.name };
    },

    conv_teams_delete_team: async (p, call) => {
      const denied = userOnly(call, '删除团队');
      if (denied) return denied;
      if (!feature('teamCrud')) return { ok: false, reason: '「新建 / 重命名 / 折叠 / 删除团队」已在插件设置中关闭' };
      const ok = model.deleteTeam(state, p.teamId);
      if (ok) touch();
      return { ok, teamId: p.teamId, note: ok ? '团队已删除，成员对话已回到普通列表' : '团队不存在' };
    },

    conv_teams_fold_team: async (p) => {
      if (!feature('teamCrud')) return { ok: false, reason: '「新建 / 重命名 / 折叠 / 删除团队」已在插件设置中关闭' };
      const ok = model.foldTeam(state, p.teamId, p.folded);
      if (ok) touch();
      return { ok, folded: model.teamById(state, p.teamId)?.folded };
    },

    conv_teams_set_mode: async (p) => {
      const ok = model.setMode(state, p.teamId, p.mode);
      if (ok) touch();
      return { ok, mode: model.teamById(state, p.teamId)?.mode, label: model.MODE_LABEL[model.teamById(state, p.teamId)?.mode] };
    },

    conv_teams_toggle_mode: async (p) => {
      const mode = model.toggleMode(state, p.teamId);
      if (mode === null) return { ok: false, reason: '团队不存在' };
      touch();
      return { ok: true, mode, label: model.MODE_LABEL[mode] };
    },

    // 宿主没给插件「创建会话」的接口。以前这里用 agents.create 硬造一个，
    // 前端会话列表不认，点开就是「这个对话不在当前实例列表里」——现在如实拒绝。
    conv_teams_new_conversation: async () => ({
      ok: false,
      uiAction: 'new-session',
      reason: '插件不能替宿主创建会话：宿主建的会话要挂到工作区、还要有标题投影，否则侧边栏根本不列它。请在侧边栏点「新会话」，再用 conv_teams_move_in 移入团队。',
    }),

    conv_teams_new_conversation_in_team: async (p = {}) => {
      if (!feature('newConvInTeam')) return { ok: false, reason: '「团队内直接新建对话」已在插件设置中关闭' };
      const t = model.teamById(state, p.teamId);
      if (!t) return { ok: false, reason: '团队不存在' };
      return {
        ok: false,
        uiAction: 'new-session',
        teamId: p.teamId,
        reason: '插件不能替宿主创建会话。请在侧边栏点「新会话」，或右键团队 →「新建对话到此团队」，插件会自动把新会话放进这个团队。',
      };
    },

    conv_teams_forget_conversation: async (p) => {
      const ok = model.forgetConversation(state, p.convId);
      if (ok) touch();
      return { ok, convId: p.convId, note: ok ? '已移除这条分组记录（宿主里的会话文件没动）' : '没有这条记录' };
    },

    conv_teams_move_in: async (p) => {
      if (!feature('convMove')) return { ok: false, reason: '「移入 / 移出 / 移动对话」已在插件设置中关闭' };
      if (!state.conversations[p.convId]) model.adoptConversation(state, { id: p.convId });
      const ok = model.moveIn(state, p.teamId, p.convId);
      if (ok) touch();
      return { ok, teamId: p.teamId, convId: p.convId, leadId: model.teamById(state, p.teamId)?.leadId };
    },

    conv_teams_move_out: async (p) => {
      if (!feature('convMove')) return { ok: false, reason: '「移入 / 移出 / 移动对话」已在插件设置中关闭' };
      const ok = model.moveOut(state, p.teamId, p.convId);
      if (ok) touch();
      return { ok, convId: p.convId, note: ok ? '对话已回到普通列表，本体与历史未动' : '对话不在该团队' };
    },

    conv_teams_move_to: async (p) => {
      // 描述里写的是「省略或为空表示移回普通列表」，那就必须接受空串/空白串，
      // 否则 UI 传 '' 时会被 teamById('') 判成「团队不存在」而静默失败。
      const rawTarget = p.targetTeamId;
      const target = (rawTarget === undefined || rawTarget === null || String(rawTarget).trim() === '')
        ? null
        : rawTarget;
      if (target !== null && target === p.teamId) {
        return { ok: false, reason: '目标团队就是当前团队，无需移动' };
      }
      if (!feature('convMove')) return { ok: false, reason: '「移入 / 移出 / 移动对话」已在插件设置中关闭' };
      const ok = model.moveTo(state, p.teamId, p.convId, target);
      if (ok) touch();
      return { ok, convId: p.convId, targetTeamId: target, note: ok ? '' : '对话不存在，或目标团队无效' };
    },

    conv_teams_rename_conversation: async (p) => {
      if (!feature('convRename')) return { ok: false, reason: '「对话自定义命名」已在插件设置中关闭' };
      const name = String(p.name ?? '').trim();
      if (!name) return { ok: false, reason: '对话名不能为空' };
      const ok = model.renameConversation(state, p.convId, name);
      if (ok) touch();
      return { ok, convId: p.convId, name: p.name };
    },

    conv_teams_set_model: async (p) => {
      if (!feature('convModel')) return { ok: false, reason: '「每个对话切换模型」已在插件设置中关闭' };
      // 对话可能还没登记进模型（比如宿主刚启动的会话），先补登记再切
      if (!state.conversations[p.convId]) model.adoptConversation(state, { id: p.convId });
      const known = state.conversations[p.convId];
      if (!known) return { ok: false, reason: '对话不存在' };
      const prev = known.model || '';

      // 只记录、不切宿主。ok:true 与「没切成」同时出现是自相矛盾。
      // 改成 ok:false + applied:false，让调用方一眼看出这次没有生效。
      if (!p.provider) {
        model.setModel(state, p.convId, p.model);
        touch();
        return {
          ok: false,
          applied: false,
          recorded: true,
          convId: p.convId,
          model: p.model,
          reason: '只更新了分组记录；未传 provider，宿主模型没有切换。若确实要切模型请补 provider。',
        };
      }

      if (typeof host.selectModel !== 'function') {
        return { ok: false, convId: p.convId, model: prev, applied: false, reason: '宿主未提供切换模型能力' };
      }

      // 顺序很重要：先让宿主切，成功后才写记录。
      // 反过来会出现「侧边栏显示已换模型、对话实际还在用旧模型」的假状态。
      const r = await host.selectModel({ convId: p.convId, provider: p.provider, model: p.model });
      if (!r?.ok) {
        return {
          ok: false,
          convId: p.convId,
          model: prev,
          applied: false,
          reason: r?.reason || '宿主拒绝切换模型（记录未改，避免显示与实际不一致）',
        };
      }
      model.setModel(state, p.convId, p.model);
      touch();
      return { ok: true, convId: p.convId, model: p.model, applied: true, reason: '' };
    },

    conv_teams_set_lead: async (p, call) => {
      // 模型侧一次 set_lead 就能让任意对话当上主指挥，进而自己批自己。
      // 换主指挥是用户所有权，界面/内部通道才放行。
      const denied = userOnly(call, '更换主指挥');
      if (denied) return denied;
      if (!feature('teamCrud')) return { ok: false, reason: '「新建 / 重命名 / 折叠 / 删除团队」已在插件设置中关闭' };
      const ok = model.setLead(state, p.teamId, p.convId);
      if (ok) touch();
      return { ok, teamId: p.teamId, leadId: model.teamById(state, p.teamId)?.leadId };
    },

    /** 「我是谁」：宿主身份是唯一可信来源，不靠 busy 猜。 */
    conv_teams_whoami: async (_p, call) => {
      if (call.channel !== 'agent') {
        return { ok: true, channel: call.channel, sessionId: '', note: '这是界面/内部调用，没有「当前对话」身份；模型侧调用才返回 sessionId。' };
      }
      if (!call.callerId) {
        return { ok: false, reason: '宿主没有提供 exec.agent.id，无法确认身份' };
      }
      const teams = state.teams.filter((t) => (t.convIds || []).includes(call.callerId)).map((t) => ({
        teamId: t.id, teamName: t.name, mode: t.mode, isLead: t.leadId === call.callerId, leadId: t.leadId,
      }));
      return {
        ok: true,
        channel: 'agent',
        sessionId: call.callerId,
        name: nameOf(state, call.callerId),
        teams,
        isLead: teams.some((t) => t.isLead),
        note: teams.length ? '' : '当前对话不属于任何团队，可以调用 conv_teams_create_team / conv_teams_move_in 加入。',
      };
    },

    /** 按名字 / 旧 id 解析出当前稳定团队 id。 */
    conv_teams_resolve_team: async (p) => {
      const t = model.resolveTeam(state, p.team);
      if (!t) return { ok: false, reason: `找不到团队「${p.team}」。可用团队的当前 id、团队名、team:名字、或唯一名字前缀。` };
      return {
        ok: true, teamId: t.id, name: t.name, stableRef: t.stableRef || t.name,
        mode: t.mode, members: (t.convIds || []).length, leadId: t.leadId || null,
        note: 'stableRef 是由团队名派生的稳定引用，写进提示词/文档比随机 id 可靠。',
      };
    },

    /** 新增功能 #11：批量把多个已有对话移入同一团队，逐条回报，部分成功不回滚。 */
    conv_teams_move_in_batch: async (p) => {
      if (!feature('convMove')) return { ok: false, reason: '「移入 / 移出 / 移动对话」已在插件设置中关闭' };
      const ids = Array.isArray(p.convIds) ? p.convIds : [];
      if (!ids.length) return { ok: false, reason: 'convIds 为空：传一个要移入的对话 id 数组（最多 100 条）' };
      if (ids.length > 100) return { ok: false, reason: 'convIds 超过 100 条，请分批移入' };
      const r = model.moveInBatch(state, p.teamId, ids);
      if (r.ok && r.added > 0) touch();
      return r;
    },

    /**
     * 发件箱。正常派活也留痕，不只记伪造/越权。
     * 只存元数据 + 160 字摘要（正文不落盘，teams.json 不当消息库）。
     */
    conv_teams_outbox: async (p = {}, call) => {
      const limit = Number(p.limit) || 30;
      const status = String(p.status || '').trim();
      // 「查我派出去的」默认只返回 from === 当前调用者。旧版返回团队全量，
      // 把别人发给我的来信也混进来，主指挥无法区分「我派的」和「发给我的」。
      // 模型侧有可信 callerId 时按它过滤；显式传 all:true 可看团队全量（排障用）。
      const all = p.all === true || call?.channel !== 'agent';
      const mine = call?.channel === 'agent' ? (call.callerId || '') : '';
      const messages = model.outboxOf(state, { limit, status, from: all ? '' : mine });
      return {
        ok: true,
        count: messages.length,
        scope: all ? 'all' : 'mine',
        messages,
        note: '默认只列当前对话派出去的消息；传 all:true 看团队全量（含别人发来的）。每条只有元数据和正文前 160 字摘要，完整正文不在 teams.json 里。status: delivered=已进目标 / queued=进了对方 next-turn 但本轮未读完 / parked=暂存未送达 / failed=失败；channel: steer=走 next-step（当前轮内可见）/ followup=走 next-turn（等本轮结束）；demoted 非空=要求了 urgent 但回落 followup，不算插话成功；ackStatus: received/done/failed=对方已回执。',
      };
    },

    /** 区分「已送达未处理 / 暂存未收到 / 已处理」。 */
    conv_teams_message_status: async (p) => {
      const rec = model.findMessage(state, p.messageId);
      if (!rec) return { ok: false, reason: `发件箱里没有 messageId「${p.messageId}」` };
      const replies = model.repliesOf(state, rec.messageId).map((m) => ({
        messageId: m.messageId, from: m.from, fromName: m.fromName,
        preview: String(m.preview || ''), at: m.at, status: m.status,
      }));
      let phase = 'unknown';
      if (rec.ackStatus) phase = rec.ackStatus === 'done' ? '已处理' : (rec.ackStatus === 'failed' ? '对方处理失败' : '对方已收到');
      else if (replies.length) phase = '对方已回执（replyTo 关联）';
      else if (rec.status === 'delivered') phase = '已送达、对方还没回执';
      else if (rec.status === 'parked') phase = '暂存、对方未收到';
      else if (rec.status === 'failed') phase = '投递失败';
      return {
        ok: true,
        messageId: rec.messageId,
        status: rec.status,
        ackStatus: rec.ackStatus || '',
        ackNote: rec.ackNote || '',
        phase,
        from: rec.from, fromName: rec.fromName, to: rec.to, toName: rec.toName,
        teamName: rec.teamName, at: rec.at, deliveredAt: rec.deliveredAt || 0, ackedAt: rec.ackedAt || 0,
        channel: rec.channel || '',
        demoted: rec.demoted || '',
        replyCount: replies.length,
        replies,
        note: 'phase 是人话版状态：已送达 ≠ 已处理。channel=steer 表示走 next-step（对方当前轮内可见），followup 表示走 next-turn（等本轮结束）；demoted 非空表示要求了 urgent 但回落了。对方回执有两条路——带 replyTo 的回执消息会自动关联，或对方调 conv_teams_ack；都能让这条从「已送达」流转到「已回执/已处理」。',
      };
    },

    /**
     * 「无需回复」不该再发一条把对方唤醒。ack 改台账，并把静默确认
     * inject 进原消息发送方上下文（不唤醒）；不是「不投递任何消息」。
     * 如需把确认写进对方上下文但不唤醒，用 transport.deliverSilent（inject/send(false)）。
     */
    conv_teams_ack: async (p, call) => {
      const status = String(p.status || 'received');
      if (!['received', 'done', 'failed'].includes(status)) {
        return { ok: false, reason: 'status 只能是 received / done / failed' };
      }
      // 0.19.0：回执约定允许只带 replyTo（=原派活 messageId）。以前 schema
      // 没有 replyTo 参数，模型照约定传了却被静默丢弃 → ok:true 但没关联，
      // 比报错更难发现。现在 replyTo 与 messageId 都接受：replyTo 优先，
      // 二者都没有则明确报错，不再"假成功"。
      const replyTo = String(p.replyTo || '').trim();
      const messageId = String(p.messageId || '').trim();
      const linkedBy = replyTo ? 'replyTo' : (messageId ? 'messageId' : '');
      if (!linkedBy) {
        return { ok: false, reason: 'messageId 与 replyTo 至少要填一个（回执约定里填 replyTo 即可）' };
      }
      const targetId = replyTo || messageId;
      const rec = model.ackMessage(state, targetId, status, p.note || '');
      if (!rec) return { ok: false, reason: `发件箱里没有 messageId「${targetId}」（按 ${linkedBy} 关联），无法回执` };
      touch();
      // 静默确认的目标必须是「原消息的发送方」（rec.from），不是回执人自己
      // （rec.to）。旧代码发给 rec.to，等于回执人给自己发一条「你已回执」，
      // 既占自己一轮，又让真正需要知道「已处理」的发送方什么也收不到。
      // 带 meta（含 messageId/teamId/from/replyTo），可追溯来源。
      let silent = { status: 'skipped' };
      const ackTarget = rec.from || '';
      if (transport && ackTarget) {
        try {
          silent = await transport.deliverSilent({
            to: ackTarget,
            text: `消息 ${rec.messageId} 已由接收方标记「${status}」。${String(p.note || '').slice(0, 160)}`,
            meta: {
              from: rec.to || '', fromName: rec.toName || '', to: ackTarget,
              teamId: rec.teamId || '', teamName: rec.teamName || '',
              messageId: `ack-${rec.messageId}`, replyTo: rec.messageId,
            },
          });
        } catch { silent = { status: 'failed' }; }
      }
      return {
        ok: true, messageId: rec.messageId, ackStatus: rec.ackStatus, ackedAt: rec.ackedAt,
        linkedBy, replyTo: replyTo || rec.messageId,
        silent,
        note: `已按 ${linkedBy} 关联并记账（原消息 ${rec.messageId}）；`
          + (silent.status === 'delivered'
            ? '已静默写入对方上下文（未唤醒对方）。'
            : '对方未打开，未写入其上下文，消息状态已如实更新。'),
      };
    },

    /**
     * 发一条结论 → 真投递。
     * hub 档由 router 强制拆两段；跨团队直接拒绝。
     *
     * V12：发送方身份不再信任参数。agent 通道一律用宿主给的 callerId 覆盖
     * p.from，并记下伪造尝试；同时正文带齐 from/teamId/messageId 元数据，
     * 超长直接拒绝而不是把 5KB 提示词塞进目标对话。
     */
    conv_teams_send: async (p, call) => {
      if (!feature('messaging')) {
        return { ok: false, reason: '「对话之间互发消息」已在插件设置中关闭' };
      }
      const t = model.teamById(state, p.teamId);
      if (!t) return { ok: false, reason: '团队不存在' };

      const noId = gate(call, '发送消息');
      if (noId) return noId;

      // 身份归一：模型侧用宿主身份，界面/内部调用沿用参数（兼容既有 UI 与单测）。
      let from = p.from;
      let spoof = null;
      if (call.channel === 'agent') {
        from = call.callerId;
        if (p.from && p.from !== call.callerId) {
          spoof = { claimed: String(p.from), real: call.callerId };
          audit(state, { action: 'conv_teams_send', reason: 'from-spoof', ...spoof, teamId: p.teamId });
        }
      }
      if (!from) return { ok: false, reason: '缺少发送方对话 id' };

      // 空消息不能发：它会真的 followup 到目标对话并把它唤醒，白烧一次模型调用。
      const body = String(p.text ?? '').trim();
      if (!body) return { ok: false, reason: '消息内容为空，没有发送' };
      // 硬上限：以前 softLimit 只打 tooLong 标记，5KB 提示词能一条塞进去。
      if (body.length > hardLimit) {
        return {
          ok: false, reason: `正文 ${body.length} 字，超过上限 ${hardLimit} 字，没有发送。请先自行摘要成一条结论再发。`,
          length: body.length, hardLimit,
        };
      }

      const r = router.route(state, p.teamId, from, p.to);
      if (!r.ok) return r;

      if (!transport) {
        return { ok: false, mode: r.mode, segments: r.segments, reason: '插件未接入宿主运行时，消息没有投递通道' };
      }
      if (!transport.hasRegistry()) {
        return { ok: false, mode: r.mode, segments: r.segments, reason: '宿主未提供 ctx.agents，无法把消息送给另一个对话' };
      }

      const fromName = nameOf(state, from);
      const leadName = t.leadId ? nameOf(state, t.leadId) : '';
      const messageId = `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const payload = router.makeConclusion({ source: from, name: fromName, text: body, softLimit });
      // conclusionOnly 以前是空开关（只有定义、没有任何读取）。
      // 开着 = 只送结论正文；关掉 = 附一段可机器解析的上下文（团队/拓扑/来源/
      // 长度），让收件方不必先调 snapshot 反查。这就是 README 里写的「附带更多上下文」。
      const context = feature('conclusionOnly') ? null : {
        teamId: t.id, teamName: t.name, mode: r.mode,
        source: from, sourceName: fromName, messageId,
        length: body.length, tooLong: payload.tooLong, softLimit,
        at: new Date().toISOString(),
      };

      const deliveries = [];
      for (const seg of r.segments) {
        const toName = nameOf(state, seg.to);
        const relayToName = seg.relayTo ? nameOf(state, seg.relayTo) : '';

        // 「目标忙时排队」关掉后，忙的目标直接拒绝，不能悄悄排进 next-turn。
        if (!feature('busyQueue') && transport.statusOf(seg.to) === 'busy') {
          deliveries.push({ ...seg, toName, status: 'failed', reason: '目标正忙，且「目标忙时排队」已关闭' });
          continue;
        }

        const res = await transport.deliver({
          to: seg.to,
          from,
          fromName,
          relay: seg.relay,
          relayByName: seg.relay ? leadName : '',
          leg: seg.leg || '',
          relayToName,
          mode: r.mode,
          text: payload.text,
          context,
          // A：urgent → steer（next-step，当前轮内可见）；默认 followup（next-turn）。
          // 由模型按语义选择：追问/纠偏/紧急同步用 urgent，派长任务不要用。
          delivery: p.urgent ? 'steer' : 'auto',
          urgent: !!p.urgent,
          // 结构化元数据：收件方回信不必再调 snapshot 反查 id
          meta: { teamId: t.id, teamName: t.name, messageId, from, fromName, to: seg.to, toName, leg: seg.leg || '', mode: r.mode, replyTo: p.replyTo || '' },
        });
        deliveries.push({ ...seg, toName, ...res });
      }

      const delivered = deliveries.filter((d) => d.status === 'delivered');
      // D：queued = 已进宿主 next-turn，但对方正忙、还没读到。它属于「投递流程成功」，
      // 但不是 delivered——单列一档，避免又把「排队」说成「已读」。
      const queued = deliveries.filter((d) => d.status === 'queued');
      const accepted = [...delivered, ...queued];
      const parked = deliveries.filter((d) => d.status === 'parked');
      const failed = deliveries.filter((d) => d.status === 'failed');

      // 正常派活也留痕。只记元数据 + 正文前 160 字摘要，
      // 正文全文不写进 teams.json（不让状态文件变成消息库）。
      try {
        const outboxStatus = failed.length ? 'failed' : (parked.length ? 'parked' : (queued.length ? 'queued' : 'delivered'));
        // deliveredAt 必须在这里（投递已完成后）直接写入，不能靠 transport 的
        // onDelivery 回调回填——那个回调在本记录写入之前就跑完了，永远找不到记录，
        // 导致 deliveredAt 恒为 0。flush 补投仍由 noteDelivery 回调更新该字段。
        const deliveredAt = accepted.length ? Date.now() : 0;
        model.recordOutbox(state, {
          messageId, at: Date.now(), from, fromName, to: p.to,
          toName: nameOf(state, p.to), teamId: t.id, teamName: t.name,
          text: body, status: outboxStatus, segments: r.segments,
          deliveredCount: delivered.length, parkedCount: parked.length, failedCount: failed.length,
          // V24 归因：多段投递可能走了不同通道（hub 档两段），用逗号去重记录。
          channel: [...new Set(accepted.map((d) => d.channel).filter(Boolean))].join(','),
          demoted: [...new Set(accepted.map((d) => d.demoted).filter(Boolean))].join(','),
          deliveredAt, replyTo: p.replyTo || '',
        });
        // 本条是回执（带 replyTo）时，自动把原派活消息标记为「对方已回执」。
        // 这样发送方查 M1 状态就能看到回执，不必等人手动 ack。
        if (p.replyTo && accepted.length) {
          try { model.ackByReplyTo(state, p.replyTo, 'received', `回执消息 ${messageId}`); } catch { /* noop */ }
        }
        touch();
      } catch { /* 台账失败不影响投递结果 */ }

      return {
        ok: failed.length === 0,
        mode: r.mode,
        modeLabel: model.MODE_LABEL[r.mode],
        segments: r.segments,
        peerDirect: router.hasPeerDirect(state, p.teamId, r),
        payload,
        messageId,
        identifiedFrom: from,
        ...(spoof ? { spoofBlocked: spoof } : {}),
        deliveries,
        deliveredCount: delivered.length,
        queuedCount: queued.length,
        parkedCount: parked.length,
        failedCount: failed.length,
        // V24 归因：一眼看出这条消息到底走了哪条通道。
        // steer=进了 next-step（对方当前轮的下一个步骤可见）；
        // followup=进了 next-turn（等本轮跑完）。demotedCount>0 说明你要求了
        // urgent 但宿主没这能力/调用抛错，已回落 —— 不算插话成功。
        channelCounts: {
          steer: deliveries.filter((d) => d.channel === 'steer').length,
          followup: deliveries.filter((d) => d.channel === 'followup').length,
        },
        demotedCount: deliveries.filter((d) => d.demoted).length,
        ...(deliveries.some((d) => d.demoted)
          ? { demotion: [...new Set(deliveries.map((d) => d.demoted).filter(Boolean))].join(',') }
          : {}),
        note: spoof
          ? `参数里的 from=${spoof.claimed} 与宿主身份不符，已按真实调用者 ${spoof.real} 发送并记账`
          : (r.mode === model.MODES.HUB
            ? 'hub 档：两段均已由插件自动投递，主指挥收到的是抄送，不需要也不应该再转发一次'
            : 'free 档：两端直连一段')
            // 排队提示要分两种，否则会自相矛盾：已经传了 urgent、只是宿主不支持时，
            // 再叫人「带 urgent 重发」等于骗人——重发一百次也还是 followup。
            + (queued.filter((d) => !d.demoted).length
              ? `；另有 ${queued.filter((d) => !d.demoted).length} 条进入对方 next-turn 排队（对方正忙，本轮跑完才会读到）。要它在本轮内就看到，请带 urgent=true 重发。`
              : '')
            + (queued.filter((d) => d.demoted).length
              ? `；${queued.filter((d) => d.demoted).length} 条虽已要求 urgent，仍未走成 steer（${[...new Set(queued.map((d) => d.demoted).filter(Boolean))].join(',')}），只能排在 next-turn——重发也不会变，需要宿主支持 steer。`
              : ''),
        reason: failed.length ? failed.map((f) => `${f.toName}: ${f.reason}`).join('; ') : '',
      };
    },

    conv_teams_settings: async (p = {}, call) => {
      const writing = !!(p.toggle || (p.set && Object.keys(p.set).length));
      if (writing) {
        // 设置（尤其 autoApprove / approvalFallback）是用户所有权。模型侧
        // 不能自己打开代审批、更不能把兜底写成 allow，否则等于自我提权。
        const denied = userOnly(call, '修改插件设置');
        if (denied) return denied;
      }
      if (p.toggle) {
        const next = settings.toggle(userSettings, p.toggle);
        for (const k of Object.keys(next)) userSettings[k] = next[k];
        touch();
      }
      if (p.set) {
        // 白名单：只接受已知键与正确类型，防止 HTTP 层把任意垃圾写进设置
        const clean = settings.assign(userSettings, p.set);
        for (const k of Object.keys(clean)) userSettings[k] = clean[k];
        touch();
      }
      // 两种返回结构曾并存且互相矛盾：
      //  - 扁平值是「用户勾了什么」，客户端 merge 用，必须保留；
      //  - 但 approvalLogInUi 用户值是 true、却因 autoApprove=false 被置灰，
      //    模型读扁平值会以为它开着。所以补 effective（真实生效值）与
      //    resolved（完整展示结构），并与 snapshot.settings 用同一份定义。
      const resolved = settings.resolve(userSettings);
      const effective = {};
      for (const f of settings.FEATURES) effective[f.key] = !!(resolved[f.key]?.on && !resolved[f.key]?.disabled);
      return {
        ...userSettings,           // 扁平用户值（客户端兼容）
        values: { ...userSettings },
        effective,                 // 模型读这个：被置灰的项这里是 false
        resolved,                  // 与 snapshot.settings 完全一致的结构
        note: 'effective 是真正生效的值（含依赖置灰）；values 是用户原始勾选值。',
      };
    },

    conv_teams_list_sessions: async (_p, call) => {
      if (!transport || typeof transport.listLive !== 'function') {
        return { ok: false, reason: '宿主未提供 ctx.agents', sessions: [] };
      }
      const sessions = transport.listLive().map((agent) => {
        const id = agent?.id;
        let name = '';
        let cwd = '';
        try { name = agent?.session?.header?.title || ''; } catch { /* 忽略 */ }
        try { cwd = agent?.session?.header?.cwd || ''; } catch { /* 忽略 */ }
        // header 里没有 title（标题在 session/title 事件里，由宿主投到
        // state.conversations[id].title）。多路径回退，别让模型只拿到一堆空名字。
        const rec = state.conversations[id] || {};
        return {
          sessionId: id,
          status: agent?.status === 'running' ? 'busy' : 'idle',
          name: nameOf(state, id),
          cwd,
          inTeam: state.teams.find((t) => t.convIds.includes(id))?.id || null,
        };
      });
      return {
        ok: true,
        sessions,
        count: sessions.length,
        you: call.callerId || null,
        note: '别靠「哪条 busy」猜自己，用 conv_teams_whoami 拿可信身份。名字取不到时会退化成短 id，不会再是空串或裸 36 位 UUID。',
      };
    },

    conv_teams_approval_pending: async (_p, call) => {
      if (!broker) return { ok: false, reason: '审批代理未装配（宿主没有 approval 服务）', pending: [] };
      let pending = broker.pending();
      // 模型侧只看得到「自己是主指挥」的那些票，避免别的会话读到别人的审批内容。
      if (call.channel === 'agent' && call.callerId) {
        pending = pending.filter((t) => !t.leadId || t.leadId === call.callerId);
      }
      return {
        ok: true,
        count: pending.length,
        pending,
        note: pending.length ? '逐条核实后调用 conv_teams_approval_decide' : '当前没有待批请求',
      };
    },

    conv_teams_approval_decide: async (p = {}, call) => {
      if (!broker) return { ok: false, reason: '审批代理未装配（宿主没有 approval 服务）' };
      const noId = gate(call, '批准或拒绝审批');
      if (noId) return noId;
      const decision = String(p.decision || '').toLowerCase();
      if (decision !== 'allow' && decision !== 'deny') {
        return { ok: false, reason: 'decision 只能是 allow 或 deny' };
      }
      // decide 以前只查 ticketId 存在，任何会话都能代批准。
      // 现在把调用者身份交给 broker 校验：模型侧必须就是该票的主指挥。
      const r = broker.decide(p.ticketId, decision, p.note || '', {
        callerId: call.callerId,
        enforceLead: call.channel === 'agent',
      });
      if (!r.ok && r.reason === 'not-lead') {
        audit(state, { action: 'conv_teams_approval_decide', reason: 'not-lead', callerId: call.callerId, ticketId: String(p.ticketId || '') });
      }
      if (!r.ok) return { ok: false, reason: r.reason };
      touch();
      // 0.21.0：裁决成功后，把「谁裁的/凭什么」静默写回请求方上下文（不唤醒）。
      // 宿主那句通用文案改不了，这里是旁路补充；回写失败不影响裁决结果。
      const attribution = await writeAttribution(r.ticket, decision);
      return {
        ok: true, ticketId: p.ticketId, decision,
        note: r.ticket?.note || '', ticket: r.ticket, attribution,
      };
    },

    conv_teams_approval_log: async (p = {}) => {
      if (!broker) return { ok: false, reason: '审批代理未装配（宿主没有 approval 服务）', entries: [] };
      const entries = broker.log(p.limit || 20);
      return { ok: true, count: entries.length, entries };
    },

    conv_teams_snapshot: async () => {
      const resolved = settings.resolve(userSettings);
      const values = { ...userSettings };
      const effective = {};
      for (const f of settings.FEATURES) effective[f.key] = !!(resolved[f.key]?.on && !resolved[f.key]?.disabled);
      return {
        ...model.snapshot(state),
        // 与 conv_teams_settings 用同一套结构：
        // settings 是完整展示结构，values 是用户值，effective 是真实生效值。
        settings: resolved,
        settingsValues: values,
        settingsEffective: effective,
        tools: TOOL_NAMES.slice(),
        approval: broker
          ? { enabled: broker.cfg().on, pending: broker.pending().length, fallback: broker.cfg().fallback }
          : { enabled: false, pending: 0, fallback: null },
        transport: transport
          ? { canDeliver: transport.canDeliver(), stats: transport.stats(), parkedCount: transport.parkedCount(),
              parked: transport.parkedDetail() }
          : { canDeliver: false, stats: null, parkedCount: 0, parked: [] },
        audit: Array.isArray(state.audit) ? state.audit.slice(-20) : [],
      };
    },
  };
  /**
   * 统一入口兜底。两件事：
   *  1) p 不是对象时归一成 {}。HTTP 层（客户端 /action）可能传 null、字符串、
   *     数组，之前 p.name / p.teamId 会直接抛 TypeError。
   *  2) 失败必须带 reason。客户端只在 res.reason 存在时提示，缺了就变成
   *     「点了没反应」，比报错更难查。
   */
  const guarded = {};
  for (const [name, fn] of Object.entries(api)) {
    guarded[name] = async (raw, callCtx) => {
      const p = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      const call = normalizeCaller(callCtx);
      const out = await fn(p, call);
      if (out && typeof out === 'object' && out.ok === false && !out.reason) {
        out.reason = out.note || '操作未生效';
      }
      return out;
    };
  }

  return { api: guarded, userSettings, USER_ONLY, audit: (e) => audit(state, e) };
}

/**
 * 运行时装配：只依赖 node 内置模块与本仓库的纯逻辑模块。
 *
 * 单独成文件的理由很实际：lib/index.js 必须 import @deepseek-ai/schemastery
 * 与 @deepseek-ai/dsh-tools（Config schema 与 defineTool 编译），这两个包由宿主
 * peer 提供。把 createRuntime 放在这里，就能在没有宿主包的干净目录里跑单测。
 */

import { safeRead, safeService, loggerOf } from './core/ctx.js';
import { randomUUID } from 'node:crypto';
import * as model from './core/model.js';
import * as settings from './core/settings.js';
import * as store from './core/store.js';
import { createApprovalBroker, createToolArgsCache } from './core/approval.js';
import { createTransport } from './core/transport.js';
import { createRail } from './core/rail.js';
import { readTitles, listAllSessionIds, wakeSession, silentDeliver } from './core/hostdir.js';
import { TOOL_SPECS, TOOL_NAMES, createApi } from './tools.js';

/** 把 config 与默认值合并（不依赖 schemastery，宿主没校验时也能用）。 */
export function resolveConfig(raw = {}) {
  return {
    stateDir: raw.stateDir ?? '.dsh-conversation-teams',
    newTeamDefaultMode: raw.newTeamDefaultMode === 'free' ? 'free' : 'hub',
    softLimit: typeof raw.softLimit === 'number' ? raw.softLimit : 800,
    hardTextLimit: typeof raw.hardTextLimit === 'number' && raw.hardTextLimit > 0 ? raw.hardTextLimit : 8000,
    passLimit: typeof raw.passLimit === 'number' ? raw.passLimit : 10,
    // migrate 放在合并之后：老存档里的 autoApprove=true 必须被降级成 false，
    // 否则升级即静默开启自动批准
    settings: { ...settings.defaultSettings(), ...settings.migrate(raw.settings || {}) },
  };
}

/**
 * 兜底消息构造：MessageId 是 branded string（dsh-llm 的 brand 模块写明
 * "no validation is performed"），字段齐全并冻结后与官方构造器形状一致。
 * 只在拿不到 dsh-llm 时使用。
 */
export function fallbackUserMessage({ content, source }) {
  return Object.freeze({
    id: `msg_${Date.now().toString(36)}_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    role: 'user',
    content: Object.freeze(content.map((b) => Object.freeze({ ...b }))),
    source: Object.freeze({ ...source }),
  });
}

/**
 * @param {object|null} llm 已解析的 @deepseek-ai/dsh-llm 模块（可为 null）
 * @returns {(input:{content:Array,source:object})=>object}
 */
export function createMessageFactory(llm) {
  if (llm && typeof llm.createUserMessage === 'function') {
    return (input) => llm.createUserMessage(input);
  }
  return fallbackUserMessage;
}

/**
 * 取宿主会话标题。
 *
 * 0.2.2-rc.3 的 SessionHeader 里没有 title 字段（标题由前端会话列表渲染），
 * 所以这里逐个试已知的容器路径，全都没有就返回空串 —— 客户端再退回短 id。
 * 不要为了「有个名字」编一个「对话 1」，那正是之前分不清对话的原因。
 */
function readTitle(agent) {
  const probes = [
    () => agent?.title,
    () => agent?.session?.header?.title,
    () => agent?.session?.title,
    () => agent?.meta?.title,
    () => agent?.session?.meta?.title,
    () => agent?.session?.header?.meta?.title,
    // 0.2.2 的标题在 session/title 事件里，由前端投影写入；活 Agent
    // 上可能挂在 projection / display / header.name 这类位置。多探几条，
    // 探不到就留空（绝不编「对话 1」），并靠 onSessionTitle 事件补写。
    () => agent?.session?.projection?.title,
    () => agent?.session?.displayTitle,
    () => agent?.session?.header?.name,
    () => agent?.displayName,
  ];
  for (const probe of probes) {
    try {
      const v = probe();
      if (typeof v === 'string' && v.trim()) return v.trim();
    } catch { /* Proxy / getter 抛错就当这条没有 */ }
  }
  return '';
}

/**
 * @param {object} opts
 * @param {object} [opts.ctx]       宿主 context（可为空，测试时不要）
 * @param {object} [opts.config]    原始 config
 * @param {object} [opts.agents]    覆盖 ctx.agents
 * @param {object} [opts.llm]       覆盖 dsh-llm 模块
 * @param {string} [opts.cwd]       状态目录基准
 */
/**
 * 读 ctx.baseDir 但绝不让它把整个插件掀翻。
 *
 * cordis 的 ctx 是 Proxy：访问没有写进 inject 的服务属性会抛
 * 「cannot get property "x" without inject」，而且这个错误发生在 apply 期间，
 * 会把整条 bundle entry 判为 failed —— 表现就是「装上了，但完全没反应」。
 * baseDir 不是每个宿主都提供，所以这里必须窄捕获，不能声明进 inject
 * （声明一个不存在的服务会让插件永远等不到激活）。
 */
function safeBaseDir(ctx) {
  const value = safeRead(ctx, 'baseDir', null);
  return typeof value === 'string' && value ? value : null;
}

export function createRuntime({ ctx = null, config = {}, agents = null, llm = null, cwd = null } = {}) {
  const resolved = resolveConfig(config);
  const baseDir = cwd || safeBaseDir(ctx) || process.cwd();
  const file = store.stateFile(baseDir, resolved.stateDir);
  const logger = ctx ? loggerOf(ctx) : null;

  const persisted = store.load(file, logger);
  // hydrate 不只是校验：它把 _seq 放回已持久化的水位之上，否则进程重启后
  // 新加入对话的 createdAt 会小于老对话，electLead 会选错主指挥。
  const state = persisted ? model.hydrate(persisted) : model.createState();
  // 0.19.0：用户设置（尤其 autoApprove）额外冗余到 settings.json。升级重建 /
  // revision 冲突导致 teams.json 回退或 createState() 空值时，从这里恢复，
  // 不再出现「开了又被悄悄关掉」。冗余文件优先级低于 teams.json 里显式的值：
  // 只有 teams.json 缺失该键时才从冗余文件补齐，避免两个来源打架。
  const settingsFile = store.settingsFile(baseDir, resolved.stateDir);
  const redundant = store.loadSettings(settingsFile, logger);
  if (redundant && typeof redundant === 'object') {
    state.settings = { ...redundant, ...(state.settings || {}) };
  }
  const persister = store.createPersister(
    file, () => state, logger, null,
    (s) => store.saveSettings(settingsFile, s?.settings || {}, logger),
  );
  if (persisted) persister.touch(); // 把体检结果写回，避免每次启动重复修
  else if (redundant) persister.touch(); // 仅冗余文件在时也写回 teams.json，恢复用户设置

  const registry = agents || safeService(ctx, 'agents', null) || null;

  // V13 宿主能力（全部可选）：sessionQuery 读标题、sessionTitle 事件、agents.resume
  // 自动唤醒。ctx 是 Proxy，直接读未 inject 的服务会抛，统一走可选注入回调。
  const caps = { sessionQuery: null, sessionTitle: null, agentPresets: null };
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['sessionQuery', 'sessionTitle', 'agentPresets'], (child) => {
        try { caps.sessionQuery = child.sessionQuery || caps.sessionQuery; } catch { /* noop */ }
        try { caps.sessionTitle = child.sessionTitle || caps.sessionTitle; } catch { /* noop */ }
        // P0：agentPresets 提供 mount(agentCtx, presetId)，用于 resume 时重建
        // 原会话的 preset 工具层（否则工具从 83 掉到 61，成员醒来干不了活）。
        try { caps.agentPresets = child.agentPresets || caps.agentPresets; } catch { /* noop */ }
      });
    }
  } catch { /* 老版本 cordis：降级为不读取 */ }
  // 也试一次安全直读（有些宿主已 inject 但不走回调）
  if (!caps.sessionQuery) caps.sessionQuery = safeService(ctx, 'sessionQuery', null);
  if (!caps.sessionTitle) caps.sessionTitle = safeService(ctx, 'sessionTitle', null);
  if (!caps.agentPresets) caps.agentPresets = safeService(ctx, 'agentPresets', null);

  // workspaceRegistry 不在 inject 里：直接读 ctx 会抛，ctx.get() 拿回的是个没有
  // .list 的壳（真机验证）。用 cordis 的可选依赖写法，服务就绪时回调。
  let workspaceRegistry = safeService(ctx, 'workspaceRegistry', null);
  if (typeof workspaceRegistry?.list !== 'function') {
    try {
      if (typeof ctx?.inject === 'function') {
        ctx.inject(['workspaceRegistry'], (child) => {
          try {
            const svc = child.workspaceRegistry;
            if (typeof svc?.list === 'function') workspaceRegistry = svc;
          } catch { /* 该宿主没有这个服务 */ }
        });
      }
    } catch { /* 老版本 cordis 没有注入回调 */ }
  }

  // 「这个对话到底还存不存在」只有宿主知道：sessionQuery 读盘，不存在会抛
  // SESSION_QUERY_SESSION_NOT_FOUND。用它把旧版本造出来的幽灵记录清掉。
  let sessionQuery = null;
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject(['sessionQuery'], (child) => {
        try { sessionQuery = child.sessionQuery; } catch { /* 没有这个服务 */ }
      });
    }
  } catch { /* 老版本 cordis */ }
  // 悬浮条事件桥：插件侧主动把 state/delivery/lead 推到 127.0.0.1:17860。
  // 开关由设置项控制；未启动悬浮条时 push 静默失败，绝不影响主流程。
  const railEnabled = !!(resolved.settings?.railBridge !== false && resolved.settings?.rail !== false);
  const rail = createRail({ enabled: railEnabled, logger });

  // 暂存队列以前纯内存，宿主一重启排队中的消息全丢。现在队列快照
  // 写进 state.parked，随 teams.json 落盘；启动时从这里恢复。
  if (!state.parked || typeof state.parked !== 'object' || Array.isArray(state.parked)) state.parked = {};

  /**
   * 记一条发件箱台账。只记元数据 + 摘要，正文不落盘。
   * 状态机：delivered（已进目标 inbox）/ parked（没收到）/ failed / acked（对方已处理）。
   */
  const noteDelivery = (ev) => {
    try {
      const st = state.outbox && state.outbox.length
        ? [...state.outbox].reverse().find((m) => m.messageId && m.messageId === ev.messageId) : null;
      if (st) {
        if (ev.status === 'delivered') { st.status = 'delivered'; st.deliveredAt = ev.at || Date.now(); }
        else if (ev.status === 'parked') st.status = 'parked';
        else if (ev.status === 'failed') st.status = 'failed';
        persister.touch();
      }
    } catch { /* 台账失败不影响投递 */ }
    // 悬浮条：每条投递都飞一次纸飞机（parked 也飞，用不同状态色）
    try { rail.pushDelivery({ ...ev, text: ev.textPreview || '' }); } catch { /* noop */ }
  };

  const transport = createTransport({
    agents: registry,
    makeMessage: createMessageFactory(llm || null),
    logger,
    initialParked: state.parked,
    onParkedChange: (snapshotMap) => { state.parked = snapshotMap; persister.touch(); },
    onDelivery: noteDelivery,
    // 阻塞级 1：目标没打开时自动 resume，让「派活=开工」。失败如实回报、保留暂存。
    // P0：带上 sessionQuery/agentPresets，让 resume 重建原会话 preset 的工具层
    // （否则成员醒来只有 61 个基础工具，pwsh/read/write 全丢，干不了活）。
    wake: async (id) => wakeSession({ agents: registry, id, logger, sessionQuery: caps.sessionQuery, agentPresets: caps.agentPresets }),
    // 静默投递能力（inject / send(...,false)），供无需回复的回执使用
    silentDeliver,
  });

  // 主指挥代审批：把 approval/request 上被拦下的动作转给团队主指挥判定。
  // settings 这里是动态读取的（每次 ask 都重新 resolve），所以在设置页里一开就生效，
  // 不需要重启宿主。
  // 0.20.0：宿主审批载荷不带工具实参，另开一条纯内存旁路缓存——index.js 在
  // tools/pre-execute 阶段按 callId 写入实参，broker 建票时按 callId 取回。
  const toolArgsCache = createToolArgsCache();
  const broker = createApprovalBroker({
    state,
    toolArgsCache,
    settings: () => settings.resolve({ ...resolved.settings, ...(state.settings || {}) }),
    agents: registry,
    // 审批必须走 steer（next-step + 唤醒）：
    //  - followup 在目标忙时要等整轮跑完，而审批窗口只有 120 秒——主指挥一轮
    //    长任务的时间就比票的存活期长，排队即丢票，这是「子对话请求授权、
    //    主指挥从没收到」的头号原因；
    //  - steer 在当前轮的下一个 step 边界就被 claim，不打断它手上的工具调用，
    //    但能让它马上看到票；
    //  - urgent/delivery='steer' 同时让 transport 跳过合并窗口：审批票是结构化
    //    票面，两张揉成一条就没法逐张裁决了。
    // expiresAt 传给暂存队列：主指挥不在时票会 park，补投时必须能丢掉死票。
    send: (input) => transport.deliver({
      to: input.to,
      from: 'approval',
      fromName: '对话团队',
      leg: 'approval',
      relay: true,
      text: input.text,
      urgent: true,
      delivery: 'steer',
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
    }),
    logger,
    // 超时 / 取消 / 卸载 / 送达失败也会改流水状态，这些以前不落盘。
    onChange: () => persister.touch(),
    // 0.25：主指挥不在 registry 时先唤醒它再去送票。后台切换/会话卸载后
    // 重新打开都会被当成「未注册」，直接 bypass 就等于把一张本该它批的票
    // 静默退回界面，而请求方还在等它。
    wake: async (id) => wakeSession({ agents: registry, id, logger, sessionQuery: caps.sessionQuery, agentPresets: caps.agentPresets }),
  });

  const host = {
    async selectModel({ convId, provider, model: mdl }) {
      if (!registry || typeof registry.get !== 'function') return { ok: false, reason: '宿主 ctx.agents 不可用' };
      const agent = registry.get(convId);
      if (!agent) return { ok: false, reason: '该对话当前未打开，无法实时切换模型' };
      try {
        agent.model.select({ provider, model: mdl });
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: String(error) };
      }
    },
  };

  const { api, userSettings } = createApi({
    state,
    config: resolved,
    transport,
    host,
    broker,
    rail,
    statusOf: (id) => transport.statusOf(id),
    onChange: () => persister.touch(),
  });

  /**
   * 清掉「宿主里打不开」的对话记录。
   *
   * 判据不是「文件在不在」，而是「前端列不列得出来」：0.2.2 的侧边栏是按
   * 工作区组织的，没挂进工作区的会话，文件在也永远不显示 —— 点开就是
   * 「这个对话不在当前实例列表里」。V9 之前插件自己造会话，正好造出这种。
   *
   * 只清「没挂工作区 + 当前没在运行」的记录；工作区服务拿不到时一条都不动，
   * 宁可留着也不误删。
   * @returns 清掉的条数
   */
  async function pruneGhosts() {
    if (typeof workspaceRegistry?.list !== 'function') return 0;
    let workspaces;
    try {
      workspaces = workspaceRegistry.list();
    } catch {
      return 0;
    }
    // 判据依赖 list() 的完整性。服务在、结果却不全（启动早期、
    // 分页、懒加载）时，那一刻没被列出的真实会话会被误删且不会自动回来。
    // 加两道闸：空结果一律不动；再用 sessionQuery 逐条二次核实（拿得到才删）。
    if (!Array.isArray(workspaces)) return 0;
    const attached = new Set();
    for (const w of workspaces) for (const id of (w && w.sessionIds) || []) attached.add(id);
    if (attached.size === 0) return 0;   // 宁可留着，也别在结果不全时清

    let removed = 0;
    for (const id of Object.keys(state.conversations)) {
      if (attached.has(id)) continue;
      try {
        if (typeof registry?.get === 'function' && registry.get(id)) continue;  // 正在用
      } catch { /* 取不到就当没在跑 */ }
      // 二次核实：只有宿主明确说「这个 session 查不到」才删。
      // sessionQuery 不可用时不删，避免把「服务没给全」当成「会话不存在」。
      if (!await sessionMissing(id)) continue;
      if (model.forgetConversation(state, id)) removed += 1;
    }
    if (removed > 0) persister.touch();
    return removed;
  }

  /** 宿主有没有明确说这个 session 不存在；拿不准一律返回 false。 */
  async function sessionMissing(id) {
    if (!sessionQuery) return false;
    try {
      const fn = sessionQuery.get || sessionQuery.read || sessionQuery.query || sessionQuery.load;
      if (typeof fn !== 'function') return false;
      await fn.call(sessionQuery, id);
      return false;                       // 查得到 → 会话还在
    } catch (error) {
      const code = String(error?.code || error?.name || error?.message || '');
      return /NOT_FOUND|SESSION_QUERY_SESSION_NOT_FOUND|ENOENT|不存在/i.test(code);
    }
  }

  function adoptLiveSessions() {
    if (!registry || typeof registry.list !== 'function') return 0;
    let added = 0;
    try {
      for (const agent of registry.list() || []) {
        const id = agent?.id;
        if (!id) continue;
        const before = !!state.conversations[id];
        model.adoptConversation(state, { id, name: readTitle(agent) });
        if (!before) added += 1;
      }
    } catch (error) {
      logger?.warn?.(`conversation-teams: 同步宿主会话失败：${String(error)}`);
    }
    if (added > 0) persister.touch();
    return added;
  }

  adoptLiveSessions();

  /**
   * 阻塞级 2 的正解：用 sessionQuery 读盘把「所有会话（含未打开）」的真名写进
   * state.conversations[id].title。旧 readTitle(agent) 只读活 Agent，5 个端里
   * 没打开的那些永远是空串 —— 这正是用户看到裸 sessionId 的根因。
   * 用户自定义的 name 优先，绝不被宿主标题覆盖。
   * @returns 补上名字的条数
   */
  async function refreshTitles() {
    const sq = caps.sessionQuery;
    const ids = await listAllSessionIds(sq);
    // 也把本插件已登记但 listSessions 没返回的 id 一起带上（可能被分页/懒加载漏掉）
    const all = Array.from(new Set([...ids, ...Object.keys(state.conversations)]));
    if (!all.length) return 0;
    const titles = await readTitles(sq, all);
    let changed = 0;
    for (const [id, title] of Object.entries(titles)) {
      const rec = state.conversations[id] || (model.adoptConversation(state, { id }), state.conversations[id]);
      if (rec && rec.title !== title) { rec.title = title; changed += 1; }
    }
    if (changed) persister.touch();
    // 名字补齐后推一帧全量 state 给悬浮条（卡片显示真名而不是裸 id，状态环读真实 agent.status）
    try { rail.pushState(model.snapshot(state), { statusOf: (id) => transport.statusOf(id) }); } catch { /* noop */ }
    return changed;
  }

  // 启动后延迟读一次（服务可能晚于插件绑定），再定时刷新，成本很低
  const titleTimer = setInterval(() => { void refreshTitles().catch(() => {}); }, 15000);
  if (typeof titleTimer?.unref === 'function') titleTimer.unref();
  setTimeout(() => { void refreshTitles().catch(() => {}); }, 1200).unref?.();

  // 阻塞级 2：0.2.2 的 session/title 载荷是 {title, messageSeqs, source}，
  // **没有 sessionId**（事件是 session-scoped，id 在 scope/session 上）。旧代码
  // 监听 p.sessionId 永远取不到，所以标题一条都补不进来。现在改成：收到任意
  // 标题事件就触发一次 refreshTitles()（用 sessionQuery 按 id 批量读真名），
  // 同时对「载荷恰好带 id」的宿主版本做兼容直写。
  try {
    const onSvc = safeRead(ctx, 'on', null);
    if (typeof onSvc === 'function') {
      for (const evt of ['session/title', 'session/title-changed', 'session/renamed']) {
        try {
          onSvc.call(ctx, evt, (payload) => {
            const p = payload && typeof payload === 'object' ? payload : {};
            const id = String(p.sessionId ?? p.id ?? p.session?.id ?? '');
            const title = String(p.title ?? p.name ?? p.value ?? '').trim();
            if (id && title) {
              const rec = state.conversations[id] || (model.adoptConversation(state, { id }), state.conversations[id]);
              if (rec) rec.title = title;
              persister.touch();
            }
            // 无论载荷带不带 id，都从 sessionQuery 兜一次全量，覆盖 session-scoped 版本
            void refreshTitles().catch(() => {});
          });
        } catch { /* 该宿主没有这个事件 */ }
      }
    }
  } catch { /* 没有事件能力 */ }

  // 启动后清一次幽灵记录：服务要等 cordis 注入回调，所以给两拍再试
  let pruneTries = 0;
  const pruneTimer = setInterval(() => {
    pruneTries += 1;
    void Promise.resolve(pruneGhosts()).then((n) => {
      if (n > 0) logger?.info?.(`conversation-teams: 清掉 ${n} 条宿主里已不存在的对话记录`);
    });
    if (pruneTries >= 3) clearInterval(pruneTimer);
  }, 2000);
  if (typeof pruneTimer?.unref === 'function') pruneTimer.unref();

  function persistNow() {
    return persister.flush();
  }

  // 启动即推一帧全量 state，让悬浮条一旦启动就能拿到团队/成员/主指挥
  // （demo 数据会在收到真实 state 后自动让位，见 dsh-agent-rail README）。
  try { rail.pushState(model.snapshot(state), { statusOf: (id) => transport.statusOf(id) }); } catch { /* noop */ }

  return {
    config: resolved,
    state,
    api,
    transport,
    broker,
    rail,
    // 0.20.0：给 index.js 的 tools/pre-execute 旁路监听器写入实参用。
    rememberToolArgs: (callId, argsText, toolName) => toolArgsCache.remember(callId, argsText, toolName),
    caps,
    refreshTitles,
    railEnabled: () => rail.isEnabled(),
    setRailEnabled: (v) => rail.setEnabled(v),
    userSettings: () => ({ ...userSettings }),
    snapshot: () => model.snapshot(state),
    file,
    persist: persistNow,
    adoptLiveSessions,
    pruneGhosts,
    toolNames: TOOL_NAMES.slice(),
    specs: TOOL_SPECS,
  };
}

/**
 * 系统提示段落文本。
 *
 * 以前是一段约 15 行 + 22 个工具名的常量，对 profile 里所有会话
 * 生效，包括不属于任何团队的会话，纯 token 开销。现在：
 *  - 没有团队时返回空串，宿主不会注入这一节；
 *  - 只列「用得上的工具」，不再把 22 个名字全塞进去（工具定义里本来就有）；
 *  - 审批规则只在代审批真的开启时才占字数。
 */
export function usageSection(runtime) {
  const state = runtime?.state;
  const teams = Array.isArray(state?.teams) ? state.teams : [];
  if (teams.length === 0) return '';
  const settings = { ...(runtime?.config?.settings || {}), ...(state?.settings || {}) };
  const approvalOn = !!settings.autoApprove;
  const lines = [
    '## 对话团队（conversation-teams）',
    '团队只是对话的分组视图；团队之间不通信。用 conv_teams_whoami 确认自己的 id，别从列表里猜。',
    '发结论用 conv_teams_send：teamId/to/text 必填，from 由宿主身份自动覆盖（填了也不生效，冒充会被记账）；正文超长会被拒绝，先自行摘要。',
    '「只经主指挥」档由插件自动拆两段投递，主指挥收到的是抄送，不要重复转发。',
  ];
  if (approvalOn) {
    lines.push(
      '你是某团队主指挥时：成员在工作区外修改被拦下，会收到「审批请求 #id」。',
      '请求里带工具实参，先核实再调 conv_teams_approval_decide 批准/拒绝并写理由；只有该票指定的主指挥能裁决，批准只对这一次生效。',
    );
  }
  if (!runtime?.transport?.hasRegistry?.()) {
    lines.push('当前未探测到 ctx.agents：发消息会返回「没有投递通道」，不会假装送达。');
  }
  return lines.join('\n');
}

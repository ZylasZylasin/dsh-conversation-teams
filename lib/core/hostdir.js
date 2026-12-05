/**
 * 宿主能力目录（host capabilities）—— 把 V13 修的几件事集中到一个可注入、
 * 可单测的薄层里，runtime.js 只负责装配。所有能力**可选**：宿主没给就降级，
 * 绝不会因为某个服务不存在而让插件启动失败（cordis ctx 是 Proxy，乱读会抛）。
 *
 * 事实依据（@deepseek-ai/dsh 0.2.2-rc.3 真实契约）：
 *  - ctx.sessionQuery.readTitleSnapshots(ids[]) → 批量读标题，含未打开的持久化会话
 *    （用户「五个端名字全空」的正解；标题是 session/title 事件，不在 Agent 对象上）
 *  - ctx.sessionQuery.listSessions() → 完整会话语料（含未打开）
 *  - ctx.agents.resume({ resumeSessionId }) → 加载持久化会话并启动 loop（派活即开工）
 *  - agent.inject(msg) / agent.send(msg,target,false) → 静默投递，不唤醒
 *
 * 本模块零宿主依赖：所有宿主对象通过参数传入，方便单测用 stub 覆盖。
 */

/** 从一个 sessionQuery 里安全取方法（Proxy/getter 可能抛，全部窄捕获）。 */
function method(obj, name) {
  try {
    const fn = obj?.[name];
    return typeof fn === 'function' ? fn : null;
  } catch { return null; }
}

/**
 * 批量读会话标题。
 * @returns {Record<string,string>} sessionId -> 标题；读不到的一律不出现在结果里
 */
export async function readTitles(sessionQuery, ids) {
  const out = {};
  const list = (Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x).slice(0, 500);
  if (!list.length || !sessionQuery) return out;
  // 首选：官方批量 API（含未打开会话，返回 {sessionId,status,value:{title:{title}}}）
  const batch = method(sessionQuery, 'readTitleSnapshots');
  if (batch) {
    try {
      const rows = await batch.call(sessionQuery, list);
      for (const r of (Array.isArray(rows) ? rows : [])) {
        if (!r || r.status !== 'fulfilled') continue;
        const id = String(r.sessionId ?? '');
        const title = String(r.value?.title?.title ?? r.title?.title ?? '').trim();
        if (id && title) out[id] = title;
      }
      if (Object.keys(out).length) return out;
    } catch { /* 落到逐条兜底 */ }
  }
  // 兜底：逐个 readTitle（有些版本只暴露单个）
  const one = method(sessionQuery, 'readTitle');
  if (one) {
    await Promise.all(list.map(async (id) => {
      try {
        const snap = await one.call(sessionQuery, id);
        const title = String(snap?.title ?? '').trim();
        if (title) out[id] = title;
      } catch { /* 该会话读不到就跳过 */ }
    }));
  }
  return out;
}

/** 从 sessionQuery.listSessions() 拿到完整会话 id 列表（含未打开的持久化会话）。 */
export async function listAllSessionIds(sessionQuery) {
  const fn = method(sessionQuery, 'listSessions');
  if (!fn) return [];
  try {
    const rows = await fn.call(sessionQuery);
    if (!Array.isArray(rows)) return [];
    return rows.map((r) => String(r?.header?.id ?? r?.sessionId ?? r?.id ?? ''))
      .filter(Boolean);
  } catch { return []; }
}

/**
 * 自动唤醒一个未打开的会话（阻塞级 1）。
 * 只做「有把握」的事：会话不在 registry、且 agents.resume 可用时尝试一次。
 * 结果如实回报，失败绝不假装成功。
 * @returns {Promise<{ok:boolean, reason?:string, agent?:object}>}
 */
export async function wakeSession({ agents, id, logger, sessionQuery = null, agentPresets = null } = {}) {
  if (!id) return { ok: false, reason: '缺少会话 id' };
  if (!agents) return { ok: false, reason: '宿主未提供 ctx.agents' };
  // 已经活着就不用 resume
  const get = method(agents, 'get');
  if (get) {
    try { if (get.call(agents, id)) return { ok: true, reason: '已打开' }; } catch { /* 继续 */ }
  }
  const resume = method(agents, 'resume');
  if (!resume) return { ok: false, reason: '宿主版本未提供 agents.resume，无法自动打开该会话' };

  // 0.16.0：宿主正常打开会话时会按会话的 agentPreset 组合 scoped world，
  // 把该 preset 的工具插件层（pwsh/read/write/glob/grep/web_search/subagent…）挂进
  // agentCtx；而裸 agents.resume({resumeSessionId}) 没有 setup，恢复出的 agent 只有
  // 全局基础工具（83→61），成员醒来后无法做文件/命令操作。
  // 解法：照宿主 dsh-api-session-controller 的 composeAgent 路径，resume 前读回
  // 会话 preset，传 setup:(agentCtx)=>agentPresets.mount(agentCtx, presetId) 一并给 resume。
  // 全部可选：任一环节拿不到就退回裸 resume，不破坏原有「至少能叫醒」的行为。
  const resumeOptions = { resumeSessionId: id };
  let presetNote = '';
  try {
    if (sessionQuery && agentPresets) {
      const observe = method(sessionQuery, 'observeSession');
      const resolve = method(agentPresets, 'resolve');
      const mount = method(agentPresets, 'mount');
      if (observe && resolve && mount) {
        const observation = await observe.call(sessionQuery, id, { projectionMode: 'all' });
        const wanted = observation?.projections?.values?.agentPreset ?? undefined;
        const composed = await resolve.call(agentPresets, wanted);
        const presetId = composed?.id ?? wanted;
        if (presetId) {
          const pid = presetId;
          resumeOptions.setup = async (agentCtx) => { await mount.call(agentPresets, agentCtx, pid); };
          presetNote = `，已挂载预设 ${pid}`;
        }
      }
    }
  } catch (error) {
    // 读 preset 失败不阻断 resume：退回裸 resume，并在 reason 里如实说明工具可能不全。
    presetNote = '，预设工具层挂载失败（工具可能不全）';
    try { logger?.warn?.(`conversation-teams: 恢复会话 ${id} 的 preset 失败：${String(error?.message || error)}`); } catch { /* noop */ }
  }

  try {
    const handle = await resume.call(agents, resumeOptions);
    // resume 完成后 agent 应已注册进 registry，重新取一次
    const agent = get ? get.call(agents, id) : (handle?.agent || null);
    if (!agent) return { ok: false, reason: 'resume 返回了但会话仍未注册，需手动打开' };
    return { ok: true, agent, reason: `已自动恢复并启动${presetNote}` };
  } catch (error) {
    const reason = String(error?.message || error?.code || error || '');
    try { logger?.warn?.(`conversation-teams: 自动恢复会话 ${id} 失败：${reason}`); } catch { /* noop */ }
    return { ok: false, reason: `自动打开失败（${reason.slice(0, 160)}），仍需手动打开该会话` };
  }
}

/**
 * 静默投递：把「无需回复」的确认/回执写进目标上下文但**不唤醒**目标。
 * 优先 inject，其次 send(..., false)，都没有就返回 false（调用方决定是否降级）。
 */
export function silentDeliver(agent, message) {
  if (!agent || !message) return false;
  try {
    if (typeof agent.inject === 'function') { agent.inject(message); return true; }
  } catch { /* 落到 send */ }
  try {
    if (typeof agent.send === 'function') { agent.send(message, 'next-turn', false); return true; }
  } catch { /* noop */ }
  return false;
}

/** 名字回退：真名 > 已登记名 > 短 id（绝不退化成裸 36 位 UUID）。 */
export function displayName(rec, id) {
  const name = String(rec?.name || rec?.title || '').trim();
  if (name) return name;
  const s = String(id || '');
  // session-c2235baf-... → session-c2235b（够区分、不再是刺眼的一长串）
  return s.length > 16 ? s.slice(0, 16) : (s || '未命名对话');
}

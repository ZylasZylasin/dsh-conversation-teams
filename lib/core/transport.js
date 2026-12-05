/**
 * 真实投递层：把「一条结论」真正送进另一个对话的 inbox。
 *
 * 这是本插件唯一接触宿主运行时的核心模块，但依然零硬依赖：
 *  - agents   —— 宿主 ctx.agents（AgentRegistry），由 host 层注入；缺则降级为 parked。
 *  - makeMessage —— 构造一条合法 UserMessage 的工厂，由 host 层注入
 *    （内部优先用 @deepseek-ai/dsh-llm 的 createUserMessage）。
 *  - logger   —— 可选。
 *
 * 投递语义（对齐 DSH 的 Agent 三条原生通道，宿主 dsh-agent-loop 的真实实现）：
 *  - followup = send(msg,'next-turn',true)：目标正忙时压进 next-turn，**必须等整轮跑完**。
 *    宿主主循环只在开新轮时 claim next-turn，所以这一轮的时长就是消息的等待时长。
 *  - steer    = send(msg,'next-step',true)：进 next-step，在**当前轮的下一个 step 边界**
 *    就被 claim；宿主规则是 nextStep 非空则本轮不结束，所以「不打断、但立刻可见」。
 *    目标空闲时 wakeup=true 会直接开新一轮，不会丢消息。
 *  - inject   = send(msg,'next-step',false)：只写上下文不唤醒，用于回执。
 *
 * 所以：长任务派活走 followup（保持原语义），追问/纠偏/紧急同步走 steer，
 * 回执走 inject。目标正忙时，同一发送方的多条消息在插件侧合并成一个队列位，
 * 避免 N 条 → 宿主 next-turn 里 N 项 → 对方连跑 N 轮。
 *  - 目标对话不在 registry（未打开） → parked：等它下次被创建时由 host 层补投。
 *  - 目标 id 不属于任何会话 → failed，并把原因带回去，不静默吞。
 */

export const SOURCE_KIND = 'conversation-teams';

/**
 * 消息来源声明。
 *
 * 会话格式 v3 起，宿主接受 producer-owned 的 source kind；更老的格式在
 * v2→v3 迁移时会校验来源是否属于已发布的词汇表，未知 kind 会让整条会话
 * 打不开。所以在老格式上回落到 `{kind:'plugin'}`，这是它认的形状。
 */
export function sourceFor(agent, pluginName = 'dsh-conversation-teams') {
  let version;
  try { version = agent?.session?.header?.version; } catch { version = undefined; }
  if (typeof version === 'number' && version < 3) return { kind: 'plugin', plugin: pluginName };
  return { kind: SOURCE_KIND, form: 'relay' };
}

/**
 * 一条消息的正文：带来源与转发路径，进的是目标对话的真实上下文。
 *
 * 两个边界：
 *  - hub 第一段以前写「待转发，请转给 Y」，可插件已经把第二段投出去了；
 *    模型照做就会重复投递。现在明确写成「抄送，已由插件自动投递，不要重复转发」。
 *  - 第二段以前写「经主指挥「A」转发」，可主指挥既没发过也没审过。现在
 *    如实说是「插件按 hub 拓扑自动转发」，主指挥只是路由节点，不是署名作者。
 *
 * 结构化元数据（from / teamId / messageId）放在末尾，收件方回信不必反查 snapshot。
 */
export function buildRelayText({ fromName, fromId, relayByName, relay, leg, relayToName, text, meta, context }) {
  const who = fromName || fromId;
  // 审批请求本身就是一条完整的结构化消息，再套一层「来自谁」只会把格式搅乱
  if (leg === 'approval') return String(text ?? '');
  // 静默回执是「不需回复」的台账确认，明确标注，避免看起来像某个具体的人
  // 发来的普通消息；并且必须带 [meta]（含 messageId/teamId/from/replyTo）可追溯。
  if (leg === 'silent-ack') {
    const tail = [];
    if (meta) {
      try {
        tail.push('[meta] ' + JSON.stringify({
          from: meta.from || fromId, fromName: meta.fromName || who, to: meta.to,
          teamId: meta.teamId, teamName: meta.teamName,
          messageId: meta.messageId, replyTo: meta.replyTo || '', leg,
        }));
      } catch { /* 元数据不可序列化就跳过 */ }
    }
    return ['[对话团队 · 静默回执 · 不需回复]', '', String(text ?? ''), ...(tail.length ? ['', ...tail] : [])].join('\n');
  }

  let head;
  if (leg === 'to-lead' && relayToName) {
    head = `[对话团队 · 抄送主指挥] 来自「${who}」的结论，插件已按「只经主指挥」拓扑自动投递给「${relayToName}」。`
      + '这是给你的抄送，不需要、也不应该再转发一次；若要回应，请另发一条新结论。';
  } else if (leg === 'to-lead-final') {
    head = `[对话团队 · 直接发给主指挥] 来自「${who}」`;
  } else if (leg === 'lead-direct') {
    head = `[对话团队 · 主指挥发出] 来自「${who}」`;
  } else if (!relay) {
    head = `[对话团队 · 直连] 来自「${who}」`;
  } else {
    const routeNote = relayByName ? `路由节点为主指挥「${relayByName}」（未审核内容）` : '按主指挥拓扑路由';
    head = `[对话团队 · 插件自动转发] 原始发送人「${who}」，${routeNote}；不是主指挥本人发出，也未经过它审核`;
  }

  const tail = [];
  if (context) {
    try { tail.push('[context] ' + JSON.stringify(context)); } catch { /* 上下文不可序列化就跳过 */ }
  }
  if (meta) {
    try {
      tail.push('[meta] ' + JSON.stringify({
        from: meta.from || fromId, fromName: who, to: meta.to, teamId: meta.teamId,
        teamName: meta.teamName, messageId: meta.messageId, leg: meta.leg, mode: meta.mode,
      }));
      // P1#2：约定回执格式。默认 conclusionOnly 下成员只看到 [meta] 里的 messageId，
      // 没人告诉它回执要回填 replyTo，导致关联链路形同虚设（replyCount 永远 0）。
      // 把约定直接写进正文，成员无需额外培训即可正确回执。
      if (meta.messageId) {
        tail.push('[回执约定] 若要回执本条，请调用 conv_teams_send 并带上 replyTo="'
          + String(meta.messageId) + '"（即本条 [meta].messageId），插件会自动把原派活标记为已收到；'
          + '若无需回复，请改用 conv_teams_ack 并带上同一 replyTo。');
      }
    } catch { /* 元数据不可序列化就跳过 */ }
  }
  return [head, '', String(text ?? ''), ...(tail.length ? ['', ...tail] : [])].join('\n');
}

/**
 * @param {object} opts
 * @param {object|null} opts.agents 宿主 AgentRegistry（有 get/list 即可）
 * @param {(input:{content:Array,source:object})=>object} opts.makeMessage 消息工厂
 * @param {object} [opts.logger]
 */
export const PARKED_TTL_MS = 24 * 60 * 60 * 1000; // 暂存消息最多留 24h
export const PARKED_MAX_TOTAL = 200;               // 全局最多 200 条
export const PARKED_MAX_BYTES = 256 * 1024;        // 全局落盘正文最多 256KB

export function createTransport({ agents = null, makeMessage, logger = null, initialParked = null, onParkedChange = null, onDelivery = null,
  wake = null, silentDeliver = null,
  parkedTtlMs = PARKED_TTL_MS, parkedMaxTotal = PARKED_MAX_TOTAL, parkedMaxBytes = PARKED_MAX_BYTES } = {}) {
  /**
   * convId -> 未送达的消息（目标对话未打开时暂存）。
   * 以前纯内存，重启即丢；现在可选地把队列快照交给宿主落盘，
   * 并在创建时从持久化状态恢复。
   */
  const parked = new Map();
  const now = Date.now();
  const seenBytes = { n: 0 };
  if (initialParked && typeof initialParked === 'object' && !Array.isArray(initialParked)) {
    for (const [id, list] of Object.entries(initialParked)) {
      if (!Array.isArray(list)) continue;
      // 恢复时先做体检：丢掉过期条目、超长正文、超过全局预算的尾部条目。
      // 补投仍需要正文，所以不删正文，只是给队列设硬上限。
      const kept = [];
      for (const m of list) {
        if (!m || typeof m !== 'object') continue;
        if (m.parkedAt && now - m.parkedAt > parkedTtlMs) continue;
        const text = String(m.text ?? '').slice(0, 8000);
        // 纯 JS 估算字节数（不假设 Buffer 存在：这个文件也可能被打进 bundle）
        const bytes = text.length + (text.match(/[^\x00-\x7f]/g) || []).length * 2;
        if (seenBytes.n + bytes > parkedMaxBytes || kept.length >= 50) continue;
        seenBytes.n += bytes;
        kept.push({ ...m, text });
      }
      if (kept.length) parked.set(id, kept);
    }
  }
  const stats = { delivered: 0, parked: 0, failed: 0, flushed: 0, steered: 0, queued: 0, merged: 0, expired: 0 };
  const notifyParked = () => { try { onParkedChange?.(exportParked()); } catch { /* 落盘失败不影响投递 */ } };
  // 每次真实投递（成功/暂存/失败）都通知一次宿主层：用于驱动悬浮条纸飞机
  // 与消息台账。fire-and-forget，异常绝不影响投递结果本身。
  // 只传「明确列白的字段」：绝不把 input 全文展开，避免把消息正文误带进回调、
  // 进而被落盘（teams.json 不该变成消息库）。正文只给 200 字预览。
  const emit = (result, input) => {
    if (typeof onDelivery !== 'function') return;
    try {
      onDelivery({
        status: result.status, via: result.via, queueDepth: result.queueDepth,
        channel: result.channel || '', arrival: result.arrival || '',
        demoted: result.demoted || '',
        mergedCount: result.mergedCount || 0,
        reason: result.reason || '',
        to: input.to || '', from: input.from || '', fromName: input.fromName || '',
        toName: input.toName || '', leg: input.leg || '', mode: input.mode || '',
        messageId: input.meta?.messageId || result.messageId || '',
        textPreview: String(input.text || '').slice(0, 200),
        at: Date.now(),
      });
    } catch { /* noop */ }
  };

  function exportParked() {
    const out = {};
    for (const [id, q] of parked) if (q.length) out[id] = q.slice();
    return out;
  }

  const warn = (msg) => {
    try { logger?.warn?.(`conversation-teams: ${msg}`); } catch { /* 日志失败不影响主流程 */ }
  };

  function lookup(id) {
    if (!agents || typeof agents.get !== 'function') return null;
    try {
      return agents.get(id) || null;
    } catch {
      return null;
    }
  }

  function listLive() {
    if (!agents || typeof agents.list !== 'function') return [];
    try {
      return agents.list() || [];
    } catch {
      return [];
    }
  }

  /** Agent → 对外的对话状态。DSH 里 status 只有 idle / running。 */
  function statusOf(id) {
    const agent = lookup(id);
    if (agent === undefined || agent === null) return 'closed';
    try {
      return agent.status === 'running' ? 'busy' : 'idle';
    } catch {
      return 'idle';
    }
  }

  function pruneExpired() {
    const cut = Date.now() - parkedTtlMs;
    let changed = false;
    for (const [id, q] of parked) {
      const kept = q.filter((m) => !m.parkedAt || m.parkedAt >= cut);
      if (kept.length !== q.length) { changed = true; if (kept.length) parked.set(id, kept); else parked.delete(id); }
    }
    // 全局条数硬上限：从最老的开始丢，保证 teams.json 不会变成消息库
    let total = [...parked.values()].reduce((n, q) => n + q.length, 0);
    if (total > parkedMaxTotal) {
      const flat = [];
      for (const [id, q] of parked) q.forEach((m, i) => flat.push({ id, i, at: m.parkedAt || 0 }));
      flat.sort((a, b) => a.at - b.at);
      const drop = new Set();
      for (let k = 0; k < total - parkedMaxTotal; k += 1) drop.add(flat[k].id + '#' + flat[k].i);
      for (const [id, q] of parked) {
        const kept = q.filter((m, i) => !drop.has(id + '#' + i));
        if (kept.length) parked.set(id, kept); else parked.delete(id);
      }
      changed = true;
    }
    return changed;
  }

  function park(id, item) {
    pruneExpired();
    const queue = parked.get(id) || [];
    // 单条正文限长：落盘的正文永不膨胀
    const text = String(item.text ?? '').slice(0, 8000);
    queue.push({ ...item, text, parkedAt: Date.now() });
    parked.set(id, queue);
    stats.parked += 1;
    notifyParked();
    return queue.length;
  }

  /**
   * 真投递。
   *
   * `park` 是内部开关：正常投递时目标未打开就暂存；flush 补投时必须传 false，
   * 否则 deliver 自己入队、flush 又入队一次，同一条消息会被投两遍。
   *
   * @returns {Promise<{status:'delivered'|'parked'|'failed', via?:string, messageId?:string, reason?:string, queueDepth?:number}>}
   */
  async function deliverRaw({ to, from, fromName, relayByName = '', relay = false, leg = '', relayToName = '', mode = '', text, context = null, meta = null, park: shouldPark = true, wakeMe = true,
    urgent = false, delivery = 'auto', mergedIds = null, mergedCount = 0, agentHint, expiresAt = 0 }) {
    if (!to) return { status: 'failed', reason: '缺少目标对话 id' };
    if (!text) return { status: 'failed', reason: '消息正文为空' };
    let wakeNote = null;   // 是否自动唤醒了目标（供 send 回报「派活即开工」）

    // agentHint：调用方（deliver）已经查过一次 registry，这里不再重复查，
    // 保证「一次投递一次 registry 读」——否则忙闲判断会让 lookup 次数翻倍。
    let agent = agentHint !== undefined ? agentHint : lookup(to);
    if (!agent && wakeMe && typeof wake === 'function') {
      // 阻塞级 1「派活不等于开工」：目标没打开时，先用宿主 agents.resume 尝试
      // 把持久化会话恢复成活 Agent，再重新查找。失败如实带原因返回、不假装开工。
      let wakeInfo = null;
      try { wakeInfo = await wake(to); } catch (error) { wakeInfo = { ok: false, reason: String(error) }; }
      if (wakeInfo?.ok) {
        agent = wakeInfo.agent || lookup(to);
        if (agent) wakeNote = { resumed: true, wakeReason: wakeInfo.reason || '' };
        else wakeInfo = { ok: false, reason: '恢复成功但会话仍未注册为活 Agent' };
      }
      if (!agent) wakeNote = { resumed: false, wakeReason: wakeInfo?.reason || '宿主无法自动打开' };
    }
    if (!agent) {
      const reason = wakeNote?.wakeReason
        ? `目标对话未打开，且自动恢复未成功：${wakeNote.wakeReason}；消息已暂存，仍需手动打开该会话`
        : '目标对话当前未打开，消息已暂存，等它下次打开时补投';
      if (!shouldPark) {
        return { status: 'parked', reason };
      }
      const depth = park(to, { from, fromName, relayByName, relay, leg, relayToName, mode, text, context, meta, expiresAt });
      return {
        status: 'parked',
        reason,
        queueDepth: depth,
        ...(expiresAt ? { expiresAt } : {}),
        ...(wakeNote ? { wake: wakeNote } : {}),
      };
    }

    if (typeof makeMessage !== 'function') {
      stats.failed += 1;
      return { status: 'failed', reason: '宿主未提供消息工厂，无法投递' };
    }

    let message;
    try {
      message = makeMessage({
        content: [{ type: 'text', text: buildRelayText({ fromName, fromId: from, relayByName, relay, leg, relayToName, text, context, meta }) }],
        source: sourceFor(agent),
      });
    } catch (error) {
      stats.failed += 1;
      warn(`构造消息失败：${String(error)}`);
      return { status: 'failed', reason: `构造消息失败：${String(error)}` };
    }

    // 目标是否正忙：busy 时 followup 会被宿主压进 next-turn，必须等整轮结束。
    // 这是宿主 inbox 的 turn 边界，不是插件队列——所以只能换通道，不能靠调队列。
    const busy = statusOf(to) === 'busy';
    const wantSteer = urgent === true || delivery === 'steer';
    const extra = mergedCount ? { mergedCount, mergedIds: mergedIds || [] } : {};

    // A：steer = next-step + 唤醒。目标在跑时，消息在**当前轮的下一个 step 边界**
    // 就被 claim（宿主：nextStep 非空则本轮不结束）；目标空闲时直接开新一轮。
    // 宿主老版本没有 steer 时静默回落 followup，不假装插话成功。
    //
    // 归因（V24）：回落时必须在返回值上留痕，否则「要求了 steer 但宿主不支持」
    // 和「压根没要求 steer」在结果里长得一模一样，测试就失去鉴别力——
    // 测出「对方下一步看到了」，无法判断是 steer 生效还是碰巧那一轮很短。
    let demoted = '';
    if (wantSteer && typeof agent.steer !== 'function') demoted = 'no-steer';
    if (wantSteer && typeof agent.steer === 'function') {
      try {
        agent.steer(message);
        stats.steered += 1;
        return {
          status: 'delivered', via: 'next-step', channel: 'steer',
          arrival: busy ? 'next-step' : 'immediate', queued: false,
          messageId: message?.id, ...extra,
          ...(wakeNote ? { wake: wakeNote } : {}),
        };
      } catch (error) {
        demoted = 'steer-error';
        warn(`steer 投递到 ${to} 失败，回落 followup：${String(error)}`);
      }
    }

    // followup：排队一个独立 turn 并唤醒 driver。目标忙时宿主排进 next-turn。
    try {
      if (typeof agent.followup === 'function') {
        agent.followup(message);
        stats.delivered += 1;
        if (busy) stats.queued += 1;
        return {
          // D：诚实语义——目标正忙时这条只是进了宿主的 next-turn，对方还没看到。
          // 以前一律回 delivered，调用方会误以为「已读」，这是同一类「假成功」。
          status: busy ? 'queued' : 'delivered',
          via: 'followup', channel: 'followup',
          arrival: busy ? 'turn-end' : 'immediate', queued: busy,
          messageId: message?.id, ...extra,
          // demoted 只在你要求了 steer 却没走成时出现：'no-steer'=宿主没这能力，
          // 'steer-error'=调了但抛错。没有这个字段就是「本来就走 followup」。
          ...(demoted ? { demoted, requested: 'steer' } : {}),
          ...(busy ? { reason: '目标正忙，已排入其 next-turn：要等当前这一轮跑完才会被读取' } : {}),
          ...(wakeNote ? { wake: wakeNote } : {}),
        };
      }
      // 老宿主：send(message, target, wakeup)。next-turn + wakeup=true 等价于 followup。
      if (typeof agent.send === 'function') {
        agent.send(message, 'next-turn', true);
        stats.delivered += 1;
        if (busy) stats.queued += 1;
        return {
          status: busy ? 'queued' : 'delivered',
          via: 'send', channel: 'followup',
          arrival: busy ? 'turn-end' : 'immediate', queued: busy,
          messageId: message?.id, ...extra,
          ...(demoted ? { demoted, requested: 'steer' } : {}),
          ...(busy ? { reason: '目标正忙，已排入其 next-turn：要等当前这一轮跑完才会被读取' } : {}),
          ...(wakeNote ? { wake: wakeNote } : {}),
        };
      }
      // 连 send 都没有：inject 只进上下文不唤醒，不满足「对话间通信」的语义，明确报错。
      stats.failed += 1;
      return { status: 'failed', reason: '该对话的 Agent 没有 followup/send 能力，宿主版本可能过旧' };
    } catch (error) {
      stats.failed += 1;
      warn(`投递到 ${to} 失败：${String(error)}`);
      return { status: 'failed', reason: `投递失败：${String(error)}` };
    }
  }

  /**
   * B：合并窗口。
   *
   * 目标正忙时，后续消息反正要等；逐条投只会让宿主 next-turn 里堆 N 项、对方连跑 N 轮，
   * 延迟线性恶化。这里在插件侧把同一 from→to 的多条压成一个队列位（900ms 窗口，
   * 最多 8 条）。目标空闲时**不合并**——那会白加延迟；urgent/steer 永不合并；
   * flush 补投（park:false / wakeMe:false）也不合并，避免把补投顺序打乱。
   *
   * 合并后每条被子消息各自 resolve，messageId 保留自己的，台账才对得上；
   * 另外带 merged / mergedCount / mergedIds 三个字段，让调用方知道发生过合并。
   */
  const MERGE_WINDOW_MS = 900;
  const MERGE_MAX_ITEMS = 8;
  const mergeBuf = new Map();   // `${from}>${to}` -> { items:[{input,resolve}], timer }

  const mergeKeyOf = (input) => `${input?.from || ''}>${input?.to || ''}`;

  function canMerge(input, agent) {
    if (!input?.to || !input?.text) return false;
    if (input.urgent === true || input.delivery === 'steer') return false;
    // 审批票（leg='approval'）永不合并：它的正文是一张结构化票面，合并会把
    // 两张票揉成一条、状态也共享，主指挥就没法逐张裁决了。900ms 窗口内同时
    // 来两张票在成员多的团队里很常见，所以这不是理论问题。
    if (input.leg === 'approval') return false;
    if (input.park === false || input.wakeMe === false) return false;
    if (String(input.text).length > 2000) return false;   // 大消息不合并，避免超长
    // 与 statusOf 同口径（status==='running' 即忙），但直接用已查到的 agent，
    // 不再二次读 registry——投递路径上的 registry 读次数必须可预测。
    try { return !!agent && agent.status === 'running'; } catch { return false; }
  }

  const deliverNow = async (input, agent = undefined) => {
    const result = await deliverRaw({ ...input, agentHint: agent });
    emit(result, input || {});
    return result;
  };

  async function flushMerge(key) {
    const buf = mergeBuf.get(key);
    if (!buf) return;
    mergeBuf.delete(key);
    if (buf.timer) { try { clearTimeout(buf.timer); } catch { /* noop */ } }
    const items = buf.items;
    if (!items.length) return;

    if (items.length === 1) {
      try { items[0].resolve(await deliverNow(items[0].input)); }
      catch (error) { items[0].resolve({ status: 'failed', reason: String(error) }); }
      return;
    }

    const last = items[items.length - 1].input;
    const mergedIds = items.map((it) => it.input.meta?.messageId || '').filter(Boolean);
    const body = items.map((it, i) => `${i + 1}. ${String(it.input.text || '').trim()}`).join('\n').slice(0, 7000);
    const mergedInput = {
      ...last,
      text: `[同一发送方 ${items.length} 条合并投递 · 逐条如下，按时间顺序]\n${body}`,
      meta: { ...(last.meta || {}), mergedIds, mergedCount: items.length },
      mergedCount: items.length,
      mergedIds,
    };
    stats.merged += items.length;

    let result;
    try { result = await deliverNow(mergedInput); }
    catch (error) { result = { status: 'failed', reason: String(error) }; }
    for (const it of items) {
      it.resolve({
        ...result,
        merged: true, mergedCount: items.length, mergedIds,
        // 每条保留自己的 messageId：发件箱/回执都按原 id 关联，不被合并改写。
        messageId: it.input.meta?.messageId || result.messageId,
      });
    }
  }

  /** 对外投递入口：先决定「合并还是立即投」，再补一次事件通知。 */
  function deliver(input) {
    // 只在这里读一次 registry，后续忙闲判断与真实投递共用这份结果。
    const agent = input?.to ? lookup(input.to) : null;
    if (!canMerge(input, agent)) {
      const key = mergeKeyOf(input);
      // 顺序守恒：同一链路上若还有待合并的，先把它投出去，再投这条。
      if (mergeBuf.has(key)) return flushMerge(key).then(() => deliverNow(input, agent));
      return deliverNow(input, agent);
    }
    const key = mergeKeyOf(input);
    return new Promise((resolve) => {
      const buf = mergeBuf.get(key) || { items: [], timer: null };
      buf.items.push({ input, resolve });
      if (buf.timer) { try { clearTimeout(buf.timer); } catch { /* noop */ } }
      buf.timer = setTimeout(() => { void flushMerge(key); }, MERGE_WINDOW_MS);
      // 不 unref：这个定时器承载着「把消息投出去」的 Promise，unref 会让进程提前
      // 退出、Promise 永远悬空（测试里表现为 cancelledByParent）。900ms 的短定时器
      // 不值得我们为它冒丢消息的风险。
      mergeBuf.set(key, buf);
      if (buf.items.length >= MERGE_MAX_ITEMS) void flushMerge(key);
    });
  }

  /** 卸载/退出前把待合并的消息立即投出去，不留悬挂的 Promise。 */
  async function flushMerges() {
    const keys = [...mergeBuf.keys()];
    for (const key of keys) await flushMerge(key);
    return keys.length;
  }

  /**
   * 目标对话打开时补投暂存消息。
   *
   * 以前返回成功条数、failed 的分支只 `continue`，调用方又是
   * `void flush(...)`，投不进去的消息被静默跳过、统计也不涨。现在返回
   * `{ delivered, failed:[{reason, ...}], parked, ok }`，并累计 stats.failed。
   *
   * 顺序与守恒仍是硬要求：补投用 park:false，中途目标又关了就把「当前这条
   * + 后面所有」按原顺序整体塞回队首，不能 break 了事。
   */
  async function flush(to) {
    const result = { ok: true, delivered: 0, failed: [], parked: 0, expired: 0 };
    const queue = parked.get(to);
    if (!queue || queue.length === 0) return result;
    const pending = queue.splice(0, queue.length);
    if (queue.length === 0) parked.delete(to);

    let i = 0;
    for (; i < pending.length; i++) {
      // 0.25：过期票不再补投。审批票带 expiresAt——主指挥上线时若这张票早已
      // 超时（宿主已按兜底拒绝、请求方那次调用也失败了），再把票面投过去只会
      // 让它去答一张不存在的票，双方状态彻底对不上。宁可不投，并如实计数。
      const exp = Number(pending[i].expiresAt) || 0;
      if (exp && exp <= Date.now()) {
        stats.expired += 1;
        result.expired += 1;
        continue;
      }
      // 补投用 park:false（不再入队）+ wakeMe:false（此刻目标已被 agent/created 打开），
      // 避免 deliver 自己入队、flush 又入队一次导致同一条消息投两遍。
      const r = await deliver({ ...pending[i], to, park: false, wakeMe: false });
      if (r.status === 'delivered') { result.delivered += 1; continue; }
      if (r.status === 'parked') break; // 目标又关了：当前这条及其后原样留下
      // failed：确实投不进去（无 followup 能力等）。记账 + 记统计 + 回报调用方，
      // 既不丢弃整批也不假装成功。
      stats.failed += 1;
      result.failed.push({ reason: r.reason || '投递失败', from: pending[i].from, to, at: Date.now() });
    }

    const rest = pending.slice(i);
    if (rest.length) {
      const again = parked.get(to) || [];
      parked.set(to, [...rest, ...again]);
      result.parked = rest.length;
    }
    stats.flushed += result.delivered;
    result.ok = result.failed.length === 0;
    notifyParked();
    return result;
  }

  /**
   * 静默投递（无需回复的确认/回执）——写进目标上下文但不唤醒它，
   * 因此不会白白让对方跑一轮。仅在宿主提供 inject/send(false) 时可用。
   * @returns {{status:'delivered'|'parked'|'failed', reason?:string}}
   */
  async function deliverSilent({ to, text, meta = null }) {
    if (!to) return { status: 'failed', reason: '缺少目标对话 id' };
    if (!text) return { status: 'failed', reason: '静默消息正文为空' };
    if (typeof silentDeliver !== 'function') {
      return { status: 'failed', reason: '宿主未提供静默投递能力（inject/send）' };
    }
    let agent = lookup(to);
    if (!agent) return { status: 'parked', reason: '目标对话未打开；静默回执不唤醒、也不暂存，等对方上线后由台账体现' };
    let message;
    try {
      message = makeMessage({
        content: [{ type: 'text', text: buildRelayText({
          fromName: meta?.fromName || '对话团队', fromId: meta?.from || 'system',
          relay: false, leg: 'silent-ack', text, meta,
        }) }],
        source: sourceFor(agent),
      });
    } catch (error) { return { status: 'failed', reason: `构造静默消息失败：${String(error)}` }; }
    const ok = silentDeliver(agent, message);
    return ok
      ? { status: 'delivered', via: 'inject', silent: true, messageId: message?.id }
      : { status: 'failed', reason: '目标 Agent 不支持 inject/send(false)' };
  }

  return {
    canDeliver: () => !!(agents && typeof agents.get === 'function' && typeof makeMessage === 'function'),
    hasRegistry: () => !!(agents && typeof agents.get === 'function'),
    lookup,
    listLive,
    statusOf,
    deliver,
    deliverSilent,
    flush,
    flushMerges,
    pendingMerges: () => mergeBuf.size,
    parkedOf: (id) => (parked.get(id) || []).slice(),
    parkedCount: () => [...parked.values()].reduce((n, q) => n + q.length, 0),
    // 以前只有 length，排障时「排队里到底是哪句话」看不到，只能去读
    // teams.json。现在带上正文（限长）与 messageId，让 snapshot 里就能核对。
    parkedDetail: () => Object.entries(exportParked()).flatMap(([to, list]) => list.map((m, i) => ({
      to, index: i, from: m.from || '', fromName: m.fromName || '', leg: m.leg || '',
      length: String(m.text || '').length,
      text: String(m.text || '').slice(0, 2000),   // 正文可见，供排障核对
      messageId: m.meta?.messageId || '',
      parkedAt: m.parkedAt || 0,
    }))),
    exportParked,
    stats: () => ({ ...stats }),
  };
}

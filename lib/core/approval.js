/**
 * 主指挥代审批（approval broker）。
 *
 * 背景：DSH 的工具管线在「工作区外修改」这类动作前会走审批缝（ctx.approval），
 * 由 `approval/request` waterfall 上的 answerer 决定放行还是拒绝。默认没有
 * answerer 时是 fail-closed。用户不想每一条都自己点，于是把决定权交给团队的
 * 主指挥对话：插件在这里做「转达 + 等决定 + 记账」。
 *
 * 三条硬约束，任何一条不满足就原样交回下游（等于让界面照常问人）：
 *  1. 总开关必须开；
 *  2. 请求方必须是某个团队的成员，且该团队有主指挥；
 *  3. 请求方不能就是主指挥本人 —— 否则它一边等自己的批准一边被自己等，必然死锁。
 *
 * 本模块零宿主依赖：agents / send / now 全部注入，可以在干净目录里跑单测。
 */

// 'allow'（主指挥不在/超时就自动放行）是能被写进设置、且生效时
// 没有二次确认的危险档。用户要的是「交给主指挥核实」，不是「没人管就放行」，
// 所以直接移除。老存档里的 allow 会被归一成 reject。
export const FALLBACKS = ['human', 'reject'];

/** 交给主指挥的默认判定口径。可在设置里改，改完立刻生效。 */
export const DEFAULT_POLICY = [
  '先看下面的「工具实参」与「工作目录」，再决定；不要只凭一句 reason 判断。',
  '只读操作（读文件、列目录、搜索、查看状态）放行。',
  '写入或删除限在该团队工作区内、系统临时目录、以及本次任务明确要产出的路径上时放行。',
  '改动系统配置、软件安装目录、用户主目录下的隐藏配置（.ssh / .env / 密钥 / 凭证）时拒绝。',
  '实参缺失、看不懂要做什么、或者理由与工具名/实参对不上时拒绝，并在 note 里写清缺什么信息。',
].join('\n');

const MAX_LOG = 200;
const MAX_WAIT_MS = 10 * 60 * 1000;
/** 单次「转达给主指挥」的最长等待：send 自己挂住时不能把请求方永久吊着。 */
const SEND_GUARD_MS = 30_000;
/** 唤醒主指挥的上限：宿主 resume 要重建 preset 工具层，但不是无限等。 */
const WAKE_GUARD_MS = 20_000;

// 工具实参旁路缓存的硬上限：只在本进程内存，绝不落盘。
const MAX_ARGS_CACHE = 256;
const ARGS_CACHE_TTL_MS = 90_000;

const uid = () => Math.random().toString(36).slice(2, 8);

function clip(text, n) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

/**
 * 从工具实参文本里挖出工作目录，作为 ticket.cwd 的兜底（0.22.0）。
 *
 * 背景：宿主 ApprovalRequest 顶层不带 cwd/workdir，适配层探测为空 → 票的
 * 「工作目录」行被 buildAskText 过滤掉；但实参 JSON 里往往就带 workdir
 * （实参 JSON 的最后一个键即 `"workdir": "C:\\Users\\...\\Temp"`）。
 * 这里把那个值补进票的结构字段 cwd，消息自然渲染出「工作目录」行，请求方
 * 的裁决回写也多一个结构化字段。
 *
 * 安全边界：纯展示用途 —— 只补字段，绝不改变放行/拒绝语义；挖不到就返回
 * 空串，保持原行为。优先 workdir（命令类工具真正的执行目录），其次 cwd /
 * workingDirectory。JSON.parse 会把 `\\` 还原成 `\`，正是要展示的路径。
 *
 * @param {string} argsText
 * @returns {string} 命中的工作目录（限长 400），未命中返回 ''
 */
export function cwdFromArgs(argsText) {
  const s = String(argsText || '').trim();
  if (!s) return '';
  const keys = ['workdir', 'cwd', 'workingDirectory'];
  try {
    const obj = JSON.parse(s);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
    for (const k of keys) {
      const v = obj[k];
      if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 400);
    }
    return '';
  } catch {
    // 实参过长被截断时 JSON.parse 会失败；窄正则兜底只匹配这三个键的
    // 字符串值，并把 JSON 的 \\ 转义还原成 \。仅用于展示，不改变语义。
    const m = s.match(/"(?:workdir|cwd|workingDirectory)"\s*:\s*"((?:\\.|[^"\\])*)"/);
    if (!m || !m[1]) return '';
    try { return JSON.parse(`"${m[1]}"`).slice(0, 400); } catch { return ''; }
  }
}

/**
 * 工具实参旁路缓存。
 *
 * 背景：宿主 ApprovalRequest 刻意不带实参（dsh-user-approval/src/index.ts:
 * "callId links to an already presented tool call, so arguments are not
 * duplicated here"），审批载荷里读不到命令/路径。但工具流水线的
 * `tools/pre-execute` waterfall 先于审批触发，其 exec 带 callId + arguments。
 * 于是插件在 pre-execute 把实参按 callId 记进这个缓存，审批 answerer 再用
 * req.callId 取回，回填进票正文，主指挥才有依据判断「装包」还是「写系统目录」。
 *
 * 安全边界：
 *  - 纯内存、有 TTL、有条目上限，消费即删，绝不落盘、不进 state；
 *  - 只做「有没有」的辅助判断，不改变任何放行/拒绝语义 —— 取不到实参时
 *    broker 走原来的「宿主未提供 → 拒绝」口径，不会因此放行。
 *
 * @param {{now?:()=>number, ttlMs?:number, max?:number}} [opts]
 */
export function createToolArgsCache({ now = () => Date.now(), ttlMs = ARGS_CACHE_TTL_MS, max = MAX_ARGS_CACHE } = {}) {
  /** callId -> { argsText, toolName, at } */
  const map = new Map();

  function prune() {
    const cutoff = now() - ttlMs;
    for (const [k, v] of map) if (v.at < cutoff) map.delete(k);
    // 条目上限：超出后丢最旧的（Map 迭代顺序即插入顺序）。
    while (map.size > max) map.delete(map.keys().next().value);
  }

  return {
    /** pre-execute 阶段写入。argsText 需调用方限长。 */
    remember(callId, argsText, toolName = '') {
      const key = String(callId || '');
      if (!key || !argsText) return;
      map.set(key, { argsText: String(argsText), toolName: String(toolName || ''), at: now() });
      prune();
    },
    /** 审批阶段取回并立即删除（同一 callId 只消费一次）。 */
    take(callId) {
      const key = String(callId || '');
      if (!key) return null;
      const v = map.get(key) || null;
      map.delete(key);
      if (!v) return null;
      if (now() - v.at > ttlMs) return null;
      return v;
    },
    size: () => map.size,
  };
}

/**
 * @param {object} opts
 * @param {object} opts.state          model 的 state（读写 state.approvals）
 * @param {() => object} opts.settings 返回 resolve 后的设置
 * @param {object|null} opts.agents   宿主 AgentRegistry（get）
 * @param {(input:{to:string,text:string})=>Promise<any>} [opts.send] 给主指挥发消息
 * @param {() => number} [opts.now]
 * @param {object} [opts.logger]
 * @param {{take:(callId:string)=>object|null}} [opts.toolArgsCache] 工具实参旁路缓存
 */
export function createApprovalBroker({ state, settings, agents = null, send = null, now = () => Date.now(), logger = null, unrefTimers = true, onChange = null, toolArgsCache = null, wake = null } = {}) {
  /** ticketId -> { resolve, timer, ticket } */
  const waiting = new Map();
  /**
   * 以前每个主指挥最多 3 条待批，第 4 条起直接 `return 'next'` 交回
   * 界面 —— 五个成员同时越界时前 3 条走代理、后 2 条弹给用户，行为不一致且
   * 请求方看不到差别。改成全局软上限 + 排队：超出的票进 queued 状态，等有
   * 空位自动补发，所有请求都走同一条链路。
   */
  const MAX_INFLIGHT = 12;
  const MAX_QUEUE = 24;
  const queue = [];

  if (!Array.isArray(state.approvals)) state.approvals = [];

  // 以前只在 tools.js 的 decide 那次 touch() 落盘，超时/取消/卸载/
  // 送达失败改的 status 都不落盘，重启就丢。现在任何流水变更都通知宿主落盘。
  const persist = () => { try { onChange?.(); } catch { /* 落盘失败不影响判定 */ } };

  const cfg = () => {
    const s = (typeof settings === 'function' ? settings() : settings) || {};
    // settings.resolve() 对开关项返回的是展示对象 {on, disabled, ...}，
    // 对取值项返回原始值。这里两种都吃，否则「关了开关还在接管」。
    const flag = (k) => {
      const v = s[k];
      if (v && typeof v === 'object') return !!(v.on && !v.disabled);
      return !!v;
    };
    const fallback = FALLBACKS.includes(s.approvalFallback) ? s.approvalFallback : 'reject';
    const timeout = Number(s.approvalTimeoutMs);
    return {
      // 设置里的键叫 autoApprove（UI 上是「由主指挥代批准」），别写成 approvalProxy
      on: flag('autoApprove') || flag('approvalProxy'),
      fallback,
      // 下限只管用户输入（settings.clampTimeout）；这里只做合法性判断，
      // 否则单测传 60ms 会被抬到 120s
      timeoutMs: Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, MAX_WAIT_MS) : 120000,
      policy: typeof s.approvalPolicy === 'string' && s.approvalPolicy.trim() ? s.approvalPolicy : DEFAULT_POLICY,
    };
  };

  function lookupAgent(id) {
    if (!agents || typeof agents.get !== 'function') return null;
    try { return agents.get(id) || null; } catch { return null; }
  }

  /** 请求方属于哪个团队、主指挥是谁。不属于任何团队则返回 null。 */
  function teamOf(convId) {
    for (const t of state.teams || []) {
      if ((t.convIds || []).includes(convId)) {
        return { team: t, leadId: t.leadId || null };
      }
    }
    return null;
  }

  function nameOf(convId) {
    const c = state.conversations?.[convId];
    if (!c) return convId;
    return String(c.name || c.title || '').trim() || convId;
  }

  /**
   * 确保主指挥真的在。
   *
   * 0.25：以前主指挥不在 registry 就直接放回界面（lead-offline）。但主指挥
   * 被切到后台、或会话被卸载后再打开时，它其实还活着，只是没注册成活 Agent——
   * 于是一张本该它批的票静默交回界面，而请求方还在等它。这和「派活即开工」
   * 是同一类问题，解法也一样：先尝试唤醒，唤不醒才承认没人在。
   *
   * 唤醒本身要花时间（宿主 resume 会重建 preset 的工具层），所以给一个上限；
   * 同一主指挥的并发票共用一次唤醒，别把 resume 打成一串。
   */
  const waking = new Map();   // leadId -> Promise<boolean>
  async function ensureLead(leadId) {
    const live = lookupAgent(leadId);
    if (live) return live;
    if (typeof wake !== 'function') return null;
    if (!waking.has(leadId)) {
      const p = (async () => {
        let guard = null;
        try {
          const guarded = new Promise((resolve) => {
            guard = setTimeout(() => resolve({ ok: false, reason: '唤醒超时' }), WAKE_GUARD_MS);
            if (unrefTimers && typeof guard?.unref === 'function') guard.unref();
          });
          let r;
          try {
            r = await Promise.race([Promise.resolve(wake(leadId)), guarded]);
          } finally {
            // 唤醒先返回时必须摘掉守卫定时器，否则单测/短进程会白等 20 秒。
            if (guard) { try { clearTimeout(guard); } catch { /* noop */ } }
          }
          if (r && r.ok) return true;
          logger?.warn?.(`conversation-teams: 唤醒主指挥失败：${r?.reason || '未知原因'}`);
          return false;
        } catch (error) {
          logger?.warn?.(`conversation-teams: 唤醒主指挥异常：${String(error)}`);
          return false;
        }
      })();
      waking.set(leadId, p);
      // 并发票在上面拿到的都是同一个 p；结束后即出表，下次真失败还能重试。
      void p.then(() => waking.delete(leadId));
    }
    const ok = await waking.get(leadId);
    return ok ? lookupAgent(leadId) : null;
  }

  function record(ticket, patch) {
    const i = state.approvals.findIndex((x) => x.id === ticket.id);
    if (i >= 0) state.approvals[i] = { ...state.approvals[i], ...patch };
    persist();
    return state.approvals[i] || null;
  }

  function trim() {
    if (state.approvals.length > MAX_LOG) state.approvals.splice(0, state.approvals.length - MAX_LOG);
  }

  /** 队里有空位时把排队票放进来，保证所有请求走同一条链路。 */
  function pump() {
    while (queue.length && waiting.size < MAX_INFLIGHT) {
      const item = queue.shift();
      if (item.settled) continue;
      item.settled = true;
      if (item.timer) clearTimeout(item.timer);
      start(item.req).then(item.resolve, () => item.resolve('next'));
    }
  }

  /**
   * 建槽位：只登记「谁来收结果」与取消信号，**不启动计时**。
   *
   * 0.25：以前计时和建票同时开始，主指挥正忙（长任务一轮跑几分钟）时，
   * 排队时间直接从 120 秒窗口里扣掉，票在主指挥真正看到之前就过期了。
   * 现在拆两步：先建槽位 → 投递 → 投递被宿主接受后才 armTimeout 起算。
   * 这样「有效期 120 秒」变成「主指挥拿到手后有 120 秒」，与设置页的语义一致。
   */
  function openSlot(ticket, signal) {
    return new Promise((resolve) => {
      let done = false;
      let onAbort = null;
      const finish = (outcome, why, extra = {}) => {
        if (done) return;
        done = true;
        // 长会话里每张票都挂一个 abort 监听会越积越多，结束即摘掉。
        if (onAbort && signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort); } catch { /* noop */ }
        }
        const slot = waiting.get(ticket.id);
        if (slot?.timer) { try { clearTimeout(slot.timer); } catch { /* noop */ } }
        if (slot?.remindTimer) { try { clearTimeout(slot.remindTimer); } catch { /* noop */ } }
        waiting.delete(ticket.id);
        record(ticket, {
          status: why,
          // ms 保持历史语义（建票→结束，含排队），waitMs 是「送达→结束」，
          // 排障时看后者才分得清「等太久」和「排队太久」。
          ms: now() - ticket.startedAt,
          waitMs: now() - (ticket.deliveredAt || ticket.startedAt),
          ...(why === 'timeout' ? { note: ticket.note || '超时，按设置的兜底策略处理' } : {}),
          ...extra,
        });
        trim();
        resolve(outcome);
        queueMicrotask(pump);
      };
      const slot = { resolve: finish, ticket, timer: null, remindTimer: null, deadline: 0, armed: false };
      waiting.set(ticket.id, slot);
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => finish('cancelled', 'cancelled');
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  /** 催办触发点：窗口走完 65% 时补一条提醒，留给主指挥剩下 35%。 */
  const REMIND_RATIO = 0.65;
  /** 太短的窗口不催——两条消息互相打断比不说话更糟。生产窗口是 120s，这条下限只影响单测级别的短窗口。 */
  const REMIND_MIN_MS = 1000;

  /**
   * 投递成功后才开始计时（0.25 的核心修复）。
   *
   * 顺带补一条催办：票快过期时给主指挥发一条短提醒。目的不是「多喊一遍」，
   * 而是把「它压根没看见」压缩成「它看见了但没来得及答」——这两种状态在
   * 审批流水里必须可分，否则用户永远查不出票是丢在哪一步。
   */
  function armTimeout(ticket, timeoutMs) {
    const slot = waiting.get(ticket.id);
    if (!slot) return;
    if (!ticket.deliveredAt) ticket.deliveredAt = now();
    ticket.deadline = ticket.deliveredAt + timeoutMs;
    slot.deadline = ticket.deadline;
    slot.armed = true;
    record(ticket, { status: 'pending', phase: 'armed', deliveredAt: ticket.deliveredAt, deadline: ticket.deadline });

    slot.timer = setTimeout(() => {
      const c = cfg();
      // 'allow' 已移除：没人答上来时只能在「拒绝」和「交回用户」之间选，
      // 绝不存在「主指挥不在就自动放行」。
      if (c.fallback === 'human') slot.resolve('next', 'timeout-human');
      else slot.resolve('rejected', 'timeout-reject');
    }, timeoutMs);
    // 生产里 unref：等待审批不该阻止宿主进程退出。单测里要留着，否则
    // 事件循环空转会直接把挂起的用例判成 cancelled。
    if (unrefTimers && typeof slot.timer?.unref === 'function') slot.timer.unref();

    if (timeoutMs >= REMIND_MIN_MS && typeof send === 'function') {
      slot.remindTimer = setTimeout(() => {
        if (!waiting.has(ticket.id)) return;
        const left = Math.max(1, Math.round((ticket.deadline - now()) / 1000));
        const c = cfg();
        void Promise.resolve(send({
          to: ticket.leadId,
          text: `[对话团队 · 审批催办 #${ticket.id}] 还有约 ${left} 秒到期。\n`
            + `「${ticket.convName}」卡的这一步是 \`${ticket.toolName}\`，它在等你一句话。\n`
            + `现在调用 conv_teams_approval_decide({ ticketId: "${ticket.id}", decision: "allow" | "deny", note: "一句话理由" })；`
            + `到期按「${c.fallback === 'human' ? '交回用户' : '自动拒绝'}」处理。`,
          expiresAt: ticket.deadline,
          reminder: true,
        })).catch(() => { /* 催办失败不改变票的状态 */ });
      }, Math.max(1000, Math.round(timeoutMs * REMIND_RATIO)));
      if (unrefTimers && typeof slot.remindTimer?.unref === 'function') slot.remindTimer.unref();
    }
  }

  /** 真正启动一条审批：建票、发消息、等待结果。 */
  async function start(req, { wakeFirst = false } = {}) {
    const c = cfg();
    const convId = String(req?.agentId || '');
    const toolName = String(req?.toolName || '');
    const owner = teamOf(convId);
    const leadId = owner?.leadId || '';

    // 唤醒必须在建票之前：唤不醒就不该留下一张无人能答的票。
    if (wakeFirst) {
      const woken = await ensureLead(leadId);
      if (!woken) {
        return bypass('lead-offline',
          `主指挥「${nameOf(leadId)}」未打开且唤醒失败，没人在，交回界面`, req, {
            teamId: owner?.team?.id || '', teamName: owner?.team?.name || '',
            leadId, triedWake: true,
          });
      }
    }

    // 0.20.0：宿主审批载荷不带实参。从旁路缓存按 callId 取回 pre-execute
    // 阶段记下的真实实参（消费即删）。适配器字段探测优先 —— 万一某宿主
    // 真把实参塞进载荷，用它的；这里只补「载荷里没有」的情况。取不到就
    // 保持 argsProvided=false，票仍走「宿主未提供 → 拒绝」口径，不放行。
    let argsText = String(req?.argsText || '');
    let argsProvided = !!req?.argsProvided;
    let argsSource = argsProvided ? 'payload' : 'none';
    if (!argsProvided && toolArgsCache && typeof toolArgsCache.take === 'function') {
      const cached = toolArgsCache.take(req?.callId);
      if (cached && cached.argsText) {
        argsText = String(cached.argsText).slice(0, 2000);
        argsProvided = true;
        argsSource = 'pre-execute';
      }
    }

    const ticket = {
      id: uid(),
      // status 始终是「未决」= 'pending'（老测试/UI 都按它筛票）；
      // 0.25 新增 phase 区分「还在投递」和「已送达并开始计时」：
      //   phase='sending' → 已建票、正在送；phase='armed' → 已送达、计时中。
      status: 'pending',
      phase: 'sending',
      startedAt: now(),
      sentAt: 0,
      deliveredAt: 0,
      deadline: 0,
      // 投递归因：排障时一眼看出走的是哪条通道、有没有被降级
      delivery: null,
      teamId: owner?.team?.id || '',
      teamName: owner?.team?.name || '',
      leadId,
      leadName: nameOf(leadId),
      convId,
      convName: nameOf(convId),
      toolName,
      reason: clip(req.reason || '', 400),
      // 可核查的实参。优先用载荷字段，其次用 pre-execute
      // 旁路缓存按 callId 取回的；两者都没有才写「宿主未提供」并应当拒绝。
      argsText: argsText.slice(0, 2000),
      argsProvided,
      argsSource,
      // 0.22.0：宿主载荷顶层不带 cwd，workdir 藏在实参 JSON 里。载荷没有时
      // 从实参兜底挖出来，buildAskText 的「工作目录」行才会渲染；请求方回写
      // 也有结构化 cwd。挖不到保持空串，不改变任何判定语义。
      cwd: String(req.cwd || '').slice(0, 400) || cwdFromArgs(argsText),
      callId: String(req.callId || ''),
      decidedBy: 'pending',
      note: '',
      ms: 0,
      waitMs: 0,
    };
    state.approvals.push(ticket);
    trim();
    record(ticket, {});

    const text = buildAskText(ticket, c);
    const p = openSlot(ticket, req.signal);

    if (typeof send !== 'function') {
      // 没有投递通道：宁可让界面照常问人，也不假装批了
      record(ticket, { status: 'undelivered', note: '没有投递通道' });
      waiting.get(ticket.id)?.resolve('next', 'undelivered');
      return p;
    }

    ticket.sentAt = now();
    // 票的绝对失效时刻：给暂存队列用——主指挥不在时这条消息会被 park，
    // 补投时必须能判断「票已经死了就别再投」，否则它上线后收到一张废票。
    const expiresAt = ticket.sentAt + c.timeoutMs;

    let r = null;
    try {
      // 投递守卫：send 自己挂住时（宿主 registry 卡死等）不能把请求方永久吊着。
      // 守卫到期只判「这条没送到」，交回界面，不替任何人做放行决定。
      let guardTimer = null;
      const guarded = new Promise((resolve) => {
        guardTimer = setTimeout(
          () => resolve({ status: 'failed', reason: `投递超过 ${Math.round(SEND_GUARD_MS / 1000)} 秒没有返回` }),
          SEND_GUARD_MS,
        );
        if (unrefTimers && typeof guardTimer?.unref === 'function') guardTimer.unref();
      });
      try {
        r = await Promise.race([Promise.resolve(send({ to: leadId, text, expiresAt })), guarded]);
      } finally {
        if (guardTimer) { try { clearTimeout(guardTimer); } catch { /* noop */ } }
      }
    } catch (error) {
      logger?.warn?.(`conversation-teams: 审批转达失败：${String(error)}`);
      record(ticket, { status: 'undelivered', note: `转达异常：${String(error)}` });
      waiting.get(ticket.id)?.resolve('next', 'undelivered');
      return p;
    }

    // 0.25 的关键修复：'queued' 也算交付成功。
    //
    // V23/V24 给 followup 加了诚实语义——目标正忙时返回 'queued'（已排进它的
    // next-turn，但还没被读取）。可这里只白名单了 delivered/parked，于是一张
    // 明明已经排进主指挥队列的审批票被插件自己判成 undelivered：立刻放弃等待、
    // 交回界面，主指挥随后看到消息再调 decide 只能得到「已经结束」。
    // 这就是「子对话发了授权请求，主指挥却从没收到」的系统性丢票路径。
    const st = String(r?.status || '');
    ticket.delivery = {
      status: st || 'unknown',
      via: String(r?.via || ''),
      channel: String(r?.channel || ''),
      demoted: String(r?.demoted || ''),
      arrival: String(r?.arrival || ''),
      messageId: String(r?.messageId || ''),
      ...(r?.reason ? { reason: String(r.reason).slice(0, 200) } : {}),
    };
    const accepted = st === 'delivered' || st === 'parked' || st === 'queued';
    // ticket 是活对象，state.approvals 里存的是 record() 生成的副本——
    // 归因信息必须显式写回，否则流水里查不到「这张票走了哪条通道」。
    record(ticket, { delivery: ticket.delivery });

    if (!accepted) {
      record(ticket, {
        status: 'undelivered',
        note: r?.reason || '消息没送到主指挥',
        delivery: ticket.delivery,
      });
      waiting.get(ticket.id)?.resolve('next', 'undelivered');
      return p;
    }

    // parked 是「主指挥未打开，等它上线补投」；queued 是「已排进 next-turn」。
    // 两者都算交付到位，计时从这一刻开始。
    armTimeout(ticket, c.timeoutMs);
    if (st === 'parked') {
      record(ticket, { note: '主指挥当前未打开，票已暂存，等它上线补投（计时已开始）' });
    }

    logger?.info?.(`conversation-teams: 审批 #${ticket.id} 已转给主指挥「${ticket.leadName}」`
      + `（${toolName}；通道 ${ticket.delivery.channel || 'unknown'}${ticket.delivery.demoted ? '，要求 steer 但被降级为 ' + ticket.delivery.demoted : ''}）`);
    return p;
  }

  /**
   * 门禁退回的可观测出口。ask() 的四个不接管分支以前
   * 全是静默 `return 'next'` —— 不写流水、不写日志 —— 结果「approval_pending=0
   * 且 approval_log=0，两个会话都卡在等审批」时完全无法判断是哪条门槛挡住的。
   * 现在每次退回都落一条 status:'bypassed' 的流水（UId 前缀 by-，不会被当成
   * 真票），带原因码 + 原始 agentId/toolName + 团队归属诊断，并 logger.warn；
   * 主指挥查 conv_teams_approval_log 就能一眼看到退回原因。
   * @param {string} code 机器可读原因码
   * @param {string} why  人可读说明
   * @param {object} req  原始请求（用于记录抠到的字段）
   * @param {object} [extra] 附加诊断字段
   */
  function bypass(code, why, req, extra = {}) {
    const row = {
      id: `by-${uid()}`,
      status: 'bypassed',
      code,
      startedAt: now(),
      ms: 0,
      decidedBy: 'system',
      agentId: String(req?.agentId ?? ''),
      toolName: String(req?.toolName ?? ''),
      ...extra,
      note: why,
    };
    try { state.approvals.push(row); trim(); persist(); } catch { /* 审计失败不影响交回 */ }
    try {
      logger?.warn?.(`conversation-teams: 审批接管退回[${code}]：${why}`
        + `（agentId=${JSON.stringify(row.agentId)}, toolName=${JSON.stringify(row.toolName)}）`);
    } catch { /* 日志失败不影响交回 */ }
    return Promise.resolve('next');
  }

  /**
   * 审批缝的入口。返回：
   *  - 'allowed-once' / 'rejected' / 'cancelled'：本插件已经替下游做了决定；
   *  - 'next'：不接管，交回下游 answerer（正常界面会去问人）。
   *
   * 满负荷时不是丢弃而是排队：所有请求都走代理，不会有「前 3 条
   * 代理、后 2 条弹给用户」的差别。队列本身有上限，超了才明确交回界面。
   * @param {{agentId:string, toolName:string, reason?:string, callId?:string,
   *          argsText?:string, argsProvided?:boolean, cwd?:string, signal?:AbortSignal}} req
   */
  async function ask(req) {
    const c = cfg();
    // 总开关关闭：这是「用户主动没开」，不算故障，但同样落一条审计便于确认设置真的生效
    if (!c.on) return bypass('disabled', '总开关 autoApprove 未开启，交回界面', req);
    const convId = String(req?.agentId || '');
    const toolName = String(req?.toolName || '');
    // 最可疑的一条：宿主审批载荷里 agent.id / toolName 不在适配层读的位置。
    // 把两个原值都记进流水，主指挥一看就知道是形状没抠到还是宿主真没给。
    if (!convId || !toolName) {
      return bypass('bad-shape', '请求方 id 或工具名为空（宿主载荷形状可能不匹配）', req, {
        diag: `agentId 为空=${!convId}, toolName 为空=${!toolName}`,
      });
    }

    const owner = teamOf(convId);
    if (!owner || !owner.leadId) {
      return bypass('not-member', '请求方不属于任何已配主指挥的团队', req, {
        convName: nameOf(convId),
      });
    }
    if (owner.leadId === convId) return bypass('self-approve', '主指挥自己的动作不能自批，交回界面', req);
    // 主指挥不在 registry 不等于没人：后台切换、会话卸载后重新打开都会被当成
    // 「未注册」。有唤醒能力就交给 start 先去唤醒（唤醒是异步的，放在这里会
    // 把「ask 返回时票已在流水里」这条约定打破，老调用方会读到 undefined），
    // 唤不醒再 bypass；没有唤醒能力就照旧退回界面。
    const leadAgent = lookupAgent(owner.leadId);
    if (!leadAgent) {
      if (typeof wake === 'function') return start(req, { wakeFirst: true });
      return bypass('lead-offline', `主指挥「${nameOf(owner.leadId)}」未打开，没人在，交回界面`, req, {
        teamId: owner.team?.id || '', teamName: owner.team?.name || '', leadId: owner.leadId,
        triedWake: false,
      });
    }

    if (waiting.size < MAX_INFLIGHT) return start(req);
    if (queue.length >= MAX_QUEUE) {
      // 真到极限：明确记一条流水再交回界面，绝不静默丢弃、更不自动放行。
      state.approvals.push({
        id: `q-${uid()}`, status: 'queue-overflow', startedAt: now(),
        convId, convName: nameOf(convId), toolName, leadId: owner.leadId,
        note: '待批队列已满，本条交回界面处理（未自动放行）', decidedBy: 'system', ms: 0,
      });
      trim();
      persist();
      return Promise.resolve('next');
    }
    return new Promise((resolve) => {
      const item = { req, resolve, settled: false, timer: null };
      // 排队也要有上限，不能让请求方永久挂起。
      item.timer = setTimeout(() => {
        if (item.settled) return;
        item.settled = true;
        const i = queue.indexOf(item);
        if (i >= 0) queue.splice(i, 1);
        resolve(c.fallback === 'human' ? 'next' : 'rejected');
      }, c.timeoutMs);
      if (unrefTimers && typeof item.timer?.unref === 'function') item.timer.unref();
      queue.push(item);
    });
  }

  /**
   * 「这张票已经不在等待表里」的精确诊断。
   *
   * 三种结局在排障上的含义完全不同，绝不能共用一句话：
   *  - timeout-*   → 送到了，但没在窗口内被答（主指挥忙/漏看）；
   *  - undelivered → 压根没送到（投递通道故障），属于插件/宿主问题；
   *  - finished    → 已经有人答过（含请求方取消）。
   * 混在一起说「已经结束」，用户就无法判断该重发、该修通道、还是该收工。
   */
  function endedDiagnosis(old, id) {
    const st = String(old.status || '');
    const secs = Math.max(0, Math.round((old.waitMs || old.ms || 0) / 1000));
    const who = old.convName || old.convId || '请求方';
    if (st.startsWith('timeout')) {
      return {
        ok: false,
        code: 'timeout',
        reason: `审批 #${id} 已超时：${old.deliveredAt ? '送达主指挥后' : '从建票起'} ${secs} 秒内没有决定，`
          + `宿主已按兜底策略${st === 'timeout-human' ? '交回用户' : '自动拒绝'}，${who}那次工具调用已经失败。`
          + `补救：让「${who}」重新发起这个操作，这次先答票再让它动手。`,
      };
    }
    if (st === 'undelivered') {
      return {
        ok: false,
        code: 'undelivered',
        reason: `审批 #${id} 没能送到主指挥（${old.note || '投递失败'}），已交回界面处理，这里没有可裁决的票。`
          + '这是投递故障，不是你的判断问题。',
      };
    }
    if (st === 'cancelled') {
      return { ok: false, code: 'cancelled', reason: `审批 #${id} 已被请求方取消（它放弃这次调用了），不用再答。` };
    }
    const decision = old.decision === 'allow' ? '已批准' : old.decision === 'deny' ? '已拒绝' : '';
    return {
      ok: false,
      code: 'finished',
      reason: `审批 #${id} 已经结束（${st}${decision ? '，' + decision : ''}`
        + `${old.decidedBy === 'lead' ? '，由主指挥裁决' : ''}），不用再答`,
    };
  }

  /**
   * 主指挥的决定入口。approved 只认 'allow'，其余一律当拒绝。
   *
   * 以前只检查 ticketId 存在，任何能调工具的会话都能代批准。
   * enforceLead 为真时，调用者必须就是这张票的主指挥。
   * @returns {{ok:boolean, ticket?:object, reason?:string, code?:string}}
   */
  function decide(ticketId, decision, note = '', opts = {}) {
    // P2#5：工具提示写「形如 #a1b2c3」，用户照着传 #deadbeef 时，旧代码只 trim
    // 不去前导 #，错误提示又拼一次「找不到审批 #${id}」→「# #deadbeef」。
    // 统一去掉前导 #：传 deadbeef 或 #deadbeef 都能命中同一张票。
    const id = String(ticketId || '').trim().replace(/^#+/, '');
    const slot = waiting.get(id);
    if (!slot) {
      const old = state.approvals.find((x) => x.id === id);
      if (!old) return { ok: false, reason: `找不到审批 #${id}，用 conv_teams_approval_pending 看当前待批`, code: 'not-found' };
      // 0.25：以前所有「不在等待表里」的票都回同一句「已经结束」，主指挥
      // 分不清是超时、还是消息压根没送到——而这正是用户看到的状态错位：
      // 「我这边 pending=0，你那边还写着等待中」。现在按结局给机器可读 code
      // 和可执行的补救建议。
      return endedDiagnosis(old, id);
    }
    if (opts.enforceLead) {
      if (!opts.callerId) {
        return { ok: false, reason: '宿主没有提供调用者身份，无法核实是否为主指挥，已拒绝', code: 'no-identity' };
      }
      if (slot.ticket.leadId !== opts.callerId) {
        return {
          ok: false,
          code: 'not-lead',
          reason: `审批 #${id} 属于团队「${slot.ticket.teamName}」，只有主指挥（${slot.ticket.leadId}）能裁决；当前调用者是 ${opts.callerId}。`,
        };
      }
    }
    const outcome = decision === 'allow' || decision === true ? 'allowed-once' : 'rejected';
    record(slot.ticket, {
      decidedBy: 'lead',
      decision: outcome === 'allowed-once' ? 'allow' : 'deny',
      note: clip(note, 300),
    });
    slot.resolve(outcome, outcome === 'allowed-once' ? 'allowed' : 'rejected');
    return { ok: true, ticket: state.approvals.find((x) => x.id === id) };
  }

  /** 当前待批（给主指挥与 UI 共用）。排队中的也列出来，请求方看得到自己在等。 */
  function pending() {
    // leftMs 让主指挥（和 UI）看到「还剩几秒」，而不是只知道「有个票」。
    // 双方对同一张票的剩余时间必须一致，否则又会出现「你说还在等、我说早超时」。
    const live = [...waiting.values()].map((s) => ({
      ...s.ticket,
      ...(s.deadline ? { leftMs: Math.max(0, s.deadline - now()) } : {}),
    }));
    const queued = queue.filter((q) => !q.settled).map((q, i) => ({
      id: `queued-${i}`, status: 'queued', toolName: String(q.req?.toolName || ''),
      convId: String(q.req?.agentId || ''), leadId: teamOf(String(q.req?.agentId || ''))?.leadId || '',
      note: '排队中，等前面的审批腾出空位', decidedBy: 'pending',
    }));
    return [...live, ...queued];
  }

  function log(limit = 30) {
    const n = Math.max(1, Math.min(200, Number(limit) || 30));
    return state.approvals.slice(-n).reverse();
  }

  /** 插件卸载 / 进程退出：把所有等待中的请求交回下游，不留悬挂 Promise。 */
  function release(reason = 'unloaded') {
    for (const [id, slot] of [...waiting]) {
      record(slot.ticket, { status: reason, note: '插件已卸载，交回界面处理' });
      slot.resolve('next', reason);
      waiting.delete(id);
    }
    for (const item of queue.splice(0)) {
      if (item.settled) continue;
      item.settled = true;
      if (item.timer) clearTimeout(item.timer);
      item.resolve('next');
    }
    persist();
  }

  return { ask, decide, pending, log, release, teamOf, cfg, queuedCount: () => queue.filter((q) => !q.settled).length };
}

/** 发给主指挥的那条消息。写清「谁、要做什么、凭什么核实、怎么答」。 */
export function buildAskText(ticket, c) {
  const argsBlock = ticket.argsProvided
    ? ['工具实参（这是你核实的主要依据）：', '```', ticket.argsText || '(空)', '```']
    : ['工具实参：宿主没有提供这次调用的参数，无法核实具体路径/命令 —— 按判定口径应当拒绝并要求补全。'];
  return [
    `[对话团队 · 审批请求 #${ticket.id}]`,
    `「${ticket.convName}」(${ticket.convId}) 要执行工具 \`${ticket.toolName}\`，这一步在工作区外，宿主拦下来等批准。`,
    ticket.cwd ? `工作目录：${ticket.cwd}` : '',
    ticket.reason ? `它给的理由：${ticket.reason}` : '它没有给理由。',
    '',
    ...argsBlock,
    '',
    '判定口径：',
    c.policy,
    '',
    `请核实后调用 conv_teams_approval_decide({ ticketId: "${ticket.id}", decision: "allow" | "deny", note: "一句话理由" })。`,
    `只有本团队主指挥（${ticket.leadId}）能裁决这条；批准只对这一次生效。`,
    // 0.25：有效期从「你拿到这条消息」起算，不是一个可能早已过去的绝对时刻，
    // 也不再说「超过 N 秒」这种无法定位的时间——主指挥进来就知道自己有多少秒。
    `有效期：从你收到这条消息起 ${Math.round(c.timeoutMs / 1000)} 秒。到时没决定，按「${
      c.fallback === 'human' ? '交回用户' : '自动拒绝'
    }」处理（没有「自动放行」档）。`,
    '如果你正忙，先把这一条答掉再继续——它挡着对方那个工具调用，且不会自动放行。',
  ].filter((x) => x !== '').join('\n');
}

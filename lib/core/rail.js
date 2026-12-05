/**
 * 桌面悬浮条（dsh-agent-rail）事件桥 —— host-plane 侧。
 *
 * 背景：桌面悬浮条是独立的 Electron 程序，插件需要主动把「有哪些端 / 谁在
 * 发消息 / 谁换了主指挥」推给它，否则那个窗口没有内容可显示。这里用 node:http
 * 主动 POST 到本地 127.0.0.1:17860/event，把三类事件推过去：
 *
 *   { type:'state',    teamId, teamName, agents:[{id,name,model,status,lead}] }
 *   { type:'delivery', from,to,fromName,toName,text,messageId,status,at }
 *   { type:'lead',     teamId, leadId }
 *
 * 设计约束（很重要，别改坏）：
 *  - 悬浮条没启动是常态，不是错误。所有失败一律静默、短超时、fire-and-forget，
 *    绝不阻塞或拖慢真实投递，也绝不因为连不上就刷日志。
 *  - 零宿主依赖：只用了 node:http / node:crypto，可在干净目录里单测。
 *  - 只往外发事件，不读取、不接受反向控制，避免把本地端口变成攻击面。
 *  - 端口与协议与 dsh-agent-rail/main.js 保持一致（EVENT_PORT = 17860）。
 */

import http from 'node:http';

export const RAIL_PORT = 17860;
export const RAIL_HOST = '127.0.0.1';

/** 单个事件的发送超时（毫秒）。宁可丢一帧动效，也不拖住一次派活。 */
const TIMEOUT_MS = 350;

/**
 * @param {object} opts
 * @param {boolean} [opts.enabled=true] 关掉后 push 全部变成 no-op（设置项）
 * @param {string}  [opts.host]         覆盖主机（测试用）
 * @param {number}  [opts.port]         覆盖端口（测试用）
 * @param {object}  [opts.logger]
 * @param {number}  [opts.timeoutMs]
 */
export function createRail({ enabled = true, host = RAIL_HOST, port = RAIL_PORT, logger = null, timeoutMs = TIMEOUT_MS } = {}) {
  let on = !!enabled;
  let lastOk = false;
  let pushes = 0;
  let failures = 0;
  // 记住每个会话推过的最后一个非空名字。定时刷新（15s）在某些宿主里会拿到
  // 空 name（会话标题还没投影进 sessionQuery），此时不能把空串推过去把悬浮条
  // 卡片上的中文首字冲成「?」——沿用上次真名更稳妥。
  const lastName = new Map();

  /** 把一条事件 POST 出去。永不抛、永不阻塞调用方。 */
  function push(payload) {
    if (!on || !payload || typeof payload !== 'object') return false;
    pushes += 1;
    let body;
    try { body = JSON.stringify(payload); } catch { return false; }
    const req = http.request({
      host, port, path: '/event', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      // agent: false + 短超时，避免长连接把 Node 事件循环吊住
      agent: false,
    }, (res) => {
      lastOk = res.statusCode === 200;
      if (!lastOk) failures += 1;
      try { res.resume(); } catch { /* 忽略 */ }
    });
    req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch { /* 忽略 */ } });
    req.on('error', () => {
      // 悬浮条没开：ECONNREFUSED 是预期内，不记日志、不报警
      lastOk = false;
      failures += 1;
    });
    try { req.write(body); req.end(); } catch { /* 忽略 */ }
    return true;
  }

  /** 探测悬浮条在不在（/health）。返回 Promise<boolean>，供设置面板显示连接态。 */
  function probe() {
    return new Promise((resolve) => {
      if (!on) { resolve(false); return; }
      const req = http.request({ host, port, path: '/health', method: 'GET', agent: false }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let ok = res.statusCode === 200;
          try { ok = ok && JSON.parse(raw).ok === true; } catch { ok = false; }
          lastOk = ok;
          resolve(ok);
        });
      });
      req.setTimeout(timeoutMs, () => { try { req.destroy(); } catch {} resolve(false); });
      req.on('error', () => { lastOk = false; resolve(false); });
      try { req.end(); } catch { resolve(false); }
    });
  }

  /**
   * 把 runtime 的团队视图翻译成悬浮条的 agents，并推一帧全量 state。
   * 只推「第一个有成员的团队」——悬浮条是单团队舞台（README 里就是这么设计的）。
   */
  function pushState(snapshot, { teamId, statusOf } = {}) {
    if (!on || !snapshot) return false;
    const teams = Array.isArray(snapshot.teams) ? snapshot.teams : [];
    const t = (teamId && teams.find((x) => x.id === teamId)) || teams.find((x) => x.convs?.length) || teams[0];
    if (!t) return false;
    const agents = (t.convs || []).map((c) => {
      // 状态环要真实反映「开着的会话在不在跑」：优先用运行时的 statusOf(id)，
      // 它读的是宿主的 agent.status（running→busy）。没提供或读不到时回退到
      // 快照自带 status，再兜 idle。未打开的持久化会话 statusOf 返回 closed → 灰环。
      let status = c.status || 'idle';
      if (typeof statusOf === 'function') {
        try { status = statusOf(c.id) || status; } catch { /* 保留回退值 */ }
      }
      // 统一成悬浮条认的三态：busy / idle / offline(closed)
      if (status === 'running') status = 'busy';
      if (status === 'closed') status = 'offline';
      if (!['busy', 'idle', 'offline'].includes(status)) status = 'idle';
      const id = c.id;
      const fresh = String(c.name || c.title || '').trim();
      if (fresh) lastName.set(id, fresh);           // 有真名就记住
      const name = fresh || lastName.get(id) || ''; // 空帧沿用上次真名，不让首字被冲成 '?'
      return {
        id,
        name,
        model: c.model || '',
        status,
        lead: !!c.lead,
        teamName: t.name || '',
      };
    });
    return push({ type: 'state', teamId: t.id, teamName: t.name || '', agents });
  }

  /** 一次真实投递（或暂存）都推一帧 delivery，让纸飞机飞。 */
  function pushDelivery(d) {
    if (!on || !d) return false;
    return push({
      type: 'delivery',
      from: d.from || '', to: d.to || '',
      fromName: d.fromName || '', toName: d.toName || '',
      text: String(d.text || '').slice(0, 200),
      messageId: d.messageId || '',
      status: d.status || 'delivered',
      at: d.at || Date.now(),
    });
  }

  /** 换主指挥时推一帧 lead，供悬浮条同步状态（视频同款形态不画皇冠）。 */
  function pushLead(teamId, leadId) {
    if (!on) return false;
    return push({ type: 'lead', teamId: teamId || '', leadId: leadId || '' });
  }

  return {
    push, probe, pushState, pushDelivery, pushLead,
    setEnabled: (v) => { on = !!v; },
    isEnabled: () => on,
    status: () => ({ enabled: on, lastOk, pushes, failures, host, port }),
  };
}

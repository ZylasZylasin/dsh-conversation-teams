/**
 * 对话间通信路由（纯逻辑）。
 *
 * 已锁定：
 *  - 「只经主指挥」= 硬路由：程序强制拆成 对话→主指挥→对话 两段，
 *    禁止端↔端直连（这一档覆盖手册原文「只靠文字约束、不加墙」）。
 *  - 「自由互通」= 任意两对话直连。
 *  - 团队之间不通信。
 *  - hub 档且团队没有主指挥 → 暂停发消息并给出原因。
 */

import { MODES, teamById } from './model.js';

/**
 * @returns {{ok:boolean, mode:string, segments:Array<{from:string,to:string,relay:boolean}>, reason:string}}
 */
export function route(state, tid, from, to) {
  const t = teamById(state, tid);
  if (!t) return { ok: false, mode: '', segments: [], reason: '团队不存在' };
  if (from === to) return { ok: false, mode: t.mode, segments: [], reason: '不能发给自己' };
  if (!t.convIds.includes(from) || !t.convIds.includes(to)) {
    return { ok: false, mode: t.mode, segments: [], reason: '消息两端必须属于同一团队（团队之间不通信）' };
  }

  if (t.mode === MODES.FREE) {
    return {
      ok: true,
      mode: MODES.FREE,
      segments: [{ from, to, relay: false, leg: 'direct' }],
      reason: '',
    };
  }

  // hub：硬路由
  if (!t.leadId) {
    return {
      ok: false,
      mode: MODES.HUB,
      segments: [],
      reason: '「只经主指挥」档尚未指定主指挥，已暂停发消息',
    };
  }
  const lead = t.leadId;
  const segments = [];
  if (from !== lead) {
    const toLeadOnly = to === lead; // 收件人本人就是主指挥 → 只发一段，不再转发
    // 第一段：发送方 → 主指挥。发信人就是原发送方，所以 relay=false；
    // relayTo 让主指挥知道这条要转给谁（否则它只看到一段话，不知道要转）。
    segments.push({
      from,
      to: lead,
      relay: false,
      leg: toLeadOnly ? 'to-lead-final' : 'to-lead',
      relayTo: toLeadOnly ? '' : to,
    });
    // 第二段：主指挥 → 接收方。这一段是主指挥代发，才标 relay。
    if (!toLeadOnly) segments.push({ from: lead, to, relay: true, leg: 'from-lead' });
  } else {
    // 主指挥自己发的：只有一段，且不该被说成「经主指挥转发」。
    segments.push({ from: lead, to, relay: false, leg: 'lead-direct' });
  }
  return { ok: segments.length > 0, mode: MODES.HUB, segments, reason: '' };
}

/** 自检：hub 档不允许任何「两端都不是主指挥」的直连段。 */
export function hasPeerDirect(state, tid, result) {
  const t = teamById(state, tid);
  if (!t || t.mode !== MODES.HUB) return false;
  return result.segments.some((s) => s.from !== t.leadId && s.to !== t.leadId);
}

/**
 * 「一条结论」：一条纯文本消息，带来源，进目标对话上下文。
 * 不是结构化卡片、不是静默注入系统提示。
 * 不硬截断；只给软字数提示（tooLong），符合手册「只写约束不加墙」。
 */
export function makeConclusion({ source, name, text, softLimit = 800 }) {
  const body = String(text ?? '');
  return {
    kind: 'conclusion',
    source,
    sourceName: name || source,
    text: body,
    length: body.length,
    tooLong: body.length > softLimit,
    softLimit,
  };
}

/** 目标忙 → 消息进邮箱队列，不丢弃；空闲后再拆信。 */
export function enqueue(queue, msg) {
  queue.push({ ...msg, queuedAt: Date.now() });
  return queue.length;
}

export function dequeue(queue) {
  return queue.length ? queue.shift() : null;
}

/**
 * Host-plane 入口（DSH bundle 插件）。
 *
 * 只有这个文件 import 宿主包：
 *   - @deepseek-ai/schemastery  → Config schema（cordis 用它校验 patch 里的 config）
 *   - @deepseek-ai/dsh-tools    → defineTool（把参数规格编译成宿主认识的 JSON Schema）
 * 其余逻辑在 lib/runtime.js 与 lib/core/*，不依赖宿主包，可在干净目录单测。
 *
 * 对接的真实宿主 API（取自 0.2.2-rc.3 公开类型）：
 *   ctx.tools.register(defineTool({...}))     工具注册
 *   ctx.agents.get(id) / list() / create()    活会话查找与创建
 *   agent.followup(message)                   把消息排进目标对话并唤醒它
 *   ctx.systemPrompt.section({name,order,text})
 *   ctx.on('agent/created')                   目标对话打开时补投暂存消息
 *   createUserMessage({content, source})      构造合法 UserMessage（运行时动态加载）
 */

import { safeRead, loggerOf } from './core/ctx.js';
import z from '@deepseek-ai/schemastery';
import { defineTool } from '@deepseek-ai/dsh-tools';

import { TOOL_SPECS, TOOL_NAMES } from './tools.js';
import { createRuntime, resolveConfig, usageSection } from './runtime.js';
import { installWebRoutes } from './web.js';
import * as model from './core/model.js';

export const name = 'conversation-teams';

/** 用到的宿主服务，cordis 会在 apply 前保证就绪。 */
export const inject = ['tools', 'agents', 'systemPrompt'];

export const Config = z.object({
  stateDir: z.string().default('.dsh-conversation-teams'),
  newTeamDefaultMode: z.union([z.const('hub'), z.const('free')]).default('hub'),
  softLimit: z.number().default(800),
  // 消息正文硬上限：超过直接拒绝，不再让 5KB 提示词一条塞进目标对话
  hardTextLimit: z.number().default(8000),
  // cordis.patch.yml 里带了 passLimit，必须声明，否则严格校验会拒绝整行
  passLimit: z.number().default(10),
  settings: z.object({}).default({}),
});

/* ---------------- 工具定义组装 ---------------- */

const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];

/**
 * 从 approval/request 载荷里尽量抠出「这次到底要干什么」的可核查细节。
 *
 * 以前只转发 agentId/toolName/reason/callId，主指挥拿到的正文里
 * 没有路径、没有命令、没有目标文件，却被告知「必要时用只读工具看一眼目标
 * 路径」—— 根本无从核实。不同宿主版本把这些字段放在不同位置，这里做
 * 多路径探测 + 限长，拿不到就明确标注「宿主未提供」，不编。
 */
function approvalDetails(req) {
  const r = req && typeof req === 'object' ? req : {};
  const candidates = [
    r.arguments, r.args, r.input, r.params, r.parameters,
    r.toolInput, r.toolArgs, r.toolArguments,
    r.call?.arguments, r.call?.args, r.call?.input,
    r.execution?.arguments, r.execution?.input, r.execution?.args,
    r.toolCall?.arguments, r.toolCall?.args, r.toolCall?.input,
  ];
  let args = null;
  for (const c of candidates) {
    if (c === undefined || c === null) continue;
    if (typeof c === 'string' && c.trim()) { args = c; break; }
    if (typeof c === 'object') { args = c; break; }
  }
  let text = '';
  if (typeof args === 'string') text = args;
  else if (args && typeof args === 'object') {
    try { text = JSON.stringify(args, null, 2); } catch { text = String(args); }
  }
  // 限长：审批消息要进主指挥的上下文，5KB 提示词不该整块塞进去。
  if (text.length > 2000) text = text.slice(0, 2000) + '…（实参已截断）';
  const cwd = String(r.cwd ?? r.workdir ?? r.workingDirectory ?? r.call?.cwd ?? '');
  return {
    argsText: text,
    cwd,
    toolCallId: String(r.toolCallId ?? r.callId ?? r.call?.id ?? ''),
    provided: !!text,
  };
}

/**
 * 0.20.0：从 tools/pre-execute 的 exec 里把实参序列化成可核查文本。
 * exec.arguments 是宿主解析后的 JSON 值（contracts.ts: readonly arguments: unknown）。
 * 与 approvalDetails 同样限长到 2000 字：审批消息要进主指挥上下文，
 * 不该让一个 5KB 提示词整块塞进去。
 */
function toolArgsText(args) {
  if (args === undefined || args === null) return '';
  let text = '';
  if (typeof args === 'string') text = args;
  else {
    try { text = JSON.stringify(args, null, 2); } catch { text = String(args); }
  }
  if (text.length > 2000) text = text.slice(0, 2000) + '…（实参已截断）';
  return text;
}

/**
 * 把 TOOL_SPECS + 实现表组装成宿主认识的 ToolDefinition。
 * @param {object} api createApi 返回的实现表
 */
export function buildToolDefinitions(api) {
  return TOOL_SPECS.map((spec) =>
    defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: { schema: { type: 'object', additionalProperties: true }, render: renderJson },
      // execute 的第二参数 exec 由宿主 agent loop 填入，其中 exec.agent 是
      // 模型改不了的真实调用者（ToolExecutionInput.agent）。把它抽成 callCtx
      // 传给工具层做门禁 —— 这是修「from 可伪造 / 任何会话都能代批准」的根。
      execute: async (args, exec) => {
        const handler = api[spec.name];
        if (typeof handler !== 'function') throw new Error(`未实现的工具：${spec.name}`);
        const a = exec && exec.agent ? exec.agent : null;
        const callerId = String(a?.id ?? a?.sessionId ?? a?.session?.id ?? '');
        return handler(args || {}, {
          channel: 'agent',
          callerId,
          callId: String(exec?.callId ?? ''),
        });
      },
    })
  );
}

/* ---------------- cordis 挂载点 ---------------- */

export function apply(ctx, config = {}) {
  const log = loggerOf(ctx);
  const runtime = createRuntime({ ctx, config });

  const registered = [];
  // 注意：ctx 是 Proxy，未 inject 的服务属性一读就抛。全部走 safeRead。
  const tools = safeRead(ctx, 'tools', null);
  if (tools && typeof tools.register === 'function') {
    for (const definition of buildToolDefinitions(runtime.api)) {
      try {
        const dispose = tools.register(definition);
        if (typeof dispose === 'function') registered.push(dispose);
      } catch (error) {
        log.warn(`conversation-teams: 注册 ${definition.name} 失败：${String(error)}`);
      }
    }
  } else {
    log.warn('conversation-teams: 宿主未提供 ctx.tools.register，工具未注册');
  }

  // 系统提示段落：让模型知道这套工具与它的硬约束。
  try {
    const systemPrompt = safeRead(ctx, 'systemPrompt', null);
    const stop = typeof systemPrompt?.section === 'function' ? systemPrompt.section({
      name: 'conversation-teams:usage',
      order: 118,
      text: () => usageSection(runtime),
    }) : undefined;
    if (typeof stop === 'function') registered.push(stop);
  } catch (error) {
    log.warn(`conversation-teams: 系统提示注册失败：${String(error)}`);
  }

  // 目标对话打开时补投暂存消息。
  // 事件载荷形状在不同宿主版本里可能是 {agent} 或直接 agent，两种都兜住。
  const onEvent = safeRead(ctx, 'on', null);
  const offCreated = typeof onEvent === 'function' ? onEvent.call(ctx, 'agent/created', (payload) => {
    const agent = payload && payload.agent ? payload.agent : payload;
    if (!agent?.id) return undefined;
    model.adoptConversation(runtime.state, { id: agent.id });
    // 以前是 `void transport.flush(...)`，投不进去的消息被静默跳过、
    // 统计也不涨。现在看返回值，把失败条数记进日志与统计，并落盘。
    void runtime.transport.flush(agent.id).then((res) => {
      const failed = res?.failed?.length || 0;
      if (failed) {
        log.warn(`conversation-teams: 补投 ${agent.id} 有 ${failed} 条失败：${res.failed.map((f) => f.reason).join('; ')}`);
        runtime.persist?.();
      }
    }).catch((error) => {
      log.warn(`conversation-teams: 补投 ${agent.id} 异常：${String(error)}`);
    });
    return undefined;
  }) : undefined;

  // 状态环实时化：会话忙/闲切换时推一帧给悬浮条，让圆形图标外圈的状态环
  // 「即时」反映真实 agent.status，而不是干等 15s 定时刷新。节流 250ms 防抖，
  // 事件名按宿主版本多路径兼容，缺失就静默（定时刷新仍兜底）。
  let offAgentStatus = undefined;
  let statusPushAt = 0;
  if (typeof onEvent === 'function') {
    const pushStatusFrame = () => {
      const now = Date.now();
      if (now - statusPushAt < 250) return;
      statusPushAt = now;
      try {
        runtime.rail?.pushState(
          model.snapshot(runtime.state),
          { statusOf: (id) => runtime.transport.statusOf(id) },
        );
      } catch { /* 悬浮条没开 / 状态异常都不影响宿主 */ }
    };
    for (const evt of ['agent/status', 'agent/turn-start', 'agent/turn-stopping']) {
      try {
        const off = onEvent.call(ctx, evt, () => { pushStatusFrame(); return undefined; });
        // 只保留第一个成功的解绑函数即可；多事件共用同一节流帧
        if (typeof off === 'function') {
          const prev = offAgentStatus;
          offAgentStatus = () => { try { prev?.(); } catch {} try { off(); } catch {} };
        }
      } catch { /* 该宿主没有这个事件 */ }
    }
  }

  // 主指挥代审批：挂在 approval/request waterfall 上。
  // 装的是 answerer 而不是策略开关 —— DSH 的审批只有 ask/never 两档，没有
  // 「全部放行」，想按内容逐条判断只能在这一层接管。
  // 未开启时 ask() 立刻返回 'next'，等同于插件不存在，不会改变宿主默认行为。
  let offApproval = undefined;
  let offToolArgs = undefined;

  // 0.20.0：工具实参旁路。tools/pre-execute waterfall 先于 approval.request
  // 触发（dsh-tools/pipeline.js:386 → 628），其 exec 带 callId + arguments。
  // 这里按 callId 把实参记进 runtime 的短期内存缓存，审批 answerer 建票时取回。
  // 必须是 global（宿主用 agent-scoped thisArg 触发，默认注册会被 scope filter
  // 挡掉，与 0.19.0 审批 answerer 同一个坑）；prepend 保证先于会返回 ask 的
  // 策略监听器记录。纯旁路：不吞、不改决策，一律 await next() 原样返回。
  if (typeof onEvent === 'function' && typeof runtime.rememberToolArgs === 'function') {
    try {
      offToolArgs = onEvent.call(ctx, 'tools/pre-execute', async (exec, next) => {
        try {
          const callId = String(exec?.callId ?? '');
          if (callId) {
            const text = toolArgsText(exec?.arguments);
            if (text) runtime.rememberToolArgs(callId, text, String(exec?.name || ''));
          }
        } catch (error) {
          // 旁路记录失败绝不能影响工具执行：吞掉，仍原样放行 next()。
          log.warn?.(`conversation-teams: 工具实参旁路记录失败：${String(error)}`);
        }
        return next();
      }, { global: true, prepend: true });
    } catch (error) {
      log.warn(`conversation-teams: tools/pre-execute 监听注册失败：${String(error)}`);
    }
  }

  if (runtime.broker && typeof onEvent === 'function') {
    try {
      // 关键（0.19.0）：宿主用 scopeTarget(req.agent, req.agent) 作 waterfall 的
      // thisArg，cordis _resolve 会用 [Context.filter] 过滤监听器。默认 ctx.on
      // 注册的 answerer 既没有 global 标记、也不在 agent 的 scope key 链上，
      // 会被过滤掉——answerer 从来没进链，ask() 一次都没跑，所以审批日志恒为 0。
      // global:true 让它对所有 agent 可见；prepend:true 让它排在内置终端 answerer
      // 之前（非本团队请求仍会 next() 交回界面，不改变宿主 fail-closed 语义）。
      offApproval = onEvent.call(ctx, 'approval/request', async (req, next) => {
        try {
          const d = approvalDetails(req);
          // 排障（审批卡住）：不同宿主把「请求方会话 id」放在 req.agent.id /
          // req.agent.sessionId / req.agent.session.id / req.sessionId 等不同位置，
          // 只认一个会静默退回。多路径兼容，并把抠到的值打到日志，形状不对一眼可见。
          const agentId = String(
            req?.agent?.id
            ?? req?.agent?.sessionId
            ?? req?.agent?.session?.id
            ?? req?.sessionId
            ?? req?.conversationId
            ?? req?.agentId
            ?? ''
          );
          const toolName = String(
            req?.toolName
            ?? req?.tool?.name
            ?? req?.tool?.toolName
            ?? req?.call?.toolName
            ?? ''
          );
          log.warn?.(`conversation-teams: approval/request 收到`
            + `（agentId=${JSON.stringify(agentId)}, toolName=${JSON.stringify(toolName)},`
            + ` 载荷键=${JSON.stringify(Object.keys(req && typeof req === 'object' ? req : {}))},`
            + ` agent键=${JSON.stringify(req?.agent && typeof req.agent === 'object' ? Object.keys(req.agent) : [])}）`);
          const outcome = await runtime.broker.ask({
            agentId,
            toolName,
            reason: req?.reason,
            callId: req?.callId ? String(req.callId) : d.toolCallId,
            signal: req?.signal,
            argsText: d.argsText,
            cwd: d.cwd,
            argsProvided: d.provided,
          });
          // 'next' = 本插件不接管，交回下游 answerer（界面照常问人）
          return outcome === 'next' || !outcome ? next() : outcome;
        } catch (error) {
          log.warn(`conversation-teams: 审批接管失败，交回界面：${String(error)}`);
          return next();
        }
      }, { global: true, prepend: true });
    } catch (error) {
      log.warn(`conversation-teams: approval/request 监听注册失败：${String(error)}`);
    }
  }

  // 浏览器端状态通道（headless profile 没有 webServer，自动跳过）
  try {
    const web = installWebRoutes(ctx, runtime, TOOL_NAMES);
    if (web && typeof web.dispose === 'function') registered.push(web.dispose);
  } catch (error) {
    log.warn(`conversation-teams: Web 路由挂载失败：${String(error)}`);
  }

  // 卸载：落盘 + 撤销注册。
  try {
    const effect = safeRead(ctx, 'effect', null);
    if (typeof effect === 'function') effect.call(ctx, () => () => {
      // 卸载前把合并窗口里待投的消息立刻投出去，不留悬挂 Promise / 丢消息。
      try { void runtime.transport?.flushMerges?.(); } catch { /* 投不出也不能卡住卸载 */ }
      runtime.persist();
      try { runtime.broker?.release('unloaded'); } catch { /* 释放失败也要继续摘监听 */ }
      if (typeof offApproval === 'function') offApproval();
      if (typeof offToolArgs === 'function') offToolArgs();
      if (typeof offCreated === 'function') offCreated();
      if (typeof offAgentStatus === 'function') offAgentStatus();
      for (const dispose of registered.splice(0)) {
        try { dispose(); } catch { /* 单个撤销失败不影响其它 */ }
      }
    }, 'conversation-teams: lifetime');
  } catch { /* 无 effect 能力时不做清理 */ }

  return runtime;
}

export { createRuntime, resolveConfig, usageSection };
export default { name, inject, Config, resolveConfig, createRuntime, buildToolDefinitions, usageSection, apply };

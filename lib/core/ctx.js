/**
 * 对 cordis ctx 的窄读取。
 *
 * cordis 的 ctx 是 Proxy：**读一个没有写进 `inject` 的服务属性会直接抛**
 * `cannot get property "x" without inject`。这个异常发生在 apply 期间，
 * 宿主会把整条 bundle entry 判为 failed —— 用户看到的现象就是
 * 「装上了、已启用，但完全没反应：工具没了、路由 404、侧边栏不出现」。
 *
 * 所以凡是「有没有这个能力」的探测，一律走这里，绝不要写 `ctx?.xxx`。
 * 注意：不能把这些名字加进 `inject` —— 声明一个当前宿主不提供的服务，
 * 插件会永远等不到激活，比抛错更难查。
 */

/** 读一个可能不存在的 ctx 属性；任何异常都当作「没有」。 */
export function safeRead(ctx, key, fallback = undefined) {
  if (!ctx) return fallback;
  try {
    const value = ctx[key];
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

/** 调一个可能不存在的 ctx 方法；异常吞掉并返回 fallback。 */
export function safeCall(ctx, key, args = [], fallback = undefined) {
  const fn = safeRead(ctx, key);
  if (typeof fn !== 'function') return fallback;
  try {
    return fn.apply(ctx, args);
  } catch {
    return fallback;
  }
}

/** 安全地取 logger；没有就返回一个空实现，调用处不用再写 ?. */
export function loggerOf(ctx) {
  const raw = safeRead(ctx, 'logger', null);
  const at = (level) => (message) => {
    try {
      const fn = raw && raw[level];
      if (typeof fn === 'function') fn.call(raw, message);
    } catch {
      /* 记日志失败不影响主流程 */
    }
  };
  return { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug') };
}

/** 有没有某个服务（不触发 cordis 的 inject 校验）。 */
export function hasService(ctx, key) {
  return safeRead(ctx, key, null) != null;
}

/**
 * 取一个「宿主可能有、但我们没写进 inject」的服务。
 *
 * 为什么需要它：`ctx.xxx` 对未 inject 的服务会抛，而把名字写进 inject 又会让
 * 插件在不提供该服务的宿主上永远不激活。cordis 4 的 `ctx.get(name)` 是运行期
 * 查询，不触发 inject 校验 —— 正好用来做「有就用，没有就降级」。
 *
 * 真机就是这么被打回来的：读不到 workspaceRegistry，插件以为宿主没有工作区，
 * 于是「新建对话」被如实拒绝——功能看着像坏的，其实是探测方式错了。
 */
export function safeService(ctx, key, fallback = undefined) {
  if (!ctx) return fallback;
  try {
    const direct = ctx[key];
    if (direct !== undefined) return direct;
  } catch { /* 未 inject：继续试 ctx.get */ }
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(key);
      if (value !== undefined) return value;
    }
  } catch { /* 老版本 cordis 没有 get，或者该服务还没就绪 */ }
  return fallback;
}

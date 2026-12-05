/**
 * 浏览器端 ↔ 宿主的状态通道。
 *
 * 为什么需要：侧边栏团队区跑在浏览器里，团队归属和消息投递跑在 Node 宿主里。
 * 两边不同源的话，UI 上点「移入团队」和模型调 conv_teams_move_in 会改两份数据。
 * 所以客户端只读宿主的状态、只通过宿主改状态。
 *
 * 路由形状：
 *   ctx.get('webServer') ?? ctx.get('httpServer') → server.register({kind:'exact', path, handler})
 * 服务名是探测式的：headless profile 没有 webServer，这时插件退化为纯工具插件，
 * 不阻塞启动。
 */

import { randomBytes } from 'node:crypto';
import { loggerOf, safeRead } from './core/ctx.js';

export const ROUTE_STATE = '/plugins/dsh-conversation-teams/state';
export const ROUTE_ACTION = '/plugins/dsh-conversation-teams/action';
export const TOKEN_HEADER = 'x-dshct-token';

const MAX_BODY = 256 * 1024;

function json(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function isLocal(req) {
  const a = req.socket?.remoteAddress || req.connection?.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

/**
 * 鉴权闸门。
 *
 * 裸 WebServer 路由不继承 Connection 的认证栅栏 —— 也就是说同网段任何人都能
 * POST 到 /action 去改团队、发消息。宿主提供 `connection` 时按它的
 * requestRejection 判定；没有 connection 时至少只允许本机回环地址。
 */
/** 取一个可选服务。ctx.get 是 cordis 的安全通道；直接读属性会触发 inject 校验。 */
function serviceOf(ctx, key) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(key) : undefined;
    if (viaGet != null) return viaGet;
  } catch { /* 有些宿主没有 get */ }
  return safeRead(ctx, key, null);
}

function makeGate(ctx) {
  return (req) => {
    let conn = null;
    conn = serviceOf(ctx, 'connection');
    if (conn && typeof conn.requestRejection === 'function') {
      try {
        const r = conn.requestRejection(req);
        return r === undefined ? undefined : r;
      } catch {
        return 403;
      }
    }
    return isLocal(req) ? undefined : 403;
  };
}

async function readBody(req) {
  const raw = await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += Buffer.byteLength(c);
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(Buffer.from(c));
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  if (!raw.trim()) return {};
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be an object');
  return value;
}

/**
 * 注册路由。返回 true 表示挂上了。
 * @param {object} ctx cordis context
 * @param {object} runtime createRuntime 的返回值
 * @param {string[]} allowed 允许通过 HTTP 调用的工具名
 */
export function installWebRoutes(ctx, runtime, allowed) {
  // 服务可能晚于本插件绑定（并发激活时很常见）。之前这里「拿不到就返回」，
  // 结果路由永远不挂、客户端 fetch 404、团队区永远是离线只读 ——
  // 用户看到的就是「装上了但用不了」。改成懒注册 + 服务绑定后重试。
  const result = { registered: false, offState: null, offAction: null, offService: null };
  let server = null;

  const allow = new Set(allowed);
  const gate = makeGate(ctx);
  // /action 以前没有 token，绕开浏览器的本地进程可以直接 POST
  // 改团队 / 发消息（会唤醒对话、烧 token）。现在每次挂载生成一个随机令牌，
  // 只从同源的 /state 下发；/action 必须带回来。浏览器跨域本来就被 CORS 挡，
  // 这一步补的是「本地任意进程裸 POST」这一环。
  const actionToken = randomBytes(24).toString('hex');

  const guarded = (handler) => async (req, res) => {
    const rejection = gate(req);
    if (rejection !== undefined) {
      return json(res, rejection, {
        ok: false,
        error: rejection === 503 ? 'authentication unavailable' : rejection === 401 ? 'unauthorized' : 'forbidden',
      });
    }
    return handler(req, res);
  };

  const statePayload = async () => {
    const full = await runtime.api.conv_teams_settings({}, { channel: 'ui' });
    // 客户端会 Object.assign(userSettings, settings)，只给它扁平的用户值。
    // values/effective/resolved/note 是给模型读的说明字段，不能塞进本地状态。
    const flat = full && full.values ? { ...full.values } : full;
    return {
      ok: true,
      state: runtime.snapshot(),
      settings: flat,
      // 同源页面从 /state 拿令牌，之后每个 /action 都带回来。
      actionToken,
      transport: {
        canDeliver: runtime.transport.canDeliver(),
        hasRegistry: runtime.transport.hasRegistry(),
        parkedCount: runtime.transport.parkedCount(),
        parked: runtime.transport.parkedDetail(),
        stats: runtime.transport.stats(),
      },
      // 发件箱与送达信号，供侧边栏展示「已送达 / 已处理」
      outbox: runtime.state?.outbox ? runtime.state.outbox.slice(-30).reverse() : [],
      rail: runtime.rail ? runtime.rail.status() : { enabled: false, lastOk: false },
    };
  };

  const disposers = [];
  result.dispose = () => {
    for (const fn of disposers.splice(0)) { try { fn(); } catch { /* 单个失败不影响其余 */ } }
    try { result.offService?.(); } catch { /* noop */ }
    result.offService = null;
    result.registered = false;
  };

  const register = (route) => {
    if (!server) return null;
    try {
      const dispose = server.register(route);
      if (typeof dispose === 'function') disposers.push(dispose);
      return typeof dispose === 'function' ? dispose : null;
    } catch (error) {
      loggerOf(ctx).warn(`conversation-teams: 路由 ${route.path} 注册失败：${String(error)}`);
      return null;
    }
  };

  const stateRoute = {
    kind: 'exact',
    path: ROUTE_STATE,
    handler: guarded(async (req, res) => {
      if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'method not allowed' });
      try {
        return json(res, 200, await statePayload());
      } catch (error) {
        return json(res, 500, { ok: false, error: String(error) });
      }
    }),
  };

  const actionRoute = {
    kind: 'exact',
    path: ROUTE_ACTION,
    handler: guarded(async (req, res) => {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
      let payload;
      try {
        payload = await readBody(req);
      } catch (error) {
        return json(res, 400, { ok: false, error: String(error) });
      }
      const supplied = String(req.headers?.[TOKEN_HEADER] || payload?.token || '');
      if (supplied !== actionToken) {
        return json(res, 401, { ok: false, error: 'action token 无效，请先读取 /state' });
      }
      const name = payload?.name;
      if (typeof name !== 'string' || !allow.has(name)) {
        return json(res, 400, { ok: false, error: `不允许的操作：${String(name)}` });
      }
      const handler = runtime.api[name];
      if (typeof handler !== 'function') return json(res, 404, { ok: false, error: 'no such tool' });
      try {
        // 界面通道：用户在浏览器里亲手点的，属于用户所有权，放行高危操作。
        const result = await handler(payload.params || {}, { channel: 'ui' });
        return json(res, 200, { ok: true, result, state: runtime.snapshot() });
      } catch (error) {
        loggerOf(ctx).warn(`conversation-teams: HTTP 调用 ${name} 失败：${String(error)}`);
        return json(res, 500, { ok: false, error: String(error) });
      }
    }),
  };

  const mount = () => {
    if (result.registered) return true;
    server = serviceOf(ctx, 'webServer') || serviceOf(ctx, 'httpServer');
    if (!server || typeof server.register !== 'function') return false;
    // 先注册 action 再 state：两者任意一个失败都不影响另一个
    result.offState = register(stateRoute);
    result.offAction = register(actionRoute);
    result.registered = true;
    loggerOf(ctx).info(`conversation-teams: Web 路由已挂载（${ROUTE_STATE} / ${ROUTE_ACTION}）`);
    return true;
  };

  // 立刻试一次
  mount();

  // 服务绑定后再试：cordis 在服务可用时发 internal/service
  const on = safeRead(ctx, 'on', null);
  if (typeof on === 'function') {
    try {
      result.offService = on.call(ctx, 'internal/service', (serviceName) => {
        if (serviceName === 'webServer' || serviceName === 'httpServer') mount();
      });
    } catch { /* 没有事件能力时只依赖首次尝试 */ }
  }

  // 供测试 / 诊断读取（不对外暴露成路由）：拿到当前令牌才能 POST /action。
  result.actionToken = actionToken;
  return result;
}

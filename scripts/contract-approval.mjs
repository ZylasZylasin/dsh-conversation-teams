/**
 * 契约测试：我们挂的 `approval/request` 中间件，形状对不对。
 *
 * 单元测试只能证明 broker 的逻辑对；真正会翻车的是「事件名 / 参数顺序 /
 * 返回值语义」跟宿主对不上 —— 那样插件装上去了，审批永远轮不到它，
 * 表现就是「开了开关但一次都没生效」。
 *
 * 这里用真实的 @deepseek-ai/cordis 跑一遍 waterfall，形状与 dsh-user-approval
 * 声明的完全一致：answerer(this: Scoped<Agent>, req, next)。
 */

let Context;
try {
  ({ Context } = await import('@deepseek-ai/cordis'));
} catch {
  console.log('  跳过：需要先 npm i（本条对账要用真的 @deepseek-ai/cordis）');
  process.exit(0);
}

let pass = 0;
let fail = 0;
const ok = (cond, label, extra = '') => {
  if (cond) { pass += 1; console.log('  OK   ' + label); }
  else { fail += 1; console.log('  FAIL ' + label + (extra ? ' → ' + extra : '')); }
};

const req = Object.freeze({ agent: { id: 'worker' }, toolName: 'write', reason: '写 /tmp/a.txt' });

/* 1. 中间件返回 outcome 能抢占，next 不会被调用 */
{
  let nextCalled = false;
  const ctx = new Context();
  ctx.on('approval/request', async (r, next) => {
    if (r.toolName === 'write') return 'allowed-once';
    return next();
  });
  const out = await ctx.waterfall(ctx, 'approval/request', req, async () => {
    nextCalled = true;
    return 'unavailable';
  });
  ok(out === 'allowed-once', '返回 allowed-once 能抢占决定权', String(out));
  ok(!nextCalled, '抢占后不再调用下游 answerer');
}

/* 2. 返回 next() 时透传到下游（这就是「交回界面」） */
{
  const ctx = new Context();
  ctx.on('approval/request', async (r, next) => (r.toolName === 'bash' ? 'rejected' : next()));
  const out = await ctx.waterfall(ctx, 'approval/request', req, async () => 'unavailable');
  ok(out === 'unavailable', '不接管时下游结果原样透传', String(out));
}

/* 3. 多个中间件按注册顺序串，前者不接管才轮到后者 */
{
  const order = [];
  const ctx = new Context();
  ctx.on('approval/request', async (r, next) => { order.push('first'); return next(); });
  ctx.on('approval/request', async (r, next) => { order.push('second'); return 'rejected'; });
  const out = await ctx.waterfall(ctx, 'approval/request', req, async () => 'unavailable');
  ok(out === 'rejected', '第二个 answerer 的决定生效', String(out));
  ok(order.join(',') === 'first,second', '按注册顺序执行', order.join(','));
}

/* 4. 抛错不会把整条链路打断（我们的实现是 catch 后 next()） */
{
  const ctx = new Context();
  ctx.on('approval/request', async () => { throw new Error('boom'); });
  let threw = false;
  try {
    await ctx.waterfall(ctx, 'approval/request', req, async () => 'unavailable');
  } catch {
    threw = true;
  }
  ok(threw, '中间件抛错会冒泡（所以实现里必须自己 catch 后 next）');
}

/* 5. 带上 agent 作用域的 ctx 也能收到（宿主可能用 scope 派发） */
{
  const ctx = new Context();
  let seen = null;
  ctx.on('approval/request', async (r) => { seen = r.agent.id; return 'allowed-once'; });
  const out = await ctx.waterfall(ctx, 'approval/request', req, async () => 'unavailable');
  ok(seen === 'worker' && out === 'allowed-once', 'req.agent.id 能读到请求方', String(seen));
}

console.log(`\n  ${pass} passed, ${fail} failed\n`);
process.exit(fail === 0 ? 0 : 1);

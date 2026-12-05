/**
 * 纸飞机实时路径计算（纯逻辑，不碰 DOM，可单测）。
 *
 * 关键：每帧由调用方传入两端「当前真实屏幕坐标」（来自 getBoundingClientRect），
 * 本模块据此重新算控制点与整条虚线轨迹 —— 不是起飞时算一次写死的轨道。
 * 窗口缩放、滚动、圆环位置变化都会让路径跟着弯。
 */

function lerp(a, b, u) {
  return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
}

/** de Casteljau，支持任意阶控制点。 */
export function bezier(pts, u) {
  let a = pts.map((p) => ({ x: p.x, y: p.y }));
  while (a.length > 1) {
    const b = [];
    for (let i = 0; i < a.length - 1; i++) b.push(lerp(a[i], a[i + 1], u));
    a = b;
  }
  return a[0];
}

export function ease(u) {
  return u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2;
}

/**
 * 按两端实时坐标算控制点。
 * 参照原版：只向右凸出一小段的平缓短弧，不横穿屏幕。
 * @param {{x:number,y:number}} A 起点（圆环中心）
 * @param {{x:number,y:number}} B 终点（圆环中心）
 * @param {number} viewportWidth 当前窗口宽度
 * @param {number} nodeOffset 从圆环右缘外侧起降，避免压住头像
 */
export function livePoints(A, B, viewportWidth = 1440, nodeOffset = 30) {
  const a = { x: A.x + nodeOffset, y: A.y };
  const b = { x: B.x + nodeOffset, y: B.y };
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.sqrt(dx * dx + dy * dy);
  const bulge = Math.min(viewportWidth * 0.085, 26 + dist * 0.17);
  const pts = [
    a,
    { x: a.x + bulge * 0.42, y: a.y - 10 },
    { x: Math.max(a.x, b.x) + bulge, y: (a.y + b.y) / 2 - 8 - dist * 0.02 },
    { x: b.x + bulge * 0.34, y: b.y + 10 },
    b,
  ];
  return { pts, A: a, B: b, dist, bulge };
}

/** 整条虚线轨迹：每帧重算，不是画死的。 */
export function buildRoute(A, B, viewportWidth = 1440, nodeOffset = 30, samples = 16) {
  // 只算一次控制点：之前每个采样点都重算 livePoints，一帧 24 次，
  // 多架飞机同时飞时纯属白烧 CPU。
  const { pts } = livePoints(A, B, viewportWidth, nodeOffset);
  const d = [];
  for (let k = 0; k <= samples; k++) {
    const p = bezier(pts, k / samples);
    d.push(`${p.x.toFixed(1)} ${p.y.toFixed(1)}`);
  }
  return 'M' + d.join(' L');
}

/** 某一帧飞机的位置与朝向。 */
export function framePoint(A, B, u, viewportWidth = 1440, nodeOffset = 30) {
  const { pts, dist, bulge } = livePoints(A, B, viewportWidth, nodeOffset);
  const e = ease(Math.min(1, Math.max(0, u)));
  const p = bezier(pts, e);
  // 用 e 前后各取一点求切线：u=1 时不能用 u+0.01（会被截断成同一点，
  // atan2(0,0) 让机头突然转正），必须向前后两侧取差分。
  const a = bezier(pts, Math.max(0, e - 0.005));
  const b = bezier(pts, Math.min(1, e + 0.005));
  const angle = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI;
  return { x: p.x, y: p.y, angle, dist, bulge };
}

/**
 * 圆环团队切换器（已锁定）：
 *  - 默认 follow = true，显示「最新调用」的团队；
 *  - 手动选具体团队 → 锁定（follow = false），直到再切或选回「跟随最新调用」；
 *  - 锁定期内别的团队发生通信只给一个「有活动」小点，不抢焦点、不弹窗；
 *  - 宿主重启 / 插件重新启用 → 复位为 follow = true。
 */
export function createSwitcher() {
  return { follow: true, lockedTeam: null, latestTeam: null, activity: {} };
}

export function markLatest(sw, tid) {
  sw.latestTeam = tid;
  return sw;
}

export function markActivity(sw, tid) {
  sw.activity[tid] = (sw.activity[tid] || 0) + 1;
  return sw;
}

/** 返回当前圆环组应显示哪个团队。 */
export function activeTeam(sw) {
  return sw.follow ? sw.latestTeam : sw.lockedTeam;
}

export function chooseTeam(sw, tid) {
  sw.follow = false;
  sw.lockedTeam = tid;
  return sw;
}

export function followLatest(sw) {
  sw.follow = true;
  sw.lockedTeam = null;
  return sw;
}

export function resetSwitcher(sw) {
  sw.follow = true;
  sw.lockedTeam = null;
  sw.latestTeam = null;
  sw.activity = {};
  return sw;
}

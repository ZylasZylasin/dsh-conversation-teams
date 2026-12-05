/**
 * 插件设置（全部功能各有独立开关，落在 DSH「插件设置」里，逐条 toggle）。
 *
 * 已锁定：
 *  - 不做「启用插件」总开关（DSH 宿主自带）。
 *  - 所有功能各有独立开关；存在物理依赖的开关，在前置关闭期间置灰不可点
 *    并显示原因，前置恢复即自动可用。
 *  - 「新团队默认拓扑」不是开关而是取值，默认「只经主指挥」。
 *  - 配额百分比：不实现（无数据源），不是「默认关」。
 *  - iPhone / Apple Watch 远程指挥卡：不实现。
 *  - 团队区直接长在侧边栏里，不使用悬浮圆环或纸飞机。
 */

export const NEW_TEAM_DEFAULT_MODE = 'hub';

export const GROUPS = [
  { id: 'A', label: '团队与对话' },
  { id: 'D', label: '主指挥代审批' },
  { id: 'B', label: '对话间通信' },
  { id: 'C', label: '侧边栏显示' },
];

/**
 * depends = 前置功能。前置关闭时本项 disabled=true（置灰不可点）。
 * 保留用户原本的 on 值，前置恢复后自动可用，不强迫重新勾选。
 */
export const FEATURES = [
  // A 团队与对话
  { key: 'teamPanel',   group: 'A', label: '侧边栏团队区（可折叠）',            on: true },
  { key: 'teamCrud',    group: 'A', label: '新建 / 重命名 / 折叠 / 删除团队',   on: true, depends: 'teamPanel' },
  { key: 'convMove',    group: 'A', label: '移入 / 移出 / 移动对话',            on: true, depends: 'teamPanel' },
  { key: 'convRename',  group: 'A', label: '对话自定义命名（右键）',            on: true, depends: 'teamPanel' },
  { key: 'convModel',   group: 'A', label: '每个对话切换模型',                  on: true, depends: 'teamPanel' },
  { key: 'newConvInTeam', group: 'A', label: '团队内直接新建对话',              on: true, depends: 'teamPanel' },
  { key: 'ctxMenu',     group: 'A', label: '右键菜单（重命名 / 删除 / 移动 / 通信模式）', on: true, depends: 'teamPanel' },

  // B 对话间通信
  { key: 'messaging',      group: 'B', label: '对话之间互发消息',                on: true },
  { key: 'conclusionOnly', group: 'B', label: '只传结论、不传会话',              on: true, depends: 'messaging' },
  { key: 'busyQueue',      group: 'B', label: '目标忙时排队（白色小信封等待）',   on: true, depends: 'messaging' },
  { key: 'passLimit',      group: 'B', label: '连续 N 次自动停下',                on: false, depends: 'messaging', implemented: false, reason: '本插件不驱动连续自动重试，没有可停下的循环' },
  { key: 'sendAsMe',       group: 'B', label: '以我的身份说话',                   on: false, depends: 'messaging', risky: true, implemented: false, reason: '消息来源固定标为 conversation-teams，不伪装成用户本人' },
  { key: 'teamToTeam',     group: 'B', label: '团队 ↔ 团队通信',                  on: false, implemented: false },

  // D 主指挥代审批：工作区外修改需要批准时，不弹给人，转给团队主指挥判定
  { key: 'autoApprove',    group: 'D', label: '由主指挥代批准（工作区外修改）',    on: false, risky: true,
    reason: '开启后，团队成员在工作区外修改被拦下时，插件会把请求转给该团队主指挥，由它批准或拒绝；你自己不再被打扰。主指挥不在、超时、或它自己就是请求方时，仍按下面的兜底策略处理。' },
  { key: 'approvalLogInUi', group: 'D', label: '在侧边栏显示最近审批记录',        on: true, depends: 'autoApprove' },

  // C 侧边栏显示（全部真生效，无装饰性空开关）
  { key: 'railBridge', group: 'C', label: '桌面悬浮条联动（投递时飞纸飞机）', on: true,
    reason: '投递消息 / 换主指挥时，把事件推给本机桌面悬浮条（127.0.0.1:17860）。悬浮条没启动也不影响本插件，只是没有桌面动效。' },
  { key: 'autoHideOfficial', group: 'C', label: '移入团队的对话从官方列表隐藏', on: true, depends: 'teamPanel' },
  { key: 'showModelTag', group: 'C', label: '成员行显示模型名', on: true, depends: 'teamPanel' },
  { key: 'showCount',     group: 'C', label: '团队行显示对话数量', on: false, depends: 'teamPanel' },
  { key: 'confirmDelete', group: 'C', label: '删除团队前二次确认', on: true, depends: 'teamCrud' },
];

export const DEPENDENCY_CHAIN = ['teamPanel'];

/** 审批代理的取值型设置（不是开关，但同样要能被写）。 */
export const APPROVAL_DEFAULTS = {
  // 'allow'（超时自动放行）已移除。只剩两档，且写值一律走白名单，
  // 老存档里的 allow 在 migrate() 里被强制改成 reject。
  approvalFallback: 'reject',      // 'human' 交回界面 / 'reject' 拒绝
  approvalTimeoutMs: 120000,       // 等主指挥决定的上限
  approvalPolicy: '',              // 空 = 用 approval.js 里的 DEFAULT_POLICY
};

export function defaultSettings() {
  const s = {};
  for (const f of FEATURES) s[f.key] = f.on;
  s.newTeamDefaultMode = NEW_TEAM_DEFAULT_MODE;
  s.passLimitN = 10;
  Object.assign(s, APPROVAL_DEFAULTS);
  s.approvalMigration = 1;
  return s;
}

/**
 * 旧存档迁移。
 *
 * `autoApprove` 以前是个「实现了但没接线」的装饰开关，默认 true。现在它真的会
 * 把审批转给主指挥 —— 如果沿用旧值，老用户一升级就静默开启自动批准，这是不能
 * 接受的。所以没有 migration 标记的存档，一律先关掉，等用户自己去设置里开。
 */
export function migrate(user = {}) {
  const next = { ...user };
  if (next.approvalMigration !== 1) {
    next.autoApprove = false;
    next.approvalMigration = 1;
  }
  // 旧版本允许把兜底写成 allow（主指挥不在就自动放行）。这一档
  // 已经从 FALLBACK_OF 移除，但老存档里的值要主动降级，否则升级后仍可能
  // 以字符串形式流到 broker，被当成「自动放行」。
  if (next.approvalFallback === 'allow') next.approvalFallback = 'reject';
  return next;
}

/**
 * 计算每项的实际状态。
 * @returns {Record<string,{on:boolean,disabled:boolean,reason:string,label:string,group:string,implemented:boolean}>}
 */
export function resolve(user = {}) {
  const raw = { ...defaultSettings(), ...user };
  const out = {};
  const enabled = (key) => !!(raw[key] && out[key] && !out[key].disabled);

  for (const f of FEATURES) {
    const implemented = f.implemented !== false;
    let disabled = false;
    let reason = '';
    if (!implemented) {
      disabled = true;
      reason = f.reason || '本插件不提供此功能';
    } else if (f.depends && !enabled(f.depends)) {
      disabled = true;
      const parent = FEATURES.find((x) => x.key === f.depends);
      reason = `需先开启「${parent ? parent.label : f.depends}」`;
    }
    out[f.key] = {
      on: !!raw[f.key],
      disabled,
      reason,
      label: f.label,
      group: f.group,
      risky: !!f.risky,
      implemented,
      depends: f.depends || null,
    };
  }
  out.newTeamDefaultMode = raw.newTeamDefaultMode;
  out.passLimitN = raw.passLimitN;
  out.approvalFallback = FALLBACK_OF[raw.approvalFallback] ? raw.approvalFallback : 'reject';
  out.approvalTimeoutMs = clampTimeout(raw.approvalTimeoutMs);
  out.approvalPolicy = typeof raw.approvalPolicy === 'string' ? raw.approvalPolicy : '';
  return out;
}

// 没有 allow：任何路径都不允许「主指挥没答就自动放行」。写入时白名单校验，
// 读取时老值归一成 reject，双保险。
const FALLBACK_OF = { human: 1, reject: 1 };

function clampTimeout(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 5000) return 120000;
  return Math.min(Math.floor(n), 600000);
}

/** 关闭一项 → 沿依赖链把下游置灰（返回新的 user 设置对象）。 */
export function toggle(user, key) {
  const next = { ...defaultSettings(), ...user };
  // 只有 FEATURES 里的布尔开关能被翻转。newTeamDefaultMode 是取值、passLimitN 是数字，
  // 误传进来会把 'hub' 翻成 false，写盘后整份设置就坏了。
  if (!FEATURES.some((f) => f.key === key)) return next;
  const cur = resolve(next);
  if (cur[key] && cur[key].disabled) return next; // 置灰不可点
  next[key] = !next[key];
  return next;
}

/** set 只接受已知键，且布尔开关只接受 boolean —— 防止 HTTP 层把任意垃圾写进设置。 */
export function assign(user, patch) {
  const next = { ...defaultSettings(), ...user };
  if (!patch || typeof patch !== 'object') return next;
  const boolKeys = new Set(FEATURES.map((f) => f.key));
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'newTeamDefaultMode') {
      if (v === 'hub' || v === 'free') next[k] = v;
    } else if (k === 'passLimitN') {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 1) next[k] = Math.floor(v);
    } else if (k === 'approvalFallback') {
      // 显式写 'allow' 也只会被降级成 reject，绝不放行；其它非法值忽略。
      if (v === 'allow') next[k] = 'reject';
      else if (FALLBACK_OF[v]) next[k] = v;
    } else if (k === 'approvalTimeoutMs') {
      if (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v))) next[k] = clampTimeout(v);
    } else if (k === 'approvalPolicy') {
      // 判定口径是喂给模型的提示词，限长防呆；不做内容过滤（那是用户的判断）
      if (typeof v === 'string') next[k] = v.slice(0, 4000);
    } else if (boolKeys.has(k) && typeof v === 'boolean') {
      next[k] = v;
    }
  }
  return next;
}

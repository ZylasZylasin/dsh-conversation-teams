/**
 * 客户端 UI 层（会被 scripts/build-client.mjs 拼进 lib/client.js）。
 *
 * 加载格式对齐真实插件：window.__ModuleLoader__.load({ id, factory })。
 *
 * ── 设计约束（按官方侧边栏的真实结构） ───────────────────────────────
 * 官方侧边栏 @deepseek-ai/dsh-client-ui-sidebar 的结构是：
 *
 *   div.root                    ← 整列，宽度由 layout 控制
 *     div.logoRow               ← 品牌 + 折叠按钮
 *     div.newSession            ← 「新会话」，aria-label=新建会话
 *     div.regionArea            ← renderSlot('sidebar.workspaces')，会话树在这里
 *     div.footArea              ← renderSlot('sidebar.settings')
 *
 * 所以「团队」必须插在 root 的布局流里（newSession 与 regionArea 之间），
 * 宽度自动跟随侧边栏、滚动跟着列走，不使用 position:fixed，不覆盖任何区域。
 *
 * ── 三个入口 ──────────────────────────────────────────────────────
 * 1. 侧边栏团队区：团队分组 + 成员会话（一级/二级行，样式对齐官方会话行）
 * 2. 左上角「新会话 / 团队」：点一下选「新建会话」或「新建团队」
 * 3. 官方设置面板的「对话团队」页：settings.section，所有开关都在这里
 */

import { createState, snapshot, teamById } from './core/model.js';
import { defaultSettings, resolve as resolveSettings, toggle as toggleSetting, FEATURES, GROUPS } from './core/settings.js';
import { TOOL_SPECS } from './tools.js';

const API_BASE = '/plugins/dsh-conversation-teams';
const VERSION = '__DSHCT_VERSION__';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
}

/* ---------------- 样式：全部继承宿主字体与颜色 ---------------- */

const CSS = `
/* 团队区：作为工作区区域里的一段，跟着官方列走，不自己浮动
   高度封顶：团队/成员多了不能把官方会话列表挤没，超出部分自己滚 */
.dshct-side{display:flex;flex-direction:column;gap:1px;padding:0 0 4px;
  font:inherit;color:inherit;flex:0 1 auto;min-width:0;margin-top:6px;
  max-height:min(280px,38vh);overflow-y:auto;overflow-x:hidden}
.dshct-side::-webkit-scrollbar{width:6px}
.dshct-side::-webkit-scrollbar-thumb{background:rgba(127,127,127,.24);border-radius:3px}
.dshct-side[data-rail="1"]{display:none}
/* 没有团队时保留一行入口：不占地方，但设置和「新建团队」始终点得到 */
.dshct-side[data-bare="1"]{margin-top:2px;opacity:.82}
.dshct-side[data-bare="1"]:hover{opacity:1}
.dshct-hd{display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;margin:0 4px;
  font-size:11.5px;font-weight:500;letter-spacing:.2px;user-select:none;
  color:var(--dsw-alias-label-secondary,rgba(127,127,127,.92))}
.dshct-hd .t{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshct-hd .add{width:20px;height:20px;border-radius:5px;display:grid;place-items:center;cursor:pointer;
  font-size:13px;line-height:1;opacity:.55}
.dshct-hd .add:hover{opacity:1;background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dshct-team{display:flex;flex-direction:column}
/* 一级行：和官方 sessionRow 同高同缩进 */
.dshct-thd,.dshct-srow{display:flex;align-items:center;gap:6px;height:30px;padding:0 8px;margin:0 4px;
  border-radius:6px;cursor:pointer;font-size:13px;line-height:1;user-select:none;color:inherit;min-width:0}
.dshct-thd:hover,.dshct-srow:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.14))}
.dshct-thd .arw{width:10px;flex:none;opacity:.6;font-size:9px;text-align:center;transition:transform .12s}
.dshct-thd .ic{width:14px;height:14px;flex:none;opacity:.8}
.dshct-thd .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500}
/* 主指挥徽标：团队行上直接写「👑 名字」，成员行上带底色 —— 
   之前只有一个 9px 灰字「主指挥」，用户的原话是「根本不清楚」 */
.dshct-thd .lead-badge{flex:none;max-width:38%;display:inline-flex;align-items:center;gap:3px;
  font-size:10px;line-height:1;padding:2px 6px;border-radius:99px;white-space:nowrap;
  color:#c9962f;background:rgba(214,163,54,.16);border:1px solid rgba(214,163,54,.34)}
.dshct-thd .lead-badge .cr{font-size:9px}
.dshct-thd .lead-badge .who{overflow:hidden;text-overflow:ellipsis;max-width:100%}
.dshct-srow .lead-flag{flex:none;display:inline-flex;align-items:center;gap:3px;font-size:9.5px;
  padding:2px 6px;border-radius:99px;color:#c9962f;background:rgba(214,163,54,.18);
  border:1px solid rgba(214,163,54,.36);line-height:1}
.dshct-srow.lead{background:rgba(214,163,54,.07)}
.dshct-srow.lead:hover{background:rgba(214,163,54,.13)}
.dshct-thd .tag{font-size:10px;opacity:.5;flex:none;max-width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshct-srow{padding-left:22px;gap:7px}
.dshct-srow .dot{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor;opacity:.35}
.dshct-srow .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.86}
.dshct-srow.lead .nm{opacity:1}
.dshct-srow .st{flex:none;font-size:9px;opacity:.55}
.dshct-srow.sel{background:rgba(127,127,127,.2)}
.dshct-srow.active{box-shadow:inset 2px 0 0 currentColor}
/* 官方会话行里已经被移进团队的，从列表隐藏（等价于「移动」而不是「复制」） */
[data-dshct-hidden="1"]{display:none !important}

/* 弹出菜单：跟随鼠标定位，官方卡片观感，不常驻 */
.dshct-menu{position:fixed;z-index:2147483000;min-width:170px;max-width:260px;max-height:60vh;overflow:auto;
  padding:4px;border-radius:10px;font-size:12.5px;line-height:1.4;
  background:#22242b;color:#eceef3;border:1px solid rgba(255,255,255,.12);
  box-shadow:0 12px 34px rgba(0,0,0,.42)}
@media (prefers-color-scheme:light){.dshct-menu{background:#fff;color:#1b1d22;border-color:rgba(0,0,0,.1)}}
.dshct-menu .mi{padding:6px 9px;border-radius:6px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dshct-menu .mi:hover{background:rgba(127,127,127,.2)}
.dshct-menu .mi.danger{color:#ff8b8b}
.dshct-menu .mi .sub{opacity:.5;font-size:10.5px;margin-left:6px}
.dshct-menu .sep{height:1px;margin:3px 6px;background:rgba(127,127,127,.26)}
.dshct-menu .mh{display:flex;align-items:center;gap:8px;padding:4px 9px 5px;font-size:11px;opacity:.5}
.dshct-menu .mh .hv{margin-left:auto;font-size:10px;opacity:.75;font-variant-numeric:tabular-nums}

.dshct-toast{position:fixed;left:50%;bottom:110px;transform:translateX(-50%);z-index:2147483001;
  max-width:70vw;padding:8px 14px;border-radius:8px;font-size:12.5px;line-height:1.5;
  background:#22242b;color:#eceef3;border:1px solid rgba(255,255,255,.12);box-shadow:0 10px 28px rgba(0,0,0,.4)}

.dshct-ask{position:fixed;inset:0;z-index:2147483002;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center}
.dshct-askin{width:300px;padding:16px;border-radius:12px;background:#22242b;color:#eceef3;
  border:1px solid rgba(255,255,255,.12);box-shadow:0 18px 50px rgba(0,0,0,.5);font-size:12.5px}
@media (prefers-color-scheme:light){.dshct-askin{background:#fff;color:#1b1d22;border-color:rgba(0,0,0,.1)}}
.dshct-asklb{margin-bottom:9px;opacity:.72;line-height:1.5}
.dshct-askinp{width:100%;box-sizing:border-box;padding:7px 9px;border-radius:7px;font:inherit;
  border:1px solid rgba(127,127,127,.5);background:rgba(127,127,127,.12);color:inherit;outline:none}
.dshct-askinp:focus{border-color:#6c8cff}
.dshct-askbtns{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
.dshct-askbtns button{font:inherit;padding:5px 14px;border-radius:7px;cursor:pointer;
  border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit}
.dshct-askbtns button.ok{background:#3d6bff;border-color:#3d6bff;color:#fff}

/* 移入对话：居中模态（对齐宿主弹窗的观感，不再贴右上角）
   遮罩 + 卡片 + 搜索 + 「工作区 → 会话」分组，Esc / 点遮罩关闭 */
.dshct-dlg{position:fixed;inset:0;z-index:2147483645;display:flex;align-items:center;justify-content:center;
  padding:24px;background:rgba(8,10,14,.5);backdrop-filter:blur(2px);-webkit-backdrop-filter:blur(2px)}
.dshct-dlgbox{width:min(480px,100%);max-height:min(72vh,600px);display:flex;flex-direction:column;min-height:0;
  border-radius:14px;font-size:13px;line-height:1.45;
  background:var(--dshct-dlg-bg,#22242b);color:var(--dshct-dlg-fg,#eceef3);
  border:1px solid var(--dshct-dlg-bd,rgba(127,127,127,.26));
  box-shadow:0 24px 64px rgba(0,0,0,.55);overflow:hidden;
  animation:dshct-dlgin .13s ease-out}
@keyframes dshct-dlgin{from{opacity:0;transform:translateY(6px) scale(.99)}to{opacity:1;transform:none}}
.dshct-dlghd{display:flex;align-items:flex-start;gap:12px;padding:16px 16px 10px}
.dshct-dlghd .tx{flex:1;min-width:0}
.dshct-dlghd .t1{font-size:15px;font-weight:600;letter-spacing:.2px}
.dshct-dlghd .t2{margin-top:3px;font-size:12px;opacity:.55;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshct-dlghd .ver{flex:none;align-self:center;font-size:10px;opacity:.35;font-variant-numeric:tabular-nums}
.dshct-dlghd .x{flex:none;width:26px;height:26px;border-radius:7px;border:0;cursor:pointer;font:inherit;
  font-size:13px;line-height:1;color:inherit;opacity:.55;background:transparent}
.dshct-dlghd .x:hover{opacity:1;background:rgba(127,127,127,.18)}
.dshct-dlgsearch{padding:0 16px 10px}
.dshct-dlgsearch .inp{width:100%;box-sizing:border-box;height:34px;padding:0 11px;border-radius:8px;font:inherit;
  color:inherit;outline:none;border:1px solid rgba(127,127,127,.34);background:rgba(127,127,127,.1)}
.dshct-dlgsearch .inp:focus{border-color:var(--dsw-alias-brand-primary,#3d6bff);background:rgba(127,127,127,.06)}
.dshct-dlglist{flex:1;min-height:0;overflow-y:auto;padding:2px 8px 8px;overscroll-behavior:contain}
.dshct-dlglist::-webkit-scrollbar{width:8px}
.dshct-dlglist::-webkit-scrollbar-thumb{background:rgba(127,127,127,.26);border-radius:4px}
.dshct-dlglist .grp{display:flex;align-items:center;gap:8px;padding:9px 8px 5px;font-size:11px;
  letter-spacing:.3px;opacity:.62;user-select:none;position:sticky;top:0;z-index:1;
  background:var(--dshct-dlg-bg,#22242b)}
.dshct-dlglist .grp .gname{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshct-dlglist .grp .gcount{flex:none;font-variant-numeric:tabular-nums}
.dshct-dlglist .opt{display:flex;align-items:center;gap:8px;height:32px;padding:0 9px;border-radius:7px;
  cursor:pointer;min-width:0;user-select:none}
.dshct-dlglist .opt .dot{width:6px;height:6px;border-radius:50%;flex:none;background:currentColor;opacity:.32}
.dshct-dlglist .opt .nm{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dshct-dlglist .opt .nt{flex:none;font-size:10.5px;opacity:.45;max-width:40%;overflow:hidden;
  text-overflow:ellipsis;white-space:nowrap}
.dshct-dlglist .opt:hover,.dshct-dlglist .opt.cur{background:rgba(127,127,127,.18)}
.dshct-dlglist .opt.cur{box-shadow:inset 2px 0 0 var(--dsw-alias-brand-primary,#3d6bff)}
.dshct-dlgempty{padding:24px 12px;font-size:12px;opacity:.55;line-height:1.7;text-align:center}
.dshct-dlgfoot{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:10px 16px 14px;
  border-top:1px solid rgba(127,127,127,.18)}
.dshct-dlgfoot button{font:inherit;font-size:12px;padding:6px 11px;border-radius:8px;cursor:pointer;
  color:inherit;border:1px solid rgba(127,127,127,.32);background:transparent}
.dshct-dlgfoot button:hover{background:rgba(127,127,127,.14)}
.dshct-dlgfoot .new{border-color:var(--dsw-alias-brand-primary,#3d6bff);color:var(--dsw-alias-brand-primary,#6c8cff)}
.dshct-dlgfoot .out{color:#ff8b8b}
.dshct-dlgfoot .hint{margin-left:auto;font-size:10.5px;opacity:.5;white-space:nowrap}
.dshct-dlgfoot .by{font-size:10.5px;opacity:.55;white-space:nowrap}
.dshct-dlgfoot .by a{color:inherit;text-decoration:underline}
.dshct-about{margin-top:16px;padding-top:12px;border-top:1px solid rgba(127,127,127,.18);font-size:11.5px;opacity:.68;line-height:1.7}
.dshct-about a{color:inherit;text-decoration:underline}

/* 设置页（渲染在官方设置面板的内容列里，不用自己的弹窗） */
.dshct-set{font-size:13px;line-height:1.55;color:inherit;padding:2px 0 20px}
.dshct-set .lead{opacity:.55;margin:0 0 16px;font-size:12px}
.dshct-set .prev{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:-6px 0 16px}
.dshct-set .prev button{flex:none;padding:6px 12px;border-radius:7px;font-size:12px;cursor:pointer;
  background:rgba(127,127,127,.16);color:inherit;border:1px solid rgba(127,127,127,.3)}
.dshct-set .prev button:hover{background:rgba(127,127,127,.26)}
.dshct-set .prev .ph{font-size:11px;opacity:.5;max-width:52ch;line-height:1.5}
.dshct-set .sg{margin:18px 0 6px;font-size:11px;letter-spacing:.6px;text-transform:uppercase;opacity:.45}
.dshct-set .srow{display:flex;align-items:center;gap:12px;padding:7px 2px;border-bottom:1px solid rgba(127,127,127,.18)}
.dshct-set .srow .lb{flex:1;min-width:0}
.dshct-set .srow .lb .d{opacity:.5;font-size:11px;margin-top:2px}
.dshct-set .srow.dis{opacity:.45}
.dshct-set .sw{width:34px;height:19px;border-radius:11px;position:relative;flex:none;cursor:pointer;
  background:rgba(127,127,127,.35);transition:background .16s}
.dshct-set .sw::after{content:"";position:absolute;top:2px;left:2px;width:15px;height:15px;border-radius:50%;
  background:#fff;transition:left .16s;box-shadow:0 1px 3px rgba(0,0,0,.3)}
.dshct-set .sw.on{background:#3d6bff}
.dshct-set .sw.on::after{left:17px}
.dshct-set .sw.dis{cursor:not-allowed}
.dshct-set .note{margin-top:18px;padding:11px 13px;border-radius:9px;background:rgba(127,127,127,.1);font-size:11.5px;opacity:.7}
.dshct-set .row2{display:flex;gap:8px;margin-top:14px;flex-wrap:wrap}
.dshct-set .btn{font:inherit;font-size:12px;padding:6px 13px;border-radius:8px;cursor:pointer;
  border:1px solid rgba(127,127,127,.45);background:transparent;color:inherit}
.dshct-set .btn:hover{background:rgba(127,127,127,.14)}

/* 插件自带的设置面板（不依赖官方设置页有没有入口） */
.dshct-setdlg{width:min(560px,100%)}
.dshct-setbody{flex:1;min-height:0;overflow-y:auto;padding:2px 18px 14px;overscroll-behavior:contain}
.dshct-setbody::-webkit-scrollbar{width:8px}
.dshct-setbody::-webkit-scrollbar-thumb{background:rgba(127,127,127,.26);border-radius:4px}
.dshct-set .seg{display:flex;gap:6px;flex-wrap:wrap;margin:7px 0 2px;padding-left:2px}
.dshct-set .seg button{font:inherit;font-size:11.5px;padding:4px 11px;border-radius:7px;cursor:pointer;
  border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;opacity:.72}
.dshct-set .seg button.on{opacity:1;border-color:var(--dsw-alias-brand-primary,#3d6bff);
  color:var(--dsw-alias-brand-primary,#7e9bff);background:rgba(61,107,255,.12)}
.dshct-set .ta{width:100%;box-sizing:border-box;min-height:86px;resize:vertical;margin-top:7px;
  padding:8px 10px;border-radius:8px;font:inherit;font-size:11.5px;line-height:1.6;color:inherit;
  border:1px solid rgba(127,127,127,.34);background:rgba(127,127,127,.08);outline:none}
.dshct-set .ta:focus{border-color:var(--dsw-alias-brand-primary,#3d6bff)}
.dshct-set .alist{margin-top:8px;border-top:1px solid rgba(127,127,127,.18)}
.dshct-set .aitem{display:flex;align-items:flex-start;gap:8px;padding:7px 2px;
  border-bottom:1px solid rgba(127,127,127,.14);font-size:11.5px;line-height:1.5}
.dshct-set .aitem .who{flex:1;min-width:0}
.dshct-set .aitem .who b{font-weight:600}
.dshct-set .aitem .st{flex:none;font-size:10px;padding:1px 7px;border-radius:99px;opacity:.9;
  background:rgba(127,127,127,.18)}
.dshct-set .aitem .st.ok{background:rgba(60,180,120,.22)}
.dshct-set .aitem .st.no{background:rgba(255,90,90,.2)}
.dshct-set .aitem .st.wait{background:rgba(255,180,60,.22)}
.dshct-set .aitem .nt{display:block;opacity:.5;margin-top:2px}
`;

let STYLE_DONE = false;
function ensureStyle() {
  if (STYLE_DONE && document.getElementById('dshct-style')) return;
  if (document.getElementById('dshct-style')) { STYLE_DONE = true; return; }
  const style = document.createElement('style');
  style.id = 'dshct-style';
  style.textContent = CSS;
  document.head.appendChild(style);
  STYLE_DONE = true;
}

/* ---------------- 运行时 ---------------- */

let RT = null;
let SETTINGS = null;
let BOOTED = null;
let TIMER = null;

function snapshotOf() { return snapshot(RT.state); }

/** 把宿主返回的 snapshot 灌回本地视图对象。客户端不保存第二份真相。 */
function applySnapshot(snap) {
  if (!snap) return;
  const convs = {};
  for (const c of snap.plain || []) convs[c.id] = { ...c };
  for (const t of snap.teams || []) for (const c of t.convs || []) convs[c.id] = { ...c };
  RT.state.conversations = convs;
  RT.state.plain = (snap.plain || []).map((c) => c.id);
  RT.state.teams = (snap.teams || []).map((t) => ({
    id: t.id, name: t.name, folded: t.folded, mode: t.mode, leadId: t.leadId,
    convIds: (t.convs || []).map((c) => c.id), createdAt: t.createdAt,
  }));
  RT.state.approvals = Array.isArray(snap.approvals) ? snap.approvals : [];
}

// /action 需要同源下发的一次性令牌；每次 /state 都会刷新（宿主重启后旧令牌失效）。
let ACTION_TOKEN = '';
// 令牌失效时自动重取一次再重试，避免宿主刚重启时界面「点了没反应」。
let tokenRetry = 0;

async function fetchState() {
  try {
    const res = await fetch(API_BASE + '/state', { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    applySnapshot(data.state);
    if (data.settings) Object.assign(RT.userSettings, data.settings);
    if (data.actionToken) ACTION_TOKEN = data.actionToken;
    RT.offline = false;
    tokenRetry = 0;
    return true;
  } catch (error) {
    RT.offline = true;
    RT.offlineReason = String(error && error.message ? error.message : error);
    return false;
  }
}

async function callHost(name, params) {
  const send = () => fetch(API_BASE + '/action', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dshct-token': ACTION_TOKEN },
    body: JSON.stringify({ name, params: params || {} }),
  });
  let res = await send();
  if (res.status === 401 && tokenRetry < 2) {
    tokenRetry += 1;
    await fetchState();
    res = await send();
  }
  const data = await res.json().catch(() => ({ ok: false, error: 'invalid json' }));
  if (data && data.state) applySnapshot(data.state);
  if (data && data.result && data.result.settings) Object.assign(RT.userSettings, data.result.settings);
  // conv_teams_settings 返回的是扁平设置（不是 {settings}），不合并的话本地
  // userSettings 会和宿主分叉：界面显示开、实际没开。
  // 白名单：只收已知设置键，别把 note / values / effective / resolved
  // 这些新加的说明字段当设置项塞进本地状态。
  if (name === 'conv_teams_settings' && data && data.result && typeof data.result === 'object') {
    const keys = new Set([
      ...FEATURES.map((f) => f.key),
      'newTeamDefaultMode', 'passLimitN', 'approvalFallback', 'approvalTimeoutMs',
      'approvalPolicy', 'approvalMigration',
    ]);
    for (const [k, v] of Object.entries(data.result)) {
      if (keys.has(k) && (typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number')) RT.userSettings[k] = v;
    }
  }
  return data;
}

function makeRuntime() {
  const state = createState();
  const userSettings = defaultSettings();
  const api = {};
  for (const spec of TOOL_SPECS) {
    api[spec.name] = async (params) => {
      // 宿主重启 / 断网时 fetch 直接 reject。不接住的话调用方的 .then 永远不执行，
      // 用户看到的就是「点了没反应」，控制台还多一条 unhandled rejection。
      try {
        const data = await callHost(spec.name, params);
        const result = (data && data.result) || { ok: false, reason: (data && data.error) || '宿主未返回结果' };
        if (data && data.state) { renderAll(); applySettingSideEffects(); }
        return result;
      } catch (error) {
        RT.offline = true;
        const reason = '连不上插件宿主：' + String(error && error.message ? error.message : error);
        toast(reason);
        return { ok: false, reason };
      }
    };
  }
  return { state, api, userSettings, offline: false, offlineReason: '' };
}

/* ---------------- 官方侧边栏探测 ---------------- */

/**
 * 官方 SidebarRoot 的锚点。
 * 「新会话」按钮有 aria-label（zh 新建会话 / en New session），
 * 它的 parentElement 就是整列 root，紧跟着的兄弟才是会话列表区。
 */
const NEW_LABELS = ['新建会话', '新会话', 'New session', 'New Session', '新建对话', '新对话'];

function newSessionButton() {
  for (const node of document.querySelectorAll('[aria-label]')) {
    const label = (node.getAttribute('aria-label') || '').trim();
    if (!NEW_LABELS.includes(label)) continue;
    // 品牌行的 aria-label 也常写成「新建会话」，但它的文字是 logo 名。
    // 要求 aria-label 和可见文字同时命中，否则团队块会被插进 logoRow。
    const text = (node.textContent || '').replace(/\s+/g, ' ').trim();
    if (!/新会话|新对话|new session|new chat/i.test(text)) continue;
    if (text.length > 30) continue;
    const r = node.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;   // 折叠时的隐藏副本
    return node;
  }
  return null;
}

/**
 * 定位侧边栏这一列。
 *
 * 不能拿 newSession 按钮的 parentElement 当根：0.2.x 里按钮外面还有一层
 * .newSessionRow{display:flex}（按钮 + 快捷键提示），把团队块插进去会被
 * 挤成横排 —— 这就是 V5「团队」两字和胶囊并排、右边飘一块的直接原因。
 *
 * 这里改成按几何 + 语义定位：
 *   root   = 从按钮往上，第一个「宽度接近侧边栏、高度撑满」的祖先
 *   region = 会话树所在的 grid 单元（.regionArea），也就是工作区那一整段
 */
function findSidebar() {
  const btn = newSessionButton();
  if (!btn) return null;

  const tree = [...document.querySelectorAll('[role="tree"]')]
    .find((t) => {
      const r = t.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.left < window.innerWidth * 0.45;
    }) || null;

  let root = null;
  for (let n = btn.parentElement, d = 0; n && d < 14; n = n.parentElement, d += 1) {
    const r = n.getBoundingClientRect();
    if (r.width >= 120 && r.width <= window.innerWidth * 0.5 && r.height >= 260) {
      root = n;
      break;
    }
  }
  if (!root) root = btn.parentElement?.parentElement || null;
  if (!root) return null;

  // 会话树的父级如果是 grid，那这一层就是 workspace 区域，团队块要并进它里面。
  // 从外往内找（而不是从内往外）：内部容器也可能用 grid 排版，取最外层那个才不会
  // 把团队块嵌进某个会话行内部。
  let region = null;
  if (tree) {
    const chain = [];
    for (let n = tree; n && n !== root; n = n.parentElement) chain.push(n);
    for (const n of chain.reverse()) {
      const p = n.parentElement;
      if (!p) continue;
      if (getComputedStyle(p).display.includes('grid') && p.children.length >= 2) { region = n; break; }
    }
    if (!region) {
      for (let n = tree; n && n.parentElement !== root; n = n.parentElement) region = n;
    }
  }
  return { btn, root, region, panelList: findPanelList(region) };
}

/**
 * 「插件 / 自动化任务 / 更多」那一列（官方 panelList）。
 *
 * 团队块挂在它末尾，而不是挂进 regionArea：regionArea 里的工作区浏览器是
 * flex:1（basis 0）的，团队块一进去就会把会话树压成 0 高度 —— 会话列表整个
 * 消失。panelList 是 flex:none、按内容撑高的，挂进去不抢任何人的空间。
 */
function findPanelList(region) {
  if (!region) return null;
  const p = region.parentElement;
  if (!p) return null;
  const sibs = [...p.children];
  const i = sibs.indexOf(region);
  for (let k = i - 1; k >= 0; k -= 1) {
    const n = sibs[k];
    if (n.children.length >= 1 && !n.querySelector('[role="tree"]')) return n;
  }
  return null;
}

/** 官方会话树里的所有可点行。 */
function officialRows() {
  const list = [];
  for (const tree of document.querySelectorAll('[role="tree"]')) {
    const r = tree.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    if (r.left > window.innerWidth * 0.45) continue;   // 只要左侧栏，排除右侧/其它树
    for (const row of tree.querySelectorAll('[role="treeitem"]')) {
      if (row.getAttribute('role') !== 'treeitem') continue;
      // 分组行（工作区）也是 treeitem：它带 aria-expanded 或子级 tree
      if (row.querySelector('[role="tree"]')) continue;
      list.push(row);
    }
  }
  return list;
}

/** React fiber 里读 sessionId —— 官方行没有把 id 写到 DOM 上。 */
function fiberOf(node) {
  for (const k of Object.keys(node)) {
    if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) return node[k];
  }
  return null;
}

const looksLikeId = (v) => typeof v === 'string' && v.length >= 6 && !/\s/.test(v);
function sessionIdOfRow(row) {
  let f = fiberOf(row);
  for (let depth = 0; f && depth < 12; depth += 1, f = f.return) {
    const p = f.memoizedProps;
    if (!p || typeof p !== 'object') continue;
    if (looksLikeId(p.sessionId)) return p.sessionId;
    for (const key of ['node', 'row', 'session', 'item', 'data']) {
      const v = p[key];
      if (v && typeof v === 'object' && looksLikeId(v.id)) return v.id;
    }
  }
  return null;
}

/** 「刚刚 / 昨天 / 12:30 / 2小时」这类不是标题。 */
const TIME_ONLY = /^(刚刚|刚才|今天|昨天|前天|本周|上周|\d{1,2}:\d{2}|\d+\s*(秒钟?|分钟|小时|天|周|m|h|d|s|min|sec|ago)(前|钟前)?|\d+)$/i;

function stripTrailingTime(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const cut = raw
    .replace(/\s*[·•|]\s*(刚刚|刚才|今天|昨天|前天|\d{1,2}:\d{2}|\d+\s*(秒钟?|分钟|小时|天|周)(前|钟前)?)\s*$/i, '')
    .replace(/\s+(刚刚|刚才|今天|昨天|前天|\d{1,2}:\d{2}|\d+\s*(秒钟?|分钟|小时|天|周)(前|钟前)?)\s*$/i, '')
    .trim();
  return cut || raw;
}

/**
 * 从 React props 里取标题。
 *
 * 官方行是 CSS Modules 哈希类名，`[class*="title"]` 不保证命中；但行组件一定
 * 拿到了会话对象，标题就在 props 上。这条路比解析 textContent 稳，也不会把
 * 「2小时」这种时间戳当成名字的一部分。
 */
function titleFromFiber(row) {
  let f = fiberOf(row);
  for (let depth = 0; f && depth < 12; depth += 1, f = f.return) {
    const p = f.memoizedProps;
    if (!p || typeof p !== 'object') continue;
    let cands;
    try {
      cands = [
        p.title, p.name, p.label,
        p.node && (p.node.title || p.node.name),
        p.row && (p.row.title || p.row.name),
        p.session && (p.session.title || (p.session.header && p.session.header.title)),
        p.item && (p.item.title || p.item.name),
        p.data && (p.data.title || p.data.name),
      ];
    } catch { continue; }
    for (const v of cands) {
      if (typeof v !== 'string') continue;
      const t = v.replace(/\s+/g, ' ').trim();
      if (!t || t.length > 200) continue;
      if (TIME_ONLY.test(t) || GENERIC_TITLE.test(t) || NAV_LABEL.test(t)) continue;
      return t;
    }
  }
  return '';
}

function titleOfRow(row) {
  const fromProps = titleFromFiber(row);
  if (fromProps) return fromProps.slice(0, 120);

  // 官方常把完整标题放到 title 属性里做 tooltip，比 textContent 干净（不会带时间戳）
  const attr = row.getAttribute('title') || row.querySelector('[title]')?.getAttribute('title');
  if (attr && attr.trim() && !TIME_ONLY.test(attr.trim()) && !NAV_LABEL.test(attr.trim())) {
    return stripTrailingTime(attr).slice(0, 120);
  }

  const t = row.querySelector('[class*="title"],[class*="Title"]');
  if (t) {
    const v = stripTrailingTime(t.textContent);
    if (v && !TIME_ONLY.test(v) && !NAV_LABEL.test(v)) return v.slice(0, 120);
  }

  // 只取叶子节点的文本：父节点会把标题和时间拼在一起
  let best = '';
  for (const s of row.querySelectorAll('span,div')) {
    if (s.querySelector('span,div')) continue;
    const text = s.textContent.replace(/\s+/g, ' ').trim();
    if (!text || text.length > 200) continue;
    if (TIME_ONLY.test(text) || GENERIC_TITLE.test(text) || NAV_LABEL.test(text)) continue;
    if (text.length > best.length) best = text;
  }
  return (best || stripTrailingTime(row.textContent)).slice(0, 120);
}

/** sessionId → { el, title }。拿不到 id 的行按标题兜底索引。 */
function officialIndex() {
  const byId = new Map();
  const byTitle = new Map();
  for (const row of officialRows()) {
    const id = sessionIdOfRow(row);
    if (!id) continue;                 // 分组头 / 非会话行
    const title = titleOfRow(row);
    rememberTitle(id, title);
    byId.set(id, { el: row, title });
    if (title) {
      const list = byTitle.get(title) || [];
      list.push(row);
      byTitle.set(title, list);
    }
  }
  return { byId, byTitle };
}

/* ---------------- 工作区索引：给「移入对话」弹窗提供 工作区 → 会话 的层级 ---------------- */

/** 「工作区 / 会话」这类通用标题不能当分组名，否则每个组都叫「工作区」。 */
const GENERIC_GROUP_NAME = /^(工作区|工作空间|workspaces?|会话|sessions?|对话|chats?|列表|list|最近|recent|插件|插件市场|plugins?|自动化任务|automation|更多|more|设置|settings?|帮助|help|新建|new|搜索|search)$/i;

function visibleBox(n) {
  if (!n || !n.getBoundingClientRect) return false;
  const r = n.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  if (typeof getComputedStyle !== 'function') return true;
  const s = getComputedStyle(n);
  return s.visibility !== 'hidden' && s.display !== 'none';
}

function cleanGroupName(raw) {
  const t = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!t || t.length > 28) return '';
  if (/^\d+\s*(分钟|小时|天|秒)/.test(t)) return '';
  return t;
}

/**
 * 一个会话树属于哪个工作区。
 *
 * 真实侧边栏有两种画法，都要认：
 *   a) 可折叠的工作区节点：工作区本身是 treeitem，子树 tree 套在它里面
 *   b) 平铺：regionArea 里「工作区」标题 + 一个 tree
 * 拿不到就返回空串，由调用方归到「其他对话」。
 */
function groupNameOfTree(tree) {
  // a) 被外层 treeitem 包着 —— 那个 treeitem 的标题就是工作区名
  for (let n = tree.parentElement, d = 0; n && d < 6; n = n.parentElement, d += 1) {
    if (n.getAttribute && n.getAttribute('role') === 'treeitem') {
      const t = cleanGroupName(titleOfRow(n).split('\n')[0]);
      if (t && !GENERIC_GROUP_NAME.test(t)) return t;
      break;
    }
    if (n === document.body) break;
  }

  // b) tree 前面最近的一段短文本（分组标题）
  let cur = tree;
  for (let up = 0; up < 3 && cur && cur.parentElement; up += 1) {
    let sib = cur.previousElementSibling;
    let hops = 0;
    while (sib && hops < 4) {
      hops += 1;
      if (sib.getAttribute('role') === 'tree' || sib.querySelector?.('[role="tree"]')) {
        sib = sib.previousElementSibling;
        continue;
      }
      const t = cleanGroupName(sib.textContent);
      if (t && !sib.querySelector('[role="treeitem"]')) {
        if (!GENERIC_GROUP_NAME.test(t)) return t;
        break;               // 是「工作区」这种通用标题，换 aria-label 试试
      }
      sib = sib.previousElementSibling;
    }
    if (cur.getAttribute && cur.getAttribute('role') === 'tree') break;
    cur = cur.parentElement;
  }

  // c) tree 自己的 aria-label（有时直接写成工作区名）
  const al = cleanGroupName(tree.getAttribute('aria-label'));
  if (al && !GENERIC_GROUP_NAME.test(al)) return al;
  return '';
}

/**
 * 单行会话属于哪个工作区。
 *
 * 有的版本把工作区做成 tree 里的 treeitem / role=group 层级（可折叠），
 * 这时整棵树共用一个名字就不对了 —— 必须逐行往上找最近的分组。
 */
function rowGroupName(row, treeName) {
  for (let n = row.parentElement, d = 0; n && d < 6; n = n.parentElement, d += 1) {
    const role = n.getAttribute && n.getAttribute('role');
    if (role === 'group') {
      // role=group 里通常没有 title 节点，拿 aria-label；textContent 超长会被 cleanGroupName 拒掉
      const l = cleanGroupName(n.getAttribute('aria-label')) || cleanGroupName(n.textContent);
      if (l && !GENERIC_GROUP_NAME.test(l)) return l;
    } else if (role === 'treeitem') {
      const byTitle = cleanGroupName(titleOfRow(n).split('\n')[0]);
      const byLabel = cleanGroupName(n.getAttribute('aria-label'));
      const t = (byTitle && !GENERIC_GROUP_NAME.test(byTitle) ? byTitle : '')
        || (byLabel && !GENERIC_GROUP_NAME.test(byLabel) ? byLabel : '');
      if (t) return t;
    }
    if (role === 'tree') break;
  }
  return treeName;
}

/**
 * 从侧边栏读「工作区 → 会话」。
 * 只读几何可见的行：折叠工作区里的会话 React 会卸载，读不到就是读不到，
 * 调用方会用插件状态里的记录补齐。
 */
function workspaceGroups() {
  const side = findSidebar();
  const scope = (side && (side.region || side.root)) || document;
  const groups = [];
  const seen = new Set();

  const trees = [...scope.querySelectorAll('[role="tree"]')].filter((t) => {
    if (!visibleBox(t)) return false;
    return t.getBoundingClientRect().left < window.innerWidth * 0.5;
  });
  for (const tree of trees) {
    const treeName = groupNameOfTree(tree);
    for (const row of tree.querySelectorAll('[role="treeitem"]')) {
      if (row.getAttribute('role') !== 'treeitem') continue;
      if (row.querySelector('[role="tree"]')) continue;    // 工作区分组头，不是会话
      if (!visibleBox(row)) continue;                      // 被我们的 autoHide 藏掉 / 折叠
      const id = sessionIdOfRow(row);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = rowGroupName(row, treeName);
      let g = groups.find((x) => x.name === name);
      if (!g) { g = { name, convs: [] }; groups.push(g); }
      g.convs.push({ id, title: titleOfRow(row), el: row });
    }
  }
  return { groups, seen };
}

/* ---------------- 团队区渲染（插进官方侧边栏） ---------------- */

let SIDE = null;          // .dshct-side 根节点
let LAST_INDEX = null;    // 最近一次官方列表索引（右键菜单/跳转用）

const FOLDER_SVG = '<svg class="ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3">'
  + '<path d="M1.5 4.2c0-.6.5-1.1 1.1-1.1h3l1.4 1.5h6.4c.6 0 1.1.5 1.1 1.1v6.1c0 .6-.5 1.1-1.1 1.1H2.6c-.6 0-1.1-.5-1.1-1.1V4.2Z"/></svg>';

function teamModeLabel(t) { return t.mode === 'hub' ? '经主指挥' : '互通'; }

/** 会话在侧边栏里显示的名字：官方标题优先，其次插件记录名，最后短 id。 */
const GENERIC_TITLE = /^(新会话|新对话|新建会话|新建对话|未命名.*|New session|New chat|Untitled|Untitled session)$/i;

/**
 * 侧边栏里的「导航/分组」字样，不是会话名。
 *
 * 真机上踩过：工作区列表上方那行 "Sessions" 的 React 祖先里带着当前选中会话的
 * sessionId，于是它被当成会话行，标题变成「Sessions」，还会覆盖掉真标题。
 */
const NAV_LABEL = /^(工作区|工作空间|workspaces?|会话|sessions?|对话|chats?|列表|list|最近|recent|插件|插件市场|plugins?|自动化任务|automation|更多|more|设置|settings?|搜索|search|新建|new)$/i;

function shortId(id) {
  return String(id || '').replace(/^(sess|session)[_-]?/i, '').slice(0, 6) || '?';
}

/* ---------------- 标题记忆 ----------------
 *
 * 工作区一收起，React 就把里面的会话行卸载了，DOM 里读不到标题，
 * 团队块立刻退回「对话 · #ion-df」—— 名字跟着工作区的展开状态一起变，
 * 这显然不对。标题只在「行渲染出来」时存在，所以读到一次就记下来：
 * 内存 + localStorage，下次读不到 DOM 也能还原。
 */
const TITLE_STORE = 'dshct:titles:v1';
let TITLE_MAP = null;
let TITLE_FLUSH = 0;

function titleMap() {
  if (TITLE_MAP) return TITLE_MAP;
  TITLE_MAP = {};
  try {
    const raw = localStorage.getItem(TITLE_STORE);
    const o = raw ? JSON.parse(raw) : null;
    if (o && typeof o === 'object' && !Array.isArray(o)) {
      for (const k of Object.keys(o)) {
        const v = o[k];
        if (typeof v === 'string' && v.trim()) TITLE_MAP[k] = v.slice(0, 120);
      }
    }
  } catch { TITLE_MAP = TITLE_MAP || {}; }
  return TITLE_MAP;
}

function rememberTitle(id, title) {
  if (!id) return;
  const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!t || GENERIC_TITLE.test(t) || NAV_LABEL.test(t)) return;
  const map = titleMap();
  if (map[id] === t) return;
  map[id] = t;
  if (TITLE_FLUSH) return;
  TITLE_FLUSH = setTimeout(() => {
    TITLE_FLUSH = 0;
    try {
      const keys = Object.keys(map);
      if (keys.length > 800) for (const k of keys.slice(0, keys.length - 800)) delete map[k];
      localStorage.setItem(TITLE_STORE, JSON.stringify(map));
    } catch { /* 隐私模式 / 配额满：内存里还留着，不影响本次使用 */ }
  }, 600);
}

function convTitle(c, index) {
  const official = index && index.byId.get(c.id);
  const cached = c && c.id ? titleMap()[c.id] : '';
  const own = String(c.name || '').trim();
  const ownOk = own && !/^对话\s*\d+$/.test(own);

  if (official && official.title && !GENERIC_TITLE.test(official.title)) return official.title;
  if (cached && !GENERIC_TITLE.test(cached)) return cached;
  if (c.title && !GENERIC_TITLE.test(c.title)) return c.title;
  if (ownOk && !GENERIC_TITLE.test(own)) return own;
  // 官方标题是「新会话」这类占位时，加短 id 才能区分是哪一条
  const base = official?.title || own || '对话';
  return base + ' · #' + shortId(c.id);
}

function hideOfficial(inTeam) {
  for (const row of document.querySelectorAll('[role="treeitem"][data-dshct-hidden]')) {
    if (!inTeam.has(row.dataset.dshctSid || '')) {
      row.removeAttribute('data-dshct-hidden');
      delete row.dataset.dshctSid;
    }
  }
  for (const [id, info] of inTeam) {
    const row = info.el;
    if (!row) continue;
    row.dataset.dshctHidden = '1';
    row.dataset.dshctSid = id;
  }
}

function renderSide() {
  if (!SIDE || !RT) return;
  const R = SETTINGS || resolveSettings(RT.userSettings);
  const index = officialIndex();
  LAST_INDEX = index;
  const snap = snapshotOf();
  SIDE.textContent = '';

  // 没有团队时以前整块不出现 —— 结果连设置入口一起消失了，用户「根本找不到
  // 设置」。现在保留一行极简入口（齿轮 + 加号），有团队了才展开成完整团队区。
  if (snap.teams.length === 0) {
    SIDE.dataset.empty = '0';
    SIDE.dataset.bare = '1';
    const bare = el('div', 'dshct-hd');
    const label = el('span', 't');
    label.textContent = '对话团队';
    bare.appendChild(label);
    bare.appendChild(settingsButton());
    if (R.teamCrud.on) {
      const add = el('div', 'add');
      add.textContent = '＋';
      add.title = '新建团队';
      add.setAttribute('role', 'button');
      add.setAttribute('aria-label', '新建团队');
      add.addEventListener('click', (e) => {
        e.stopPropagation();
        void RT.api.conv_teams_create_team({}).then((r) => {
          if (r && r.ok === false && r.reason) toast(r.reason);
        });
      });
      bare.appendChild(add);
    }
    SIDE.appendChild(bare);
    return;
  }
  SIDE.dataset.empty = '0';
  delete SIDE.dataset.bare;

  const hd = el('div', 'dshct-hd');
  const hdTitle = el('span', 't');
  hdTitle.textContent = '团队';
  hd.appendChild(hdTitle);
  hd.appendChild(settingsButton());
  if (R.teamCrud.on) {
    const add = el('div', 'add');
    add.textContent = '+';
    add.title = '新建团队';
    add.setAttribute('role', 'button');
    add.setAttribute('aria-label', '新建团队');
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      void RT.api.conv_teams_create_team({}).then((r) => {
        if (r && r.ok === false && r.reason) toast(r.reason);
      });
    });
    hd.appendChild(add);
  }
  SIDE.appendChild(hd);

  const inTeam = new Map();

  for (const t of snap.teams) {
    const box = el('div', 'dshct-team');
    // snapshot() 给的是 convs（带 lead 标记），state.teams 才是 convIds —— 两种都兜住
    const convIds = Array.isArray(t.convIds) ? t.convIds : (t.convs || []).map((x) => x.id);

    const th = el('div', 'dshct-thd');
    // 不在官方的 role=tree 里，用 treeitem 是无效语义；当按钮更准确，也能键盘操作
    th.setAttribute('role', 'button');
    th.setAttribute('tabindex', '0');
    th.dataset.team = t.id;
    const count = R.showCount.on ? '<span class="tag">' + convIds.length + '</span>' : '';
    th.innerHTML = '<span class="arw">' + (t.folded ? '▸' : '▾') + '</span>'
      + FOLDER_SVG
      + '<span class="nm"></span>'
      + '<span class="lead-badge"><span class="cr">👑</span><span class="who"></span></span>'
      + count;
    th.querySelector('.nm').textContent = t.name;
    // 主指挥直接写在团队行上：以前只有一格 9px 灰字，用户「根本不清楚谁是主指挥」
    const leadConv = t.leadId ? (snapshotOf().teams.find((x) => x.id === t.id)?.convs || [])
      .find((c) => c.id === t.leadId) : null;
    const leadName = leadConv ? convTitle(leadConv, LAST_INDEX || officialIndex()) : '';
    if (leadName) {
      th.querySelector('.lead-badge .who').textContent = leadName;
      th.querySelector('.lead-badge').title = '主指挥：' + leadName + '（右键团队可更换）';
    } else {
      th.querySelector('.lead-badge').remove();
    }
    th.title = t.name + ' · ' + (t.mode === 'hub' ? '只经主指挥' : '自由互通') + ' · ' + convIds.length + ' 个对话'
      + (leadName ? ' · 主指挥：' + leadName : '');
    const fold = () => {
      if (!R.teamCrud.on) return;
      void RT.api.conv_teams_fold_team({ teamId: t.id });
    };
    th.addEventListener('click', fold);
    th.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fold(); }
    });
    if (R.ctxMenu.on) th.addEventListener('contextmenu', (e) => { e.preventDefault(); openTeamMenu(e, t); });
    box.appendChild(th);

    if (!t.folded) {
      for (const cid of convIds) {
        const c = RT.state.conversations[cid];
        if (!c) continue;
        const row = el('div', 'dshct-srow' + (t.leadId === cid ? ' lead' : ''));
        row.dataset.conv = cid;
        row.setAttribute('role', 'button');
        row.setAttribute('tabindex', '0');
        const model = R.showModelTag.on && c.model ? '<span class="st">' + esc(shortModel(c.model)) + '</span>' : '';
        row.innerHTML = '<span class="dot"></span><span class="nm"></span>'
          + (t.leadId === cid ? '<span class="lead-flag">👑 主指挥</span>' : '')
          + model;
        const title = convTitle(c, index);
        row.querySelector('.nm').textContent = title;
        row.title = title + (c.model ? ' · ' + c.model : '');
        row.addEventListener('click', () => openSession(cid));
        row.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openSession(cid); }
        });
        if (R.ctxMenu.on) row.addEventListener('contextmenu', (e) => { e.preventDefault(); openConvMenu(e, t, c); });
        box.appendChild(row);
        inTeam.set(cid, { el: index.byId.get(cid)?.el || null, title });
      }
    }
    SIDE.appendChild(box);
  }

  // 「隐藏」是移动语义的实现：不隐藏的话同一个对话会在列表里出现两次
  if (R.autoHideOfficial.on) hideOfficial(inTeam);
  else hideOfficial(new Map());
}

function shortModel(m) {
  const s = String(m || '');
  return s.split('/').pop().replace(/^DeepSeek-/i, '').slice(0, 14);
}

function openSession(cid) {
  const index = LAST_INDEX || officialIndex();
  const hit = index.byId.get(cid);
  if (hit && hit.el) { hit.el.click(); return; }
  const c = RT.state.conversations[cid];
  const byTitle = c ? index.byTitle.get(convTitle(c, index)) : null;
  if (byTitle && byTitle.length === 1) { byTitle[0].click(); return; }
  toast('这个对话在宿主的侧边栏里找不到（可能已归档）。右键它 →「移除这条记录」可以清掉这条残留。');
}

/* ---------------- 弹出菜单 ---------------- */

let MENU = null;
function closeMenu() {
  if (MENU) { MENU.remove(); MENU = null; }
}

function showMenu(x, y, build) {
  closeMenu();
  ensureStyle();
  const box = el('div', 'dshct-menu');
  const item = (label, fn, opts = {}) => {
    const n = el('div', 'mi' + (opts.danger ? ' danger' : ''));
    n.innerHTML = esc(label) + (opts.sub ? '<span class="sub">' + esc(opts.sub) + '</span>' : '');
    n.addEventListener('click', (e) => { e.stopPropagation(); closeMenu(); fn(); });
    box.appendChild(n);
  };
  const head = (label, tag) => {
    const h = el('div', 'mh');
    h.appendChild(el('span', 'hl', esc(label)));
    if (tag) h.appendChild(el('span', 'hv', esc(tag)));
    box.appendChild(h);
    return h;
  };
  const sep = () => box.appendChild(el('div', 'sep'));
  build({ item, head, sep });
  document.body.appendChild(box);
  // 视口内夹取：之前面板跑到视口外，用户点不到
  const r = box.getBoundingClientRect();
  box.style.left = Math.max(6, Math.min(x, window.innerWidth - r.width - 6)) + 'px';
  box.style.top = Math.max(6, Math.min(y, window.innerHeight - r.height - 6)) + 'px';
  MENU = box;
  return box;
}

document.addEventListener('click', (e) => {
  if (MENU && !MENU.contains(e.target)) closeMenu();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeMenu();
});
window.addEventListener('resize', closeMenu);

function openTeamMenu(ev, t) {
  const R = SETTINGS || resolveSettings(RT.userSettings);
  showMenu(ev.clientX, ev.clientY, ({ item, head, sep }) => {
    head(t.name, 'v' + VERSION);
    if (R.convMove.on) item('移入对话…', () => openMove(t.id, 'add'), { sub: '弹窗' });
    if (R.newConvInTeam.on) {
      item('新建对话到此团队', () => startNewSessionInTeam(t.id), { sub: '建好自动放入' });
    }
    sep();
    if (R.teamCrud.on) {
      item('重命名团队', () => askText('团队名称', t.name, (v) => {
        void RT.api.conv_teams_rename_team({ teamId: t.id, name: v }).then((r) => {
          if (r && r.ok === false && r.reason) toast(r.reason);
        });
      }));
      // 换主指挥以前只在「对话行」的右键里，用户根本找不到 —— 团队行也给一条
      item('更换主指挥…', () => openLeadPicker(t), { sub: t.leadId ? '' : '未指定' });
    }
    item('通信模式：' + (t.mode === 'hub' ? '只经主指挥' : '自由互通'), () =>
      RT.api.conv_teams_toggle_mode({ teamId: t.id }));
    if (R.messaging.on) item('发一条结论', () => sendOnce(t.id));
    sep();
    item('对话团队设置…', () => openSettingsDialog(), { sub: '开关 / 代审批' });
    sep();
    if (R.teamCrud.on) {
      const remove = () => RT.api.conv_teams_delete_team({ teamId: t.id });
      item('删除团队（对话回普通列表）', () => {
        if (!R.confirmDelete.on) { void remove(); return; }
        askText('删除「' + t.name + '」？对话不会删，只会回到普通列表。输入 删除 确认', '', (v) => {
          if (v === '删除') void remove();
          else toast('已取消');
        });
      }, { danger: true });
    }
  });
}

function openConvMenu(ev, t, c) {
  const R = SETTINGS || resolveSettings(RT.userSettings);
  const index = LAST_INDEX || officialIndex();
  showMenu(ev.clientX, ev.clientY, ({ item, head, sep }) => {
    const ghost = !index.byId.has(c.id);   // 侧边栏里没有这一行 = 宿主里可能没有这个会话
    head(convTitle(c, index), ghost ? '宿主内未找到' : '');
    item('打开这个对话', () => openSession(c.id));
    if (ghost) {
      item('移除这条记录（不删会话文件）', () => {
        void RT.api.conv_teams_forget_conversation({ convId: c.id }).then((r) => {
          if (r && r.ok === false) { toast(r.reason || '移除失败'); return; }
          toast('已移除这条记录');
          void refresh();
        });
      }, { danger: true });
    }
    sep();
    if (R.teamCrud.on && t.leadId !== c.id) {
      item('设为主指挥', () => RT.api.conv_teams_set_lead({ teamId: t.id, convId: c.id }));
    }
    if (R.convRename.on) {
      item('重命名（插件记录）', () => askText('对话显示名（空 = 用官方标题）', c.name || '', (v) => {
        // 空串 = 清掉自定义名、回到官方标题，这是合法的；后端拒绝时才提示
        void RT.api.conv_teams_rename_conversation({ convId: c.id, name: v }).then((r) => {
          if (r && r.ok === false && r.reason) toast(r.reason);
        });
      }));
    }
    if (R.convModel.on) {
      item('切换模型', () => askText('provider/model（只填模型名则仅记录）',
        c.model || 'deepseek/DeepSeek-V4.1-Flash', (raw) => {
          const i = raw.indexOf('/');
          const provider = i > 0 ? raw.slice(0, i) : undefined;
          const model = i > 0 ? raw.slice(i + 1) : raw;
          void RT.api.conv_teams_set_model({ convId: c.id, model, provider }).then((r) => {
            if (r && !r.applied && r.reason) toast(r.reason);
          });
        }));
    }
    if (R.convMove.on) {
      sep();
      item('移出团队', () => RT.api.conv_teams_move_out({ teamId: t.id, convId: c.id }), { danger: true });
    }
  });
}

/**
 * 换主指挥的居中选择框。
 *
 * 之前只有「对话行右键 → 设为主指挥」一条路径：团队行右键里没有，成员折叠时
 * 也点不到，用户的实际反馈是「根本改不了」。这里给团队行一个直接入口。
 */
function openLeadPicker(t) {
  ensureStyle();
  const snap = snapshotOf();
  const team = snap.teams.find((x) => x.id === t.id);
  if (!team) { toast('团队不存在'); return; }
  const index = officialIndex();

  const wrap = el('div', 'dshct-dlg');
  const box = el('div', 'dshct-dlgbox');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', '更换主指挥');

  const head = el('div', 'dshct-dlghd');
  const tx = el('div', 'tx');
  const t1 = el('div', 't1');
  t1.textContent = '更换主指挥';
  const t2 = el('div', 't2');
  t2.textContent = '「' + team.name + '」里谁说了算：成员间消息经它转发，工作区外修改也由它批准';
  tx.appendChild(t1);
  tx.appendChild(t2);
  head.appendChild(tx);
  const x = el('button', 'x', '✕');
  x.type = 'button';
  x.setAttribute('aria-label', '关闭');
  x.addEventListener('click', () => wrap.remove());
  head.appendChild(x);
  box.appendChild(head);

  const list = el('div', 'dshct-dlglist');
  list.setAttribute('role', 'listbox');
  for (const c of team.convs) {
    const cur = c.id === team.leadId;
    const row = el('div', 'opt' + (cur ? ' sel' : ''));
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(cur));
    row.tabIndex = 0;
    row.innerHTML = '<span class="dot"></span><span class="nm"></span><span class="nt"></span>';
    row.querySelector('.nm').textContent = convTitle(c, index);
    row.querySelector('.nt').textContent = cur ? '👑 当前主指挥' : '';
    const pick = async () => {
      if (cur) { wrap.remove(); return; }
      const r = await RT.api.conv_teams_set_lead({ teamId: team.id, convId: c.id });
      if (r && r.ok === false) { toast(r.reason || '设置失败'); return; }
      wrap.remove();
      toast('「' + convTitle(c, index) + '」现在是「' + team.name + '」的主指挥');
      void refresh();
    };
    row.addEventListener('click', () => { void pick(); });
    row.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void pick(); }
    });
    list.appendChild(row);
  }
  box.appendChild(list);

  const foot = el('div', 'dshct-dlgfoot');
  const hint = el('div', 'hint');
  hint.textContent = '旧主指挥自动降为普通成员';
  foot.appendChild(hint);
  box.appendChild(foot);

  wrap.appendChild(box);
  document.body.appendChild(wrap);
  adoptNativeDialogSkin(box);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) wrap.remove(); });
  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); document.removeEventListener('keydown', onKey, true); wrap.remove(); }
  };
  document.addEventListener('keydown', onKey, true);
  try { box.querySelector('.opt')?.focus(); } catch { /* noop */ }
}

/**
 * 插件自带的设置面板。
 *
 * 之前开关只注册在官方 settings.section 里，结果是：宿主那边没有明显入口
 * （或者根本没渲染这一页），用户就「根本找不到设置」。现在侧边栏团队区头部
 * 常驻一个齿轮，右键菜单里也有一条，点开就是这个居中面板 —— 和官方设置页
 * 改的是同一份 userSettings，走同一个 conv_teams_settings。
 */
let SETDLG = null;

/** 清掉所有遗留的设置面板节点（宿主重渲染 / 异常路径可能留下孤儿）。 */
function sweepOrphanSettings() {
  try {
    for (const n of document.querySelectorAll('.dshct-setdlgwrap')) n.remove();
  } catch { /* noop */ }
}

function closeSettingsDialog() {
  const d = SETDLG;
  SETDLG = null;                       // 先置空：任何后续异常都不该把状态卡住
  if (!d) { sweepOrphanSettings(); return; }
  const { wrap, onKey, unlock, restore } = d;
  if (typeof onKey === 'function') {
    try { document.removeEventListener('keydown', onKey, true); } catch { /* noop */ }
  }
  try { wrap.remove(); } catch { /* 节点已被宿主移除 */ }
  if (typeof unlock === 'function') { try { unlock(); } catch { /* body 不可写 */ } }
  if (typeof restore === 'function') { try { restore(); } catch { /* 焦点已失效 */ } }
  sweepOrphanSettings();
}

function settingsButton() {
  const g = el('div', 'add gear');
  g.textContent = '⚙';
  g.title = '对话团队设置';
  g.setAttribute('role', 'button');
  g.setAttribute('tabindex', '0');
  g.setAttribute('aria-label', '对话团队设置');
  const open = (e) => { e.stopPropagation(); e.preventDefault(); openSettingsDialog(); };
  g.addEventListener('click', open);
  g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') open(e); });
  return g;
}

/**
 * 兜底（用户报的「能关不能开」第二层保险）：宿主是 React，侧边栏 / 齿轮节点
 * 可能被重渲染整体换掉。若某个齿轮节点恰好没绑上上面的 open（或绑定在节点被
 * 替换时丢失），点击就会冒泡到 document —— 这里用事件委托再兜一层，保证任何
 * 重渲染时机下点齿轮都能打开面板。
 *
 * 正常情况下 settingsButton 的 open() 会先 stopPropagation，本监听根本收不到，
 * 所以不会重复打开；openSettingsDialog 本身也是幂等的（已打开则只 focus）。
 */
document.addEventListener('click', (e) => {
  const t = e.target;
  if (!t || typeof t.closest !== 'function') return;
  if (!t.closest('.dshct-side [aria-label="对话团队设置"]')) return;
  if (SETDLG && SETDLG.wrap && SETDLG.wrap.isConnected) return;
  if (document.querySelector('.dshct-setdlgwrap')) return;
  openSettingsDialog();
});

/** 试着点开宿主自己的设置面板；宿主结构变了也不会抛。 */
function openOfficialSettings() {
  const pick = [];
  try { pick.push(...document.querySelectorAll('button,[role="button"],a,[role="menuitem"]')); } catch { /* noop */ }
  const hit = pick.find((n) => {
    const t = (n.getAttribute('aria-label') || n.textContent || '').trim();
    return /^(设置|设置与偏好|偏好设置|settings|preferences)$/i.test(t);
  });
  if (hit) { try { hit.click(); return true; } catch { /* 落到下面提示 */ } }
  toast('没找到官方设置按钮。它通常在左下角账号区或侧边栏底部；本面板里的开关和那一页是同一份。');
  return false;
}

function openSettingsDialog() {
  ensureStyle();
  // 用户报「可以关闭，但不可打开，点击打开无反应」。
  // 根因是这里以前写成「已打开就关闭并直接返回」的 toggle 语义：
  // 一旦 SETDLG 因为宿主重渲染 / 异常关闭路径残留成非 null（而 wrap 早已
  // 不在文档里），再点齿轮就只是「关一下再 return」，看起来就是完全没反应。
  // 改成幂等打开：
  //  - 引用还在且节点还活着 → 只把焦点拉回面板，不关；
  //  - 引用还在但节点已失联 → 当作已关闭，清理后重新打开。
  if (SETDLG && SETDLG.wrap && SETDLG.wrap.isConnected) {
    try { SETDLG.wrap.querySelector('.dshct-setdlg button, .dshct-setdlg .sw')?.focus(); } catch { /* noop */ }
    return true;
  }
  if (SETDLG || document.querySelector('.dshct-setdlgwrap')) closeSettingsDialog();
  const before = document.activeElement;

  const wrap = el('div', 'dshct-dlg dshct-setdlgwrap');
  const box = el('div', 'dshct-dlgbox dshct-setdlg');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', '对话团队设置');

  const head = el('div', 'dshct-dlghd');
  const htext = el('div', 'tx');
  const t1 = el('div', 't1');
  t1.textContent = '对话团队设置';
  const t2 = el('div', 't2');
  t2.textContent = '开关即时生效，不需要重启；改动会写进状态文件';
  htext.appendChild(t1);
  htext.appendChild(t2);
  head.appendChild(htext);
  const ver = el('span', 'ver');
  ver.textContent = 'v' + VERSION;
  head.appendChild(ver);
  const x = el('button', 'x', '✕');
  x.type = 'button';
  x.setAttribute('aria-label', '关闭');
  x.addEventListener('click', () => closeSettingsDialog());
  head.appendChild(x);
  box.appendChild(head);

  // 注意也要带 dshct-set：所有开关/说明的样式都挂在 `.dshct-set .srow` 这类
  // 后代选择器上。少了这个类，开关会退化成 0 宽的空白 div，整页挤成一坨字。
  const body = el('div', 'dshct-setbody dshct-set');
  box.appendChild(body);

  const foot = el('div', 'dshct-dlgfoot');
  const off = el('button', null, '打开官方设置面板');
  off.type = 'button';
  off.addEventListener('click', () => { closeSettingsDialog(); openOfficialSettings(); });
  foot.appendChild(off);
  const done = el('button', 'new', '完成');
  done.type = 'button';
  done.addEventListener('click', () => closeSettingsDialog());
  foot.appendChild(done);
  const by = el('div', 'by');
  by.innerHTML = '作者：Zylas ｜ GitHub：<a href="https://github.com/ZylasZylasin" target="_blank" rel="noopener">https://github.com/ZylasZylasin</a> ｜ 个人站：<a href="https://www.zzoppi.top" target="_blank" rel="noopener">https://www.zzoppi.top</a>';
  foot.appendChild(by);
  const hint = el('div', 'hint');
  hint.textContent = 'Esc 关闭';
  foot.appendChild(hint);
  box.appendChild(foot);

  wrap.appendChild(box);
  document.body.appendChild(wrap);
  adoptNativeDialogSkin(box);

  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  const unlock = () => { document.body.style.overflow = prevOverflow; };

  let paint = () => {};
  SETDLG = { wrap, onKey: null, unlock, restore: () => { try { before?.focus?.(); } catch { /* noop */ } } };

  const onKey = (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeSettingsDialog(); return; }
    if (e.key !== 'Tab') return;
    const f = [...box.querySelectorAll('button,[tabindex="0"],input,textarea,[role="switch"]')]
      .filter((n) => n.offsetParent !== null);
    if (!f.length) return;
    const first = f[0];
    const last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  SETDLG.onKey = onKey;
  document.addEventListener('keydown', onKey, true);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) closeSettingsDialog(); });

  paint = () => { body.textContent = ''; renderSettingsInto(body, paint); };
  paint();
  return true;
}

/** 把设置项渲染进面板（可重入：任何改动都会清空重画，避免状态漂移）。 */
function renderSettingsInto(body, repaint) {
  const r = SETTINGS || resolveSettings(RT.userSettings);

  const lead = el('p', 'lead');
  lead.textContent = '这些开关同时约束侧边栏入口与模型侧工具。灰色项需要先开启前置功能。';
  body.appendChild(lead);

  for (const g of GROUPS) {
    const feats = FEATURES.filter((x) => x.group === g.id);
    if (!feats.length) continue;
    const sg = el('div', 'sg');
    sg.textContent = g.label;
    body.appendChild(sg);

    for (const f of feats) {
      const st = r[f.key];
      const row = el('div', 'srow' + (st.disabled ? ' dis' : ''));
      const lb = el('div', 'lb');
      const title = el('div');
      title.textContent = f.label + (f.risky ? ' ⚠' : '');
      lb.appendChild(title);
      const desc = st.disabled ? st.reason : (f.risky ? f.reason || '' : '');
      if (desc) {
        const d = el('div', 'd');
        d.textContent = desc;
        lb.appendChild(d);
      }
      row.appendChild(lb);
      const sw = el('div', 'sw' + (st.on && !st.disabled ? ' on' : '') + (st.disabled ? ' dis' : ''));
      sw.setAttribute('role', 'switch');
      sw.setAttribute('tabindex', '0');
      sw.setAttribute('aria-checked', String(!!(st.on && !st.disabled)));
      const flip = async () => {
        if (st.disabled) return;
        const next = toggleSetting(RT.userSettings, f.key);
        Object.keys(next).forEach((k) => { RT.userSettings[k] = next[k]; });
        // 乐观更新：先刷新缓存的 SETTINGS 再重绘，开关当帧就翻转。
        // 以前这里直接 repaint()，而 renderSettingsInto 读的是缓存 SETTINGS，
        // 要等下面 await 落盘后 applySettingSideEffects 才刷新 → 开关视觉滞后
        // 一个网络往返（用户报「开关显示有延迟」）。落盘返回后仍会再对齐一次。
        applySettingSideEffects();
        repaint();
        // 刚打开「主指挥代批准」时，把新增的兜底策略两档滚进视口：
        // 它们排在长面板下方，不滚的话用户会以为「只剩一行说明、没有档位可点」。
        const justEnabledApproval = f.key === 'autoApprove' && !!RT.userSettings.autoApprove;
        if (justEnabledApproval) revealApprovalTuners(body);
        const saved = await RT.api.conv_teams_settings({ toggle: f.key });
        if (saved && typeof saved === 'object') {
          Object.keys(saved).forEach((k) => {
            const v = saved[k];
            if (typeof v === 'boolean' || typeof v === 'string' || typeof v === 'number') RT.userSettings[k] = v;
          });
        }
        SETTINGS = resolveSettings(RT.userSettings);
        applySettingSideEffects();
        repaint();
        if (justEnabledApproval) revealApprovalTuners(body);
      };
      sw.addEventListener('click', (e) => { e.stopPropagation(); void flip(); });
      sw.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void flip(); }
      });
      row.appendChild(sw);
      body.appendChild(row);

      // 代审批的三个取值项，跟着主开关出现
      if (f.key === 'autoApprove' && st.on && !st.disabled) renderApprovalTuners(body, repaint);
    }
  }

  // 新团队默认拓扑
  const mode = (RT.userSettings.newTeamDefaultMode || 'hub') === 'hub' ? '只经主指挥' : '自由互通';
  const sg2 = el('div', 'sg');
  sg2.textContent = '新团队默认拓扑';
  body.appendChild(sg2);
  const row2 = el('div', 'srow');
  const lb2 = el('div', 'lb');
  const t = el('div');
  t.textContent = '新团队的通信模式';
  lb2.appendChild(t);
  const d2 = el('div', 'd');
  d2.textContent = '当前：' + mode;
  lb2.appendChild(d2);
  row2.appendChild(lb2);
  const sw2 = el('div', 'sw' + (mode === '自由互通' ? ' on' : ''));
  sw2.setAttribute('role', 'switch');
  sw2.setAttribute('tabindex', '0');
  sw2.addEventListener('click', async () => {
    const next = mode === '只经主指挥' ? 'free' : 'hub';
    RT.userSettings.newTeamDefaultMode = next;
    applySettingSideEffects();   // 乐观刷新：档位当帧翻转，不等落盘
    repaint();
    await RT.api.conv_teams_settings({ set: { newTeamDefaultMode: next } });
    applySettingSideEffects();
    repaint();
  });
  row2.appendChild(sw2);
  body.appendChild(row2);

  if (r.approvalLogInUi && r.approvalLogInUi.on) renderApprovalLog(body);

  const note = el('div', 'note');
  note.textContent = '团队只改变侧边栏分组与投递拓扑，不复制对话、不改历史。删除团队时对话回到普通列表。';
  body.appendChild(note);
}

/**
 * 把「兜底策略」两档滚进设置面板的可视区。
 * 只滚动面板自己的容器（.dshct-setbody），绝不改宿主页面的滚动位置；
 * 用容器相对坐标计算，避免 scrollIntoView 连带影响宿主窗口。
 */
function revealApprovalTuners(body) {
  try {
    const seg = body && body.querySelector('.seg[data-seg="fallback"]');
    if (!seg) return;
    const area = seg.closest('.dshct-setbody') || body;
    const r = seg.getBoundingClientRect();
    const box = area.getBoundingClientRect();
    // 已经完整可见就别动，避免每次重绘都把面板跳一下
    if (r.top >= box.top && r.bottom <= box.bottom) return;
    const delta = r.top - box.top - Math.max(24, box.height * 0.28);
    area.scrollTop = Math.max(0, area.scrollTop + delta);
  } catch { /* noop：面板已关闭 / 节点被宿主移除 */ }
}

function renderApprovalTuners(body, repaint) {
  const cur = {
    fallback: RT.userSettings.approvalFallback || 'reject',
    timeout: Number(RT.userSettings.approvalTimeoutMs) || 120000,
    policy: String(RT.userSettings.approvalPolicy || ''),
  };
  const row = el('div', 'srow');
  const lb = el('div', 'lb');
  const t = el('div');
  t.textContent = '主指挥没答上来时';
  lb.appendChild(t);
  const d = el('div', 'd');
  d.textContent = '主指挥不在、超时、或它自己就是请求方时怎么处理。没有「自动放行」档：没人核实就绝不默认放行。';
  lb.appendChild(d);
  row.appendChild(lb);
  body.appendChild(row);

  const seg = el('div', 'seg');
  seg.dataset.seg = 'fallback';       // 精确标识：兜底策略档位（只有 reject / human 两档）
  for (const [k, label] of [['reject', '直接拒绝'], ['human', '交回我点']]) {
    const b = el('button', cur.fallback === k ? 'on' : '', label);
    b.type = 'button';
    b.addEventListener('click', async () => {
      RT.userSettings.approvalFallback = k;
      applySettingSideEffects();   // 乐观刷新：档位当帧高亮，不等落盘
      repaint();
      await RT.api.conv_teams_settings({ set: { approvalFallback: k } });
      applySettingSideEffects();
      repaint();
    });
    seg.appendChild(b);
  }
  body.appendChild(seg);

  const rowT = el('div', 'srow');
  const lbT = el('div', 'lb');
  const tT = el('div');
  tT.textContent = '等主指挥决定的上限：' + Math.round(cur.timeout / 1000) + ' 秒';
  lbT.appendChild(tT);
  rowT.appendChild(lbT);
  const segT = el('div', 'seg');
  segT.dataset.seg = 'timeout';       // 精确标识：等待上限档位（与兜底策略区分）
  for (const sec of [30, 60, 120, 300]) {
    const b = el('button', Math.abs(cur.timeout - sec * 1000) < 1000 ? 'on' : '', sec + 's');
    b.type = 'button';
    b.addEventListener('click', async () => {
      RT.userSettings.approvalTimeoutMs = sec * 1000;
      applySettingSideEffects();   // 乐观刷新：档位当帧高亮，不等落盘
      repaint();
      await RT.api.conv_teams_settings({ set: { approvalTimeoutMs: sec * 1000 } });
      applySettingSideEffects();
      repaint();
    });
    segT.appendChild(b);
  }
  rowT.appendChild(segT);
  body.appendChild(rowT);

  const sg = el('div', 'sg');
  sg.textContent = '给主指挥的判定口径';
  body.appendChild(sg);
  const ta = el('textarea', 'ta');
  ta.value = cur.policy || DEFAULT_POLICY_TEXT;
  ta.placeholder = DEFAULT_POLICY_TEXT;
  ta.addEventListener('change', async () => {
    const v = ta.value.trim();
    RT.userSettings.approvalPolicy = v === DEFAULT_POLICY_TEXT.trim() ? '' : v;
    await RT.api.conv_teams_settings({ set: { approvalPolicy: RT.userSettings.approvalPolicy } });
    toast('判定口径已保存');
    repaint();
  });
  body.appendChild(ta);
  const h = el('div', 'd');
  h.textContent = '改完点一下别处即保存。留空 = 用默认口径。';
  body.appendChild(h);
}

function renderApprovalLog(body) {
  const sg = el('div', 'sg');
  sg.textContent = '最近审批';
  body.appendChild(sg);
  const items = (RT.state.approvals || []).slice(-12).reverse();
  if (!items.length) {
    const empty = el('div', 'd');
    empty.textContent = '还没有审批记录。等你或团队成员在工作区外修改时，这里会出现主指挥的裁决。';
    body.appendChild(empty);
    return;
  }
  const list = el('div', 'alist');
  for (const it of items) {
    const row = el('div', 'aitem');
    const who = el('div', 'who');
    const line = el('div');
    const b = document.createElement('b');
    b.textContent = it.convName || it.convId || '未知对话';
    line.appendChild(b);
    line.appendChild(document.createTextNode(' 要执行 ' + (it.toolName || '?')
      + '；主指挥「' + (it.leadName || '?') + '」'));
    who.appendChild(line);
    if (it.reason || it.note) {
      const nt = el('span', 'nt');
      nt.textContent = (it.reason ? '理由：' + it.reason + '  ' : '') + (it.note ? '裁决：' + it.note : '');
      who.appendChild(nt);
    }
    row.appendChild(who);
    const badge = el('span', 'st ' + approvalBadgeClass(it));
    badge.textContent = approvalBadgeText(it);
    row.appendChild(badge);
    list.appendChild(row);
  }
  body.appendChild(list);
}

function approvalBadgeClass(it) {
  if (it.status === 'pending') return 'wait';
  if (it.decision === 'allow' || it.status === 'allowed') return 'ok';
  if (it.decision === 'deny' || it.status === 'rejected') return 'no';
  return '';
}

function approvalBadgeText(it) {
  if (it.status === 'pending') return '待批';
  if (it.status === 'allowed') return '已批准';
  if (it.status === 'rejected') return '已拒绝';
  if (it.status === 'timeout-human') return '超时·转人工';
  if (it.status === 'timeout-allow') return '超时·放行';
  if (it.status === 'timeout-reject') return '超时·拒绝';
  if (it.status === 'undelivered') return '没送到';
  if (it.status === 'cancelled') return '已取消';
  return it.status || '';
}

/** 默认判定口径的前端影子：只用于 textarea 占位，真相在后端 approval.js。 */
const DEFAULT_POLICY_TEXT = [
  '只读操作（读文件、列目录、搜索、查看状态）放行。',
  '写入或删除限在该团队工作区内、系统临时目录、以及本次任务明确要产出的路径上时放行。',
  '改动系统配置、软件安装目录、用户主目录下的隐藏配置（.ssh / .env / 密钥 / 凭证）时拒绝。',
  '看不懂要做什么、或者理由与工具名对不上时拒绝，并在 note 里写清缺什么信息。',
].join('\n');

/**
 * 移入 / 移动对话 —— 居中的模态对话框。
 *
 * V7 之前这里是 showMenu(innerWidth-280, 150) 的小面板：贴在右上角，视线根本
 * 不往那儿去；而且里面是拍平的一列「普通列表」，看不出对话属于哪个工作区。
 * 现在改成和宿主一致的居中模态：遮罩 + 卡片 + 标题 + 搜索 + 「工作区 → 会话」
 * 分组 + 键盘操作 + 焦点圈定，Esc / 点遮罩关闭。
 *
 * 会话来源有两层，缺一不可：
 *   1. 侧边栏 DOM（workspaceGroups）：能拿到工作区名和真实会话标题；
 *   2. 插件状态（snapshot）：折叠的工作区会被 React 卸载，DOM 里读不到，
 *      这些会话用记录补齐，归到「其他对话」，仍然可以选。
 *
 * @param teamId 目标团队
 * @param mode   'add' = 团队行「移入对话…」；'move' = 把 convId 挪到 teamId
 */
let MOVEDLG = null;

function closeMoveDialog() {
  if (!MOVEDLG) return;
  const { wrap, restore, onKey, unlock } = MOVEDLG;
  MOVEDLG = null;
  if (typeof onKey === 'function') document.removeEventListener('keydown', onKey, true);
  wrap.remove();
  if (typeof unlock === 'function') {
    try { unlock(); } catch { /* body 已不可写 */ }
  }
  if (typeof restore === 'function') {
    try { restore(); } catch { /* 原焦点已不在文档里 */ }
  }
}

/** 宿主如果正开着原生对话框，把它的皮肤参数借过来，观感完全一致。 */
function parseRgb(v) {
  const m = String(v || '').match(/rgba?\(([^)]+)\)/);
  if (!m) return null;
  const p = m[1].split(',').map((x) => parseFloat(x));
  if (p.length < 3) return null;
  if (p.length > 3 && p[3] === 0) return null;      // 透明背景不能当底色
  return [p[0], p[1], p[2]];
}

const rgbCss = (c) => 'rgb(' + c.map((x) => Math.round(x)).join(',') + ')';
const mix = (a, b, t) => a.map((x, i) => x + (b[i] - x) * t);

/**
 * 定卡片配色。
 *
 * 不能靠 prefers-color-scheme 猜：宿主是深色主题而系统是浅色时，卡片会变成
 * 白底 + 浅色字，整块糊掉（V7 的截图就是这样）。这里的做法是从宿主真实颜色
 * 推：底色 = body 背景朝文字色混 7%，文字色 = body 文字色，边框按对比度给。
 */
function adoptNativeDialogSkin(box) {
  if (typeof getComputedStyle !== 'function') return;
  const bodyStyle = getComputedStyle(document.body);
  const fg = parseRgb(bodyStyle.color) || [236, 238, 243];
  let bg = parseRgb(bodyStyle.backgroundColor);
  if (!bg) bg = parseRgb(getComputedStyle(document.documentElement).backgroundColor) || [34, 36, 43];

  let radius = '';
  let shadow = '';
  let nativeBg = null;
  let refs = [];
  try {
    refs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"],[class*="modal" i],[class*="dialog" i]')];
  } catch {
    try { refs = [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')]; } catch { refs = []; }
  }
  for (const n of refs) {
    if (box.contains(n) || n.closest('.dshct-dlg')) continue;
    const s = getComputedStyle(n);
    const r = n.getBoundingClientRect();
    if (r.width < 200 || r.height < 80) continue;
    if (s.position !== 'fixed' && s.position !== 'absolute' && !/modal|dialog/i.test(n.className || '')) continue;
    radius = s.borderRadius;
    shadow = s.boxShadow;
    nativeBg = parseRgb(s.backgroundColor);
    break;
  }

  const card = nativeBg || mix(bg, fg, 0.07);
  const light = (card[0] * 0.299 + card[1] * 0.587 + card[2] * 0.114) > 140;
  box.style.setProperty('--dshct-dlg-bg', rgbCss(card));
  box.style.setProperty('--dshct-dlg-fg', rgbCss(fg));
  box.style.setProperty('--dshct-dlg-bd', light ? 'rgba(0,0,0,.12)' : 'rgba(255,255,255,.14)');
  if (radius && radius !== '0px') box.style.borderRadius = radius;
  if (shadow && shadow !== 'none') box.style.boxShadow = shadow;
  box.style.colorScheme = light ? 'light' : 'dark';
}

/* ---------------- 在团队里新建对话 ----------------
 *
 * 真机结论：宿主没有给插件「创建会话」的接口。以前的做法是宿主侧
 * agents.create()，建出来的会话落在 sessions/_no-cwd（或没有标题投影），
 * 前端会话列表根本不列它 —— 点开就是「这个对话不在当前实例列表里」。
 *
 * 所以这里改成走界面自己的路：点原生「新会话」，然后盯着侧边栏多出来的
 * 那个 sessionId，一出现就 move_in 进团队。会话是宿主自己建的，一定打得开。
 */

let ARM = null;

/** 侧边栏里当前选中的会话 id（有的版本用 aria-selected，有的用高亮 class）。 */
function selectedSessionId() {
  const rows = officialRows();
  for (const row of rows) {
    const sel = row.getAttribute('aria-selected') === 'true'
      || row.getAttribute('data-state') === 'active'
      || /(^|\s)(active|selected|current)(\s|$)/.test(row.className || '');
    if (sel) {
      const id = sessionIdOfRow(row);
      if (id) return id;
    }
  }
  return null;
}

function startNewSessionInTeam(teamId) {
  const btn = newSessionButton();
  const team = teamById(RT.state, teamId) || snapshotOf().teams.find((t) => t.id === teamId);
  const name = team?.name || '团队';
  if (!btn) {
    toast('找不到「新会话」按钮。请先手动新建一个对话，再右键团队 →「移入对话…」');
    return;
  }
  const baseline = new Set(officialIndex().byId.keys());
  const beforeSel = selectedSessionId();
  ARM = { teamId, baseline, beforeSel, at: Date.now() };
  toast('正在新建对话；建好后会自动放进「' + name + '」');

  // 走原生点击：先放开拦截，点完立刻收回
  allowNative = true;
  try { btn.click(); } catch { /* 原生按钮坏掉也要继续轮询 */ }
  allowNative = false;

  const finish = (cid) => {
    if (!ARM) return;
    ARM = null;
    void RT.api.conv_teams_move_in({ teamId, convId: cid }).then((r) => {
      if (r && r.ok === false) { toast(r.reason || '移入失败'); return; }
      toast('新对话已放进「' + name + '」');
      // 宿主刚建完行还没渲染时点不到，给它一拍
      setTimeout(() => openSession(cid), 260);
    });
  };

  const tick = () => {
    if (!ARM || ARM.teamId !== teamId) return;
    const now = officialIndex().byId;
    for (const id of now.keys()) {
      if (!ARM.baseline.has(id)) { finish(id); return; }
    }
    // 有些版本会复用已有的空白会话：那就看当前选中项是不是换了一个新的
    const sel = selectedSessionId();
    if (sel && !ARM.baseline.has(sel)) { finish(sel); return; }

    // 宿主复用了空白会话（点「新会话」不会产生新 id）：当前这个会话
    // 就是用户要的那一个，只要它还没在任何团队里，就把它放进去。
    if (Date.now() - ARM.at > 3000 && sel && sel !== ARM.beforeSel) {
      const owner = snapshotOf().teams.find((t) => t.convs.some((c) => c.id === sel));
      if (!owner) { finish(sel); return; }
    }
    if (Date.now() - ARM.at > 15000) {
      ARM = null;
      toast('没有等到新会话。可以手动新建，然后右键团队 →「移入对话…」');
      return;
    }
    setTimeout(tick, 500);
  };
  setTimeout(tick, 700);
}

function openMove(teamId, mode, convId) {
  try {
    openMoveDialog(teamId, mode, convId);
  } catch (error) {
    // 以前这里如果抛错，用户看到的就是「右键菜单关了，什么都没出来」
    console.error('[conversation-teams] 打开移入对话失败', error);
    toast('打开对话框失败：' + String(error && error.message ? error.message : error));
  }
}

function openMoveDialog(teamId, mode, convId) {
  ensureStyle();
  closeMoveDialog();

  const snap = snapshotOf();
  // 状态没同步上（例如刚重启、/state 还没回来）也要能开，不能一点就静默退出
  const target = teamById(RT.state, teamId)
    || snap.teams.find((t) => t.id === teamId)
    || { id: teamId, name: '团队', convIds: [] };

  const idx = LAST_INDEX || officialIndex();
  const targetIds = new Set(target.convIds || (target.convs || []).map((c) => c.id));
  const ownerOf = (id) => snap.teams.find((t) => t.convs.some((c) => c.id === id)) || null;
  const labelOf = (id, domTitle) => {
    if (domTitle && !GENERIC_TITLE.test(domTitle)) return domTitle;
    return convTitle(RT.state.conversations[id] || { id }, idx);
  };

  /* ---- 组装「工作区 → 会话」 ---- */
  const used = new Set();
  const skip = (id) => id === convId || targetIds.has(id);
  const sections = [];

  const { groups: ws } = workspaceGroups();
  for (const g of ws) {
    const items = [];
    for (const c of g.convs) {
      if (skip(c.id) || used.has(c.id)) continue;
      used.add(c.id);
      const owner = ownerOf(c.id);
      items.push({ id: c.id, label: labelOf(c.id, c.title), owner, note: owner ? '来自 ' + owner.name : '' });
    }
    // 明确写成「工作区 · 名字」，不然用户分不清这是工作区还是团队
    if (items.length) sections.push({ name: g.name ? '工作区 · ' + g.name : '工作区', kind: 'ws', items });
  }

  // DOM 里没读到的：折叠的工作区、虚拟滚动没渲染的行、刚被移进别的团队的
  for (const t of snap.teams) {
    const items = [];
    for (const c of t.convs) {
      if (skip(c.id) || used.has(c.id)) continue;
      used.add(c.id);
      items.push({ id: c.id, label: labelOf(c.id, ''), owner: t, note: '' });
    }
    if (items.length) sections.push({ name: '团队 · ' + t.name, kind: 'team', items });
  }
  const plainRest = [];
  for (const c of snap.plain) {
    if (skip(c.id) || used.has(c.id)) continue;
    used.add(c.id);
    plainRest.push({ id: c.id, label: labelOf(c.id, ''), owner: null, note: '' });
  }
  if (plainRest.length) sections.push({ name: '其他对话（侧边栏未展开）', kind: 'plain', items: plainRest });

  /* ---- 骨架 ---- */
  const before = document.activeElement;
  const wrap = el('div', 'dshct-dlg');
  const box = el('div', 'dshct-dlgbox');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', mode === 'move' ? '移动对话' : '移入对话');

  const head = el('div', 'dshct-dlghd');
  const htext = el('div', 'tx');
  htext.appendChild(el('div', 't1', esc(mode === 'move' ? '移动对话' : '移入对话')));
  const sub = mode === 'move'
    ? '选择要移到「' + target.name + '」的对话'
    : '选择要移入「' + target.name + '」的对话';
  htext.appendChild(el('div', 't2', esc(sub)));
  head.appendChild(htext);
  head.appendChild(el('span', 'ver', 'v' + VERSION));
  const x = el('button', 'x', '✕');
  x.type = 'button';
  x.setAttribute('aria-label', '关闭');
  head.appendChild(x);
  box.appendChild(head);

  const search = el('div', 'dshct-dlgsearch');
  const input = el('input', 'inp');
  input.type = 'search';
  input.placeholder = '搜索对话或工作区…';
  input.setAttribute('aria-label', '搜索对话');
  search.appendChild(input);
  box.appendChild(search);

  const list = el('div', 'dshct-dlglist');
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', '可选对话');
  box.appendChild(list);

  const opts = [];
  for (const sec of sections) {
    const gh = el('div', 'grp');
    gh.setAttribute('role', 'presentation');
    gh.appendChild(el('span', 'gname', esc(sec.name)));
    gh.appendChild(el('span', 'gcount', String(sec.items.length)));
    list.appendChild(gh);
    for (const it of sec.items) {
      const row = el('div', 'opt');
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', 'false');
      row.tabIndex = -1;
      row.dataset.conv = it.id;
      row.innerHTML = '<span class="dot"></span><span class="nm"></span><span class="nt"></span>';
      row.querySelector('.nm').textContent = it.label;
      if (it.note) row.querySelector('.nt').textContent = it.note;
      row.dataset.search = (it.label + ' ' + sec.name + ' ' + it.note).toLowerCase();
      row.addEventListener('click', () => { void act(it); });
      row.addEventListener('mousemove', () => setCursor(opts.indexOf(row)));
      list.appendChild(row);
      opts.push(row);
    }
  }

  // 空态节点始终存在：搜索无结果时也要有话说，而不能只在「一个都没有」时才建
  const emptyText = targetIds.size
    ? '这个团队已经包含侧边栏里的所有对话。可以用下面的「团队内新建一个对话」。'
    : '侧边栏里没有可移入的对话。可以用下面的「团队内新建一个对话」，或先在侧边栏新建一个会话。';
  const empty = el('div', 'dshct-dlgempty');
  empty.textContent = emptyText;
  list.appendChild(empty);

  const foot = el('div', 'dshct-dlgfoot');
  const mk = el('button', 'new');
  mk.type = 'button';
  mk.textContent = '＋ 新建对话（建好自动放入）';
  mk.addEventListener('click', () => {
    closeMoveDialog();
    startNewSessionInTeam(teamId);
  });
  foot.appendChild(mk);

  if (mode === 'move') {
    const from = ownerOf(convId);
    if (from) {
      const out = el('button', 'out');
      out.type = 'button';
      out.textContent = '移出团队（回到普通列表）';
      out.addEventListener('click', () => {
        closeMoveDialog();
        void RT.api.conv_teams_move_out({ teamId: from.id, convId }).then((r) => {
          if (r && r.ok === false && r.reason) toast(r.reason);
        });
      });
      foot.appendChild(out);
    }
  }

  const tip = el('div', 'hint', '↑↓ 选择 · Enter 确认 · Esc 取消');
  foot.appendChild(tip);
  box.appendChild(foot);
  wrap.appendChild(box);
  document.body.appendChild(wrap);
  adoptNativeDialogSkin(box);

  // 打开期间锁背景滚动，滚轮只滚列表；关闭时恢复原值（别硬写 ''）
  const prevOverflow = document.body.style.overflow;
  document.body.style.overflow = 'hidden';
  const unlock = () => { document.body.style.overflow = prevOverflow; };

  /* ---- 交互 ---- */
  let cursor = -1;

  function visibleOpts() { return opts.filter((n) => n.style.display !== 'none'); }

  function setCursor(i) {
    const vis = visibleOpts();
    vis.forEach((n) => { n.classList.remove('cur'); n.setAttribute('aria-selected', 'false'); });
    if (!vis.length || i < 0) { cursor = -1; return; }
    const next = Math.max(0, Math.min(i, vis.length - 1));
    vis[next].classList.add('cur');
    vis[next].setAttribute('aria-selected', 'true');
    cursor = opts.indexOf(vis[next]);
    if (vis[next].scrollIntoView) vis[next].scrollIntoView({ block: 'nearest' });
  }

  /**
   * 过滤。auto 控制是否自动高亮第一条：
   *   - 刚打开不高亮，避免用户顺手按 Enter 就把第一个对话搬走；
   *   - 用户输入了搜索词才高亮，此时目标已经很明确。
   */
  function applyFilter(auto) {
    const q = input.value.trim().toLowerCase();
    let shown = 0;
    for (const row of opts) {
      const hit = !q || row.dataset.search.includes(q);
      row.style.display = hit ? '' : 'none';
      if (hit) shown += 1;
    }
    // 分组头跟着隐藏
    let gh = list.firstElementChild;
    while (gh) {
      if (gh.classList.contains('grp')) {
        let n = gh.nextElementSibling;
        let any = 0;
        while (n && !n.classList.contains('grp')) {
          if (n.classList.contains('opt') && n.style.display !== 'none') any += 1;
          n = n.nextElementSibling;
        }
        gh.style.display = any ? '' : 'none';
      }
      gh = gh.nextElementSibling;
    }
    if (empty) {
      // 搜索无结果 ≠ 没有对话，文案要分开，不然用户以为列表是空的
      empty.style.display = shown ? 'none' : '';
      empty.textContent = q ? '没有匹配「' + input.value.trim() + '」的对话' : emptyText;
    }
    cursor = -1;
    setCursor(-1);
    if (auto && shown) setCursor(0);
  }

  async function act(it) {
    if (!it || it.__busy) return;
    it.__busy = true;
    closeMoveDialog();
    const ret = it.owner
      ? RT.api.conv_teams_move_to({ teamId: it.owner.id, convId: it.id, targetTeamId: teamId })
      : RT.api.conv_teams_move_in({ teamId, convId: it.id });
    const res = await ret;
    if (res && res.ok === false && res.reason) toast(res.reason);
    else if (res && res.ok === false) toast('移入失败');
    else toast('已移入「' + target.name + '」');
  }

  input.addEventListener('input', () => applyFilter(true));

  /**
   * 键盘监听挂在 document 上，不挂在卡片上。
   * 焦点在卡片外的空白处（点了一下标题栏）时，挂在卡片上的监听收不到 Esc / 方向键，
   * 那会变成「窗口关不掉、键盘也不能选」—— 这类模态必须整页接管。
   */
  const onKey = (e) => {
    if (!MOVEDLG || !wrap.isConnected) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeMoveDialog();
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const vis = visibleOpts();
      if (!vis.length) return;
      const cur = vis.indexOf(opts[cursor]);
      const at = cur < 0 ? (e.key === 'ArrowDown' ? 0 : vis.length - 1)
        : (cur + (e.key === 'ArrowDown' ? 1 : -1) + vis.length) % vis.length;
      setCursor(opts.indexOf(vis[at]));
      return;
    }
    if (e.key === 'Enter') {
      const vis = visibleOpts();
      if (!vis.length) return;
      const pick = vis.find((n) => n.classList.contains('cur'));
      if (!pick) return;                      // 没明确选中就不动手，防误移
      e.preventDefault();
      const it = sections.flatMap((s) => s.items).find((z) => z.id === pick.dataset.conv);
      if (it) void act(it);
      return;
    }
    if (e.key === 'Tab') {
      // 焦点圈在弹窗里，别让 Tab 跑回背后的侧边栏
      const f = [...box.querySelectorAll('button,input,[tabindex="0"]')]
        .filter((n) => n.offsetParent !== null && !n.disabled);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    }
  };
  document.addEventListener('keydown', onKey, true);

  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) closeMoveDialog(); });
  wrap.addEventListener('wheel', (e) => { if (!list.contains(e.target)) e.preventDefault(); }, { passive: false });
  x.addEventListener('click', () => closeMoveDialog());

  MOVEDLG = {
    wrap,
    onKey,
    unlock,
    restore: () => {
      if (before && before.focus && document.contains(before)) { before.focus(); return; }
      // 触发点（右键菜单项）已经随菜单一起销毁，焦点回到团队行，别丢到 body
      const row = [...document.querySelectorAll('.dshct-thd')].find((n) => n.dataset.team === teamId);
      if (row && row.focus) row.focus();
    },
  };

  applyFilter(false);
  setTimeout(() => { try { input.focus(); } catch { /* 忽略 */ } }, 0);
}

/* ---------------- 输入框 / 提示 ---------------- */

function askText(label, initial, onOk) {
  ensureStyle();
  const wrap = el('div', 'dshct-ask');
  const box = el('div', 'dshct-askin');
  box.appendChild(el('div', 'dshct-asklb', esc(label)));
  const input = el('input', 'dshct-askinp');
  input.value = initial || '';
  box.appendChild(input);
  const btns = el('div', 'dshct-askbtns');
  const cancel = el('button', '', '取消');
  const ok = el('button', 'ok', '确定');
  btns.appendChild(cancel); btns.appendChild(ok);
  box.appendChild(btns);
  wrap.appendChild(box);
  document.body.appendChild(wrap);
  const close = () => wrap.remove();
  const commit = () => {
    const v = input.value.trim();
    close();
    onOk(v);
  };
  ok.addEventListener('click', commit);
  cancel.addEventListener('click', close);
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    if (e.key === 'Escape') close();
  });
  setTimeout(() => { input.focus(); input.select(); }, 0);
}

function toast(text) {
  ensureStyle();
  const n = el('div', 'dshct-toast');
  n.textContent = String(text);
  document.body.appendChild(n);
  setTimeout(() => n.remove(), 2600);
}

async function sendOnce(teamId) {
  const R = SETTINGS || resolveSettings(RT.userSettings);
  if (!R.messaging.on) { toast('「对话之间互发消息」已在设置里关闭'); return; }
  const t = teamById(RT.state, teamId || (RT.state.teams[0] && RT.state.teams[0].id));
  if (!t) { toast('当前没有团队'); return; }
  if (t.convIds.length < 2) { toast('团队里至少要有两个对话才能互发'); return; }
  const r = await RT.api.conv_teams_send({
    teamId: t.id, from: t.convIds[0], to: t.convIds[1],
    text: '一条结论：本轮已完成，只回结论，不传会话。',
  });
  if (!r || !r.ok) { toast((r && r.reason) || '发送失败'); return; }
  const n = (r.deliveries || []).filter((d) => d.status === 'delivered').length;
  toast('已投递 ' + n + ' 条（' + (r.mode === 'hub' ? '经主指挥' : '自由互通') + '）');
}

/* ---------------- 左上角入口：新会话 / 团队 ---------------- */

const NEW_TEXT_ZH = '新会话';
const NEW_TEXT_EN = 'New session';
let hookedBtn = null;
let allowNative = false;

function labelNodeOf(btn) {
  // 0.2.x：「新会话」在外面还套了 labelMask / content，直接按 class 语义找最稳
  const byClass = [...btn.querySelectorAll('[class*="newSessionLabel"]')]
    .find((n) => (n.textContent || '').trim());
  if (byClass) return byClass;

  // 兜底：取最深的文本节点，但要排除快捷键提示（⌘N / Ctrl+N）
  const cands = [];
  const walk = (n) => {
    for (const c of n.childNodes) {
      if (c.nodeType === 3) {
        // 文本节点没有 .value（那是 input 的），以前这里一抛错整块侧栏都挂不上
        const text = String(c.nodeValue ?? c.data ?? '').trim();
        if (text && c.parentElement) cands.push(c.parentElement);
      } else if (c.nodeType === 1) {
        walk(c);
      }
    }
  };
  walk(btn);
  return cands.find((n) => /新会话|新对话|new/i.test(n.textContent || ''))
    || cands.find((n) => !/[⌘⇧⌥]|ctrl|alt|meta/i.test(n.textContent || ''))
    || btn;
}

function paintNewButton(btn) {
  const label = labelNodeOf(btn);
  if (!label) return;
  const text = (label.textContent || '').trim();
  const isEn = /new/i.test(text);
  const target = isEn ? 'New session / Team' : '新会话 / 团队';
  if (text !== target) label.textContent = target;
  btn.title = '新会话 / 团队';
}

function hookNewButton(btn) {
  if (hookedBtn === btn) return;
  hookedBtn = btn;
  btn.dataset.dshctNew = '1';

  // 捕获阶段拦下，阻断 React 的冒泡 onClick（root 上的委托）
  btn.addEventListener('click', (e) => {
    if (allowNative) { allowNative = false; return; }
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    const r = btn.getBoundingClientRect();
    showMenu(r.left, r.bottom + 6, ({ item, head }) => {
      head('新建');
      item('新会话', () => {
        allowNative = true;
        btn.click();
      });
      item('新建团队', () => {
        askText('团队名称（空 = 自动命名）', '', (v) => {
          void RT.api.conv_teams_create_team({ name: v }).then((res) => {
            if (res && res.ok === false && res.reason) toast(res.reason);
          });
        });
      });
      const t0 = snapshotOf().teams[0];
      if (t0) {
        item('新建对话到「' + t0.name + '」', () => {
          void RT.api.conv_teams_new_conversation_in_team({ teamId: t0.id, name: '' })
            .then((res) => { if (res && res.ok === false && res.reason) toast(res.reason); });
        });
      }
    });
  }, true);

  // React 重渲染可能把文本写回去，盯着它
  const mo = new MutationObserver(() => paintNewButton(btn));
  mo.observe(btn, { childList: true, subtree: true, characterData: true });
  paintNewButton(btn);
}

/* ---------------- 挂载与保活 ---------------- */

let OBSERVER = null;
let REPAINT = null;
let RENDERING = false;

/**
 * 重绘排队。
 * MutationObserver 盯的是 document.body 全子树，而 renderSide 自己会改 DOM ——
 * 同步重绘会「改 → 观察 → 再改」打成死循环。这里只排一次队，并且忽略
 * 发生在我们自己节点里的变更。
 */
function scheduleRender() {
  if (REPAINT) return;
  REPAINT = setTimeout(() => {
    REPAINT = null;
    if (!RT) return;
    RENDERING = true;
    try {
      const side = findSidebar();
      if (side) placeSide(side);   // React 把块挪走/换父节点后，这里纠正
      renderSide();
    } finally {
      RENDERING = false;
    }
  }, 160);
}

/** 侧边栏宽度变化（展开↔收起）时同步隐藏团队块。DOM 变更观察不到容器变形，得用 ResizeObserver。 */
let RO = null;
function watchRail(root) {
  if (typeof ResizeObserver === 'undefined') return;
  if (RO && RO.__target === root) return;
  if (RO) RO.disconnect();
  RO = new ResizeObserver(() => {
    if (SIDE) SIDE.dataset.rail = root.getBoundingClientRect().width < 90 ? '1' : '0';
  });
  RO.__target = root;
  RO.observe(root);
}

/** 把团队块摆到正确位置：接在官方功能入口列表（插件/自动化任务/更多）末尾。React 重排后也调它纠正。 */
function placeSide(side) {
  if (!SIDE) SIDE = el('div', 'dshct-side');
  SIDE.dataset.dshct = '1';
  // 优先接在 panelList 末尾；拿不到才退回 regionArea / root
  const host = side.panelList || side.region || side.root;
  const atEnd = host === side.panelList;
  const placed = atEnd
    ? host.lastElementChild === SIDE
    : host.firstElementChild === SIDE;
  if (SIDE.parentElement !== host || !placed) {
    if (atEnd) host.appendChild(SIDE);
    else host.insertBefore(SIDE, host.firstChild);
  }
  // 侧边栏收成图标条时整块隐藏
  SIDE.dataset.rail = side.root.getBoundingClientRect().width < 90 ? '1' : '0';
  watchRail(side.root);
}

function ensureSide(force = false) {
  ensureStyle();
  const side = findSidebar();
  if (!side) {
    // 侧边栏整个不在（比如在看设置页）：把块摘下来，避免变成孤儿节点
    if (SIDE && SIDE.parentElement) SIDE.remove();
    return false;
  }
  // 改「新会话」这几个字是锦上添花；它出错绝不能连累团队块挂载
  try { hookNewButton(side.btn); } catch (error) {
    console.warn('[conversation-teams] 改写新会话按钮失败（不影响团队区）', error);
  }
  placeSide(side);
  if (force) SIDE.dataset.keep = '1';
  if (RT) {
    RENDERING = true;
    try { renderSide(); } finally { RENDERING = false; }
  }
  return true;
}

function startWatch() {
  if (OBSERVER) return;
  OBSERVER = new MutationObserver((records) => {
    if (RENDERING) return;
    // 只关心「不在我们节点里」的变更
    let relevant = false;
    for (const r of records) {
      if (SIDE && (r.target === SIDE || SIDE.contains(r.target))) continue;
      relevant = true;
      break;
    }
    if (!relevant) return;
    if (!SIDE || !document.contains(SIDE)) {
      if (ensureSide(true)) return;
    }
    scheduleRender();
  });
  OBSERVER.observe(document.body, { childList: true, subtree: true });
}

function boot() {
  if (BOOTED) return BOOTED;
  RT = makeRuntime();
  SETTINGS = resolveSettings(RT.userSettings);
  if (typeof window !== 'undefined') window.__dshctRuntime = RT;
  BOOTED = fetchState().then(() => {
    renderAll();
    applySettingSideEffects();
    if (TIMER) clearInterval(TIMER);
    TIMER = setInterval(() => { void refresh(); }, 2500);
    return RT;
  }).catch((error) => {
    console.error('[conversation-teams] 初始化失败', error);
    return RT;
  });
  return BOOTED;
}

function renderAll() {
  if (RT) {
    RENDERING = true;
    try { renderSide(); } finally { RENDERING = false; }
  }
  if (window.__dshctSettings) window.__dshctSettings();
}

function applySettingSideEffects() {
  SETTINGS = resolveSettings(RT.userSettings);
  const on = SETTINGS.teamPanel.on;
  if (SIDE) SIDE.style.display = on ? '' : 'none';
}

let POLL = null;
/**
 * 每 4 秒对一次 /state。
 *
 * 以前界面只在「自己触发的操作」之后刷新，于是模型通过工具建的团队、改的
 * 名字要重启才看得见。轮询是笨办法，但可靠：只在页面可见时跑，且只有
 * snapshot 真的变了才重绘。
 */
function startPolling() {
  if (POLL) return;
  POLL = setInterval(() => {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (!RT) return;
    void refresh();
  }, 4000);
}

async function refresh() {
  if (!RT) return;
  const before = JSON.stringify(snapshotOf());
  const ok = await fetchState();
  const after = JSON.stringify(snapshotOf());
  if (before !== after) { renderAll(); applySettingSideEffects(); }
  if (!ok && !RT.offlineShown) { RT.offlineShown = true; toast('未连上插件宿主，团队区只读'); }
}

/* ---------------- 设置页（官方 settings.section） ---------------- */

function SettingsSection() {
  const R = getReact();
  if (!R) return null;
  const [, bump] = R.useState(0);
  R.useEffect(() => {
    window.__dshctSettings = () => bump((n) => n + 1);
    void boot().then(() => bump((n) => n + 1));
    return () => { delete window.__dshctSettings; };
  }, []);

  if (!RT) return R.createElement('div', { className: 'dshct-set' },
    R.createElement('p', { className: 'lead' }, '正在连接插件宿主…'));

  const r = SETTINGS || resolveSettings(RT.userSettings);
  const children = [];
  children.push(R.createElement('p', { className: 'lead', key: 'ver' },
    '对话团队 v' + VERSION + ' · 「移入对话」为居中弹窗'));
  // 装完想确认到底是哪一版，最直接的办法：点一下看有没有居中大框
  children.push(R.createElement('div', { className: 'prev', key: 'prev' },
    R.createElement('button', {
      type: 'button',
      onClick: () => {
        const t = (RT.state.teams || [])[0];
        if (!t) { toast('先在侧边栏建一个团队，再回来点这里'); return; }
        openMove(t.id, 'add');
      },
    }, '预览「移入对话」对话框'),
    R.createElement('span', { className: 'ph' },
      '点了应该从屏幕正中弹出一个带搜索框的大框；如果只出现右上角小面板，说明加载的还是旧版客户端')));
  children.push(R.createElement('p', { className: 'lead', key: 'lead' },
    '这些开关同时约束侧边栏入口与模型侧工具；置灰项需要先开启前置功能。'));

  for (const g of GROUPS) {
    children.push(R.createElement('div', { className: 'sg', key: 'g-' + g.id }, g.label));
    for (const f of FEATURES.filter((x) => x.group === g.id)) {
      const st = r[f.key];
      children.push(R.createElement('div', {
        className: 'srow' + (st.disabled ? ' dis' : ''),
        key: f.key,
      },
        R.createElement('div', { className: 'lb' },
          R.createElement('div', null, f.label + (f.risky ? ' ⚠' : '')),
          st.disabled && st.reason ? R.createElement('div', { className: 'd' }, st.reason) : null),
        R.createElement('div', {
          className: 'sw' + (st.on && !st.disabled ? ' on' : '') + (st.disabled ? ' dis' : ''),
          role: 'switch',
          'aria-checked': st.on && !st.disabled,
          onClick: async () => {
            if (st.disabled) return;
            const next = toggleSetting(RT.userSettings, f.key);
            Object.keys(next).forEach((k) => { RT.userSettings[k] = next[k]; });
            // 乐观更新：SettingsSection 从缓存 SETTINGS 读 r，先刷新再 bump，
            // 开关当帧翻转；以前首个 bump 读旧缓存，要等落盘后才变（显示延迟）。
            applySettingSideEffects();
            bump((n) => n + 1);
            const saved = await RT.api.conv_teams_settings({ toggle: f.key });
            if (saved && typeof saved === 'object') {
              Object.keys(saved).forEach((k) => { if (typeof saved[k] === 'boolean') RT.userSettings[k] = saved[k]; });
            }
            applySettingSideEffects();
            bump((n) => n + 1);
          },
        })));
    }
  }

  const mode = (RT.userSettings.newTeamDefaultMode || 'hub') === 'hub' ? '只经主指挥' : '自由互通';
  children.push(R.createElement('div', { className: 'sg', key: 'g-mode' }, '新团队默认拓扑'));
  children.push(R.createElement('div', { className: 'srow', key: 'mode' },
    R.createElement('div', { className: 'lb' },
      R.createElement('div', null, '新团队的通信模式'),
      R.createElement('div', { className: 'd' }, '当前：' + mode)),
    R.createElement('div', {
      className: 'sw' + (mode === '自由互通' ? ' on' : ''),
      role: 'switch',
      onClick: async () => {
        const next = mode === '只经主指挥' ? 'free' : 'hub';
        RT.userSettings.newTeamDefaultMode = next;
        applySettingSideEffects();   // 乐观刷新：档位当帧翻转，不等落盘
        bump((n) => n + 1);
        await RT.api.conv_teams_settings({ set: { newTeamDefaultMode: next } });
      },
    })));

  children.push(R.createElement('div', { className: 'note', key: 'note' },
    '团队只改变侧边栏的分组与投递拓扑，不复制对话、不改历史。删除团队时对话会回到普通列表。'));

  children.push(R.createElement('div', { className: 'dshct-about', key: 'about' },
    '作者：Zylas ｜ GitHub：',
    R.createElement('a', { href: 'https://github.com/ZylasZylasin', target: '_blank', rel: 'noopener' }, 'https://github.com/ZylasZylasin'),
    ' ｜ 个人站：',
    R.createElement('a', { href: 'https://www.zzoppi.top', target: '_blank', rel: 'noopener' }, 'https://www.zzoppi.top')));

  return R.createElement('div', { className: 'dshct-set' }, children);
}

/* ---------------- 宿主注册 ---------------- */

function getReact() {
  try { return typeof React !== 'undefined' && React ? React : null; } catch { return null; }
}

export const inject = ['slots'];

export function apply(ctx) {
  // 控制台留一行，用户在 F12 里一眼能确认加载的是哪一版
  try {
    console.info('[conversation-teams] v' + VERSION + ' 已加载 · 移入对话 = 居中弹窗');
    // 调试入口：__dshctOpenMove() 直接开对话框，不用去右键里翻
    window.__dshctOpenMove = () => {
      const t = (RT && RT.state.teams || [])[0];
      if (!t) return '先把一个对话移进团队，再调用';
      openMove(t.id, 'add');
      return 'opened ' + t.name;
    };
  } catch { /* 忽略 */ }
  const slots = ctx && ctx.slots;
  let ok = false;

  // 1) 官方设置面板里的「对话团队」页
  if (slots && typeof slots.inject === 'function' && typeof slots.register === 'function') {
    try {
      slots.inject('settings.section', () => slots.register({
        name: 'settings.section',
        id: 'conversation-teams',
        order: 60,
        label: () => '对话团队',
      }, SettingsSection));
      ok = true;
    } catch (error) {
      console.warn('[conversation-teams] settings.section 注册失败', error);
    }
  }

  // 2) 侧边栏团队区：DOM 注入官方 SidebarRoot（newSession 与 regionArea 之间）
  void boot().then(() => {
    startPolling();
    if (!ensureSide(true)) {
      // 侧栏可能晚于插件挂载（懒渲染 / 折叠重建），持续重试
      let tries = 0;
      const retry = setInterval(() => {
        tries += 1;
        if (ensureSide(true) || tries > 40) clearInterval(retry);
      }, 500);
    }
    startWatch();
  });

  // 3) 诊断：真机上排查「没出来」时，控制台执行 __dshctDiag()
  if (typeof window !== 'undefined') {
    window.__dshctDiag = () => {
      const side = findSidebar();
      const idx = officialIndex();
      return {
        version: VERSION,
        moveUi: 'modal',
        titleCache: Object.keys(titleMap()).length,
        sidebarFound: !!side,
        newButton: side ? (side.btn.getAttribute('aria-label') || side.btn.textContent.trim()) : null,
        regionFound: !!(side && side.region),
        sideMounted: !!(SIDE && document.contains(SIDE)),
        sideInRegion: !!(SIDE && side && side.region && SIDE.parentElement === side.region),
        sidePlace: SIDE && SIDE.parentElement
          ? (SIDE.parentElement.className || SIDE.parentElement.tagName || '').toString().slice(0, 40) : null,
        sideVisible: !!(SIDE && SIDE.getBoundingClientRect().width > 20 && SIDE.getBoundingClientRect().height > 4),
        officialRows: idx.byId.size,
        teams: RT ? snapshotOf().teams.map((t) => ({ id: t.id, name: t.name, n: (t.convs || []).length })) : [],
        hidden: document.querySelectorAll('[data-dshct-hidden="1"]').length,
        offline: RT ? RT.offline : null,
      };
    };
  }

  return { ok };
}

/** 独立挂载（浏览器验证 / 无宿主时把团队区挂到给定容器）。 */
export async function mount(container) {
  ensureStyle();
  const host = container || document.body;
  SIDE = SIDE || el('div', 'dshct-side');
  host.appendChild(SIDE);
  await boot();
  renderSide();
  return { runtime: RT, snapshot: () => snapshotOf() };
}

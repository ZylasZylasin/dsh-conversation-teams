/** 静态自检：JSON/YAML 可解析、导出齐全、patch 的 name 与 package.json 一致。 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
let fail = 0;
const ok = (c, m) => { console.log((c ? '  OK   ' : '  FAIL ') + m); if (!c) fail++; };

const pkg = JSON.parse(read('package.json'));
const compat = JSON.parse(read('compatibility.json'));
const patch = read('cordis.patch.yml');

ok(pkg.name === 'dsh-conversation-teams', 'package.json name');
ok(!!pkg.dsh?.bundle?.patch, 'dsh.bundle.patch 存在');
ok(pkg.dsh.bundle.patch === './cordis.patch.yml', 'patch 路径');
ok(Array.isArray(pkg.dsh.client.inject) && pkg.dsh.client.inject.length > 0, 'dsh.client.inject 非空');
ok(pkg.dsh.client.platform === 'web', 'client platform = web');
ok(pkg.main === 'lib/index.js', 'main 指向 host-plane');
ok(pkg.exports['./client'] === './lib/client.js', 'exports ./client');
ok(compat.schemaVersion === 1, 'compatibility.json schemaVersion');
ok(patch.includes("name: '" + pkg.name + "'"), 'patch 的 name 与 package.json 一致');
ok(/^- insert:/m.test(patch), 'patch 使用 - insert: 挂载');
ok(patch.includes('stateDir: .dsh-conversation-teams'), 'stateDir 与 apply 默认一致');
ok(patch.includes('newTeamDefaultMode: hub'), '默认拓扑 只经主指挥');

const client = read('lib/client.js');
ok(client.includes('window.__ModuleLoader__') || client.includes('__ModuleLoader__.load'), '客户端真格式 ModuleLoader');
ok(client.includes("id: 'dsh-conversation-teams'"), '客户端 id');
ok(client.includes('exports:') === false, '客户端不含 CommonJS exports 残留');
ok(!/^\s*import\s+[^(']/.test(client) && !/^\s*import\s*\{/m.test(client), '客户端已剥离 ESM import');

/* ---- 真实接入检查：防止再退回「自己造壳、点了没用」 ---- */

const index = read('lib/index.js');
const toolsSrc = read('lib/tools.js');
const transport = read('lib/core/transport.js');
const storeSrc = read('lib/core/store.js');
const web = read('lib/web.js');

ok(/import\s*\{[^}]*defineTool[^}]*\}\s*from\s*'@deepseek-ai\/dsh-tools'/.test(index), '宿主工具走 defineTool（不是 tools.register(name, fn)）');
ok(index.includes('ctx?.tools?.register') || index.includes('tools.register('), '用 ctx.tools.register 注册工具定义');
ok(/ctx\?\.agents|ctx\.agents/.test(index), '从 ctx.agents 取活会话');
ok(transport.includes('agent.followup(') || transport.includes('.followup(message)'), '投递走 Agent.followup 真接口');
ok(transport.includes("'next-turn'"), '老宿主回落 send(message, next-turn, wakeup)');
ok(transport.includes('SOURCE_KIND') && transport.includes("form: 'relay'"), '消息来源声明为 conversation-teams / relay');
ok(storeSrc.includes('teams.json') && storeSrc.includes('renameSync'), '状态落盘且原子写');
ok(web.includes('/plugins/dsh-conversation-teams/state') && web.includes("kind: 'exact'"), 'Web 路由 shape 正确');
ok(index.includes('installWebRoutes('), 'apply 里挂载了 Web 路由');
ok(index.includes("'agent/created'"), '订阅 agent/created 补投暂存消息');
ok(/export const inject = \[[^\]]*'agents'/.test(index), 'inject 声明了 agents');
ok(toolsSrc.includes('export const TOOL_SPECS'), 'TOOL_SPECS 以纯数据形式导出');
ok((toolsSrc.match(/name: 'conv_teams_/g) || []).length >= 18, '工具规格 ≥ 18 个');
ok(toolsSrc.includes('transport.deliver({'), 'send 走 transport.deliver 真投递');
ok(!/flights\s*:/.test(toolsSrc), '不再返回假的 flights 待办数组');
ok(client.includes('/plugins/dsh-conversation-teams'), '客户端从宿主拉真状态');
ok(!/function seed\(/.test(client), '客户端不再塞演示数据');
ok(!/setInterval\(runOnce/.test(client), '客户端不再自动往真实对话发消息');
ok(!!pkg.peerDependencies['@deepseek-ai/dsh-tools'], 'peerDependencies 声明 dsh-tools');
ok(!!pkg.peerDependencies['@deepseek-ai/dsh-llm'], 'peerDependencies 声明 dsh-llm');

/* ---- 回归：本轮排查出的具体缺陷，不允许再退回去 ---- */

ok(!/window\.prompt\s*\(|(?<![\w.])prompt\s*\(\s*['"]/.test(client), '客户端不用 window.prompt（Electron/Tauri 不支持）');
ok(/function showMenu\b/.test(client) && /Math\.min\(x, window\.innerWidth/.test(client), '弹出菜单夹在视口内（不会跑到屏幕外）');
ok(/if \(MENU && !MENU\.contains\(e\.target\)\) closeMenu\(\)/.test(client), '点外部关闭菜单（点菜单项不会秒关）');
ok(/document\.addEventListener\('keydown'[\s\S]{0,80}Escape/.test(client), 'Esc 关闭菜单');
ok(transport.includes('park: false'), 'flush 补投时不重复入队');
ok(/pending\.slice\(i\)/.test(transport), 'flush 中途失败时把剩余整段放回，不丢消息');
ok(!/return settings\.resolve\(userSettings\);/.test(toolsSrc), 'settings 接口返回扁平设置，不把展示结构灌进客户端');
ok(/settings\.assign\(userSettings, p\.set\)/.test(toolsSrc), 'settings.set 走白名单校验');
ok(/String\(rawTarget\)\.trim\(\) === ''/.test(toolsSrc), 'move_to 把空串当作「回普通列表」');
ok(toolsSrc.indexOf('await host.selectModel') > 0
  && toolsSrc.lastIndexOf('model.setModel(state, p.convId, p.model)') > toolsSrc.indexOf('await host.selectModel'),
  'set_model 先让宿主切成功再写记录');
ok(/model\.hydrate\(persisted\)/.test(read('lib/runtime.js')), '读盘后做 hydrate（修序号 + 清悬空引用）');
ok(/export function hydrate/.test(read('lib/core/model.js')), 'model 暴露 hydrate');
ok(/feature\('messaging'\)/.test(toolsSrc), 'messaging 开关真的拦住 send');
ok(/makeGate\(ctx\)/.test(web), 'Web 路由有鉴权闸门');

/* ---- 回归：本轮「装上了但用不了」的两个根因，不许再出现 ---- */

const codeOnly = (src) => src.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
ok(!/ctx\??\.baseDir\s*[;,)\n]/.test(codeOnly(read('lib/runtime.js'))), '不用 ctx.baseDir 直接读属性（cordis 会抛 without inject）');
ok(/safeRead\(ctx, 'baseDir'/.test(read('lib/runtime.js')), 'baseDir 走 safeRead 窄读取');
ok(!/ctx\?\.logger\?\./.test(read('lib/index.js')) && !/ctx\?\.logger\?\./.test(web), 'ctx.logger 不做链式直读');
ok(/import \{[^}]*safeRead[^}]*\} from '\.\/core\/ctx\.js'/.test(read('lib/web.js')), 'web.js 真的 import 了 safeRead（不是只调用）');
ok(/serviceOf\(ctx, 'webServer'\)/.test(web), 'webServer 走统一的服务获取');
ok(/result\.registered/.test(web) && /internal\/service/.test(web), 'Web 路由懒注册 + 服务晚绑定时重试');
ok(/mount = \(\) =>/.test(web) && /^\s*mount\(\);$/m.test(web), 'installWebRoutes 首次立即尝试挂载');

/* ---- 客户端必须走真实 slot API ---- */

ok(/slots\.register\(\{/.test(client), '用 slots.register(config, Component) 注册');
ok(/settings\.section/.test(client), '设置页注册到官方 settings.section');
ok(!/sidebar\.right\.pane\.tab/.test(client), '不再占用右侧栏页签（会遮挡对话区）');
ok(!/shell\.overlay/.test(client), '不再注册常驻悬浮层');
ok(!/sidebarRightTabs\.register\(/.test(client), '不再自建侧边栏页签');
ok(/var React = null/.test(client) && /React = require\('react'\)/.test(client), '客户端通过 factory 的 require 取 React');
ok(/function placeSide\b/.test(client) && /host\.appendChild\(SIDE\)/.test(client), '团队块接在 panelList 末尾（按内容撑高，不抢 regionArea 的高度）');
ok(/const host = side\.panelList \|\| side\.region \|\| side\.root/.test(client), 'panelList 缺失时退回 region / root');
ok(/function findPanelList\b/.test(client), '按几何定位 panelList（不用哈希类名）');
ok(/ResizeObserver/.test(client), '用 ResizeObserver 处理折叠成图标条（DOM 变更观察不到容器变形）');
ok(/getComputedStyle\(p\)\.display\.includes\('grid'\)/.test(client), '按 grid 容器定位 region（不依赖哈希类名）');
ok(!/\.dshct-side\{[^}]*position:\s*fixed/.test(client), '团队区不是 fixed 浮层');
ok(/function hookNewButton\b/.test(client) && /stopImmediatePropagation/.test(client), '左上角点击被接管（可切换新建会话 / 团队）');
ok(/新会话 \\?\/ 团队/.test(client), '左上角入口文案改成「新会话 / 团队」');
ok(/data-dshct-hidden/.test(client), '已入团队的会话从官方列表隐藏（移动而非复制）');
ok(/__reactFiber\$/.test(client), '用 React fiber 读官方行的 sessionId');
ok(/setAttribute\('role', 'button'\)/.test(client) && /setAttribute\('tabindex', '0'\)/.test(client), '团队行/成员行可键盘聚焦（role=button + tabindex）');
ok(/addEventListener\('keydown'/.test(client), 'Enter / 空格 能触发');
ok(/const guarded = \{\}/.test(read('lib/tools.js')), '工具入口统一兜底 p 与 reason');
ok(/连不上插件宿主/.test(client), '宿主断开时给提示而不是静默失败');

/* ---- 本轮：移入对话必须是居中模态，并按「工作区 → 会话」分组 ---- */

ok(/function openMove\b/.test(client) && /\.dshct-dlg\b/.test(client), '移入对话是对话框，不是右上角小面板');
ok(!/showMenu\(window\.innerWidth - 280/.test(client), '不再把选对话面板贴在右上角');
ok(/setAttribute\('role', 'dialog'\)/.test(client) && /aria-modal/.test(client), '模态语义：role=dialog + aria-modal');
ok(/function workspaceGroups\b/.test(client) && /function groupNameOfTree\b/.test(client), '从侧边栏读「工作区 → 会话」两级结构');
ok(/=== 'treeitem'/.test(client) && /previousElementSibling/.test(client), '折叠工作区与平铺标题两种画法都认');
ok(/其他对话/.test(client), 'DOM 里读不到的会话归到「其他对话」，不被吞掉');
ok(/dshct-dlgsearch/.test(client) && /ArrowDown/.test(client), '对话框带搜索与键盘导航');
ok(/adoptNativeDialogSkin/.test(client), '借用宿主原生对话框的皮肤参数');
ok(/Math\.abs|justify-content:center/.test(client) && /align-items:center/.test(client), '卡片居中显示');

/* ---- 本轮：真实哈希类名 + 时间戳下名字要读得出来，且版本必须可见 ---- */

ok(/function titleFromFiber\b/.test(client), '标题优先从 React props 读（哈希类名命中不了时靠它）');
ok(/function stripTrailingTime\b/.test(client) && /TIME_ONLY/.test(client), '标题去掉「2小时 / 15:57」这类时间戳');
ok(/nodeValue/.test(client), '文本节点用 nodeValue 取值（.value 是 input 的，误用会抛错）');
ok(!/c\.value\.trim\(\)/.test(client), '没有把文本节点当 input 取 .value');
ok(/titleFromFiber\(row\)/.test(client) && /rememberTitle\(id, title\)/.test(client), '从 props 读到的标题也进本地缓存');
ok(/\.mh \.hv/.test(client), '右键菜单头显示版本号，装错版本一眼能看出来');
ok(/预览「移入对话」对话框/.test(client), '设置页有「预览对话框」按钮');
ok(/__dshctOpenMove/.test(client), '留了控制台调试入口 __dshctOpenMove()');
ok(/改写新会话按钮失败（不影响团队区）/.test(client), '改按钮文案失败不连累团队区挂载');

/* ---- 本轮：设置入口必须自己找得到；主指挥必须能换且看得见 ---- */

ok(/function settingsButton\b/.test(client), '侧边栏团队区有常驻的齿轮入口');
ok(/aria-label', '对话团队设置'/.test(client), '齿轮有 aria-label（可访问、可被测试断言）');
ok(!/dataset\.empty = '1';\s*return;/.test(client), '没有团队时不再整块消失（那会把设置入口一起带走）');
ok(/dataset\.bare = '1'/.test(client), '空态退化成一行极简入口');
ok(/function openSettingsDialog\b/.test(client) && /dshct-setdlg/.test(client), '有插件自己的居中设置面板，不依赖官方设置页');
ok(/function renderSettingsInto\b/.test(client), '设置面板与官方设置页共用同一份开关定义');
ok(/打开官方设置面板/.test(client), '设置面板里给了一条去官方设置页的路');
ok(/function openLeadPicker\b/.test(client), '团队右键能直接换主指挥（以前只有对话行有）');
ok(/更换主指挥/.test(client), '菜单文案是「更换主指挥…」');
ok(/lead-badge/.test(client) && /👑/.test(client), '团队行有主指挥徽标（皇冠 + 名字）');
ok(/lead-flag/.test(client), '成员行有醒目的主指挥标记');

/* ---- 本轮：主指挥代审批 ---- */

const approval = read('lib/core/approval.js');
ok(/createApprovalBroker/.test(approval), '审批代理独立成模块（可单测）');
ok(/allowed-once/.test(approval), '批准返回 allowed-once（一次性放行，不是永久开放）');
ok(/owner\.leadId === convId/.test(approval), '主指挥自己发起的请求不转给自己（防死锁）');
ok(/MAX_INFLIGHT/.test(approval) && /MAX_QUEUE/.test(approval), '并发有上限，超限排队而非静默丢弃（V12）');
ok(/return 'next'/.test(approval), '不满足条件时交回界面，绝不默认放行');
const idx = read('lib/index.js');
ok(/ctx, 'approval\/request'/.test(idx) || /'approval\/request'/.test(idx), '挂在宿主的 approval/request waterfall 上');
ok(/broker\.ask/.test(idx), '请求交给 broker 判定');
ok(/broker\?\.release/.test(idx), '卸载时释放所有挂起请求');
const st = read('lib/core/settings.js');
ok(/autoApprove/.test(st) && /由主指挥代批准/.test(st), '设置里有「由主指挥代批准」');
ok(/approvalFallback/.test(st) && /approvalTimeoutMs/.test(st), '兜底策略与等待时长可配');
ok(/function migrate\b/.test(st), '旧存档的 autoApprove=true 会被迁移成 false');
const tl = read('lib/tools.js');
ok(/conv_teams_approval_decide/.test(tl) && /conv_teams_approval_pending/.test(tl), '主指挥有决定与查询工具');
ok(/state\.settings = \{ \.\.\.userSettings \}/.test(tl), '设置写进 state 一起落盘（否则重启就丢）');

/* ---- V12：25 项契约的静态检查 ---- */

const idx2 = read('lib/index.js');
const tr = read('lib/core/transport.js');
const rt = read('lib/runtime.js');
const md = read('lib/core/model.js');
const st2 = read('lib/core/settings.js');
const wb = read('lib/web.js');
const cu = read('lib/client-ui.js');
const ap2 = read('lib/core/approval.js');

// 一、身份与权限
ok(/normalizeCaller/.test(tl) && /channel === 'agent'/.test(tl), '有可信调用者通道归一化');
ok(/exec\?\.agent|exec && exec\.agent/.test(idx2), 'index 从 exec.agent 取身份');
ok(/callerId/.test(idx2) && /channel: 'agent'/.test(idx2), 'execute 把身份传进 callCtx');
ok(/identifiedFrom/.test(tl) && /from-spoof/.test(tl), 'send 以宿主身份覆盖 from 并记账伪造');
ok(/conv_teams_whoami/.test(tl), '有 whoami，不再靠 busy 猜自己');
ok(/userOnly/.test(tl) && /USER_ONLY/.test(tl), '换主指挥/删团队/改设置有用户所有权门禁');
ok(/enforceLead/.test(tl) && /not-lead/.test(ap2), '审批裁决校验调用者就是该票主指挥');
ok(/gate\(call/.test(tl), '身份缺失时 fail-closed');

// 二、审批链路
ok(/argsText/.test(idx2) && /approvalDetails/.test(idx2), '审批请求提取工具实参');
ok(/工具实参/.test(ap2), '转达正文展示可核查实参');
ok(!/FALLBACKS = \['human', 'reject', 'allow'\]/.test(ap2), '自动放行档已移除');
ok(/v === 'allow'\) next\[k\] = 'reject'/.test(st2), '写 allow 会被降级成 reject');
ok(/onChange/.test(ap2) && /persist\(\)/.test(ap2), '流水任何状态变更都落盘');
ok(/status: 'queued'/.test(ap2), '超限排队且可见');

// 三、通信语义
ok(/不需要、也不应该再转发一次/.test(tr), 'hub 抄送不再诱导重复投递');
ok(/不是主指挥本人发出/.test(tr), '不再冒充主指挥署名');
ok(/\[meta\]/.test(tr) && /messageId/.test(tr), '正文带结构化元数据');
ok(/HARD_TEXT_LIMIT/.test(tl) && /超过上限/.test(tl), '正文有硬上限');
ok(/feature\('conclusionOnly'\)/.test(tl), 'conclusionOnly 真生效，不是空开关');
ok(/values/.test(tl) && /effective/.test(tl) && /resolved/.test(tl), '设置返回结构统一且区分用户值/生效值');
ok(/ok: false,\s*applied: false/.test(tl), 'set_model 不传 provider 不再报成功');
ok(/不会改宿主原生会话标题/.test(tl), 'rename 描述与实现对齐');
ok(/session\/title/.test(rt), '监听 session/title 补标题');

// 四、状态与生命周期
ok(/initialParked/.test(tr) && /exportParked/.test(tr), '暂存队列可落盘恢复');
ok(/parkedDetail/.test(tr) && /result\.failed/.test(tr), 'flush 返回失败明细、不静默');
ok(/attached.size === 0\) return 0/.test(rt), 'pruneGhosts 空结果不误删');
ok(/revision/.test(read('lib/core/store.js')), 'teams.json 有写者版本比对');
ok(/electLead\(state, t\)/.test(md), '主指挥递补规则已统一');
ok(/teams.length === 0\) return ''/.test(rt), '无团队时不注入系统提示');
ok(/actionToken/.test(wb) && /TOKEN_HEADER/.test(wb), '/action 有 token 闸门');
ok(/channel: 'ui'/.test(wb), '界面通道被标记为用户本人');
ok(/ACTION_TOKEN/.test(cu) && /x-dshct-token/.test(cu), '客户端自动携带令牌');

// 设置面板「能关不能开」
ok(!/if \(SETDLG\) \{ closeSettingsDialog\(\); return; \}/.test(cu), '设置面板不再是会卡死的 toggle');
ok(/sweepOrphanSettings/.test(cu) && /isConnected/.test(cu), '幂等打开 + 陈旧状态自检');

/* ---- V13：8 项契约 + 悬浮条联动 + 批量导入 ---- */

const hd = read('lib/core/hostdir.js');
const rail = read('lib/core/rail.js');
const rt2 = read('lib/runtime.js');
const tl2 = read('lib/tools.js');
const md2 = read('lib/core/model.js');

// 阻塞级 1：派活即开工（自动唤醒未打开的会话）
ok(/export async function wakeSession/.test(hd) && /agents\.resume|resume\.call/.test(hd), 'hostdir 用 agents.resume 自动唤醒未打开会话');
ok(/wake: async \(id\) => wakeSession/.test(rt2), 'transport 注入 wake，目标未打开时自动恢复');
ok(/wakeInfo\?\.ok/.test(tr) && /wake: wakeNote/.test(tr), '投递结果如实回报是否自动唤醒，失败保留暂存');
// 阻塞级 2：五个成员名字全空
ok(/readTitleSnapshots/.test(hd) && /listSessions/.test(hd), 'hostdir 用 sessionQuery 批量读标题（含未打开）');
ok(/async function refreshTitles/.test(rt2) && /session\/title/.test(rt2), 'runtime 定时 + 事件补真名');
ok(/function nameOf/.test(tl2) && /nameOf\(state, id\)/.test(tl2), 'whoami/list_sessions 用名字回退，不再是裸 UUID');
// 送达信号 / 队列正文 / 发件箱
ok(/conv_teams_outbox/.test(tl2) && /conv_teams_message_status/.test(tl2) && /conv_teams_ack/.test(tl2), '有发件箱/状态/静默回执三工具');
ok(/recordOutbox\(state/.test(tl2) && /export function recordOutbox/.test(md2), '正常派活写发件箱台账');
ok(/ackStatus/.test(md2) && /ackMessage/.test(md2), 'ack 只改台账，不投递消息');
ok(/text: String\(m\.text \|\| ''\)\.slice\(0, 2000\)/.test(tr), 'parkedDetail 带正文，排障不用读 teams.json');
ok(/PARKED_TTL_MS/.test(tr) && /PARKED_MAX_BYTES/.test(tr), '暂存队列有 TTL 与字节上限');
// 稳定 teamId / 正文不落盘
ok(/export function resolveTeam/.test(md2) && /conv_teams_resolve_team/.test(tl2), '团队按名字/旧引用解析，id 不再脆弱');
ok(/team-\$\{nameHash/.test(md2) && /stableRef/.test(md2), '团队 id 由名字确定性派生');
ok(/conv_teams_move_in_batch/.test(tl2) && /export function moveInBatch/.test(md2), '批量导入工具 + 模型原语');
ok(/OUTBOX_PREVIEW|slice\(0, OUTBOX_PREVIEW\)/.test(md2), '发件箱只存摘要，正文不落盘');
// 悬浮条真正出现：插件侧事件对接
ok(/export function createRail/.test(rail) && /RAIL_PORT = 17860/.test(rail), 'rail 桥独立成模块，端口与桌面端一致');
ok(/pushState/.test(rail) && /pushDelivery/.test(rail) && /pushLead/.test(rail), 'rail 推 state/delivery/lead 三类事件');
ok(/createRail/.test(rt2) && /rail,/ .test(rt2), 'runtime 创建 rail 并传给工具层');
ok(/railBridge/.test(st2) && /rail\?\.setEnabled/.test(tl2), 'rail 有设置开关且运行时可切换');
// 主指挥置顶
ok(/a === t\.leadId\) return -1/.test(md2), '主指挥在快照里置顶，UI 与悬浮条同步');

// ===== V14：0.13.0 实测 P1–P6 =====
// ack 静默确认发回原发送方 rec.from，不是回执人 rec.to
ok(/const ackTarget = rec\.from/.test(tl2) && /to: ackTarget/.test(tl2), 'P1 静默确认发给原消息发送方 rec.from');
ok(!/to: rec\.to,\s*\n\s*text:.*静默回执/.test(tl2), 'P1 不再发给回执人自己');
// 静默回执带 [meta]，buildRelayText 对 silent-ack 专门 head
ok(/leg === 'silent-ack'/.test(tr) && /静默回执 · 不需回复/.test(tr), 'P6 静默回执有明确 head，不冒充具体的人');
ok(/async function deliverSilent\(\{ to, text, meta/.test(tr), 'P6 deliverSilent 接受 meta 参数');
ok(/messageId: `ack-\$\{rec\.messageId\}`, replyTo: rec\.messageId/.test(tl2), 'P6 ack 带 replyTo 与 ack messageId');
// deliveredAt 在 send 完成时直接写入，不靠回调
// 0.23.0 起：accepted = delivered + queued（排进 next-turn 也算已受理），
// 断言同步到 accepted.length，语义不变：投递动作完成即写时间戳。
ok(/const deliveredAt = accepted\.length \? Date\.now\(\) : 0/.test(tl2), 'P2 投递后直接算 deliveredAt（含 queued）');
ok(/deliveredAt: Number\(e\.deliveredAt\) \|\| 0/.test(md2), 'P2 recordOutbox 接受 deliveredAt');
// outbox 默认按 callerId 过滤
ok(/const mine = call\?\.channel === 'agent'/.test(tl2) && /from: all \? '' : mine/.test(tl2), 'P3 agent 通道只返回我派出的');
ok(/if \(from\) filtered = filtered\.filter/.test(md2), 'P3 outboxOf 支持 from 过滤');
// replyTo 关联回执
ok(/replyTo: S\(/.test(tl2) && /replyTo: p\.replyTo \|\| ''/.test(tl2), 'P4 send 支持 replyTo 参数并写入 meta/台账');
ok(/export function ackByReplyTo/.test(md2) && /ackByReplyTo\(state, p\.replyTo/.test(tl2), 'P4 回执自动标记原消息');
ok(/export function repliesOf/.test(md2) && /repliesOf\(state, rec\.messageId\)/.test(tl2), 'P4 message_status 反查关联回执');
// stableRef 解析 + id 确定性
ok(/x\.stableRef && x\.stableRef === name/.test(md2), 'P5 resolveTeam 认 stableRef，改名后旧引用仍可用');

console.log(fail === 0 ? '\n静态自检全部通过' : `\n有 ${fail} 项未通过`);
process.exit(fail === 0 ? 0 : 1);

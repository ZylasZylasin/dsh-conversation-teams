> 作者：Zylas ｜ GitHub：https://github.com/ZylasZylasin ｜ 个人站：https://www.zzoppi.top

# dsh-conversation-teams

<p align="center"><img src="docs/images/conversation-teams-sidebar.webp" width="860" alt="侧边栏团队分组与主指挥标记"><br><sub>侧边栏团队分组与主指挥标记</sub></p>

<p align="center"><img src="docs/images/conversation-teams-settings.webp" width="860" alt="对话团队设置：投递方式与通信选项"><br><sub>对话团队设置：投递方式与通信选项</sub></p>


DeepSeek Harness（DSH）插件：把散落的对话按「团队」收进侧边栏，并让同一应用内不同对话之间真的能互发消息；团队主指挥可以代用户裁决成员越出工作区的操作。

当前版本：`0.25.2`。对话本体始终是 DSH 原生会话；插件不新建自己的对话，不复制历史，不改宿主源码。

## 功能

### 侧边栏团队分组

- 在官方侧边栏「更多」与「工作区」之间插入团队区，行高、字号与交互对齐官方会话行。
- 成员行显示官方会话标题；占位标题自动补 `#短id` 区分。
- 点成员行打开真实会话，不复制、不重开。
- 已移入团队的会话可从官方列表隐藏（移动语义，可关闭）。
- 主指挥默认是团队第一个对话，右键可更换；移走时自动递补。
- 团队增删改只改归属，不删对话、不删历史。
- 状态写入 `<工作目录>/.dsh-conversation-teams/teams.json`，读盘时自动修复序号与悬空引用。

### 对话间通信

| 拓扑 | 行为 |
|---|---|
| `hub`（默认） | 只经主指挥。插件把 `C → B` 拆成 `C → 主指挥 A` + `A → B` 两段自动投递，端到端直连恒为 0；接收方看到「插件按 hub 拓扑自动转发」，不冒充主指挥署名 |
| `free` | 两端直连一段 |
| 团队之间 | 不通信，请求直接拒绝并说明原因 |

三条投递通道：

| 通道 | 行为 | 适用 |
|---|---|---|
| `followup`（next-turn，默认） | 目标忙时排队，等整轮跑完才读取 | 派长任务 |
| `steer`（next-step，`urgent: true`） | 当前轮下一个 step 边界读取，不打断正在执行的工具调用 | 追问、纠偏、紧急同步 |
| `inject`（静默） | 只写上下文，不唤醒 | 回执、确认 |

配套机制：`queued` 诚实状态、`channel`/`demoted` 归因、900ms 合并窗口（上限 8 条）、暂存补投（TTL 24h / 200 条 / 256KB）、宿主身份覆盖 `from`、正文硬上限 8000 字、正文尾部 `[meta]` 与回执约定。

### 主指挥代审批（默认关闭）

成员越出工作区的操作被宿主拦下时，插件接管 `approval/request`：

1. 票面包含工具实参、工作目录、理由与判定口径；实参通过 `tools/pre-execute` 旁路缓存按 `callId` 取回。
2. 主指挥调用 `conv_teams_approval_decide`，批准仅对这一次生效（`allowed-once`）。
3. 只有该票指定的主指挥能裁决，模型侧身份由宿主校验。

不代批、交回界面的情形：请求方就是主指挥、团队没有主指挥、主指挥唤醒失败、消息送不到、超时。兜底只有「直接拒绝」和「交回用户」两档，没有自动放行。

审批票走 `steer`、从送达开始计时（默认 120 秒）、不参与合并、65% 处催办、过期票不补投，结束原因分为 `timeout / undelivered / cancelled / finished`。

### 可观测性

- 发件箱台账：`messageId / 发送方 / 接收方 / 摘要 / 状态 / 是否已处理`。
- 送达状态：已送达未处理、暂存中、已失败、对方已回执。
- `conv_teams_ack` 静默回执；带 `replyTo` 时自动标记原派活已回执。
- 审批流水：请求方、工具、裁决、耗时、投递通道。
- 可选桌面悬浮条联动：向 `127.0.0.1:17860` 推送事件，未启动时静默降级。

## 环境要求

- DSH `>= 0.1.2-alpha.2`，推荐并已对账 `0.2.2-rc.3`
- Node.js `^22.19.0 || >=24`

## 安装

本地目录：

```bash
dsh plugin --profile web add /path/to/dsh-conversation-teams
```

或在 DSH「插件 → 添加插件 → 本地目录」指向本目录。

npm（发布后可用）：

```bash
dsh plugin --profile web add dsh-conversation-teams
```

## 构建与测试

```bash
npm ci
npm run build:client   # 由 lib/client-ui.js 与核心模块生成 lib/client.js
npm test               # 223 条单元测试
npm run check          # 静态契约自检
npm run verify:approval  # 随机时序不变量压测
npm run verify:contract  # 真实 cordis 中间件契约
```

`lib/client.js` 是构建产物，修改界面后需重新生成。

## 工具

共 28 个模型可调用工具，均以 `conv_teams_` 为前缀：

| 分组 | 工具 |
|---|---|
| 团队 | `create_team` `rename_team` `delete_team` `fold_team` `set_mode` `toggle_mode` |
| 对话归组 | `new_conversation` `new_conversation_in_team` `move_in` `move_in_batch` `move_out` `move_to` `forget_conversation` `rename_conversation` `set_model` `set_lead` |
| 身份 / 查询 | `whoami` `resolve_team` `list_sessions` `snapshot` |
| 通信 | `send` `outbox` `message_status` `ack` |
| 审批 | `approval_pending` `approval_decide` `approval_log` |
| 设置 | `settings`（模型侧只读） |

更换主指挥、删除团队、修改设置属于用户所有权，模型侧一律拒绝。

## 设置

20 个布尔开关 + 3 个取值项，分四组：界面、通信、显示、审批。3 项明确未实现并置灰：`passLimit`、`sendAsMe`、`teamToTeam`。其余开关都对应真实行为。

## 目录结构

```
lib/
├── index.js         宿主入口：Config schema、工具注册、Web 路由
├── runtime.js       运行时装配：状态、投递、审批、落盘
├── tools.js         28 个工具的参数规格与实现
├── web.js           浏览器 ↔ 宿主状态通道（带令牌）
├── client.js        构建产物：侧边栏 UI + 设置面板
├── client-ui.js     客户端 UI 源码
└── core/            数据模型、路由、投递、审批、设置、落盘、悬浮条桥
scripts/             构建、自检、审批压测、契约校验、本地安装
test/                单元测试与回归测试
```

## 已知边界

- 只在同一 DSH 实例内的对话之间通信，不做跨应用、跨机器或端到端加密。
- `channel: 'steer'` 只证明消息进入 next-step 队列，不证明目标在下一个 step 真的读取。
- 桌面悬浮条是独立项目，需自行启动。
- 未在 Windows 桌面端做完整端到端实测；审批的真实拦截与放行依赖宿主契约。
- 不替用户做「未核实就放行」的决定，也不冒充用户本人说话。

## 第三方组件

本仓库不包含 `node_modules`。运行时依赖及其许可证见 `THIRD-PARTY-NOTICES.txt`；安装后各包的完整许可证位于对应包的 `LICENSE` 文件。

## 许可证

MIT。版权行：`Copyright (c) 2026 Zylas (ZylasZylasin)`。

## 关于作者

- 作者：Zylas
- GitHub：https://github.com/ZylasZylasin
- 个人站：https://www.zzoppi.top
- 邮箱：zylas.zzoppi@outlook.com

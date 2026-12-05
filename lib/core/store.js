/**
 * 团队状态落盘。
 *
 * 为什么必须有：团队 / 对话归属只存在内存里，宿主一重启就全没了，
 * 那这个插件等于每次开机重新手工分组。所以状态必须落在
 * `<cwd>/<stateDir>/teams.json`，跟 DSH 会话一样是磁盘上的东西。
 *
 * 落盘内容只包含**归属**：对话名、模型、团队、主指挥、折叠、模式。
 * 对话本体（消息历史）始终在 DSH 自己的会话库里，这里不复制一份。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const SCHEMA = 1;

export function stateFile(cwd, stateDir) {
  return join(resolve(cwd || process.cwd()), stateDir || '.dsh-conversation-teams', 'teams.json');
}

/** 读回状态；文件不存在 / 损坏都返回 null（损坏不该拖垮插件启动）。 */
export function load(file, logger = null) {
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || raw.schema !== SCHEMA) return null;
    if (!raw.state || typeof raw.state !== 'object') return null;
    if (!raw.state.conversations || !Array.isArray(raw.state.teams)) return null;
    if (!Array.isArray(raw.state.plain)) raw.state.plain = [];
    return raw.state;
  } catch (error) {
    try {
      logger?.warn?.(`conversation-teams: 状态文件读取失败，按空状态启动（${String(error)}）`);
    } catch { /* 忽略 */ }
    return null;
  }
}

/**
 * 原子写：先写临时文件再 rename，避免半截 JSON 把下次启动毁掉。
 *
 * teams.json 以前是单写者假设，两个 DSH 实例指向同一工作目录会
 * 互相覆盖。现在带 revision 单调序号：写之前比对磁盘上的 revision 与本实例
 * 上次写入的值，不一致说明有别的写者动过，就拒绝覆盖并明确告警（而不是
 * 悄悄把对方的改动抹掉）。expected 传 null 表示不校验（首次写 / 强制写）。
 */
export function save(file, state, logger = null, expected = null) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (expected !== null && existsSync(file)) {
      try {
        const onDisk = JSON.parse(readFileSync(file, 'utf8'));
        if (Number(onDisk.revision || 0) !== Number(expected || 0)) {
          logger?.warn?.(`conversation-teams: 检测到另一个实例写过 ${file}（磁盘 revision=${onDisk.revision}，本实例=${expected}），已拒绝覆盖以免丢数据`);
          return false;
        }
      } catch { /* 读不到就按无冲突处理，交给原子写兜底 */ }
    }
    const revision = (Number(expected) || 0) + 1;
    const body = JSON.stringify({ schema: SCHEMA, savedAt: Date.now(), revision, state }, null, 0);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, file);
    return revision;
  } catch (error) {
    try {
      logger?.warn?.(`conversation-teams: 状态写入失败（${file}）：${String(error)}`);
    } catch { /* 忽略 */ }
    return false;
  }
}

/** 读回磁盘上的 revision，供 createPersister 初始化水位。 */
export function revisionOf(file) {
  try {
    if (!existsSync(file)) return 0;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return Number(raw.revision || 0);
  } catch { return 0; }
}

/**
 * 状态变更即写盘。
 *
 * 之前用 setTimeout 防抖，但 unref 的定时器在进程退出时不会跑 —— 用户建完
 * 团队立刻关掉 DSH 就丢了。团队操作是低频人机交互，一次原子写只有几百字节，
 * 同步写完全负担得起，换来的是「改完就在磁盘上」。
 *
 * 冲突时自动重载磁盘状态到内存（不让内存与磁盘长期分叉），并返回 false，
 * 让调用方知道「这次改动没落盘」。
 */
export function createPersister(file, getState, logger = null, onReload = null, onWrite = null) {
  let waterline = revisionOf(file);
  const write = () => {
    const r = save(file, getState(), logger, waterline);
    if (r === false) {
      waterline = revisionOf(file);
      try { onReload?.(waterline); } catch { /* 重载失败不影响后续 */ }
      return false;
    }
    waterline = r;
    // 每次 teams.json 落盘成功，同步冗余一份用户设置到独立文件。
    // 抽出独立文件是因为 teams.json 带 revision 冲突检测：升级重建 /
    // 双实例写冲突时 save() 会拒绝，状态（含 settings）就回退到磁盘旧值或
    // 直接 createState() 空值，用户开的 autoApprove 被静默关掉（连报三次）。
    // 这份设置文件不参与冲突检测，单独原子写，专门保住用户所有权设置。
    try { onWrite?.(getState()); } catch { /* 设置冗余失败不影响主状态 */ }
    return true;
  };
  return {
    touch: write,
    flush: write,
    revision: () => waterline,
  };
}

/* ---------------- 用户设置的独立冗余落盘 ----------------
 * 与 teams.json 分开存放：即使 teams.json 因 schema/revision 变化被重置，
 * 用户开关（尤其 autoApprove）也能从这份文件恢复。只存 settings 扁平对象。
 */
export function settingsFile(cwd, stateDir) {
  return join(resolve(cwd || process.cwd()), stateDir || '.dsh-conversation-teams', 'settings.json');
}

export function loadSettings(file, logger = null) {
  try {
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.settings || typeof raw.settings !== 'object') return null;
    return raw.settings;
  } catch (error) {
    try { logger?.warn?.(`conversation-teams: 设置冗余文件读取失败（${String(error)}）`); } catch { /* 忽略 */ }
    return null;
  }
}

export function saveSettings(file, settings, logger = null) {
  try {
    if (!settings || typeof settings !== 'object') return false;
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ savedAt: Date.now(), settings }, null, 0), 'utf8');
    renameSync(tmp, file);
    return true;
  } catch (error) {
    try { logger?.warn?.(`conversation-teams: 设置冗余写入失败（${String(error)}）`); } catch { /* 忽略 */ }
    return false;
  }
}

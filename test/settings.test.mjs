/**
 * 设置持久化。
 *
 * 这一条是用户「关了又开 / 开了又关」的根因：以前 conv_teams_settings 只改
 * 内存里的 userSettings，state 里没存，宿主一重启就回到 config 默认值。
 * 现在设置写在 state.settings，随 teams.json 一起落盘。
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRuntime } from '../lib/runtime.js';
import { createApi } from '../lib/tools.js';
import * as settings from '../lib/core/settings.js';
import { createState, createTeam } from '../lib/core/model.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'ct-set-'));

test('toggle 之后值写进 state.settings', async () => {
  const state = createState();
  const { api, userSettings } = createApi({
    state,
    config: { settings: settings.defaultSettings(), softLimit: 800, newTeamDefaultMode: 'hub' },
  });
  assert.equal(userSettings.autoApprove, false);
  await api.conv_teams_settings({ toggle: 'autoApprove' });
  assert.equal(userSettings.autoApprove, true);
  assert.equal(state.settings.autoApprove, true, 'state 里要有，否则重启就丢');
});

test('重启后设置还在（走真实落盘 + 重新加载）', async () => {
  const dir = tmp();
  const r1 = createRuntime({ config: { stateDir: '.dshct', settings: {} }, cwd: dir });
  createTeam(r1.state, { name: '落地队' });
  await r1.api.conv_teams_settings({ set: { autoApprove: true, approvalFallback: 'human', approvalTimeoutMs: 30000 } });
  r1.persist();

  const r2 = createRuntime({ config: { stateDir: '.dshct', settings: {} }, cwd: dir });
  assert.equal(r2.userSettings().autoApprove, true, '开关要活过来');
  assert.equal(r2.userSettings().approvalFallback, 'human');
  assert.equal(r2.userSettings().approvalTimeoutMs, 30000);
  assert.equal(r2.state.teams.length, 1, '团队本身也不该丢');
});

test('非法取值写不进去（HTTP 层来的垃圾不能污染设置）', async () => {
  const state = createState();
  const { api } = createApi({ state, config: { settings: settings.defaultSettings(), softLimit: 800, newTeamDefaultMode: 'hub' } });
  await api.conv_teams_settings({ set: { approvalFallback: 'whatever', approvalTimeoutMs: -1, autoApprove: 'yes' } });
  assert.equal(state.settings.approvalFallback, 'reject', '非法兜底策略回落默认');
  assert.equal(typeof state.settings.approvalTimeoutMs, 'number');
  assert.notEqual(state.settings.autoApprove, true, '字符串不能当布尔');
});

test('超时下限 5s、上限 10min', () => {
  const r = settings.resolve({ approvalTimeoutMs: 100 });
  assert.equal(r.approvalTimeoutMs, 120000, '太小的值按默认');
  const big = settings.resolve({ approvalTimeoutMs: 99999999 });
  assert.equal(big.approvalTimeoutMs, 600000, '超大的值被夹到 10 分钟');
});

test('审批记录进快照，UI 才看得见', async () => {
  const state = createState();
  state.approvals.push({ id: 'a1', status: 'allowed', decision: 'allow', convName: '前端', toolName: 'write' });
  const { api } = createApi({ state, config: { settings: settings.defaultSettings(), softLimit: 800, newTeamDefaultMode: 'hub' } });
  const snap = await api.conv_teams_snapshot({});
  assert.equal(snap.approvals.length, 1);
  assert.equal(snap.approvals[0].convName, '前端');
});

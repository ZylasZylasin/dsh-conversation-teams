/**
 * 0.19.0 回归测试：
 *  1) 用户设置冗余落盘：autoApprove 能独立于 teams.json 保存并从冗余文件恢复（问题二）；
 *  2) conv_teams_ack 接受 replyTo 并按它关联原消息，二者都不填明确报错（问题三）；
 *  3) 审批 answerer 用 global+prepend 注册，能进入宿主 agent-scoped waterfall（问题一）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import * as store from '../lib/core/store.js';
import { createApi } from '../lib/tools.js';
import { createState, recordOutbox } from '../lib/core/model.js';

/* ---------- 问题二：设置冗余 ---------- */

test('settings.json 能独立保存并在 teams.json 丢失时恢复 autoApprove', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshct-v19-'));
  try {
    const sf = store.settingsFile(dir, '.dsh-conversation-teams');
    const saved = store.saveSettings(sf, { autoApprove: true, approvalFallback: 'reject' });
    assert.equal(saved, true);
    const loaded = store.loadSettings(sf);
    assert.equal(loaded.autoApprove, true);
    assert.equal(loaded.approvalFallback, 'reject');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createPersister 的 onWrite 钩子在落盘成功时同步用户设置', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dshct-v19-'));
  try {
    const tf = store.stateFile(dir, '.dsh-conversation-teams');
    const sf = store.settingsFile(dir, '.dsh-conversation-teams');
    const state = createState();
    state.settings = { autoApprove: true };
    let written = null;
    const p = store.createPersister(tf, () => state, null, null, (s) => {
      written = s.settings;
      store.saveSettings(sf, s.settings || {});
    });
    assert.equal(p.touch(), true);
    assert.deepEqual(written, { autoApprove: true });
    assert.equal(store.loadSettings(sf).autoApprove, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 问题三：ack replyTo ---------- */

function ackFixture() {
  const state = createState();
  recordOutbox(state, {
    messageId: 'msg-orig-1', teamId: 't1', teamName: '测试组',
    from: 'a', fromName: '主', to: 'b', toName: '乙',
    text: '原始派活', status: 'delivered', segments: [],
  });
  const { api } = createApi({ state, config: { settings: {} } });
  return { state, api };
}

test('conv_teams_ack 用 replyTo 关联原消息并返回 linkedBy', async () => {
  const { state, api } = ackFixture();
  const r = await api.conv_teams_ack({ replyTo: 'msg-orig-1', status: 'done', note: '已处理' }, { channel: 'agent' });
  assert.equal(r.ok, true);
  assert.equal(r.linkedBy, 'replyTo');
  assert.equal(r.messageId, 'msg-orig-1');
  assert.equal(r.ackStatus, 'done');
  assert.equal(state.outbox[0].ackStatus, 'done');
});

test('conv_teams_ack 二者都不填时明确报错，不再假成功', async () => {
  const { api } = ackFixture();
  const r = await api.conv_teams_ack({ status: 'done' }, { channel: 'agent' });
  assert.equal(r.ok, false);
  assert.match(r.reason, /messageId 与 replyTo 至少要填一个/);
});

test('conv_teams_ack messageId 仍兼容（linkedBy=messageId）', async () => {
  const { api } = ackFixture();
  const r = await api.conv_teams_ack({ messageId: 'msg-orig-1', status: 'received' }, { channel: 'agent' });
  assert.equal(r.ok, true);
  assert.equal(r.linkedBy, 'messageId');
});

/* ---------- 问题一：answerer 注册特征（源码级） ---------- */

test('审批 answerer 用 global+prepend 注册，且在多路径抠 agentId', () => {
  const src = readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8');
  assert.match(src, /onEvent\.call\(ctx,\s*'approval\/request'/, 'answerer 应挂在 approval/request');
  assert.match(src, /\{\s*global:\s*true,\s*prepend:\s*true\s*\}/, '必须用 global+prepend 注册才能进入 agent-scoped waterfall');
  assert.match(src, /req\?\.agent\?\.sessionId/, 'agentId 需多路径兼容');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { loadDsh } from './dsh-runtime.js';
import { defaultConfig } from '../lib/roles.js';

test('DSH 主对话仅创建一次，关闭记忆也能回访，重载后可启用确认记忆并暂停', {
  skip: !process.env.FISH_CONSOLE_DSH_MODULES, timeout: 65000,
}, async t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-home-native-')));
  process.env.DSH_HOME = dir; process.env.DSH_PROFILE = 'desktop';
  const [{ Context, Service }, { AgentRegistry }, { AgentLoop }, { SessionStore }, { SessionProjectionRegistry },
    { SystemPrompt }, { ToolRuntime }, { NativeToolExecutor }, { LlmRuntime, LlmAdapter }, { SessionController },
    { SessionQueryError }, { SessionTitleService }] = await Promise.all(['cordis', 'dsh-agent', 'dsh-agent-loop',
    'dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native',
    'dsh-llm', 'dsh-api-session-controller', 'dsh-session-query', 'dsh-session-title'].map(loadDsh));
  const ctx = new Context(), model = { provider: 'deepseek-account', model: 'deepseek-flash' };
  t.after(async () => { await ctx.fiber.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  const agents = new AgentRegistry(ctx);
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); new SystemPrompt(ctx, {}); new LlmRuntime(ctx);
  const tools = new ToolRuntime(ctx, {}); tools.setExecutor(new NativeToolExecutor(ctx));
  const loop = new AgentLoop(ctx, AgentLoop.Config({ agents: [], maxParallelToolCalls: 1 }));
  await agents[Service.init]?.(); await loop[Service.init]?.();
  const history = 'session-existing-user-chat';
  const workspace = { id: 'workspace-fish', path: dir, title: '聊天日志', sessionIds: [history],
    async attachSession(id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id); } };
  const nextWorkspace = { ...workspace, id: 'workspace-two', title: '日常', path: path.join(dir, 'daily'), sessionIds: [] };
  fs.mkdirSync(nextWorkspace.path);
  const registry = { list: () => [workspace, nextWorkspace], get: id => [workspace, nextWorkspace].find(w => w.id === id), archivedSessionIds: [] };
  const routes = new Map();
  ctx.provide('workspaceRegistry', registry);
  ctx.provide('webServer', { register(r) { routes.set(r.path, r.handler); return () => routes.delete(r.path); } });
  ctx.provide('typert', { resources: { register() {} }, lookups: { configure() {} }, contexts: { configureHost() {} } });
  ctx.provide('fileUploads', { registerAgentResolver: () => () => {} });
  ctx.provide('agentDefaultModel', { currentSelection: () => model });
  ctx.provide('sessionQuery', { listSessions: async () => agents.list().map(a => ({ header: a.session.header })),
    async observeSession() { throw new SessionQueryError('new session', 'SESSION_QUERY_SESSION_NOT_FOUND'); } });
  const titles = new SessionTitleService(ctx, { fallbackMaxWords: 10, fallbackMaxBytes: 80, maxTitleBytes: 200 });
  await titles[Service.init]();
  const sessions = new SessionController(ctx, { nativeOpen: false });
  await sessions[Service.init]();
  const outside = await loop.create(history, model, { cwd: dir });
  const packets = [];
  class Local extends LlmAdapter {
    async *stream(opts) {
      packets.push(opts);
      const text = opts.messages.some(m => m.id === 'outreach-topic') ? '今天想画一条什么颜色的小鱼？' : '我们接着聊。';
      yield { type: 'block-start', index: 0, blockType: 'text' }; yield { type: 'text-delta', index: 0, text };
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }; yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }
  ctx.llm.registerAdapter(['deepseek-account'], new Local());
  const plugin = await import('../lib/host.js');
  let fork;
  const mount = () => new Promise((resolve, reject) => {
    fork = ctx.plugin({ name: 'fish-console', inject: plugin.inject, apply(child) {
      try { plugin.apply(child); resolve(); } catch (e) { reject(e); throw e; }
    } });
  });
  async function api(name, body, expected = 200) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    req.method = body ? 'POST' : 'GET'; req.socket = { remoteAddress: '127.0.0.1' };
    req.headers = { host: 'localhost:1', 'content-type': 'application/json' };
    let code, value;
    await routes.get('/fish-console/' + name)(req, { writeHead(n) { code = n; }, end(s) { value = JSON.parse(s); } });
    assert.equal(code, expected, JSON.stringify(value)); return value;
  }
  const response = a => a.session.log.findLast(e => e.type === 'assistant/message')?.data.message.content[0]?.text;
  async function say(a, text) {
    a.followup({ role: 'user', id: crypto.randomUUID(), source: { kind: 'user' }, content: [{ type: 'text', text }] });
    await a.whenIdle(); return response(a);
  }
  await mount();
  const original = await api('config');
  assert.equal(original.companion.status, 'new'); assert.equal(original.workspaces[0].id, workspace.id);
  assert.deepEqual(original.config, defaultConfig());
  const open = { action: 'activate', workspaceId: workspace.id, roleId: 'role-default', revision: 0 };
  const [a, b] = await Promise.all([api('companion', open), api('companion', open)]);
  const room = a.companion; assert.deepEqual(b.companion, room); assert.equal(room.status, 'active');
  const person = agents.get(room.nativeId), sid = room.nativeId.slice(8);
  assert.deepEqual(workspace.sessionIds, [history, person.id]);
  assert.ok(person.session.log.some(e => e.type === 'session/title' && e.data.title === '与小肥鱼聊天'));
  assert.equal((await api('config')).sessions.find(s => s.nativeId === history).roleId, null);
  assert.equal((await api('memory')).status.enabled, false);
  assert.equal((await api('screen')).config.enabled, false);
  const { config } = await api('proactive');
  assert.equal(config.sessionId, sid);
  const on = await api('proactive', { ...config, action: 'settings', enabled: true, sessionId: history, start: '00:00', end: '00:00' });
  assert.equal(on.config.sessionId, sid); assert.equal(on.valid, true);
  assert.match(await say(person, '五秒后问我，画好了吗？'), /约好了/);
  const limit = Date.now() + 27000;
  while (response(person) !== '画好了吗？' && Date.now() < limit) await new Promise(r => setTimeout(r, 150));
  await person.whenIdle(); assert.equal(response(person), '画好了吗？'); assert.equal(response(outside), undefined);
  await fork.dispose(); await mount();
  assert.equal((await api('companion')).companion.nativeId, room.nativeId);
  assert.equal((await api('proactive')).valid, true); assert.equal((await api('proactive')).questions[0].status, 'sent');
  await say(person, '画好了。'); assert.ok(packets.at(-1).messages.some(m => m.content[0]?.text === '画好了吗？'));
  assert.equal((await api('proactive')).questions.length, 0);
  const memory = await api('memory');
  const saved = await api('memory/config', { baseRevision: memory.baseRevision, config: { ...memory.config, enabled: true, companionEnabled: true } });
  assert.deepEqual(saved.config.bindings.map(b => b.sessionId), [sid]);
  const receipt = await say(person, '新增记忆 兴趣爱好 绘制彩铅小动物');
  const confirmation = receipt?.match(/确认保存 [0-9a-f-]{36}/u)?.[0]; assert.ok(confirmation, receipt);
  assert.match(await say(person, confirmation), /已保存至全局记忆/);
  assert.match(await say(person, '查看兴趣爱好'), /彩铅小动物/);
  assert.doesNotMatch(await say(outside, '查看兴趣爱好'), /彩铅小动物/);
  assert.match(await say(person, '三分钟后问我，再画一张吗？'), /约好了/);
  const moved = (await api('companion', { ...open, workspaceId: nextWorkspace.id, revision: room.revision })).companion;
  assert.equal(moved.status, 'active'); assert.equal((await api('proactive')).questions.length, 0);
  const second = agents.get(moved.nativeId);
  assert.match(await say(second, '查看兴趣爱好'), /彩铅小动物/);
  assert.deepEqual((await api('memory')).config.bindings.map(b => b.sessionId), [sid, moved.nativeId.slice(8)]);
  assert.match(await say(second, '三分钟后问我，再画一张吗？'), /约好了/);
  const paused = await api('companion', { action: 'pause', revision: moved.revision });
  assert.equal(paused.companion.status, 'paused'); assert.equal((await api('proactive')).valid, false);
  const resumed = await api('companion', { ...open, revision: paused.companion.revision });
  assert.equal(resumed.companion.nativeId, room.nativeId); assert.equal((await api('proactive')).questions.length, 0);
  assert.deepEqual(workspace.sessionIds, [history, room.nativeId]);
});

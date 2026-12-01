import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { defaultConfig } from '../lib/roles.js';
import { registerConsoleMemory } from '../lib/memory/host.js';
import { registerMemoryAdmin } from '../lib/memory/admin.js';
import { createMemoryStore } from '../lib/memory/client.js';
import { semanticModelKey } from '../lib/memory/semantic.js';

async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-semantic-http-')));
  const profile = 'semantic-host-test', routes = new Map(), hooks = new Map(), contexts = new Map(), definitions = new Map(), effects = [];
  const calls = [], held = []; let holdNext = false, dimensions = 2;
  const server = http.createServer(async (req, res) => {
    try {
      if (req.url === '/api/embed') {
        const body = await readBody(req); calls.push(body);
        if (holdNext) { holdNext = false; await new Promise(resolve => held.push(resolve)); }
        const vector = text => {
          const base = /意大利面|午餐吃什么/.test(text) ? [1, 0] : [0, 1];
          return dimensions === 2 ? base : [...base, 0.2];
        };
        return respond(res, 200, { model: body.model, embeddings: body.input.map(vector) });
      }
      const handler = routes.get(req.url);
      if (!handler) return respond(res, 404, { ok: false });
      await handler(req, res);
    } catch (error) { respond(res, error.httpStatus || 400, { ok: false, error: error.message }); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  async function readBody(req) { let text = ''; for await (const part of req) { text += part; if (text.length > 1048576) throw new Error('test request limit'); } return JSON.parse(text || '{}'); }
  function respond(res, status, data) { if (res.destroyed) return; res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); }
  const config = defaultConfig(); config.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
  config.roles[0].privateChat = { ...config.roles[0].privateChat, enabled: true, localSessions: ['companion'] };
  const agents = ['companion', 'work'].map(id => ({ id, session: { id, header: { cwd: home } }, phase: { kind: 'running', turn: 0 } }));
  const sessions = agents.map(agent => ({ id: agent.id, workspace: home, live: true }));
  const catalog = { sessions, lookup: id => sessions.find(row => row.id === id), isLive: agent => agents.includes(agent) };
  const ctx = { agents: { list: () => agents },
    on(name, listener) { if (!hooks.has(name)) hooks.set(name, new Set()); hooks.get(name).add(listener); return () => hooks.get(name).delete(listener); },
    effect(operation) { const cleanup = operation(); effects.push(cleanup); return cleanup; },
    systemPrompt: { context(value) { contexts.set(value.name, value); return () => contexts.delete(value.name); } },
    tools: { register(definition) { definitions.set(definition.name, definition); return () => definitions.delete(definition.name); }, guard: () => () => {} },
  };
  const memory = registerConsoleMemory(ctx, { home, profile, getConfig: () => config, getCatalog: () => catalog,
    privateRuntime: { async verify() {}, current: () => ({ channel: 'local' }) } });
  registerMemoryAdmin(memory, (endpoint, handler) => routes.set(endpoint, handler), readBody, respond);
  routes.set('/fish-console/memory/status', (_req, res) => respond(res, 200, { ok: true, ...memory.status() }));
  t.after(async () => {
    while (held.length) held.shift()();
    await memory.dispose();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });
  async function request(endpoint, body, expectedStatus = 200) {
    const response = await fetch(origin + '/fish-console/memory' + endpoint, { method: body === undefined ? 'GET' : 'POST',
      headers: { origin, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json(); assert.equal(response.status, expectedStatus, JSON.stringify({ endpoint, value })); return value;
  }
  const settings = { enabled: true, endpoint: origin, model: 'synthetic-chinese', allowRemote: false, minScore: 0.35 };
  const current = await request('');
  const configured = await request('/config', { baseRevision: current.baseRevision, config: { version: 1, enabled: true,
    semantic: settings, bindings: ['companion', 'work'].map(kind => ({ sessionId: kind, kind, roleId: 'role-default', principalId: 'owner', spaceId: kind + '-space', workspace: home })) } });
  const spaces = Object.fromEntries(configured.spaces.map(row => [row.kind, row.id]));
  async function waitFor(predicate) {
    const until = Date.now() + 4000;
    while (Date.now() < until) { const status = memory.status(); if (predicate(status)) return status; await new Promise(resolve => setTimeout(resolve, 5)); }
    assert.fail('semantic operation did not settle: ' + JSON.stringify(memory.status()));
  }
  async function recall(kind, query) {
    const agent = agents.find(row => row.id === kind); agent.phase.turn++;
    const payload = { agent, turn: agent.phase.turn, message: { id: kind + '-' + agent.phase.turn, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: query }] } };
    for (const listener of hooks.get('agent/inbox/claimed') || []) listener(payload);
    const assembly = { contexts: [...contexts.values()].map(row => ({ name: row.name, text: row.text({ agent }), interpolate: false })), sections: [] };
    const listeners = [...hooks.get('system-prompt/assemble') || []]; let index = 0;
    const next = async () => index < listeners.length ? listeners[index++](assembly, { agent }, next) : assembly;
    const result = await next(); return result.contexts.map(row => row.text).join('\n');
  }
  return { home, profile, memory, origin, request, configured, settings, spaces, calls, waitFor, recall,
    hold() { holdNext = true; }, release() { while (held.length) held.shift()(); }, setDimensions(value) { dimensions = value; },
    scope: kind => ({ profile, kind, roleId: 'role-default', principalId: 'owner', audience: kind === 'companion' ? 'private' : 'project', spaceId: kind + '-space' }),
    databaseFile: path.join(home, 'fish-console', 'memory', profile, 'memory.sqlite'),
  };
}

test('HTTP settings and consecutive writes schedule real SQLite vectors; runtime recalls Chinese synonyms in the right domain', async t => {
  const f = await fixture(t), baseRevision = f.configured.baseRevision;
  assert.equal(f.configured.config.semantic.enabled, true);
  f.hold();
  await f.request('/remember', { space: f.spaces.companion, baseRevision, requestId: 'semantic-first-note', text: '今天想吃意大利面' });
  await f.waitFor(() => f.calls.length === 1);
  await f.request('/remember', { space: f.spaces.companion, baseRevision, requestId: 'semantic-second-note', text: '希望周末去徒步' });
  f.release();
  await f.waitFor(status => status.semantic.indexed >= 2 && status.semantic.indexing === 0 && status.semantic.pendingRequests === 0);
  assert.ok(f.calls.some(call => call.input.includes('希望周末去徒步')), '运行中第二次管理写入也须补建向量');
  assert.match(await f.recall('companion', '午餐吃什么'), /今天想吃意大利面/);
  assert.doesNotMatch(await f.recall('work', '午餐吃什么'), /今天想吃意大利面/);
  assert.equal((await f.request('/records', { space: f.spaces.companion, query: '午餐吃什么' })).total, 0, '该测试的语义命中无 FTS 词面重叠');
  const indexed = await f.request('/semantic/index', { space: f.spaces.companion, baseRevision });
  assert.equal(indexed.failed, 0, '手动补建limit100应在存储接口范围内');
});

test('explicit rebuild clears vectors and releases old model dimensions; reindex same tag accepts new dimensions', async t => {
  const f = await fixture(t), baseRevision = f.configured.baseRevision;
  await f.request('/remember', { space: f.spaces.companion, baseRevision, requestId: 'semantic-rebuild-note', text: '今天想吃意大利面' });
  await f.waitFor(status => status.semantic.indexed === 1 && status.semantic.indexing === 0);
  const observer = createMemoryStore({ file: f.databaseFile });
  try {
    const modelKey = semanticModelKey(f.settings);
    assert.equal((await observer.vectorSearch({ scope: f.scope('companion'), modelKey, vector: [1, 0], minScore: 0.35 })).length, 1);
    const before = f.calls.length;
    await f.request('/indexes/rebuild', { space: f.spaces.companion, baseRevision });
    assert.equal((await observer.vectorSearch({ scope: f.scope('companion'), modelKey, vector: [1, 0], minScore: 0.35 })).length, 0);
    assert.equal(f.calls.length, before, '重建派生索引不会暗中重新调用模型');
    f.setDimensions(3);
    const indexed = await f.request('/semantic/index', { space: f.spaces.companion, baseRevision });
    assert.equal(indexed.indexed, 1); assert.equal(indexed.failed, 0);
    assert.equal((await observer.vectorSearch({ scope: f.scope('companion'), modelKey, vector: [1, 0, 0.2], minScore: 0.35 })).length, 1);
    assert.match(await f.recall('companion', '午餐吃什么'), /今天想吃意大利面/);
  } finally { await observer.close(); }
});

test('config cancellation discards pending vectors and the master switch prevents further embedding traffic', async t => {
  const f = await fixture(t); let configured = f.configured;
  f.hold();
  await f.request('/remember', { space: f.spaces.companion, baseRevision: configured.baseRevision, requestId: 'semantic-cancelled-note', text: '今天想吃意大利面' });
  await f.waitFor(() => f.calls.length === 1);
  configured = await f.request('/config', { baseRevision: configured.baseRevision, config: { ...configured.config, enabled: false } });
  f.release();
  await f.waitFor(status => !status.semantic.enabled && (status.semantic.indexing || 0) === 0 && (status.semantic.pendingRequests || 0) === 0);
  const observer = createMemoryStore({ file: f.databaseFile });
  try {
    assert.equal((await observer.embeddingCandidates({ scope: f.scope('companion'), modelKey: semanticModelKey(f.settings) })).length, 1, '取消的模型响应不能落盘');
  } finally { await observer.close(); }
  const before = f.calls.length;
  await f.request('/remember', { space: f.spaces.companion, baseRevision: configured.baseRevision, requestId: 'semantic-disabled-note', text: '关闭总开关后管理记录仍可保存' });
  await f.request('/semantic/index', { space: f.spaces.companion, baseRevision: configured.baseRevision }, 400);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.calls.length, before, '关闭总开关后不得通过后台管理写入发送文本到embedding');
});

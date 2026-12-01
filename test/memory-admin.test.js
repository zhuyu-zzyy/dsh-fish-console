import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { defaultConfig } from '../lib/roles.js';
import { createMemoryStore } from '../lib/memory/client.js';
import { DatabaseSync } from 'node:sqlite';

let sequence = 0;
async function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-admin-')));
  const previous = process.env.DSH_HOME, previousProfile = process.env.DSH_PROFILE;
  process.env.DSH_HOME = home; process.env.DSH_PROFILE = 'test';
  const config = defaultConfig();
  config.bindings.workspaces = [{ workspace: home, roleId: 'role-default' }];
  config.roles[0].privateChat.enabled = true; config.roles[0].privateChat.localSessions = ['companion'];
  fs.mkdirSync(path.join(home, 'fish-console')); fs.writeFileSync(path.join(home, 'fish-console/config.json'), JSON.stringify(config));
  const oldMemory = path.join(home, 'fish-memory.json'); fs.writeFileSync(oldMemory, '{"sentinel":"unchanged-old-data"}');
  const routes = new Map(), hooks = new Map(), effects = [], definitions = new Map();
  const agents = ['companion', 'work'].map(id => ({ id, session: { id, header: { id, cwd: home } } }));
  const on = (name, fn) => { const bucket = hooks.get(name) || new Set(); bucket.add(fn); hooks.set(name, bucket); return () => bucket.delete(fn); };
  const ctx = { on, effect: fn => { const dispose = fn(); effects.push(dispose); return dispose; },
    agents: { list: () => agents, currentInitiator: () => agents[0], withoutInitiator: action => action() },
    tools: { schemas: () => [...definitions.values()], guard: () => () => {}, register: def => { definitions.set(def.name, def); return () => definitions.delete(def.name); } },
    systemPrompt: { assemble() {}, context: () => () => {} }, llm: { stream() {} },
    workspaceRegistry: { list: () => [{ path: home, sessionIds: ['companion', 'work'] }] },
    webServer: { register: row => { routes.set(row.path, row.handler); return () => routes.delete(row.path); } } };
  const { apply } = await import('../lib/host.js?memory-admin=' + ++sequence); apply(ctx);
  t.after(async () => {
    for (const dispose of effects.reverse()) await dispose?.();
    assert.equal(fs.readFileSync(oldMemory, 'utf8'), '{"sentinel":"unchanged-old-data"}');
    previous === undefined ? delete process.env.DSH_HOME : (process.env.DSH_HOME = previous);
    previousProfile === undefined ? delete process.env.DSH_PROFILE : (process.env.DSH_PROFILE = previousProfile);
    fs.rmSync(home, { recursive: true, force: true });
  });
  async function request(endpoint, body, options = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = options.method || (body === undefined ? 'GET' : 'POST');
    req.headers = { host: 'localhost:1', origin: 'http://localhost:1', 'content-type': 'application/json', ...options.headers };
    req.socket = { remoteAddress: options.remoteAddress || '127.0.0.1' };
    let code, value;
    await routes.get('/fish-console/memory' + endpoint)(req, { writeHead: status => { code = status; }, end: text => { value = JSON.parse(text); } });
    return { code, value };
  }
  const binding = kind => ({ sessionId: kind, kind, roleId: 'role-default', principalId: 'synthetic-person', spaceId: kind + '-space', workspace: home });
  async function configure(enabled = false) {
    const initial = await request('');
    return request('/config', { baseRevision: initial.value.baseRevision, config: { version: 1, enabled, bindings: [binding('companion'), binding('work')] } });
  }
  const file = path.join(home, 'fish-console/memory/test/config.json'), db = path.join(home, 'fish-console/memory/test/memory.sqlite');
  return { home, file, db, request, configure, binding, definitions, hooks, agents, ctx };
}

test('management overview is default-off and does not create storage; routes reject remote/cross-origin/malformed writes', async t => {
  const f = await fixture(t), read = await f.request('');
  assert.equal(read.code, 200); assert.equal(read.value.config.enabled, false); assert.deepEqual(read.value.spaces, []);
  assert.equal(read.value.candidates.length, 2); assert.equal([...f.definitions.keys()].filter(name => name.startsWith('fish_memory_')).length, 0);
  assert.equal(fs.existsSync(path.dirname(f.file)), false);
  assert.equal((await f.request('', undefined, { remoteAddress: '192.0.2.5' })).code, 403);
  assert.equal((await f.request('', undefined, { headers: { host: 'attacker.example' } })).code, 403);
  assert.equal((await f.request('/config', {}, { headers: { origin: 'https://attacker.example' } })).code, 403);
  assert.equal((await f.request('/config', {}, { headers: { 'content-type': 'text/plain' } })).code, 415);
  assert.equal((await f.request('/records')).code, 405);
  assert.equal((await f.request('/config', { config: read.value.config, baseRevision: 'stale' })).code, 409);
});

test('both spaces can be managed while recall is off: manual idempotent writes, Chinese search, CAS pin/delete and restart', async t => {
  const f = await fixture(t), configured = await f.configure();
  assert.equal(configured.code, 200, JSON.stringify(configured));
  assert.equal(fs.existsSync(f.db), false, 'disabled config saves do not open SQLite');
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), configured.value.config);
  const companion = configured.value.spaces.find(row => row.kind === 'companion').id, work = configured.value.spaces.find(row => row.kind === 'work').id;
  const baseRevision = configured.value.baseRevision;
  assert.deepEqual((await f.request('/records', { space: companion })).value.records, []);
  assert.equal(fs.existsSync(f.db), false);
  const body = { space: companion, baseRevision, requestId: 'manual-repeat-001', text: '喜欢桂花乌龙茶，少糖', kind: 'preference', occurredAt: '2025-11-01' };
  const saved = await f.request('/remember', body);
  assert.equal(saved.code, 200, JSON.stringify(saved));
  assert.equal(saved.value.memory.source.kind, 'manual');
  assert.equal((await f.request('/remember', body)).value.memory.id, saved.value.memory.id);
  assert.equal((await f.request('/records', { space: work, query: '桂花乌龙茶' })).value.total, 0);
  assert.equal((await f.request('/records', { space: companion, query: '桂花乌龙茶' })).value.total, 1);
  const workRow = await f.request('/remember', { ...body, space: work, text: '项目容器需要离线打包', kind: 'task' });
  assert.equal(workRow.code, 200);
  const pin = { space: companion, baseRevision, id: saved.value.memory.id, pinned: true, expectedRevision: 1 };
  const pinned = await f.request('/pin', pin);
  assert.equal(pinned.code, 200); assert.equal(pinned.value.memory.pinned, true); assert.equal(pinned.value.memory.revision, 2);
  assert.equal((await f.request('/pin', pin)).code, 409);
  assert.equal((await f.request('/pin', { ...pin, space: work })).code, 404);
  assert.equal((await f.request('/remember', { ...body, scope: {} })).code, 400);
  assert.equal((await f.request('/forget', { space: companion, baseRevision, id: pin.id, expectedRevision: 1 })).code, 409);
  assert.equal((await f.request('/forget', { space: companion, baseRevision, id: pin.id, expectedRevision: 2 })).code, 200);
  assert.equal((await f.request('/remember', body)).code, 409, 'deleted source cannot be replayed');
  assert.equal((await f.request('/records', { space: companion })).value.total, 0);
  const reopened = createMemoryStore({ file: f.db });
  try {
    const scope = { profile: 'test', kind: 'work', roleId: 'role-default', principalId: 'synthetic-person', audience: 'project', spaceId: 'work-space' };
    assert.equal((await reopened.list({ scope })).records[0].text, '项目容器需要离线打包');
  } finally { await reopened.close(); }
});

test('configuration validates candidates, uses disk CAS, and enables without reloading the plugin', async t => {
  const f = await fixture(t), initial = (await f.request('')).value;
  const config = { version: 1, enabled: false, bindings: [f.binding('work')] };
  assert.equal((await f.request('/config', { baseRevision: initial.baseRevision, config: { ...config, bindings: [{ ...f.binding('work'), sessionId: 'unknown' }] } })).code, 400);
  assert.equal((await f.request('/config', { baseRevision: initial.baseRevision, config: { ...config, bindings: [{ ...f.binding('work'), kind: 'companion' }] } })).code, 400);
  const saved = await f.request('/config', { baseRevision: initial.baseRevision, config });
  assert.equal(saved.code, 200);
  const disk = { ...config, bindings: [{ ...f.binding('work'), spaceId: 'external-change' }] };
  fs.writeFileSync(f.file, JSON.stringify(disk));
  assert.equal((await f.request('/config', { baseRevision: saved.value.baseRevision, config: { ...config, enabled: true } })).code, 409);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), disk);
  const refreshed = await f.request('');
  const enabled = await f.request('/config', { baseRevision: refreshed.value.baseRevision, config: { ...disk, enabled: true } });
  assert.equal(enabled.code, 200, JSON.stringify(enabled));
  assert.equal([...f.definitions.keys()].filter(name => name.startsWith('fish_memory_')).length, 3);
  assert.equal(JSON.parse(fs.readFileSync(f.file)).enabled, true);
  assert.ok(fs.readdirSync(path.join(path.dirname(f.file), 'backups')).length);
});

test('management cannot reassign a previously exposed session to another principal', async t => {
  const f = await fixture(t), enabled = await f.configure(true);
  assert.equal(enabled.code, 200);
  const store = createMemoryStore({ file: f.db });
  try {
    await store.bindSession({ profile: 'test', sessionId: 'work', scope: { profile: 'test', kind: 'work', roleId: 'role-default', principalId: 'synthetic-person', audience: 'project', spaceId: 'work-space' } });
    const changed = structuredClone(enabled.value.config); changed.bindings[1].principalId = 'new-person';
    const rejected = await f.request('/config', { baseRevision: enabled.value.baseRevision, config: changed });
    assert.equal(rejected.code, 409); assert.match(rejected.value.error, /新建会话/);
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), enabled.value.config);
  } finally { await store.close(); }
});

test('failed activation does not persist enabled or retain a closed Worker, and can be retried', async t => {
  const f = await fixture(t), register = f.ctx.tools.register;
  f.ctx.tools.register = definition => {
    if (definition.name.startsWith('fish_memory_')) throw new Error('synthetic registration failure');
    return register(definition);
  };
  assert.equal((await f.configure(true)).code, 503);
  assert.equal(fs.existsSync(f.file), false, 'enabled was never persisted');
  const status = (await f.request('/status')).value;
  assert.equal(status.state, 'unavailable'); assert.equal(status.enabled, false);
  f.ctx.tools.register = register;
  const retry = await f.configure(true);
  assert.equal(retry.code, 200, JSON.stringify(retry));
  assert.equal(retry.value.status.state, 'ready');
  assert.equal(JSON.parse(fs.readFileSync(f.file)).enabled, true);
});

test('config save cannot race an outstanding SQLite write and report a committed note as unsaved', async t => {
  const f = await fixture(t), enabled = (await f.configure(true)).value;
  const space = enabled.spaces.find(row => row.kind === 'work').id;
  const blocker = new DatabaseSync(f.db); blocker.exec('BEGIN IMMEDIATE');
  let writing;
  try {
    writing = f.request('/remember', { space, baseRevision: enabled.baseRevision, requestId: 'pending-write-001', text: '并发测试记录，事务提交后应报告已保存' });
    await new Promise(resolve => setImmediate(resolve));
    const changed = await f.request('/config', { baseRevision: enabled.baseRevision, config: { ...enabled.config, enabled: false } });
    assert.equal(changed.code, 409); assert.match(changed.value.error, /正在保存记忆/);
    assert.equal(JSON.parse(fs.readFileSync(f.file)).enabled, true);
  } finally { blocker.exec('ROLLBACK'); blocker.close(); }
  const saved = await writing;
  assert.equal(saved.code, 200);
  assert.equal((await f.request('/records', { space })).value.total, 1);
});

test('reviewed imports use frozen space-bound previews, idempotent transactions and cannot revive deleted sources', async t => {
  const f = await fixture(t), overview = (await f.configure()).value;
  const [space, other] = overview.spaces.map(row => row.id), baseRevision = overview.baseRevision;
  const previewInput = { space, sourceKey: 'synthetic-legacy', payload: { version: 2, memories: [
    { id: 'a', text: '喜欢无糖乌龙茶', createdAt: '2026-01-01T00:00:00Z' }, { id: 'b', text: '旧的茶偏好', 已被取代: true }], deleted: [] } };
  const preview = await f.request('/import/preview', previewInput);
  assert.equal(preview.code, 200); assert.equal(preview.value.count, 1); assert.equal(fs.existsSync(f.db), false);
  const commit = { space, baseRevision, previewId: preview.value.previewId };
  assert.equal((await f.request('/import/commit', { ...commit, space: other })).code, 409);
  assert.equal((await f.request('/import/commit', { ...commit, records: [] })).code, 400);
  const result = await f.request('/import/commit', commit);
  assert.equal(result.code, 200, JSON.stringify(result)); assert.equal(result.value.imported, 1);
  assert.equal((await f.request('/import/commit', commit)).value.duplicates, 1);
  const memory = (await f.request('/records', { space })).value.records[0];
  assert.equal(memory.source.recordedAt, '2026-01-01T00:00:00Z'); assert.equal(memory.occurredAt, null);
  await f.request('/forget', { space, baseRevision, id: memory.id, expectedRevision: memory.revision });
  assert.equal((await f.request('/import/commit', commit)).code, 409);
  const changed = await f.request('/config', { baseRevision, config: { ...overview.config, extraction: { enabled: false } } });
  assert.equal(changed.code, 200);
  assert.equal((await f.request('/import/commit', { ...commit, baseRevision: changed.value.baseRevision })).code, 409);
});

test('manual revisions, completed tasks and date filters remain visible in management with scoped history', async t => {
  const f = await fixture(t), overview = (await f.configure()).value;
  const [space, other] = overview.spaces.map(row => row.id), baseRevision = overview.baseRevision;
  const original = (await f.request('/remember', { space, baseRevision, requestId: 'revision-task-01', text: '容器需要离线打包', kind: 'task', occurredAt: '2026-11-09' })).value.memory;
  assert.equal(original.taskStatus, 'open');
  const input = { space, baseRevision, id: original.id, expectedRevision: original.revision, text: '容器离线打包已验收', taskStatus: 'done' };
  const revised = await f.request('/revise', input);
  assert.equal(revised.code, 200, JSON.stringify(revised)); assert.equal(revised.value.memory.taskStatus, 'done');
  assert.equal((await f.request('/revise', input)).code, 409);
  assert.equal((await f.request('/history', { space: other, id: original.id })).code, 404);
  const history = await f.request('/history', { space, id: original.id });
  assert.equal(history.code, 200); assert.equal(history.value.history.length, 2);
  assert.equal((await f.request('/records', { space, kind: 'task', taskStatus: 'done', occurredFrom: '2026-11-09', occurredTo: '2026-11-09' })).value.total, 1);
  assert.equal((await f.request('/records', { space, occurredFrom: '2026-11-10' })).value.total, 0);
  assert.equal((await f.request('/records', { space, occurredTo: '2026-02-30' })).code, 400);
});

test('pending candidate HTTP review cannot cross spaces and acceptance enters the current record list', async t => {
  const f = await fixture(t), overview = (await f.configure(true)).value;
  const space = overview.spaces.find(row => row.kind === 'work').id, other = overview.spaces.find(row => row.kind === 'companion').id;
  const store = createMemoryStore({ file: f.db });
  const scope = { profile: 'test', kind: 'work', roleId: 'role-default', principalId: 'synthetic-person', audience: 'project', spaceId: 'work-space' };
  try {
    await store.bindSession({ profile: 'test', sessionId: 'work', scope });
    const job = await store.reserveExtraction({ scope, sourceId: 'test-source', sourceSessionId: 'work' });
    await store.finishExtraction({ scope, jobId: job.jobId, state: 'completed', candidates: [{ text: '下周验证离线包', kind: 'task', occurredAt: null, source: { sessionId: 'work', eventId: 'event-test', kind: 'user', excerpt: '下周验证离线包' } }] });
    const candidate = (await f.request('/candidates', { space })).value.candidates[0];
    assert.equal((await f.request('/records', { space })).value.total, 0);
    const body = { space, baseRevision: overview.baseRevision, id: candidate.id, expectedRevision: candidate.revision, decision: 'accept' };
    assert.equal((await f.request('/candidates/review', { ...body, space: other })).code, 404);
    assert.equal((await f.request('/candidates/review', body)).code, 200);
    assert.equal((await f.request('/candidates/review', body)).code, 409);
    assert.equal((await f.request('/records', { space })).value.total, 1);
  } finally { await store.close(); }
});

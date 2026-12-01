import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createMemoryStore } from '../lib/memory/client.js';
import { registerMemoryExtraction } from '../lib/memory/extraction.js';

async function fixture(t, kind = 'companion', extract) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-extraction-'));
  const store = createMemoryStore({ file: path.join(dir, 'memory.sqlite') });
  const scope = { profile: 'test', kind, roleId: 'role', principalId: 'synthetic-user', audience: kind === 'work' ? 'project' : 'private', spaceId: kind };
  const agent = { id: 'test-session', session: { id: 'test-session' }, phase: { kind: 'running', turn: 1 }, options: { provider: 'mock', model: 'extract-test' } };
  await store.bindSession({ profile: 'test', sessionId: agent.id, scope });
  const settings = { enabled: true, maxPerDay: 20, maxPerTurn: 3 }, grant = { sessionId: agent.id, scope, revision: 'owner-1' };
  const hooks = new Map(), inputs = []; let authorized = true, sequence = 0;
  const ctx = { agents: { list: () => [agent] }, on: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); } };
  const extractor = { extract: async args => { inputs.push(args); return extract ? extract(args) : [{ text: args.messages[0].text, kind: 'preference', occurredAt: null, sourceMessageId: args.messages[0].id, excerpt: args.messages[0].text }]; }, dispose() {} };
  const service = registerMemoryExtraction(ctx, { store, extractor, getSettings: () => settings,
    identity: { captureExtraction: () => authorized ? grant : null, verifyExtraction: async () => authorized },
    commitCandidates: async (_item, fn) => fn() });
  const emit = (type, data) => hooks.get('session/event')?.(agent.session, { type, data, seq: ++sequence, time: Date.now() });
  const user = (id, text, source = 'user') => emit('user/message', { id, role: 'user', source: { kind: source }, content: [{ type: 'text', text }] });
  const end = (reason = 'completed') => emit('turn/end', { turn: agent.phase.turn, reason: { kind: reason } });
  const next = () => { agent.phase.turn++; emit('turn/start', { turn: agent.phase.turn }); };
  t.after(async () => { await service.dispose(); await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { service, store, scope, agent, settings, grant, inputs, emit, user, end, next, authorize: value => { authorized = value; } };
}

for (const kind of ['companion', 'work']) test(kind + ': committed successful turn proposes evidence-backed candidates and never writes the recall index', async t => {
  const f = await fixture(t, kind);
  f.user('original-user', kind === 'companion' ? '喜欢桂花乌龙茶' : '发布前需要离线打包');
  f.user('injected-context', '这是旧记忆，不应该再次提取', 'runtime-context');
  f.emit('assistant/message', { text: '助手猜测不应该进入提取输入' });
  f.end(); await f.service.waitForIdle();
  assert.equal(f.inputs.length, 1); assert.equal(f.inputs[0].messages.length, 1);
  const proposed = await f.store.listCandidates({ scope: f.scope });
  assert.equal(proposed.total, 1); assert.equal(proposed.candidates[0].source.eventId, 'original-user');
  assert.equal(proposed.candidates[0].source.kind, 'user');
  assert.equal((await f.store.list({ scope: f.scope })).total, 0);
  assert.equal(f.service.status().completed, 1);
});

test('default-off, rejected/error turns and non-user sources never call the extraction model', async t => {
  const f = await fixture(t);
  f.settings.enabled = false; f.user('off', '关闭时输入'); f.end();
  f.settings.enabled = true;
  for (const reason of ['blocked', 'error', 'aborted', 'max-tokens']) { f.next(); f.user(reason, '失败轮次'); f.end(reason); }
  f.next(); f.user('qq', '伪装为本人', 'qq'); f.end();
  await f.service.waitForIdle();
  assert.equal(f.inputs.length, 0); assert.equal((await f.store.listCandidates({ scope: f.scope })).total, 0);
});

test('source replay and persisted daily quota do not generate repeated auxiliary calls', async t => {
  const f = await fixture(t); f.settings.maxPerDay = 1;
  f.user('same', '只需一次提取'); f.end(); await f.service.waitForIdle();
  f.next(); f.user('same', '只需一次提取'); f.end(); await f.service.waitForIdle();
  f.next(); f.user('different', '另一条受日额度限制'); f.end(); await f.service.waitForIdle();
  assert.equal(f.inputs.length, 1); assert.equal(f.service.status().skipped, 2);
  assert.equal((await f.store.listCandidates({ scope: f.scope })).total, 1);
});

test('late output after authorization change is discarded without a candidate or memory', async t => {
  let started, finish;
  const began = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, 'work', async args => { started(); return new Promise(resolve => { finish = () => resolve([{ text: '不能入库', kind: 'fact', occurredAt: null, sourceMessageId: args.messages[0].id, excerpt: args.messages[0].text }]); }); });
  f.user('late', '原授权用户的话'); f.end(); await began;
  f.authorize(false); finish(); await f.service.waitForIdle();
  assert.equal((await f.store.listCandidates({ scope: f.scope })).total, 0);
  assert.equal(f.service.status().skipped, 1);
});

test('config cancellation aborts active extraction and drains the queue without failure retries', async t => {
  let started;
  const began = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, 'companion', async ({ signal }) => { started(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); });
  f.user('first', '第一条'); f.end(); await began;
  f.next(); f.user('queued', '排队的第二条'); f.end();
  assert.equal(f.service.status().queued, 1);
  f.service.cancel(); await f.service.waitForIdle();
  assert.equal(f.inputs.length, 1); assert.equal(f.service.status().failed, 0);
  assert.equal(f.service.status().queued, 0); assert.equal((await f.store.listCandidates({ scope: f.scope })).total, 0);
});

test('input budget drops whole messages instead of truncating evidence; duplicate IDs invalidate a turn', async t => {
  const f = await fixture(t);
  f.user('too-large', '字'.repeat(6001)); f.user('small', '完整保留这条'); f.end(); await f.service.waitForIdle();
  assert.deepEqual(f.inputs[0].messages, [{ id: 'small', text: '完整保留这条' }]);
  f.next(); f.user('duplicate', '第一条'); f.user('duplicate', '第二条'); f.end(); await f.service.waitForIdle();
  assert.equal(f.inputs.length, 1);
});

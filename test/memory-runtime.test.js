import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerMemoryRuntime } from '../lib/memory/runtime.js';
import { createMemoryStore } from '../lib/memory/client.js';

const scope = (kind = 'companion', spaceId = 'room-a') => ({ profile: 'test', kind, roleId: 'fish', principalId: 'owner', audience: 'local-owner', spaceId });
const identity = (kind, spaceId) => ({ scope: scope(kind, spaceId), revision: 'r1' });
const record = (id, text, extra = {}) => ({ id, text, kind: 'fact', recordedAt: '2026-01-01T00:00:00.000Z', occurredAt: null, ...extra });
function changeBus() {
  const listeners = new Set();
  return {
    onChange(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    emit(phase, operationId, target = scope()) { for (const listener of listeners) listener({ scope: target, phase, operationId }); },
    get count() { return listeners.size; },
  };
}
function fixture(options = {}) {
  const hooks = new Map(), contexts = new Map(), definitions = new Map(), guards = new Set(), effects = [];
  const calls = [], rows = new Map();
  const agent = { id: 'session-a', session: { id: 'session-a', header: {} }, phase: { kind: 'running', turn: 1 } };
  let current = options.identity ?? identity('companion'), enabled = true, bound = false;
  const remove = (collection, entry) => () => collection.delete(entry);
  const ctx = {
    on(name, fn) { if (!hooks.has(name)) hooks.set(name, new Set()); hooks.get(name).add(fn); return remove(hooks.get(name), fn); },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    systemPrompt: { context(value) { contexts.set(value.name, value); return remove(contexts, value.name); } },
    tools: {
      register(definition, options) { definitions.set(definition.name, { definition, options }); return remove(definitions, definition.name); },
      guard(fn) { guards.add(fn); return remove(guards, fn); },
    },
  };
  const store = {
    async recall(input) { calls.push(['recall', input]); return { core: [record('pinned', '喜欢热牛奶', { pinned: true })], matches: [record('ordinary', '项目采用 SQLite 中文检索')] }; },
    async search(input) { calls.push(['search', input]); return [record('found', '中文检索命中')]; },
    async remember(input) { calls.push(['remember', input]); if (!rows.has(input.sourceId)) rows.set(input.sourceId, record('saved', input.text, { ...input, revision: 1 })); return rows.get(input.sourceId); },
    async forget(input) { calls.push(['forget', input]); return { deleted: true, id: input.id }; },
    ...options.store,
  };
  const service = registerMemoryRuntime(ctx, {
    store, eligible: () => current !== null, enabled: () => enabled,
    resolveTurn: async () => { if (enabled && current) { bound = true; return current; } return null; },
    checkTurn: () => enabled ? current : null,
    rejectTurn: async () => bound,
    ...options.runtime,
  });
  async function emit(name, payload) { for (const fn of hooks.get(name) || []) await fn(payload); }
  async function waterfall(name, ...args) {
    const handlers = [...hooks.get(name) || []];
    let index = 0;
    const next = async () => index < handlers.length ? handlers[index++](...args, next) : name === 'agent/pre-step' ? { kind: 'enter', messages: [] } : args[0];
    return next();
  }
  async function claim(text = '牛奶与中文检索', source = 'user', id = 'event-1') {
    await emit('agent/inbox/claimed', { agent, turn: agent.phase.turn, message: { id, role: 'user', source: { kind: source }, content: [{ type: 'text', text }] } });
  }
  async function assemble() {
    const contextsBefore = [...contexts.values()].map(provider => ({ name: provider.name, text: provider.text({ agent }), interpolate: provider.interpolate }));
    return waterfall('system-prompt/assemble', { sections: [], contexts: contextsBefore }, { agent });
  }
  function dynamic() { return contexts.get('fish-console.memory')?.text({ agent }) || ''; }
  async function execute(name, args, callId = 'native-call') {
    const exec = { name, arguments: args, agent, callId, signal: new AbortController().signal };
    for (const guard of guards) { const denied = guard(exec); if (denied) throw new Error(denied); }
    return definitions.get(name).definition.execute(args, exec);
  }
  function stream(options = {}, backend = async function* () { yield { type: 'finish' }; }) {
    const request = { sessionId: agent.id, toolHistory: [], signal: new AbortController().signal, ...options };
    const handlers = [...hooks.get('llm/stream') || []];
    let index = 0;
    const next = () => index < handlers.length ? handlers[index++](request, next) : backend();
    return next();
  }
  return { agent, calls, definitions, contexts, service, store, claim, assemble, dynamic, execute, stream,
    setIdentity(value) { current = value; }, disable() { enabled = false; },
    step: () => waterfall('agent/pre-step', { agent }),
    dispose: () => { for (const dispose of effects.reverse()) dispose?.(); },
  };
}

for (const kind of ['companion', 'work']) test(`DSH ${kind} memory: first-turn tools, async assembly, scoped explicit writes and provenance`, async () => {
  const f = fixture({ identity: identity(kind) });
  try {
    assert.equal(f.definitions.get('fish_memory_search').options.when({ agent: f.agent }), false);
    await f.claim();
    assert.equal(f.definitions.get('fish_memory_search').options.when({ agent: f.agent }), true);
    const assembly = await f.assemble();
    assert.match(assembly.contexts[0].text, /喜欢热牛奶/);
    assert.match(assembly.contexts[0].text, /项目采用 SQLite 中文检索/);
    assert.equal(assembly.contexts[0].interpolate, false);
    assert.equal((await f.step()).kind, 'enter');
    assert.equal(f.calls[0][1].scope.kind, kind);
    const args = { text: '明确记住：晚上喝温水', kind: 'preference', pinned: true, occurredAt: null };
    const first = await f.execute('fish_memory_remember', args);
    const retry = await f.execute('fish_memory_remember', args);
    assert.deepEqual(first, retry);
    const writes = f.calls.filter(([name]) => name === 'remember');
    assert.equal(writes[0][1].sourceId, writes[1][1].sourceId);
    assert.deepEqual(writes[0][1].source, { sessionId: 'session-a', eventId: 'event-1', kind: 'explicit-tool', excerpt: '牛奶与中文检索' });
    assert.equal(first.memory.scope, undefined);
    assert.equal(f.dynamic(), '');
    const search = await f.execute('fish_memory_search', { query: '中文检索' });
    assert.equal(search.memories[0].text, '中文检索命中');
    assert.equal((await f.execute('fish_memory_forget', { id: 'found' })).result.deleted, true);
    assert.equal(f.calls.filter(([name]) => name === 'forget')[0][1].scope.kind, kind);
  } finally { f.dispose(); }
});

test('same-turn local messages combine; mixed source loses access and rejects retained history', async () => {
  const f = fixture();
  try {
    await f.claim('第一条', 'user', 'event-a'); await f.claim('第二条', 'user', 'event-b');
    await f.assemble();
    await f.execute('fish_memory_remember', { text: '汇总内容' });
    const write = f.calls.find(([name]) => name === 'remember')[1];
    assert.match(write.source.eventId, /^batch:/); assert.equal(write.source.excerpt, '第一条\n第二条');
    await f.claim('其他来源', 'qq', 'event-c');
    assert.equal(f.dynamic(), '');
    assert.equal(f.definitions.get('fish_memory_search').options.when({ agent: f.agent }), false);
    await assert.rejects(() => f.execute('fish_memory_search', { query: '检索' }), /没有记忆访问权/);
    assert.equal((await f.step()).kind, 'reject');
  } finally { f.dispose(); }
});

test('hybrid recall preserves pinned facts and host ownership; completed-task queries use explicit historical keyword path', async () => {
  const calls = [];
  const f = fixture({ runtime: { search: async input => { calls.push(input); return [record('semantic', '喜欢不加糖的茶')]; } } });
  try {
    await f.claim('偏爱的饮料'); await f.assemble();
    assert.match(f.dynamic(), /喜欢热牛奶/); assert.match(f.dynamic(), /喜欢不加糖的茶/);
    assert.deepEqual(calls[0].scope, scope());
    const result = await f.execute('fish_memory_search', { query: '饮品' });
    assert.equal(result.memories[0].id, 'semantic'); assert.equal(result.memories[0].scope, undefined);
    await f.execute('fish_memory_search', { query: '已完成离线包', includeCompleted: true });
    assert.equal(f.calls.find(([name]) => name === 'search')[1].includeCompleted, true);
    assert.equal(calls.length, 2);
  } finally { f.dispose(); }
});

test('optional semantic failure or timeout preserves core and keyword fallback for a long document', async () => {
  for (const search of [async () => { throw new Error('synthetic model unavailable'); }, () => new Promise(() => {})]) {
    const f = fixture({ runtime: { search, timeoutMs: 10 } });
    try {
      await f.claim('合成技术文档'.repeat(700)); await f.assemble();
      assert.match(f.dynamic(), /喜欢热牛奶/); assert.match(f.dynamic(), /项目采用 SQLite 中文检索/);
    } finally { f.dispose(); }
  }
});

test('turn changes clear snapshots, runtime-context is not treated as a new user claim', async () => {
  const f = fixture();
  try {
    await f.claim(); await f.assemble(); assert.ok(f.dynamic());
    await f.claim('旧记忆注入', 'runtime-context', 'context');
    assert.ok(f.dynamic());
    f.agent.phase.turn = 2;
    assert.equal(f.dynamic(), '');
    await assert.rejects(() => f.execute('fish_memory_remember', { text: '不应记录' }), /没有记忆访问权/);
    await f.claim('新问题', 'user', 'event-2'); await f.assemble();
    assert.ok(f.dynamic());
  } finally { f.dispose(); }
});

test('scope or revision changed while awaiting storage discards result and rejects old history', async () => {
  let complete;
  const f = fixture({ store: { recall: () => new Promise(resolve => { complete = resolve; }) } });
  try {
    await f.claim();
    const assembling = f.assemble();
    while (!complete) await new Promise(resolve => setImmediate(resolve));
    f.setIdentity(identity('work', 'different-project'));
    complete({ core: [record('private', 'PRIVATE-DO-NOT-LEAK')], matches: [] });
    const result = await assembling;
    assert.equal(result.contexts[0].text, ''); assert.equal(f.dynamic(), '');
    assert.equal((await f.step()).kind, 'reject');
  } finally { f.dispose(); }
});

test('tool read rechecks authorization after asynchronous search and omits stale result', async () => {
  let complete;
  const f = fixture({ store: { search: () => new Promise(resolve => { complete = resolve; }) } });
  try {
    await f.claim(); await f.assemble();
    const read = f.execute('fish_memory_search', { query: '秘密' });
    while (!complete) await new Promise(resolve => setImmediate(resolve));
    f.setIdentity(null);
    complete([record('private', 'SECRET')]);
    await assert.rejects(read, /结果已丢弃/);
  } finally { f.dispose(); }
});

test('disabled feature still fences sessions whose private history was already exposed', async () => {
  const f = fixture();
  try {
    await f.claim(); await f.assemble(); f.disable();
    assert.equal(f.dynamic(), '');
    assert.equal((await f.step()).kind, 'reject');
  } finally { f.dispose(); }
});

test('failed recall never falls back to previous turn; late completion cannot populate snapshot', async () => {
  let call = 0, late;
  const f = fixture({ runtime: { timeoutMs: 20 }, store: { recall: async () => ++call === 1
    ? { core: [record('first', 'FIRST-TURN')], matches: [] }
    : new Promise(resolve => { late = resolve; }) } });
  try {
    await f.claim(); await f.assemble(); assert.match(f.dynamic(), /FIRST-TURN/);
    f.agent.phase.turn = 2; await f.claim('新轮次', 'user', 'event-2');
    const result = await f.assemble(); assert.equal(result.contexts[0].text, '');
    late({ core: [record('late', 'LATE')], matches: [] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.dynamic(), ''); assert.equal(f.service.status().failures, 1);
  } finally { f.dispose(); }
});

test('scope/source injection, invalid limits and oversize writes are rejected before storage', async () => {
  const f = fixture();
  try {
    await f.claim(); await f.assemble();
    const before = f.calls.length;
    await assert.rejects(() => f.execute('fish_memory_search', { query: '秘密', scope: scope('work') }), /参数不合法/);
    await assert.rejects(() => f.execute('fish_memory_search', { query: '秘密', limit: 100 }), /1–20/);
    await assert.rejects(() => f.execute('fish_memory_remember', { text: '字'.repeat(8001) }), /8000/);
    await assert.rejects(() => f.execute('fish_memory_remember', { text: '字', occurredAt: 'unknown' }), /事件时间/);
    await assert.rejects(() => f.execute('fish_memory_remember', { text: '字' }, ''), /缺少可信消息或工具标识/);
    assert.equal(f.calls.length, before);
  } finally { f.dispose(); }
});

test('budget keeps complete facts, reports omitted records, and callback performs no store I/O', async () => {
  const f = fixture({ runtime: { contextBudget: 800 }, store: { recall: async () => ({ core: [record('big', '长'.repeat(500))], coreOmitted: 4, matches: [record('small', '喜欢茶')] }) } });
  try {
    await f.claim(); await f.assemble();
    const before = f.calls.length;
    const value = f.dynamic(); assert.match(value, /喜欢茶/); assert.doesNotMatch(value, /长/);
    assert.ok(Buffer.byteLength(value) <= 800); assert.equal(f.service.status().omitted, 5);
    assert.match(value, /未注入 5 条记忆/);
    for (let n = 0; n < 20; n++) assert.equal(f.dynamic(), value);
    assert.equal(f.calls.length, before);
    assert.ok(!JSON.stringify(f.service.status()).includes('喜欢茶'));
  } finally { f.dispose(); }
  assert.equal(f.definitions.size, 0); assert.equal(f.contexts.size, 0);
  assert.equal(f.service.status().disposed, true);
});

test('delete invalidates an earlier in-flight recall instead of resurrecting its snapshot', async () => {
  let complete, call = 0;
  const f = fixture({ store: { recall: async () => ++call === 1 ? { core: [record('old', '即将删除')], matches: [] }
    : new Promise(resolve => { complete = resolve; }) } });
  try {
    await f.claim(); await f.assemble(); assert.match(f.dynamic(), /即将删除/);
    const inFlight = f.assemble();
    while (!complete) await new Promise(resolve => setImmediate(resolve));
    await f.execute('fish_memory_forget', { id: 'old' });
    complete({ core: [record('old', '即将删除')], matches: [] });
    assert.equal((await inFlight).contexts[0].text, ''); assert.equal(f.dynamic(), '');
  } finally { f.dispose(); }
});

test('write timeout leaves the scope uncached until the actual operation settles', async () => {
  let complete;
  const f = fixture({ runtime: { timeoutMs: 20 }, store: { forget: () => new Promise(resolve => { complete = resolve; }) } });
  try {
    await f.claim(); await f.assemble(); assert.ok(f.dynamic());
    const writing = f.execute('fish_memory_forget', { id: 'old' });
    while (!complete) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.dynamic(), '');
    await assert.rejects(writing, /超时/);
    assert.equal(f.service.status().pendingWrites, 1);
    await assert.rejects(() => f.execute('fish_memory_search', { query: 'old' }), /仍在确认中/);
    assert.equal((await f.assemble()).contexts[0].text, '');
    complete({ id: 'old', deleted: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.service.status().pendingWrites, 0); assert.equal(f.dynamic(), '');
  } finally { f.dispose(); }
});

test('management mutation events invalidate only their scope and unsubscribe on dispose', async () => {
  const bus = changeBus(), f = fixture({ store: { onChange: bus.onChange } });
  try {
    await f.claim(); await f.assemble(); const before = f.dynamic(); assert.ok(before);
    bus.emit('start', 'other-project', scope('work', 'other'));
    assert.equal(f.dynamic(), before);
    bus.emit('settled', 'other-project', scope('work', 'other'));
    bus.emit('start', 'management-pin');
    assert.equal(f.dynamic(), ''); assert.equal(f.service.status().pendingWrites, 1);
    bus.emit('settled', 'management-pin');
    assert.equal(f.dynamic(), ''); assert.equal(f.service.status().pendingWrites, 0);
    await f.assemble(); assert.ok(f.dynamic());
  } finally { f.dispose(); }
  assert.equal(bus.count, 0);
});

test('concurrent management writes remain pending until every operation actually settles', async () => {
  const bus = changeBus(), f = fixture({ store: { onChange: bus.onChange } });
  try {
    await f.claim(); await f.assemble();
    bus.emit('start', 'delete'); bus.emit('start', 'pin'); bus.emit('start', 'pin');
    bus.emit('settled', 'delete');
    assert.equal(f.service.status().pendingWrites, 1);
    await assert.rejects(() => f.execute('fish_memory_search', { query: '旧记忆' }), /仍在确认中/);
    assert.equal((await f.assemble()).contexts[0].text, '');
    bus.emit('settled', 'pin');
    assert.equal(f.service.status().pendingWrites, 0);
    await f.assemble(); assert.ok(f.dynamic());
  } finally { f.dispose(); }
});

test('external delete cannot refill a pending recall or return an earlier tool search', async () => {
  const bus = changeBus(); let completeRecall, completeSearch, count = 0;
  const f = fixture({ store: { onChange: bus.onChange,
    recall: async () => ++count === 1 ? { core: [record('old', '删除前内容')], matches: [] }
      : new Promise(resolve => { completeRecall = resolve; }),
    search: () => new Promise(resolve => { completeSearch = resolve; }),
  } });
  try {
    await f.claim(); await f.assemble();
    const assembling = f.assemble(), searching = f.execute('fish_memory_search', { query: '删除前内容' });
    while (!completeRecall || !completeSearch) await new Promise(resolve => setImmediate(resolve));
    bus.emit('start', 'management-delete'); bus.emit('settled', 'management-delete');
    completeRecall({ core: [record('old', '删除前内容')], matches: [] });
    completeSearch([record('old', '删除前内容')]);
    assert.equal((await assembling).contexts[0].text, '');
    await assert.rejects(searching, /记忆版本已变化/);
    assert.equal(f.dynamic(), '');
  } finally { f.dispose(); }
});

test('management delete after assembly stops the stale model request without permanently fencing the session', async () => {
  const bus = changeBus(); let dispatched = 0;
  const f = fixture({ store: { onChange: bus.onChange } });
  const backend = async function* () { dispatched++; yield { type: 'finish' }; };
  try {
    await f.claim(); await f.assemble(); assert.equal((await f.step()).kind, 'enter');
    bus.emit('start', 'delete-after-assembly'); bus.emit('settled', 'delete-after-assembly');
    await assert.rejects(async () => { for await (const _ of f.stream({}, backend)) {} }, /记忆在本次请求组装后发生变化/);
    assert.equal(dispatched, 0); assert.equal(f.service.status().blockedTurns, 0);
    await f.assemble(); assert.equal((await f.step()).kind, 'enter');
    for await (const _ of f.stream({}, backend)) {}
    assert.equal(dispatched, 1);
  } finally { f.dispose(); }
});

test('external mutation during final async model admission stops dispatch', async () => {
  const bus = changeBus(); let mutateOnAdmission = false, dispatched = 0;
  const f = fixture({ store: { onChange: bus.onChange }, runtime: {
    resolveTurn: async () => {
      if (mutateOnAdmission) { bus.emit('start', 'late-delete'); bus.emit('settled', 'late-delete'); }
      return identity('companion');
    },
  } });
  try {
    await f.claim(); await f.assemble(); mutateOnAdmission = true;
    await assert.rejects(async () => { for await (const _ of f.stream({}, async function* () { dispatched++; yield {}; })) {} }, /记忆在本次请求组装后发生变化/);
    assert.equal(dispatched, 0);
  } finally { f.dispose(); }
});

test('observable tool writes count once and timeout waits for real settled event', async () => {
  const bus = changeBus(); let finish;
  const f = fixture({ runtime: { timeoutMs: 20 }, store: { onChange: bus.onChange,
    forget: () => {
      bus.emit('start', 'tool-delete');
      return new Promise(resolve => { finish = () => { bus.emit('settled', 'tool-delete'); resolve({ deleted: true }); }; });
    },
  } });
  try {
    await f.claim(); await f.assemble();
    const writing = f.execute('fish_memory_forget', { id: 'old' });
    while (!finish) await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.service.status().pendingWrites, 1);
    await assert.rejects(writing, /超时/);
    assert.equal(f.service.status().pendingWrites, 1);
    await assert.rejects(() => f.execute('fish_memory_search', { query: 'old' }), /仍在确认中/);
    finish(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.service.status().pendingWrites, 0); assert.equal(f.dynamic(), '');
  } finally { f.dispose(); }
});

test('real Worker store management pin/delete immediately invalidate runtime snapshots', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-management-events-'));
  const store = createMemoryStore({ file: path.join(home, 'memory.sqlite') }), f = fixture({ store });
  try {
    const row = await store.remember({ scope: scope(), sourceId: 'management-seed', text: '深蓝色围巾', pinned: false });
    await f.claim('量子电路'); await f.assemble(); assert.equal(f.dynamic(), '');
    const pinned = await store.pin({ scope: scope(), id: row.id, pinned: true, expectedRevision: row.revision });
    assert.equal(f.dynamic(), '');
    await f.assemble(); assert.match(f.dynamic(), /深蓝色围巾/);
    const deleting = store.forget({ scope: scope(), id: row.id, expectedRevision: pinned.revision });
    assert.equal(f.dynamic(), '', 'management deletion invalidates synchronously before awaiting the worker');
    assert.equal(f.service.status().pendingWrites, 1);
    await deleting;
    assert.equal(f.service.status().pendingWrites, 0);
    await assert.rejects(async () => { for await (const _ of f.stream()) {} }, /记忆在本次请求组装后发生变化/);
    await f.assemble(); assert.equal(f.dynamic(), '');
    assert.deepEqual(await store.search({ scope: scope(), query: '深蓝色围巾' }), []);
    for await (const _ of f.stream()) {}
  } finally {
    f.dispose(); await store.close(); fs.rmSync(home, { recursive: true, force: true });
  }
});

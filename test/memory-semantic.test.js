import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../lib/memory/client.js';
import { createSemanticMemory, normalizeSemanticSettings, semanticModelKey } from '../lib/memory/semantic.js';

const scope = (kind = 'companion', spaceId = 'test-space') => ({ profile: 'semantic-test', kind, roleId: 'fish', principalId: 'owner', audience: 'local', spaceId });
const configured = { enabled: true, endpoint: 'http://127.0.0.1:11434', model: 'synthetic-chinese', allowRemote: false, minScore: 0.35 };
const jsonResponse = payload => new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
async function fixture(t, { embeddings = () => [1, 0], settings = configured, timeoutMs = 500, indexTimeoutMs = 1000, fetch } = {}) {
  const store = createMemoryStore({ file: ':memory:' }), calls = [];
  let current = structuredClone(settings);
  const service = createSemanticMemory({ store, getSettings: () => current, timeoutMs, indexTimeoutMs,
    fetch: fetch || (async (url, options) => {
      const body = JSON.parse(options.body); calls.push({ url, body, redirect: options.redirect, credentials: options.credentials, signal: options.signal });
      return jsonResponse({ model: body.model, embeddings: body.input.map(text => embeddings(text)) });
    }),
  });
  t.after(async () => { await service.dispose(); await store.close(); });
  let sequence = 0;
  return { store, service, calls, setSettings(value) { current = value; },
    remember: (text, target = scope(), extra = {}) => store.remember({ scope: target, sourceId: 'synthetic-' + ++sequence, text, ...extra }),
  };
}

test('settings default off, normalize endpoint fingerprints and reject unapproved or credentialed remote URLs', () => {
  assert.equal(normalizeSemanticSettings().enabled, false);
  assert.equal(normalizeSemanticSettings().minScore, 0.35);
  assert.equal(semanticModelKey(configured), semanticModelKey({ ...configured, endpoint: 'http://127.0.0.1:11434/' }));
  assert.notEqual(semanticModelKey(configured), semanticModelKey({ ...configured, model: 'other' }));
  assert.notEqual(semanticModelKey(configured), semanticModelKey({ ...configured, endpoint: 'http://127.0.0.1:11435' }));
  for (const endpoint of ['http://example.test', 'https://example.test', 'http://192.168.1.8:11434', 'http://user:password@localhost:11434',
    'http://localhost:11434/?api_key=x', 'http://localhost:11434/#token', 'file:///tmp/model', 'http://localhost:11434/?']) {
    assert.throws(() => normalizeSemanticSettings({ ...configured, endpoint }), /地址|设置|远程/);
  }
  assert.throws(() => normalizeSemanticSettings({ ...configured, endpoint: 'http://example.test', allowRemote: true }), /HTTPS/);
  assert.equal(normalizeSemanticSettings({ ...configured, endpoint: 'https://example.test/ollama/', allowRemote: true }).endpoint, 'https://example.test/ollama');
  for (const endpoint of ['http://localhost:11434', 'http://[::1]:11434', 'http://127.0.0.2:11434']) assert.equal(normalizeSemanticSettings({ ...configured, endpoint }).enabled, true);
  assert.throws(() => normalizeSemanticSettings({ ...configured, minScore: -1 }), /设置/);
  assert.throws(() => normalizeSemanticSettings({ ...configured, model: '' }), /设置/);
});

test('disabled semantics preserve Chinese keyword retrieval without network or indexing', async t => {
  const f = await fixture(t, { settings: { enabled: false } });
  const row = await f.remember('我喜欢桂花乌龙茶');
  assert.equal((await f.service.search({ scope: scope(), query: '桂花乌龙茶' }))[0].id, row.id);
  assert.deepEqual(await f.service.index({ scope: scope() }), { indexed: 0, skipped: 0, failed: 0 });
  assert.equal(f.calls.length, 0);
});

test('synthetic Chinese synonyms with zero lexical overlap recall approved records and keep domains isolated', async t => {
  const f = await fixture(t, { embeddings: text => /意大利面|午餐吃什么/.test(text) ? [1, 0] : [0, 1] });
  const companion = await f.remember('今天想吃意大利面');
  const work = await f.remember('青岚项目服务器', scope('work'));
  assert.deepEqual(await f.store.search({ scope: scope(), query: '午餐吃什么' }), []);
  assert.deepEqual(await f.service.search({ scope: scope(), query: '午餐吃什么' }), [], 'search must not silently index memory text');
  assert.deepEqual(f.calls[0].body.input, ['午餐吃什么']);
  assert.deepEqual(await f.service.index({ scope: scope() }), { indexed: 1, skipped: 0, failed: 0 });
  assert.deepEqual(await f.service.index({ scope: scope('work') }), { indexed: 1, skipped: 0, failed: 0 });
  const found = await f.service.search({ scope: scope(), query: '午餐吃什么' });
  assert.deepEqual(found.map(row => row.id), [companion.id]);
  assert.equal(found[0].retrieval.keywordRank, null); assert.equal(found[0].semanticScore, 1);
  assert.deepEqual(await f.service.search({ scope: scope('work'), query: '午餐吃什么' }), []);
  assert.ok(!JSON.stringify(found).includes(work.text));
  for (const call of f.calls) {
    assert.equal(call.url, 'http://127.0.0.1:11434/api/embed'); assert.equal(call.redirect, 'error'); assert.equal(call.credentials, 'omit');
    assert.deepEqual(Object.keys(call.body).sort(), ['input', 'model', 'truncate']); assert.equal(call.body.truncate, false);
  }
  assert.ok(!JSON.stringify(f.service.status()).includes('意大利面'));
});

test('RRF favors agreement of keyword and semantic ranks while rejecting weak semantic neighbors', async t => {
  const f = await fixture(t, { embeddings: text => text === '部署端口' ? [1, 0] : text === '部署端口4317' ? [0.8, 0.6] : text === '服务监听4317' ? [1, 0] : [0, 1] });
  const exact = await f.remember('部署端口4317'), synonym = await f.remember('服务监听4317'), unrelated = await f.remember('明天清洁杯子');
  await f.service.index({ scope: scope() });
  const found = await f.service.search({ scope: scope(), query: '部署端口' });
  assert.equal(found[0].id, exact.id); assert.ok(found.some(row => row.id === synonym.id)); assert.ok(!found.some(row => row.id === unrelated.id));
  assert.equal(found[0].retrieval.keywordRank, 1); assert.equal(found[0].retrieval.semanticRank, 2);
});

test('greetings and empty queries do not call embeddings or fill semantic noise', async t => {
  const f = await fixture(t); await f.remember('随机记忆'); await f.service.index({ scope: scope() });
  const before = f.calls.length;
  for (const query of ['', '   ', '你好', '您好，谢谢！', '好的']) assert.deepEqual(await f.service.search({ scope: scope(), query }), []);
  assert.equal(f.calls.length, before);
});

test('long turn queries retain bounded Chinese keyword retrieval without sending text to embedding', async t => {
  const f = await fixture(t), row = await f.remember('桂花乌龙茶每周喝两次');
  for (const length of [2001, 8000, 16384]) {
    const query = '桂花乌龙茶' + ' 这是较长的用户工作说明。'.repeat(1800);
    assert.equal((await f.service.search({ scope: scope(), query: query.slice(0, length) }))[0].id, row.id);
  }
  assert.equal(f.calls.length, 0);
  await assert.rejects(() => f.service.search({ scope: scope(), query: 'a'.repeat(16385) }), { code: 'MEMORY_SEMANTIC_INVALID_INPUT' });
});

test('timeout, malformed vectors and scan limits degrade to current scoped keywords', async t => {
  const timeout = await fixture(t, { timeoutMs: 15, indexTimeoutMs: 15, fetch: () => new Promise(() => {}) });
  const exact = await timeout.remember('超时测试中文关键词');
  assert.equal((await timeout.service.search({ scope: scope(), query: '中文关键词' }))[0].id, exact.id);
  assert.equal(timeout.service.status().lastError.code, 'MEMORY_SEMANTIC_TIMEOUT');
  assert.equal((await timeout.service.index({ scope: scope() })).failed, 1);
  for (const vector of [[], [0, 0], [1, null], [1, '2'], Array(4097).fill(1)]) {
    const f = await fixture(t, { embeddings: () => vector });
    const row = await f.remember('坏向量仍有关键词');
    assert.equal((await f.service.index({ scope: scope() })).failed, 1);
    assert.equal((await f.service.search({ scope: scope(), query: '关键词' }))[0].id, row.id);
  }
  const f = await fixture(t);
  const row = await f.remember('扫描上限关键词');
  f.store.vectorSearch = async () => { throw Object.assign(new Error('synthetic scan cap'), { code: 'MEMORY_VECTOR_LIMIT' }); };
  assert.equal((await f.service.search({ scope: scope(), query: '关键词' }))[0].id, row.id);
  assert.equal(f.service.status().lastError.code, 'MEMORY_VECTOR_LIMIT');
});

test('model and endpoint changes discard an old embedding result before it is written', async t => {
  let complete, requestSignal;
  const f = await fixture(t, { fetch: (_url, options) => { requestSignal = options.signal; return new Promise(resolve => { complete = resolve; }); } });
  await f.remember('模型切换前的正文');
  const oldKey = semanticModelKey(configured), indexing = f.service.index({ scope: scope() });
  while (!complete) await new Promise(resolve => setImmediate(resolve));
  f.setSettings({ ...configured, model: 'new-model' });
  f.service.cancel(); complete(jsonResponse({ embeddings: [[1, 0]] }));
  const result = await indexing;
  assert.equal(result.indexed, 0); assert.equal(requestSignal.aborted, true);
  assert.equal((await f.store.embeddingCandidates({ scope: scope(), modelKey: oldKey })).length, 1);
  assert.equal(f.service.status().modelKey, semanticModelKey({ ...configured, model: 'new-model' }));
});

test('search detects settings changes even without host cancellation and returns only keyword fallback', async t => {
  let complete;
  const f = await fixture(t, { fetch: () => new Promise(resolve => { complete = resolve; }) });
  const row = await f.remember('保留中文关键词命中');
  const searching = f.service.search({ scope: scope(), query: '关键词' });
  while (!complete) await new Promise(resolve => setImmediate(resolve));
  f.setSettings({ ...configured, endpoint: 'http://127.0.0.1:11435' });
  complete(jsonResponse({ embeddings: [[1, 0]] }));
  assert.deepEqual((await searching).map(item => item.id), [row.id]);
});

test('deleted or revised memory cannot accept an older embedding, and same-scope indexing coalesces', async t => {
  let complete;
  const f = await fixture(t, { fetch: () => new Promise(resolve => { complete = resolve; }) });
  const row = await f.remember('旧修订正文');
  const indexing = f.service.index({ scope: scope() }), same = f.service.index({ scope: scope() });
  assert.equal(indexing, same);
  while (!complete) await new Promise(resolve => setImmediate(resolve));
  await f.store.pin({ scope: scope(), id: row.id, pinned: true, expectedRevision: row.revision });
  complete(jsonResponse({ embeddings: [[1, 0]] }));
  assert.equal((await indexing).indexed, 0);
  assert.equal((await f.store.embeddingCandidates({ scope: scope(), modelKey: semanticModelKey(configured) }))[0].revision, 2);
});

test('remote service requires explicit HTTPS opt-in; errors never trigger model downloads or leak server text', async t => {
  const f = await fixture(t, { settings: { ...configured, endpoint: 'https://embedding.example.test', allowRemote: true },
    fetch: async (_url, options) => {
      assert.equal(options.redirect, 'error');
      return new Response('PRIVATE-BODY-MUST-NOT-APPEAR', { status: 404 });
    },
  });
  const row = await f.remember('模型缺失的关键词');
  assert.equal((await f.service.search({ scope: scope(), query: '关键词' }))[0].id, row.id);
  assert.ok(!JSON.stringify(f.service.status()).includes('PRIVATE-BODY'));
});

test('disposal cancels pending HTTP and prevents its result from entering the vector index', async t => {
  let complete, requestSignal;
  const f = await fixture(t, { fetch: (_url, options) => { requestSignal = options.signal; return new Promise(resolve => { complete = resolve; }); } });
  await f.remember('退出时不能回写旧向量');
  const indexing = f.service.index({ scope: scope() });
  while (!complete) await new Promise(resolve => setImmediate(resolve));
  const disposing = f.service.dispose(); complete(jsonResponse({ embeddings: [[1, 0]] }));
  assert.equal((await indexing).indexed, 0); assert.equal(requestSignal.aborted, true);
  await disposing; await f.service.drain(); assert.equal(f.service.status().indexing, 0);
  await assert.rejects(() => f.service.search({ scope: scope(), query: '退出' }), { code: 'MEMORY_SEMANTIC_CLOSED' });
});

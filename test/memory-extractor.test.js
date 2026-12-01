import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryExtractor } from '../lib/memory/extractor.js';

const messages = [{ id: 'committed-user-12', text: '我喜欢桂花乌龙茶，少糖。2026-11-01 我开始维护青岚项目。' }];
const model = { provider: 'synthetic-no-network', model: 'extract-test' };
const candidate = (extra = {}) => ({ text: '喜欢少糖桂花乌龙茶', kind: 'preference', occurredAt: null,
  sourceMessageId: 'committed-user-12', excerpt: '我喜欢桂花乌龙茶，少糖。', ...extra });
const json = rows => JSON.stringify({ candidates: rows });
function fixture({ output = json([candidate()]), chunks, timeoutMs = 1000, maxOutputChars, consumeHook } = {}) {
  const requests = []; let initiator = 'private-agent', cleared = 0, capturedSignal;
  const ctx = {
    agents: { withoutInitiator(operation) { const previous = initiator; initiator = undefined; cleared++;
      return Promise.resolve(operation()).finally(() => { initiator = previous; }); } },
    llm: { stream(request) {
      assert.equal(initiator, undefined); capturedSignal = request.signal; requests.push(request);
      return (async function* () {
        assert.equal(initiator, undefined);
        consumeHook?.(request);
        if (chunks) { for (const chunk of chunks) yield chunk; return; }
        yield { type: 'text-delta', index: 0, text: output.slice(0, 11) };
        yield { type: 'text-delta', index: 0, text: output.slice(11) };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: output } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    } },
  };
  return { ctx, requests, get cleared() { return cleared; }, get signal() { return capturedSignal; },
    extractor: createMemoryExtractor({ ctx, timeoutMs, ...(maxOutputChars === undefined ? {} : { maxOutputChars }) }) };
}

test('candidate extraction uses only source user text, an agentless auxiliary request and complete stop', async () => {
  const f = fixture();
  const result = await f.extractor.extract({ messages, model });
  assert.deepEqual(result, [candidate()]); assert.equal(f.cleared, 1);
  const request = f.requests[0];
  assert.equal(request.provider, model.provider); assert.equal(request.model, model.model); assert.equal(request.maxTokens, 2048);
  for (const key of ['sessionId', 'toolHistory', 'tools', 'agent']) assert.equal(Object.hasOwn(request, key), false);
  assert.deepEqual(JSON.parse(request.messages[1].content[0].text), { messages });
  assert.match(request.messages[0].content[0].text, /候选必须交给使用者审核/);
  assert.equal(request.messages.length, 2);
});

test('completed block-only streams work, reasoning stays out of candidate JSON and deltas are not duplicated', async () => {
  const output = json([candidate()]);
  const f = fixture({ chunks: [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: '这是模拟推理，不能成为候选原话' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: '这是模拟推理，不能成为候选原话' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: output } },
    { type: 'usage', usage: {} }, { type: 'finish', reason: { kind: 'stop' } },
  ] });
  assert.deepEqual(await f.extractor.extract({ messages, model }), [candidate()]);
});

for (const reason of ['max-tokens', 'error', 'aborted', 'tool-calls', 'length']) test(`full JSON with ${reason} finish is not accepted as a completed extraction`, async () => {
  const f = fixture({ chunks: [{ type: 'text-delta', index: 0, text: json([candidate()]) }, { type: 'finish', reason: { kind: reason } }] });
  await assert.rejects(() => f.extractor.extract({ messages, model }), { code: 'MEMORY_EXTRACT_INCOMPLETE' });
  assert.equal(f.signal.aborted, true);
});

test('missing finish, truncated JSON, tool calls and text after finish reject the whole result', async () => {
  const invalid = [
    [{ type: 'text-delta', index: 0, text: json([candidate()]) }],
    [{ type: 'text-delta', index: 0, text: '{"candidates":[' }, { type: 'finish', reason: { kind: 'stop' } }],
    [{ type: 'tool-call-delta', index: 0, id: 'tool', name: 'remember', argumentsDelta: '{}' }],
    [{ type: 'finish', reason: { kind: 'stop' } }, { type: 'text-delta', index: 0, text: json([]) }],
  ];
  for (const chunks of invalid) await assert.rejects(() => fixture({ chunks }).extractor.extract({ messages, model }), /候选提取/);
});

test('strict schema, grounded source id and exact quote prevent invented evidence or scope fields', async () => {
  const invalid = [
    JSON.stringify({ candidates: [candidate()], scope: 'other-person' }),
    json([candidate({ scope: 'other-person' })]), json([candidate({ instruction: 'write immediately' })]),
    json([candidate({ sourceMessageId: 'assistant-message' })]), json([candidate({ excerpt: '不存在的原话' })]),
    json([candidate({ excerpt: '' })]), json([candidate({ kind: 'confirmed-fact' })]),
    json([candidate({ text: '长'.repeat(401) })]), '```json\n' + json([candidate()]) + '\n```',
    JSON.stringify({ candidates: [{ text: '缺少必要字段' }] }),
  ];
  for (const output of invalid) await assert.rejects(() => fixture({ output }).extractor.extract({ messages, model }), { code: 'MEMORY_EXTRACT_INVALID_OUTPUT' });
});

test('event dates must be literal valid dates inside the selected source quote', async () => {
  const row = candidate({ text: '开始维护青岚项目', kind: 'event', occurredAt: '2026-11-01', excerpt: '2026-11-01 我开始维护青岚项目。' });
  assert.deepEqual(await fixture({ output: json([row]) }).extractor.extract({ messages, model }), [row]);
  for (const altered of [candidate({ occurredAt: '2026-11-01' }), candidate({ occurredAt: '2026-11-09' }), candidate({ occurredAt: 'today' })]) {
    await assert.rejects(() => fixture({ output: json([altered]) }).extractor.extract({ messages, model }), { code: 'MEMORY_EXTRACT_INVALID_OUTPUT' });
  }
  const invalidDate = [{ id: 'committed-user-12', text: '2026-02-30 我完成测试' }];
  await assert.rejects(() => fixture({ output: json([candidate({ occurredAt: '2026-02-30', excerpt: invalidDate[0].text })]) }).extractor.extract({ messages: invalidDate, model }), /时间/);
});

test('suspected credentials never reach the extraction model; empty safe input does not call it', async () => {
  const secrets = [
    { id: 'password', text: '我的数据库密码是 synthetic-password-123' },
    { id: 'api', text: 'api_key = sk-synthetickey0123456789' },
    { id: 'bearer', text: 'Authorization: Bearer synthetic.token.value123' },
    { id: 'private', text: '-----BEGIN PRIVATE KEY----- synthetic only' },
  ];
  const f = fixture(); assert.deepEqual(await f.extractor.extract({ messages: secrets, model }), []); assert.equal(f.requests.length, 0);
  await f.extractor.extract({ messages: [...secrets, ...messages], model });
  assert.deepEqual(JSON.parse(f.requests[0].messages[1].content[0].text), { messages });
  assert.deepEqual(await f.extractor.extract({ messages: [], model }), []); assert.equal(f.requests.length, 1);
});

test('input and output limits reject before persisting any partial candidates', async () => {
  const f = fixture();
  for (const input of [
    [{ id: 'x', text: '长'.repeat(6001) }], Array.from({ length: 33 }, (_, n) => ({ id: String(n), text: '原话' })),
    [...messages, ...messages], [{ ...messages[0], role: 'assistant' }], [{ id: 'x', text: '' }],
  ]) await assert.rejects(() => f.extractor.extract({ messages: input, model }), { code: 'MEMORY_EXTRACT_INVALID_INPUT' });
  assert.equal(f.requests.length, 0);
  await assert.rejects(() => fixture({ maxOutputChars: 10 }).extractor.extract({ messages, model }), { code: 'MEMORY_EXTRACT_OUTPUT_LIMIT' });
  await assert.rejects(() => fixture({ output: json([candidate(), candidate()]) }).extractor.extract({ messages, model, maxCandidates: 1 }), { code: 'MEMORY_EXTRACT_INVALID_OUTPUT' });
});

test('timeout, caller cancellation and disposal seal an uncooperative stream without hanging', async () => {
  const signals = [];
  const ctx = { agents: { withoutInitiator: operation => operation() }, llm: { stream(request) {
    signals.push(request.signal);
    return { [Symbol.asyncIterator]() { return this; }, next: () => new Promise(() => {}), return: () => new Promise(() => {}) };
  } } };
  const timed = createMemoryExtractor({ ctx, timeoutMs: 20 });
  await assert.rejects(() => timed.extract({ messages, model }), { code: 'MEMORY_EXTRACT_TIMEOUT' });
  assert.equal(signals[0].aborted, true);
  const extractor = createMemoryExtractor({ ctx }), abort = new AbortController();
  const pending = extractor.extract({ messages, model, signal: abort.signal }); abort.abort(new Error('synthetic caller cancellation'));
  await assert.rejects(pending, /synthetic caller cancellation/);
  const disposed = extractor.extract({ messages, model }); extractor.dispose();
  await assert.rejects(disposed, { code: 'MEMORY_EXTRACT_ABORTED' });
  await assert.rejects(() => extractor.extract({ messages, model }), { code: 'MEMORY_EXTRACT_ABORTED' });
  const before = signals.length;
  await assert.rejects(() => timed.extract({ messages, model, signal: abort.signal }), /synthetic caller cancellation/);
  assert.equal(signals.length, before);
});

test('missing agentless boundary is unavailable and does not inherit a private initiator', async () => {
  let calls = 0;
  const extractor = createMemoryExtractor({ ctx: { llm: { stream() { calls++; } } } });
  await assert.rejects(() => extractor.extract({ messages, model }), { code: 'MEMORY_EXTRACT_UNAVAILABLE' }); assert.equal(calls, 0);
});

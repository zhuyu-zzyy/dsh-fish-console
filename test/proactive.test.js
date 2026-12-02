import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { makeOutreach, wakeId } from '../lib/proactive/service.js';
import { IDLE, LEASE } from '../lib/proactive/store.js';
import { inWindow } from '../lib/proactive/topics.js';
import { parseWhen, reminderCommand } from '../lib/proactive/reminders.js';

const base = new Date(2026, 11, 1, 10).getTime();
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-outreach-test-')),
    file = path.join(dir, 'questions.sqlite');
  const calls = [],
    log = [];
  const env = { t: base, grant: 'epoch-1', route: true, offline: false, session: 'allowed' };
  const agent = {
    session: { id: 'allowed', log, isOwnSeq: () => true },
    phase: { kind: 'idle', turn: 1 },
    inbox: { hasPending: false, nextTurn: [] },
    followup: (m) => calls.push(m),
  };
  const service = () =>
    makeOutreach({
      file,
      grant: (id) => (id === 'allowed' ? env.grant : ''),
      checkGrant: async () => env.route,
      targets: async () => (env.grant ? [{ id: 'allowed', title: '测试私聊' }] : []),
      getAgent: async (sid) => (!env.offline && agent.session.id === sid ? agent : null),
      now: () => env.t,
    });
  let api = service();
  t.after(() => {
    api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    env,
    agent,
    calls,
    log,
    file,
    get api() {
      return api;
    },
    restart() {
      api.close();
      api = service();
    },
    async enable(start = '09:00', end = '21:30') {
      const { config } = await api.snapshot();
      return (
        await api.action({
          ...config,
          enabled: true,
          sessionId: 'allowed',
          topics: ['drawing'],
          start,
          end,
          action: 'settings',
        })
      ).config;
    },
    async remind(question, sec = 2, id = randomUUID()) {
      const { config } = await api.snapshot();
      return api.action({
        action: 'reminder',
        question,
        due: env.t + sec * 1000,
        requestId: id,
        revision: config.revision,
      });
    },
    async render(custom = async (seed) => seed) {
      const id = wakeId(calls.at(-1));
      const question = await api.prepare(agent, id, custom);
      assert.ok(question);
      question.check();
      const message = {
        id: randomUUID(),
        role: 'assistant',
        source: { kind: 'model', provider: 'local', model: 'fake' },
        content: [{ type: 'text', text: question.text }],
      };
      const event = { seq: log.length, type: 'assistant/message', data: { turn: agent.phase.turn, message } };
      log.push(event);
      return { id, event, text: question.text };
    },
  };
}

test('enabled preferences survive a restart with no recipient and wait for an explicit authorized selection', async (t) => {
  const f = fixture(t);
  f.env.grant = '';
  const initial = await f.api.snapshot();
  const saved = await f.api.action({
    ...initial.config, action: 'settings', enabled: true, start: '08:15', end: '19:45', topics: ['music', 'food'],
  });
  assert.deepEqual(saved.config, { ...initial.config, enabled: true, start: '08:15', end: '19:45', topics: ['music', 'food'], revision: 1 });
  assert.deepEqual(saved.targets, []);
  assert.equal(saved.valid, false);
  assert.equal(saved.lastStatus, '等待选择接收私聊');
  f.restart();
  assert.deepEqual(await f.api.snapshot(), saved);

  f.env.grant = 'epoch-1';
  f.env.t += IDLE + 1;
  await f.api.tick();
  assert.equal(f.calls.length, 0);
  assert.equal((await f.api.snapshot()).targets.length, 1);
  await assert.rejects(f.api.action({ action: 'trial', revision: 1 }), { httpStatus: 409 });
  await assert.rejects(f.remind('画完了吗？'), { httpStatus: 409 });
  await assert.rejects(f.api.action({ ...saved.config, action: 'settings', sessionId: 'other' }), { httpStatus: 403 });
  assert.deepEqual((await f.api.snapshot()).config, saved.config);

  const active = await f.api.action({ ...saved.config, action: 'settings', sessionId: 'allowed' });
  assert.equal(active.valid, true);
  const planned = await f.remind('画完了吗？');
  assert.equal(planned.questions.length, 1);
  const cleared = await f.api.action({ ...active.config, action: 'settings', sessionId: '' });
  assert.equal(cleared.config.enabled, true);
  f.env.t += IDLE + 1;
  await f.api.tick();
  assert.equal(f.calls.length, 0);
  const reselected = await f.api.action({ ...cleared.config, action: 'settings', sessionId: 'allowed' });
  assert.deepEqual(reselected.questions, []);
});

test('ordinary opening waits for idle, prioritizes reminders, stays in the selected session and stops at one per day', async (t) => {
  const f = fixture(t);
  await f.api.tick();
  assert.equal(fs.existsSync(f.file), false);
  await f.enable();
  f.env.t += IDLE - 1;
  await f.api.tick();
  assert.equal(f.calls.length, 0);
  await f.remind('画完了吗？', 1);
  f.env.t += 2000;
  await Promise.all([f.api.tick(), f.api.tick()]);
  assert.equal(f.calls.length, 1);
  let q = await f.render();
  assert.equal(q.text, '画完了吗？');
  f.api.settled(f.agent, q.id, q.event);
  f.env.t += IDLE;
  await f.api.tick();
  assert.equal(f.calls.length, 1);
  const input = {
    role: 'user',
    source: { kind: 'user' },
    id: 'me-1',
    content: [{ type: 'text', text: '画好了' }],
  };
  assert.equal(
    await f.api.input({ ...f.agent, session: { ...f.agent.session, id: 'other' } }, input, async () => true),
    null,
  );
  const next = await f.api.input(f.agent, input, async () => true);
  assert.equal(next.context.id, q.event.data.message.id);
  f.env.t += IDLE;
  await f.api.tick();
  assert.equal(f.calls.length, 2);
  q = await f.render();
  f.api.settled(f.agent, q.id, q.event);
  await f.api.input(f.agent, { ...input, id: 'me-2' }, async () => true);
  f.env.t += IDLE;
  await f.api.tick();
  assert.equal(f.calls.length, 2);
});
test('recovery reconciles a committed assistant turn before retrying, including reply context after restart', async (t) => {
  const f = fixture(t);
  await f.enable();
  await f.remind('水彩画完了吗？');
  f.env.t += 3000;
  await f.api.tick();
  const question = await f.render();
  f.restart();
  f.env.t += LEASE + 1;
  await f.api.tick();
  await f.api.tick();
  assert.equal(f.calls.length, 1);
  assert.equal((await f.api.snapshot()).questions[0].status, 'sent');
  const answer = await f.api.input(
    f.agent,
    { role: 'user', source: { kind: 'user' }, id: 'reply', content: [{ type: 'text', text: '好了' }] },
    async () => true,
  );
  assert.equal(answer.context.id, question.event.data.message.id);
  assert.equal((await f.api.snapshot()).questions.length, 0);
});
test('restart before delivery retries once with the same durable key and suppresses stale wakeups', async (t) => {
  const f = fixture(t);
  await f.enable();
  await f.remind('唱完了吗？');
  f.env.t += 3000;
  await f.api.tick();
  const id = wakeId(f.calls[0]);
  f.restart();
  f.env.t += LEASE + 1;
  await f.api.tick();
  await f.api.tick();
  assert.equal(wakeId(f.calls[1]), id);
  const q = await f.render();
  f.api.settled(f.agent, id, q.event);
  assert.equal(await f.api.prepare(f.agent, id, async () => ''), null);
  const peers = [f.api.tick(), f.api.tick()];
  await Promise.all(peers);
  assert.equal(f.calls.length, 2);
});
test('quiet hours, a busy target, offline sessions, revocation during generation and route changes', async (t) => {
  const f = fixture(t);
  let c = await f.enable('22:00', '06:00');
  await f.remind('早呀？');
  f.env.t += 3000;
  await f.api.tick();
  assert.equal(f.calls.length, 0);
  c = (await f.api.action({ ...c, action: 'settings', start: '00:00', end: '00:00' })).config;
  f.agent.phase.kind = 'running';
  await f.api.tick();
  f.agent.phase.kind = 'idle';
  f.env.offline = true;
  await f.api.tick();
  f.env.offline = false;
  f.env.route = false;
  await f.api.tick();
  assert.equal(f.calls.length, 0);
  f.env.route = true;
  await f.api.tick();
  const id = wakeId(f.calls.at(-1));
  f.env.grant = 'epoch-2';
  assert.equal(await f.api.prepare(f.agent, id, async () => ''), null);
  assert.equal((await f.api.snapshot()).questions.length, 0);
  const after = await f.api.action({ ...c, action: 'settings', enabled: false });
  assert.equal(after.config.enabled, false);
  await f.enable('00:00', '00:00');
  f.env.t += IDLE;
  await f.api.tick();
  const current = wakeId(f.calls.at(-1));
  assert.equal(
    await f.api.prepare(f.agent, current, async () => {
      f.env.route = false;
      return '出个题吗？';
    }),
    null,
  );
  assert.equal(inWindow(new Date(2026, 0, 2, 1).getTime(), '22:00', '06:00'), true);
});
test('independent requests are repeatable, skipping does not save preferences, and a cancelled wake is silent', async (t) => {
  const f = fixture(t);
  const c = await f.enable();
  const key = randomUUID();
  await f.remind('同一件事？', 1, key);
  let x = await f.remind('同一件事？', 1, key);
  assert.equal(x.questions.length, 1);
  f.env.t += 2000;
  await f.api.tick();
  const id = wakeId(f.calls.at(-1));
  await f.api.action({ action: 'cancel', id, revision: c.revision });
  assert.equal(await f.api.prepare(f.agent, id, async () => ''), null);
  await assert.rejects(() => f.api.action({ ...c, revision: -1, action: 'settings' }), /变化/);
});
test('Chinese reminder dates and plain chat remain distinct', () => {
  const local = (d, h, m = 0) => new Date(2026, 11, d, h, m).getTime();
  for (const [phrase, value] of [
    ['周日晚饭后', local(6, 19)],
    ['明晚八点', local(2, 20)],
    ['下周一上午九点半', local(7, 9, 30)],
    ['三分钟后', base + 180000],
    ['2026-12-03 18:45', local(3, 18, 45)],
    ['下午三点', local(1, 15)],
  ])
    assert.equal(parseWhen(phrase, base), value, phrase);
  assert.equal(
    reminderCommand('周日晚饭后问问我，那幅水彩有没有画完', base).question,
    '那幅水彩有没有画完？',
  );
  assert.equal(reminderCommand('你怎么不问我这件事？', base), null);
  assert.equal(reminderCommand('明天老师会问我画完了吗？', base), null);
  assert.ok(reminderCommand('明天合适时问我，画完了吗？', base).error);
  assert.ok(!Number.isFinite(parseWhen('2026-02-30 09:00', base)));
});

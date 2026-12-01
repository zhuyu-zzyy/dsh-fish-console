import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textOf = message => Array.isArray(message.content)
  ? message.content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
  : typeof message.content === 'string' ? message.content : '';
const internal = new Set(['runtime-context', 'tool-registry', 'ptc-mode']);

// Observe only newly committed user events. Never replay historical session
// logs, use assistant guesses, or mine our own injected memory contexts.
export function registerMemoryExtraction(ctx, { store, identity, extractor, getSettings, commitCandidates,
  maxQueued = 16, maxInputChars = 6000 } = {}) {
  const frames = new Map(), queue = [], disposers = [], idleWaiters = new Set();
  let disposed = false, generation = 0, running = null, completed = 0, failed = 0, skipped = 0, lastError = null;
  const settings = () => getSettings() || { enabled: false };
  const on = (name, fn) => { const dispose = ctx.on(name, fn); if (typeof dispose === 'function') disposers.push(dispose); };
  const agentFor = session => {
    const candidates = (ctx.agents?.list?.() || []).filter(agent => agent.session === session);
    return candidates.length === 1 ? candidates[0] : null;
  };
  const valid = async item => !disposed && settings().enabled && item.generation === generation
    && !item.controller.signal.aborted && await identity.verifyExtraction(item.agent, item.grant);
  function notifyIdle() {
    if (running || queue.length) return;
    for (const done of idleWaiters) done();
    idleWaiters.clear();
  }
  async function finish(item, state, candidates = [], errorCode) {
    if (!item.jobId) return;
    try {
      await store.finishExtraction({ scope: item.grant.scope, jobId: item.jobId, state, candidates, ...(errorCode ? { errorCode } : {}) });
    } catch { /* A cancelled or already terminal job must never be revived. */ }
  }
  async function process(item) {
    try {
      if (!await valid(item)) { skipped++; return; }
      const reserved = await store.reserveExtraction({ scope: item.grant.scope, sourceId: item.sourceId,
        sourceSessionId: item.grant.sessionId, maxPerDay: item.maxPerDay });
      if (!reserved.accepted) { skipped++; return; }
      item.jobId = reserved.jobId;
      if (!await valid(item)) { skipped++; await finish(item, 'cancelled', [], 'AUTHORIZATION_CHANGED'); return; }
      const proposals = await extractor.extract({ messages: item.messages, model: item.model,
        signal: item.controller.signal, maxCandidates: item.maxCandidates });
      if (!await valid(item)) { skipped++; await finish(item, 'cancelled', [], 'AUTHORIZATION_CHANGED'); return; }
      const candidates = proposals.map(row => ({ text: row.text, kind: row.kind, occurredAt: row.occurredAt,
        source: { sessionId: item.grant.sessionId, eventId: row.sourceMessageId, kind: 'user', excerpt: row.excerpt } }));
      // The host serializes this admission with configuration writes. The
      // Worker also checks the persisted session fence inside the transaction.
      const admitted = await commitCandidates(item, async () => {
        if (!await valid(item)) return false;
        const job = await store.finishExtraction({ scope: item.grant.scope, jobId: item.jobId, state: 'completed', candidates });
        return job.state === 'completed';
      });
      if (admitted) { completed++; lastError = null; }
      else { skipped++; await finish(item, 'cancelled', [], 'AUTHORIZATION_CHANGED'); }
    } catch (error) {
      const cancelled = disposed || item.controller.signal.aborted || item.generation !== generation;
      if (cancelled) skipped++;
      else { failed++; lastError = '本次自动提取未完成，未写入正式记忆'; }
      await finish(item, cancelled ? 'cancelled' : 'failed', [], cancelled ? 'CANCELLED' : 'EXTRACTION_FAILED');
    }
  }
  function pump() {
    if (running || disposed) { notifyIdle(); return; }
    const item = queue.shift();
    if (!item) { notifyIdle(); return; }
    running = item;
    void process(item).finally(() => { running = null; pump(); });
  }
  function cancel(reason = 'CONFIG_CHANGED') {
    generation++;
    frames.clear();
    skipped += queue.length; queue.splice(0);
    running?.controller.abort(new Error(reason));
    notifyIdle();
  }
  on('session/event', (session, event) => {
    if (disposed || !settings().enabled) return;
    const agent = agentFor(session);
    if (!agent) return;
    if (event?.type === 'turn/start') { frames.delete(agent); return; }
    if (event?.type === 'user/message') {
      const message = event.data;
      if (internal.has(message?.source?.kind)) return;
      const grant = identity.captureExtraction(agent);
      const turn = agent.phase?.kind === 'running' ? agent.phase.turn : null;
      if (!grant || turn === null || message?.role !== 'user' || message.source?.kind !== 'user'
        || typeof message.id !== 'string' || !message.id || !Number.isSafeInteger(event.seq)) { frames.delete(agent); return; }
      let frame = frames.get(agent);
      if (!frame || frame.turn !== turn) { frame = { turn, grant, messages: [], size: 0, invalid: false }; frames.set(agent, frame); }
      if (frame.grant.revision !== grant.revision) frame.invalid = true;
      const text = textOf(message).trim();
      if (!text || text.length > maxInputChars) { skipped++; return; }
      if (frame.messages.some(row => row.id === message.id)) { frame.invalid = true; return; }
      frame.messages.push({ id: message.id, text }); frame.size += text.length;
      // Drop whole oldest messages, never truncate a qualifier or evidence.
      while (frame.size > maxInputChars || frame.messages.length > 32) frame.size -= frame.messages.shift().text.length;
      return;
    }
    if (event?.type !== 'turn/end') return;
    const frame = frames.get(agent); frames.delete(agent);
    if (!frame || frame.invalid || frame.turn !== event.data?.turn || event.data?.reason?.kind !== 'completed' || !frame.messages.length) return;
    const grant = identity.captureExtraction(agent);
    if (!grant || grant.revision !== frame.grant.revision || queue.length >= maxQueued) { skipped++; return; }
    let model;
    try { model = agent.session?.requestHeader?.()?.config || agent.model?.current?.() || agent.options; } catch {}
    if (typeof model?.provider !== 'string' || !model.provider || typeof model.model !== 'string' || !model.model) { skipped++; return; }
    const config = settings();
    queue.push({ agent, grant, model: { provider: model.provider, model: model.model }, messages: frame.messages,
      maxCandidates: config.maxPerTurn || 3, maxPerDay: config.maxPerDay || 20, controller: new AbortController(), generation,
      sourceId: 'committed-turn:' + digest([grant.sessionId, frame.messages]) });
    pump();
  });
  on('agent/disposed', ({ agent } = {}) => {
    frames.delete(agent);
    for (let i = queue.length - 1; i >= 0; i--) if (queue[i].agent === agent) { queue.splice(i, 1); skipped++; }
    if (running?.agent === agent) running.controller.abort(new Error('SESSION_DISPOSED'));
    notifyIdle();
  });
  const waitForIdle = () => !running && !queue.length ? Promise.resolve() : new Promise(resolve => idleWaiters.add(resolve));
  const service = {
    cancel,
    status: () => ({ enabled: !disposed && settings().enabled === true, queued: queue.length, running: !!running, completed, failed, skipped, lastError }),
    waitForIdle,
    async dispose() {
      if (disposed) return waitForIdle();
      disposed = true; cancel('DISPOSED');
      for (const dispose of disposers.reverse()) dispose();
      await extractor.dispose();
      await waitForIdle();
    },
  };
  return service;
}

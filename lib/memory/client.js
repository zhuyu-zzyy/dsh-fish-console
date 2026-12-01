import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';

const deserializeError = value => Object.assign(new Error(value.message), { code: value.code });
const localError = (message, code) => Object.assign(new Error(message), { code });
const scopeFields = ['profile', 'kind', 'roleId', 'principalId', 'audience', 'spaceId'];
function eventScope(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== scopeFields.length) return null;
  if (scopeFields.some(key => typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 1024 || value[key].includes('\0'))) return null;
  const scope = Object.fromEntries(scopeFields.map(key => [key, value[key].trim()]));
  return ['companion', 'work'].includes(scope.kind) ? Object.freeze(scope) : null;
}

// Native SQLite is loaded only by the worker and only after feature activation.
export function createMemoryStore({ file, timeoutMs = 10000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60000) throw new Error('Invalid memory worker timeout');
  const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { file } });
  const pending = new Map(), listeners = new Set(); let sequence = 0, failure, closing = false, closed = false, closePromise;
  let resolveStopped;
  const stopped = new Promise(resolve => { resolveStopped = resolve; });
  let resolveReady, rejectReady;
  const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  ready.catch(() => {});
  const fail = error => {
    failure ||= error; clearTimeout(startupTimer); rejectReady(failure);
    for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(failure); }
    pending.clear();
  };
  const startupTimer = setTimeout(() => {
    fail(localError('Memory worker startup timed out', 'MEMORY_WORKER_TIMEOUT')); void worker.terminate();
  }, timeoutMs);
  worker.on('message', message => {
    if (message.ready) { clearTimeout(startupTimer); resolveReady(); return; }
    if (message.startupError) { fail(deserializeError(message.startupError)); return; }
    const request = pending.get(message.id); if (!request) return;
    pending.delete(message.id); clearTimeout(request.timer);
    if (message.error) request.reject(deserializeError(message.error)); else request.resolve(message.value);
  });
  worker.on('error', fail);
  worker.on('exit', code => {
    closed = true;
    if (pending.size || !closing) fail(localError(`Memory worker exited (${code})`, 'MEMORY_WORKER_EXIT'));
    resolveStopped();
  });
  const call = async (method, args, allowClosing = false) => {
    if (failure) throw failure;
    if (closed || (closing && !allowClosing)) throw localError('Memory store is closed', 'MEMORY_CLOSED');
    args = structuredClone(args);
    await ready;
    if (failure) throw failure;
    return await new Promise((resolve, reject) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        fail(localError('Memory worker request timed out', 'MEMORY_WORKER_TIMEOUT')); void worker.terminate();
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { worker.postMessage({ id, method, args }); }
      catch (error) { clearTimeout(timer); pending.delete(id); reject(error); }
    });
  };
  const notify = event => {
    for (const listener of [...listeners]) {
      try { const result = listener(event); result?.catch?.(() => {}); } catch {}
    }
  };
  const mutate = async (method, args) => {
    const scope = eventScope(args?.scope), operationId = randomUUID();
    notify(Object.freeze({ scope, phase: 'start', operationId }));
    try { return await call(method, args); }
    finally {
      // A request timeout is not proof that SQLite stopped. Keep invalidation
      // pending until the failed worker has actually exited; never restore an
      // older snapshot just because a deadline expired.
      const event = Object.freeze({ scope, phase: 'settled', operationId });
      if (failure && !closed) void stopped.then(() => notify(event));
      else notify(event);
    }
  };
  return {
    remember: args => mutate('remember', args), search: args => call('search', args),
    recall: args => call('recall', args), list: args => call('list', args),
    pin: args => mutate('pin', args), forget: args => mutate('forget', args),
    revise: args => mutate('revise', args), history: args => call('history', args), importRecords: args => mutate('importRecords', args),
    putEmbedding: args => call('putEmbedding', args), embeddingCandidates: args => call('embeddingCandidates', args), vectorSearch: args => call('vectorSearch', args),
    onChange(listener) {
      if (typeof listener !== 'function') throw new TypeError('Memory change listener must be a function');
      if (closing || closed) throw localError('Memory store is closed', 'MEMORY_CLOSED');
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bindSession: args => call('bindSession', args), blockSession: args => call('blockSession', args),
    sessionBinding: args => call('sessionBinding', args),
    reserveExtraction: args => call('reserveExtraction', args), finishExtraction: args => call('finishExtraction', args),
    listCandidates: args => call('listCandidates', args), reviewCandidate: args => mutate('reviewCandidate', args),
    stats: () => call('stats'), rebuildIndex: () => call('rebuildIndex'), rebuildIndexes: args => mutate('rebuildIndexes', args),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      closePromise = (async () => {
        try { if (!closed && !failure) await call('close', undefined, true); }
        finally { clearTimeout(startupTimer); await worker.terminate(); closed = true; listeners.clear(); }
      })();
      return closePromise;
    },
  };
}

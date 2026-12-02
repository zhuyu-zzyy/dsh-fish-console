import { parentPort, Worker, workerData } from 'node:worker_threads';
import { openMemoryDatabase, EVENT_PUBLIC_METHODS } from './store.js';
import { fileIdentity } from './retrieval-postings-worker.js';
import { isAbsolute } from 'node:path';

const serializeError = error => ({ message: error.message || 'Memory database failed', code: error.code || 'MEMORY_DATABASE_ERROR' });
const methods = new Set(['remember', 'search', 'recall', 'list', 'pin', 'forget', 'stats', 'rebuildIndex', 'bindSession', 'blockSession', 'sessionBinding',
  'reserveExtraction', 'finishExtraction', 'listCandidates', 'reviewCandidate', 'revise', 'history', 'importRecords',
  'putEmbedding', 'embeddingCandidates', 'vectorSearch', 'rebuildIndexes', 'searchDetailed',
  'beginRetrievalRebuild', 'continueRetrievalBuild', 'retrievalBuildStatus', 'close', ...EVENT_PUBLIC_METHODS]);
try {
  const { file } = workerData;
  const initialIdentity = typeof file === 'string' && isAbsolute(file) ? fileIdentity(file) : null;
  const store = openMemoryDatabase({ ...workerData, deferPostingsOnOpen: file !== ':memory:' });
  const openedIdentity = file === ':memory:' ? null : fileIdentity(file);
  const identity = !initialIdentity || initialIdentity === openedIdentity ? openedIdentity : null;
  const idleMs = 8, maxDeferralMs = 100;
  let closed = false, rebuilding = false, timer = null, immediate = null;
  let requestedAt = null, lastForegroundAt = performance.now(), nextBatchAt = 0;
  const maxPostingAttempts = 2;
  let postingAttempts = 0, postingJob = null;
  function startPostingClear(schemaCookie, writing) {
    const cancellation = new Int32Array(new SharedArrayBuffer(4));
    const worker = new Worker(new URL('./retrieval-postings-worker.js', import.meta.url), {
      workerData: { owner: 'posting-reset', file, identity, schemaCookie, cancellation },
    });
    let result;
    const done = new Promise(resolve => {
      worker.on('message', message => {
        if (message.write) writing();
        else result = message;
      });
      worker.on('error', error => { result = { error: serializeError(error) }; });
      worker.once('exit', () => resolve(result ?? { result: 'unavailable' }));
    });
    return { done, cancel: () => Atomics.store(cancellation, 0, 1) };
  }
  function cancelContinuation() {
    if (timer !== null) clearTimeout(timer);
    if (immediate !== null) clearImmediate(immediate);
    timer = immediate = null;
  }
  function dueAt() {
    // Foreground traffic may defer maintenance, but cannot starve it forever.
    // The next-batch cooldown is separate: a slow indivisible document still
    // earns a pause even if foreground traffic already used the deferral.
    return Math.max(nextBatchAt, Math.min(lastForegroundAt + idleMs, requestedAt + maxDeferralMs));
  }
  function continueIndex() {
    if (closed || rebuilding || timer !== null || immediate !== null) return;
    if (store.retrievalBuildStatus().complete) { requestedAt = null; return; }
    requestedAt ??= performance.now();
    timer = setTimeout(() => {
      timer = null;
      // A timer alone can run before the port's queued messages. The check
      // phase gives those foreground messages a chance to postpone this batch.
      immediate = setImmediate(async () => {
        immediate = null;
        if (closed) return;
        if (performance.now() < dueAt()) { continueIndex(); return; }
        if (store.retrievalBuildStatus().complete) { requestedAt = null; return; }
        requestedAt = null; rebuilding = true;
        const startedAt = performance.now(), workerBatch = {}; let batch, failed = false, writing = false;
        const markWriting = () => {
          if (writing) return;
          writing = true;
          parentPort.postMessage({ retrievalChange: 'start' });
        };
        try {
          const schemaCookie = identity ? store.pendingPostingsClear() : null;
          if (schemaCookie === null) postingAttempts = 0;
          if (schemaCookie !== null && postingAttempts < maxPostingAttempts) {
            postingAttempts++;
            try {
              postingJob = startPostingClear(schemaCookie, markWriting);
              const { result, error } = await postingJob.done;
              if (error) parentPort.postMessage({ retrievalBuildError: error });
              if (result !== 'busy') postingAttempts = maxPostingAttempts;
            } catch (error) {
              postingAttempts = maxPostingAttempts;
              parentPort.postMessage({ retrievalBuildError: serializeError(error) });
            } finally { postingJob = null; }
          } else {
            markWriting();
            batch = store.continueRetrievalBuild({ limit: 50, maxDurationMs: 8 }, workerBatch);
          }
        } catch (error) { failed = true; parentPort.postMessage({ retrievalBuildError: serializeError(error) }); }
        finally {
          if (writing) parentPort.postMessage({ retrievalChange: 'settled' });
          rebuilding = false;
          const elapsedMs = Math.max(performance.now() - startedAt, batch?.elapsedMs || 0);
          // Permit a closer follow-up only after successful, moderate key
          // progress already entered through the ordinary idle window.
          const idleKeyProgress = !failed && workerBatch.progressedKeys && elapsedMs <= 32
            && startedAt - lastForegroundAt >= idleMs;
          const factor = idleKeyProgress ? 0.60 : 1;
          nextBatchAt = performance.now() + Math.max(idleMs, Math.min(maxDeferralMs, elapsedMs * factor));
        }
        // A failed transaction remains resumable, but is not retried in a loop.
        if (!failed) continueIndex();
      });
    }, Math.max(0, dueAt() - performance.now()));
  }
  parentPort.on('message', async ({ id, method, args }) => {
    const continuationPending = requestedAt !== null;
    // Once the maximum deferral expires, keep the existing timer/check queued.
    // Recreating a zero-delay timer for every fast request can itself starve
    // maintenance indefinitely because Node rounds that delay up to 1 ms.
    if (method === 'close' || !continuationPending || performance.now() < requestedAt + maxDeferralMs) cancelContinuation();
    try {
      if (!methods.has(method)) throw new Error('Unsupported memory operation');
      if (closed) throw new Error('Memory database is closed');
      if (method === 'close') {
        closed = true;
        requestedAt = null;
        if (postingJob) { postingJob.cancel(); await postingJob.done; }
      }
      if (method === 'beginRetrievalRebuild' && store.pendingPostingsClear() === null) postingAttempts = 0;
      const value = store[method](args);
      parentPort.postMessage({ id, value });
      if (method === 'close') parentPort.close();
    } catch (error) { parentPort.postMessage({ id, error: serializeError(error) }); }
    finally {
      lastForegroundAt = performance.now();
      if (!closed && (continuationPending || method === 'beginRetrievalRebuild')) continueIndex();
    }
  });
  parentPort.postMessage({ ready: true });
  continueIndex();
} catch (error) {
  parentPort.postMessage({ startupError: serializeError(error) });
  parentPort.close();
}

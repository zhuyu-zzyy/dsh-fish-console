import { parentPort, workerData } from 'node:worker_threads';
import { openMemoryDatabase } from './store.js';

const serializeError = error => ({ message: error.message || 'Memory database failed', code: error.code || 'MEMORY_DATABASE_ERROR' });
const methods = new Set(['remember', 'search', 'recall', 'list', 'pin', 'forget', 'stats', 'rebuildIndex', 'bindSession', 'blockSession', 'sessionBinding',
  'reserveExtraction', 'finishExtraction', 'listCandidates', 'reviewCandidate', 'revise', 'history', 'importRecords',
  'putEmbedding', 'embeddingCandidates', 'vectorSearch', 'rebuildIndexes', 'close']);
try {
  const store = openMemoryDatabase(workerData);
  parentPort.on('message', ({ id, method, args }) => {
    try {
      if (!methods.has(method)) throw new Error('Unsupported memory operation');
      const value = store[method](args);
      parentPort.postMessage({ id, value });
      if (method === 'close') parentPort.close();
    } catch (error) { parentPort.postMessage({ id, error: serializeError(error) }); }
  });
  parentPort.postMessage({ ready: true });
} catch (error) {
  parentPort.postMessage({ startupError: serializeError(error) });
  parentPort.close();
}

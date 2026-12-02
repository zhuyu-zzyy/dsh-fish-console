import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { matchQuery } from './tokenizer.js';

const SCOPE_FIELDS = ['profile', 'kind', 'roleId', 'principalId', 'audience', 'spaceId'];
const SETTINGS_FIELDS = ['enabled', 'endpoint', 'model', 'allowRemote', 'minScore'];
const error = (message, code = 'MEMORY_SEMANTIC_INVALID_INPUT') => Object.assign(new Error(message), { code });
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function scopeOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== SCOPE_FIELDS.length
    || SCOPE_FIELDS.some(key => typeof value[key] !== 'string' || !value[key].trim() || value[key].length > 1024 || value[key].includes('\0'))
    || !['companion', 'work'].includes(value.kind)) throw error('语义检索需要完整且可信的记忆空间。');
  return Object.freeze(Object.fromEntries(SCOPE_FIELDS.map(key => [key, value[key].trim()])));
}
const scopeKey = scope => JSON.stringify(SCOPE_FIELDS.map(key => scope[key]));
const limitOf = (value, fallback, max) => {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw error(`数量必须在 1–${max} 之间。`);
  return value;
};

export function normalizeSemanticSettings(raw) {
  if (raw === undefined) raw = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(key => !SETTINGS_FIELDS.includes(key))) throw error('语义检索设置格式无效。');
  const enabled = raw.enabled ?? false, allowRemote = raw.allowRemote ?? false, minScore = raw.minScore ?? 0.35;
  const endpoint = raw.endpoint ?? 'http://127.0.0.1:11434', model = raw.model ?? '';
  if (typeof enabled !== 'boolean' || typeof allowRemote !== 'boolean' || typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0 || minScore > 1
    || typeof endpoint !== 'string' || endpoint.length > 2048 || /[\u0000-\u0020\u007f?#]/.test(endpoint)
    || typeof model !== 'string' || model.length > 256 || /[\u0000-\u0020\u007f]/.test(model) || (enabled && !model)) throw error('语义检索开关、模型、地址或相似度设置无效。');
  let url;
  try { url = new URL(endpoint); } catch { throw error('Embedding 服务地址无效。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw error('Embedding 地址只允许 HTTP(S)，不能包含凭据、查询参数或片段。');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = hostname === 'localhost' || hostname === '::1' || (isIP(hostname) === 4 && hostname.startsWith('127.'));
  if (!loopback && (!allowRemote || url.protocol !== 'https:')) throw error('远程 Embedding 需要明确允许远程访问，并使用 HTTPS。');
  const normalizedEndpoint = url.origin + url.pathname.replace(/\/+$/, '');
  return Object.freeze({ enabled, endpoint: normalizedEndpoint, model, allowRemote, minScore });
}

export function semanticModelKey(settings) {
  const value = normalizeSemanticSettings(settings);
  return 'ollama:' + digest(['embed-v1', value.endpoint, value.model]);
}

function normalizedVector(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4096 || value.some(item => typeof item !== 'number' || !Number.isFinite(item))) throw error('Embedding 返回的向量无效。', 'MEMORY_SEMANTIC_INVALID_VECTOR');
  const scale = Math.max(...value.map(Math.abs));
  if (!scale) throw error('Embedding 返回了零向量。', 'MEMORY_SEMANTIC_INVALID_VECTOR');
  const length = Math.sqrt(value.reduce((sum, item) => sum + (item / scale) ** 2, 0));
  return value.map(item => (item / scale) / length);
}

async function boundedJson(response, signal, maxBytes = 4 * 1024 * 1024) {
  if (!response?.ok || response.redirected) throw error('Embedding 服务未返回成功结果。', 'MEMORY_SEMANTIC_UNAVAILABLE');
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw error('Embedding 响应超过大小限制。', 'MEMORY_SEMANTIC_INVALID_VECTOR');
  if (!response.body || typeof response.body.getReader !== 'function') throw error('Embedding 响应缺少可读取的正文。', 'MEMORY_SEMANTIC_UNAVAILABLE');
  const reader = response.body.getReader(), chunks = []; let size = 0, done = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const part = await reader.read();
      if (part.done) { done = true; break; }
      size += part.value.byteLength;
      if (size > maxBytes) throw error('Embedding 响应超过大小限制。', 'MEMORY_SEMANTIC_INVALID_VECTOR');
      chunks.push(Buffer.from(part.value));
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')); }
    catch { throw error('Embedding 响应不是完整 JSON。', 'MEMORY_SEMANTIC_INVALID_VECTOR'); }
  } finally {
    if (!done) { try { Promise.resolve(reader.cancel()).catch(() => {}); } catch {} }
    try { reader.releaseLock(); } catch {}
  }
}

function authorizedRecord(row, expectedScope) {
  if (!row || typeof row.id !== 'string' || !row.id || !Number.isSafeInteger(row.revision) || row.revision < 1
    || row.status !== 'active' || typeof row.text !== 'string' || !row.text.trim() || row.text.length > 16384
    || (row.kind === 'task' && ['done', 'cancelled'].includes(row.taskStatus))) return false;
  try { return scopeKey(scopeOf(row.scope)) === scopeKey(expectedScope); } catch { return false; }
}

function fuse(keyword, semantic, limit) {
  const merged = new Map();
  for (const [channel, rows] of [['keyword', keyword], ['semantic', semantic]]) {
    const seen = new Set();
    rows.forEach((row, index) => {
      if (seen.has(row.id)) return;
      seen.add(row.id);
      let entry = merged.get(row.id);
      if (entry && entry.row.revision > row.revision) return;
      if (!entry || entry.row.revision < row.revision) {
        entry = { row, keywordRank: null, semanticRank: null, rrfScore: 0 };
        merged.set(row.id, entry);
      }
      entry[channel + 'Rank'] = index + 1;
      entry.rrfScore += 1 / (60 + index + 1);
      if (channel === 'semantic') entry.row = { ...entry.row, semanticScore: row.semanticScore };
    });
  }
  return [...merged.values()].sort((a, b) => b.rrfScore - a.rrfScore || (a.keywordRank ?? Infinity) - (b.keywordRank ?? Infinity)
    || a.row.id.localeCompare(b.row.id)).slice(0, limit).map(entry => ({ ...entry.row,
      retrieval: { keywordRank: entry.keywordRank, semanticRank: entry.semanticRank, rrfScore: entry.rrfScore } }));
}

/** Optional embedding path. Only approved scoped memory text and the current
 * query are sent. Ollama /api/embed contract: https://docs.ollama.com/api/embed
 * No lazy indexing, model download, credentials, history or candidate inputs. */
export function createSemanticMemory({ store, getSettings = () => undefined, fetch: fetchImpl = globalThis.fetch,
  timeoutMs = 1200, indexTimeoutMs = 15000, maxInFlight = 2 } = {}) {
  if (!store || typeof getSettings !== 'function' || typeof fetchImpl !== 'function'
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000
    || !Number.isSafeInteger(indexTimeoutMs) || indexTimeoutMs < 1 || indexTimeoutMs > 120000
    || !Number.isSafeInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 8) throw new TypeError('语义检索服务配置无效。');
  const requests = new Set(), indexing = new Map(), epochs = new Map(), pending = new Map(), dimensions = new Map(), globalPending = new Set();
  let globalEpoch = 0;
  let disposed = false, generation = 0, policy = null, offChange, disposal, searches = 0, fallbacks = 0, indexed = 0, skipped = 0, failed = 0, lastError = null;
  const epoch = scope => (epochs.get(scopeKey(scope)) || 0) + globalEpoch;
  const busy = scope => globalPending.size > 0 || pending.has(scopeKey(scope));
  function cancel() {
    generation++;
    for (const controller of requests) controller.abort(error('语义检索配置已变化，已取消旧请求。', 'MEMORY_SEMANTIC_CANCELLED'));
  }
  function snapshot() {
    const settings = normalizeSemanticSettings(getSettings()), nextPolicy = JSON.stringify(settings);
    if (policy !== null && policy !== nextPolicy) cancel();
    policy = nextPolicy;
    return { settings, generation, policy, modelKey: semanticModelKey(settings) };
  }
  function current(start) {
    if (disposed) return false;
    try { const next = snapshot(); return next.generation === start.generation && next.policy === start.policy; } catch { return false; }
  }
  function changed(event) {
    if (disposed || !event || !['start', 'settled'].includes(event.phase) || typeof event.operationId !== 'string') return;
    if (event.global === true && event.reason === 'retrieval-rebuild') {
      if (event.phase === 'start') { if (globalPending.has(event.operationId)) return; globalPending.add(event.operationId); }
      else globalPending.delete(event.operationId);
      globalEpoch++; return;
    }
    let scope;
    try { scope = scopeOf(event.scope); } catch { return; }
    const key = scopeKey(scope);
    epochs.set(key, (epochs.get(key) || 0) + 1);
    let operations = pending.get(key);
    if (event.phase === 'start') {
      if (!operations) { operations = new Set(); pending.set(key, operations); }
      operations.add(event.operationId);
    } else {
      operations?.delete(event.operationId);
      if (!operations?.size) pending.delete(key);
    }
  }
  if (typeof store.onChange === 'function') offChange = store.onChange(changed);
  async function embeddings(start, texts, signal, duration) {
    if (!current(start) || !start.settings.enabled) throw error('语义检索已关闭或配置已变化。', 'MEMORY_SEMANTIC_CANCELLED');
    if (requests.size >= maxInFlight) throw error('Embedding 服务当前繁忙。', 'MEMORY_SEMANTIC_BUSY');
    if (!Array.isArray(texts) || !texts.length || texts.length > 16 || texts.some(text => typeof text !== 'string' || !text.trim() || text.length > 16384)
      || texts.reduce((size, text) => size + text.length, 0) > 32768) throw error('Embedding 输入超过批次预算。');
    signal?.throwIfAborted();
    const controller = new AbortController(); requests.add(controller);
    const abort = () => controller.abort(signal.reason || error('语义检索已取消。', 'MEMORY_SEMANTIC_CANCELLED'));
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => controller.abort(error('Embedding 请求超时，已降级中文关键词检索。', 'MEMORY_SEMANTIC_TIMEOUT')), duration);
    let rejectAborted;
    const aborted = new Promise((_, reject) => { rejectAborted = () => reject(controller.signal.reason); controller.signal.addEventListener('abort', rejectAborted, { once: true }); });
    aborted.catch(() => {});
    const operation = async () => {
      const response = await fetchImpl(start.settings.endpoint + '/api/embed', { method: 'POST', redirect: 'error', credentials: 'omit',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: start.settings.model, input: texts, truncate: false }), signal: controller.signal });
      const payload = await boundedJson(response, controller.signal);
      controller.signal.throwIfAborted();
      if (!Array.isArray(payload?.embeddings) || payload.embeddings.length !== texts.length) throw error('Embedding 返回的向量数量不符。', 'MEMORY_SEMANTIC_INVALID_VECTOR');
      const vectors = payload.embeddings.map(normalizedVector), size = vectors[0].length;
      if (vectors.some(vector => vector.length !== size) || (dimensions.has(start.modelKey) && dimensions.get(start.modelKey) !== size)) throw error('Embedding 模型的向量维度发生变化。', 'MEMORY_SEMANTIC_INVALID_VECTOR');
      if (!current(start)) throw error('Embedding 返回前配置已变化。', 'MEMORY_SEMANTIC_CANCELLED');
      dimensions.set(start.modelKey, size);
      return vectors;
    };
    try { return await Promise.race([operation(), aborted]); }
    catch (cause) { if (!controller.signal.aborted) controller.abort(cause); throw cause; }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.signal.removeEventListener('abort', rejectAborted); requests.delete(controller); }
  }
  function noteFailure(cause) {
    lastError = { code: typeof cause?.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(cause.code) ? cause.code : 'MEMORY_SEMANTIC_UNAVAILABLE', message: '语义检索暂不可用，中文关键词检索仍可使用。' };
  }
  const unknownCoverage = reason => ({ version: 1, strategy: 'legacy-array', candidateScanComplete: false,
    indexComplete: false, historyComplete: false, reason });
  const envelope = (lexical, semantic, records = lexical.records) => ({ records,
    retrieval: { legacy: lexical.retrieval, semantic: { version: 1, strategy: 'semantic', historyComplete: false, ...semantic } } });
  const fallbackEnvelope = (initial, current, reason, limit) => envelope(current, { status: 'fallback', reason,
    outputLimitReached: current.records.length > limit,
    ...(initial && JSON.stringify(initial.retrieval) !== JSON.stringify(current.retrieval)
      ? { initialKeywordRetrieval: initial.retrieval } : {}) }, current.records.slice(0, limit));
  async function keywords(scope, query, limit, signal) {
    if (disposed) throw error('语义检索服务已关闭。', 'MEMORY_SEMANTIC_CLOSED');
    signal?.throwIfAborted();
    if (busy(scope)) return { records: [], retrieval: unknownCoverage('pending_writes') };
    const startEpoch = epoch(scope), detailed = typeof store.searchDetailed === 'function';
    const value = await store[detailed ? 'searchDetailed' : 'search']({ scope, query, limit });
    const rows = Array.isArray(value) ? value : value.records;
    if (!Array.isArray(rows)) throw error('关键词检索返回结构无效。');
    const retrieval = Array.isArray(value) ? unknownCoverage('coverage_unavailable') : value.retrieval;
    signal?.throwIfAborted();
    if (disposed) throw error('语义检索服务已关闭。', 'MEMORY_SEMANTIC_CLOSED');
    if (busy(scope) || startEpoch !== epoch(scope)) return { records: [], retrieval: { ...retrieval,
      candidateScanComplete: false, indexComplete: false, historyComplete: false, reason: 'changed_during_search' } };
    const records = rows.filter(row => authorizedRecord(row, scope));
    return { records, retrieval: records.length === rows.length ? retrieval : { ...retrieval,
      indexComplete: false, historyComplete: false, reason: 'invalid_candidates' } };
  }
  const service = {
    async search(input) { return (await service.searchDetailed(input)).records; },
    async searchDetailed({ scope: inputScope, query, limit, signal } = {}) {
      const scope = scopeOf(inputScope), count = limitOf(limit, 8, 100);
      if (typeof query !== 'string' || query.length > 16384) throw error('搜索内容最多 16384 字符。');
      if (disposed) throw error('语义检索服务已关闭。', 'MEMORY_SEMANTIC_CLOSED');
      signal?.throwIfAborted();
      if (!matchQuery(query)) return { records: [], retrieval: { semantic: { version: 1, strategy: 'semantic',
        status: 'skipped', reason: 'no_query_terms', historyComplete: false } } };
      if (busy(scope)) return envelope({ records: [], retrieval: unknownCoverage('pending_writes') },
        { status: 'skipped', reason: 'pending_writes', candidateScanComplete: false });
      searches++;
      // Long turn text still benefits from the tokenizer's bounded 128-token
      // FTS query. It must not expand the separately approved embedding budget.
      if (query.length > 2000) { fallbacks++; return envelope(await keywords(scope, query, count, signal),
        { status: 'skipped', reason: 'query_budget' }); }
      let start;
      try { start = snapshot(); } catch (cause) { fallbacks++; noteFailure(cause); return envelope(await keywords(scope, query, count, signal),
        { status: 'fallback', reason: lastError.code }); }
      const candidateLimit = Math.min(100, Math.max(24, count * 3)), startEpoch = epoch(scope);
      const lexical = await keywords(scope, query, start.settings.enabled ? candidateLimit : count, signal);
      if (!start.settings.enabled) return envelope(lexical, { status: 'disabled', reason: 'disabled' }, lexical.records.slice(0, count));
      if (!current(start) || busy(scope)) return fallbackEnvelope(lexical, await keywords(scope, query, count, signal), 'settings_changed', count);
      try {
        const [vector] = await embeddings(start, [query], signal, timeoutMs);
        const semantic = await store.vectorSearch({ scope, modelKey: start.modelKey, vector, limit: candidateLimit, minScore: start.settings.minScore });
        signal?.throwIfAborted();
        if (!current(start) || busy(scope) || startEpoch !== epoch(scope)) return fallbackEnvelope(lexical,
          await keywords(scope, query, count, signal), 'settings_changed', count);
        const allowed = semantic.filter(row => authorizedRecord(row, scope) && Number.isFinite(row.semanticScore) && row.semanticScore >= start.settings.minScore);
        lastError = null;
        const records = fuse(lexical.records, allowed, count);
        return envelope(lexical, { status: 'used', reason: 'embedding_coverage_unavailable', candidateLimit,
          candidateScanComplete: false, indexComplete: false,
          outputLimitReached: new Set([...lexical.records, ...allowed].map(row => row.id)).size > count || semantic.length >= candidateLimit }, records);
      } catch (cause) {
        signal?.throwIfAborted();
        if (disposed) throw error('语义检索服务已关闭。', 'MEMORY_SEMANTIC_CLOSED');
        fallbacks++; noteFailure(cause);
        const fallback = busy(scope) || startEpoch !== epoch(scope) ? await keywords(scope, query, count, signal) : lexical;
        return fallbackEnvelope(lexical, fallback, lastError.code, count);
      }
    },
    index({ scope: inputScope, limit, signal } = {}) {
      const scope = scopeOf(inputScope), count = limitOf(limit, 16, 200);
      if (disposed) return Promise.reject(error('语义检索服务已关闭。', 'MEMORY_SEMANTIC_CLOSED'));
      signal?.throwIfAborted();
      let start;
      try { start = snapshot(); } catch (cause) { noteFailure(cause); return Promise.resolve({ indexed: 0, skipped: 0, failed: 1 }); }
      if (!start.settings.enabled || busy(scope)) return Promise.resolve({ indexed: 0, skipped: 0, failed: 0 });
      const startEpoch = epoch(scope);
      const key = scopeKey(scope) + ':' + start.modelKey;
      if (indexing.has(key)) return indexing.get(key);
      const operation = (async () => {
        const result = { indexed: 0, skipped: 0, failed: 0 }, until = Date.now() + indexTimeoutMs;
        let records;
        try { records = await store.embeddingCandidates({ scope, modelKey: start.modelKey, limit: count }); }
        catch (cause) { noteFailure(cause); result.failed++; failed++; return result; }
        const allowed = records.filter(row => authorizedRecord(row, scope));
        result.skipped += records.length - allowed.length;
        while (allowed.length) {
          if (!current(start) || busy(scope) || startEpoch !== epoch(scope) || signal?.aborted || Date.now() >= until) { result.skipped += allowed.length; break; }
          const batch = []; let size = 0;
          while (allowed.length && batch.length < 16 && size + allowed[0].text.length <= 32768) { const row = allowed.shift(); batch.push(row); size += row.text.length; }
          try {
            const vectors = await embeddings(start, batch.map(row => row.text), signal, Math.max(1, until - Date.now()));
            for (let i = 0; i < batch.length; i++) {
              if (!current(start) || busy(scope) || startEpoch !== epoch(scope) || signal?.aborted) { result.skipped += batch.length - i + allowed.length; allowed.splice(0); break; }
              try {
                await store.putEmbedding({ scope, id: batch[i].id, expectedRevision: batch[i].revision, modelKey: start.modelKey, vector: vectors[i] });
                if (current(start)) result.indexed++; else result.skipped++;
              } catch (cause) {
                if (['MEMORY_CONFLICT', 'MEMORY_NOT_FOUND'].includes(cause?.code)) result.skipped++;
                else { result.failed++; noteFailure(cause); }
              }
            }
          } catch (cause) {
            result.failed += batch.length; result.skipped += allowed.length; allowed.splice(0); noteFailure(cause);
          }
        }
        indexed += result.indexed; skipped += result.skipped; failed += result.failed;
        if (!result.failed && current(start)) lastError = null;
        return result;
      })();
      indexing.set(key, operation);
      void operation.finally(() => { if (indexing.get(key) === operation) indexing.delete(key); }).catch(() => {});
      return operation;
    },
    cancel,
    async drain() { await Promise.allSettled([...indexing.values()]); },
    status() {
      let settings;
      try { settings = snapshot(); } catch (cause) { noteFailure(cause); }
      return { enabled: !disposed && settings?.settings.enabled === true, modelKey: settings?.modelKey || null,
        searches, fallbacks, indexed, skipped, failed, indexing: indexing.size, pendingRequests: requests.size, lastError, disposed };
    },
    dispose() {
      if (disposal) return disposal;
      disposed = true; cancel(); offChange?.();
      disposal = (async () => { await service.drain(); pending.clear(); globalPending.clear(); epochs.clear(); dimensions.clear(); })();
      return disposal;
    },
  };
  return service;
}

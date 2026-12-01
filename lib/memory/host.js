import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { cleanMemoryConfig, loadMemoryConfig, memoryPaths } from './config.js';
import { createMemoryIdentity } from './identity.js';
import { createMemoryStore } from './client.js';
import { registerMemoryRuntime } from './runtime.js';
import { createMemoryExtractor } from './extractor.js';
import { registerMemoryExtraction } from './extraction.js';
import { createSemanticMemory } from './semantic.js';
import { previewMemoryImport } from './importer.js';
import { updateJson } from '../json-store.js';
import { resolveRole } from '../roles.js';

const revision = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message, httpStatus = 400) => Object.assign(new Error(message), { httpStatus });
const stale = () => fail('记忆设置或记录已更新，请刷新后再操作。草稿尚未保存。', 409);
const scopeOf = (profile, row) => ({ profile, kind: row.kind, roleId: row.roleId, principalId: row.principalId,
  audience: row.kind === 'companion' ? 'private' : 'project', spaceId: row.spaceId });
function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) throw fail('记忆请求包含不支持的字段');
}
function paging(body) {
  const limit = body.limit ?? 20, offset = body.offset ?? 0, query = body.query ?? '';
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1000000
    || typeof query !== 'string' || query.length > 2000) throw fail('检索条件或分页范围无效');
  return { query, limit, offset };
}

export function registerConsoleMemory(ctx, { home, profile = 'desktop', getConfig, getCatalog, refreshCatalog = async () => {}, privateRuntime, getRouteIssues = async () => [] }) {
  const paths = memoryPaths(home, profile), loaded = loadMemoryConfig(paths.configFile);
  let config = loaded.config, configError = loaded.error;
  let store, identity, runtime, extraction, semantic, unchange, unclaim, closing, disposed = false, storageState = 'disabled', startupError = null;
  const previews = new Map(), indexQueues = new Map();
  let savingConfig = false, activeWrites = 0, rebuilding = false;
  const currentRevision = () => revision(config);
  const extractionSettings = () => ({ enabled: !disposed && !configError && config.enabled && config.extraction?.enabled === true,
    maxPerTurn: config.extraction?.maxPerTurn || 3, maxPerDay: config.extraction?.maxPerDay || 20 });
  const semanticSettings = () => ({ ...config.semantic, enabled: !disposed && !configError && !savingConfig && !rebuilding && config.enabled && config.semantic?.enabled === true });
  function ensureSemantic() {
    return semantic ||= createSemanticMemory({ store, getSettings: semanticSettings });
  }
  function indexChanged({ scope, phase } = {}) {
    if (phase !== 'settled' || !semanticSettings().enabled || !config.bindings.some(row => revision(scopeOf(profile, row)) === revision(scope))) return;
    const key = revision(scope), existing = indexQueues.get(key);
    if (existing) { existing.dirty = true; return; }
    const item = { dirty: true }; indexQueues.set(key, item);
    // Let every store listener observe the settled event before indexing.
    // Semantic pending-write accounting may be subscribed after this callback.
    void Promise.resolve().then(async () => {
      while (item.dirty && semanticSettings().enabled && config.bindings.some(row => revision(scopeOf(profile, row)) === key)) {
        item.dirty = false;
        await ensureSemantic().index({ scope, limit: 16 });
      }
    }).catch(() => {}).finally(() => { if (indexQueues.get(key) === item) indexQueues.delete(key); });
  }
  function ensureExtraction() {
    if (extraction) return extraction;
    if (typeof ctx.llm?.stream !== 'function' || typeof ctx.agents?.withoutInitiator !== 'function') throw fail('宿主尚未提供独立的提取模型调用接口', 503);
    const extractor = createMemoryExtractor({ ctx });
    extraction = registerMemoryExtraction(ctx, { store, identity, extractor, getSettings: extractionSettings,
      commitCandidates: async (_item, action) => {
        if (savingConfig || disposed || !extractionSettings().enabled) return false;
        activeWrites++;
        try { return await action(); } finally { activeWrites--; }
      } });
    return extraction;
  }
  function ensureStore() {
    if (disposed) throw fail('记忆服务已关闭', 503);
    if (store) return store;
    storageState = 'starting';
    const created = store = createMemoryStore({ file: paths.databaseFile });
    startupError = null;
    void created.stats().then(() => { if (store === created) storageState = 'ready'; }, () => { if (store === created) storageState = 'unavailable'; });
    identity = createMemoryIdentity({ store, profile, getMemoryConfig: () => config, getConfig, getCatalog, refreshCatalog, privateRuntime, getRouteIssues });
    unclaim = ctx.on('agent/inbox/claimed', payload => identity.claim(payload));
    try {
      runtime = registerMemoryRuntime(ctx, { store, enabled: () => config.enabled && !configError,
        resolveTurn: identity.resolveTurn, checkTurn: identity.checkTurn, eligible: identity.eligible, rejectTurn: identity.rejectTurn,
        search: input => semanticSettings().enabled ? ensureSemantic().search(input) : store.search(input) });
      unchange = store.onChange(indexChanged);
      if (extractionSettings().enabled) ensureExtraction();
    } catch {
      unchange?.(); runtime?.dispose();
      unclaim?.(); void created.close().catch(() => {});
      store = identity = runtime = unclaim = undefined;
      storageState = 'unavailable'; startupError = '记忆模块未能启动，请检查宿主接口后重试';
      throw fail(startupError, 503);
    }
    return store;
  }
  // A preexisting DB needs its history guard even if access has been disabled.
  if (config.enabled || fs.existsSync(paths.databaseFile)) ensureStore();
  const dispose = () => closing ||= (async () => { disposed = true; previews.clear(); unchange?.(); unclaim?.(); await extraction?.dispose(); await semantic?.dispose(); await runtime?.dispose(); await store?.close(); })();
  ctx.effect(() => dispose);
  function status() {
    return { enabled: config.enabled, schemaVersion: 3, state: configError ? 'invalid-config' : storageState,
      error: configError || startupError || (storageState === 'unavailable' ? 'SQLite 存储暂不可用，请检查隔离环境' : null),
      bindings: { companion: config.bindings.filter(row => row.kind === 'companion').length, work: config.bindings.filter(row => row.kind === 'work').length },
      extraction: extraction?.status() || { enabled: false, queued: 0, running: false, completed: 0, failed: 0, skipped: 0, lastError: null },
      semantic: semantic?.status() || { enabled: semanticSettings().enabled, indexed: 0, failed: 0, lastError: null },
      ...(runtime ? { runtime: runtime.status(), identity: identity.status() } : {}) };
  }
  function spaces() {
    const result = new Map(), roles = getConfig()?.roles || [];
    for (const row of config.bindings) {
      const scope = scopeOf(profile, row), id = revision(scope);
      if (!result.has(id)) result.set(id, { id, kind: row.kind, roleId: row.roleId,
        roleLabel: roles.find(role => role.id === row.roleId)?.label || row.roleId,
        principalId: row.principalId, spaceId: row.spaceId, sessionIds: [] });
      result.get(id).sessionIds.push(row.sessionId);
    }
    return [...result.values()];
  }
  function authorized(space, baseRevision) {
    if (disposed) throw fail('记忆服务已关闭', 503);
    if (configError) throw fail(configError, 503);
    if (baseRevision !== undefined && baseRevision !== currentRevision()) throw stale();
    const row = config.bindings.find(row => revision(scopeOf(profile, row)) === space);
    if (!row) throw fail('记忆空间不存在或已不在当前配置中', 404);
    return { scope: scopeOf(profile, row), revision: currentRevision() };
  }
  function recheck(auth) {
    if (disposed || configError || currentRevision() !== auth.revision) throw stale();
  }
  function assertExpected(body) {
    if (typeof body.baseRevision !== 'string' || body.baseRevision !== currentRevision()) throw stale();
  }
  async function candidates() {
    await refreshCatalog();
    const catalog = getCatalog(), consoleConfig = getConfig(), result = [];
    for (const session of catalog.sessions || []) {
      const role = consoleConfig && resolveRole(consoleConfig, session).role;
      let reason = '';
      if (!role || !session.workspace || session.ambiguous) reason = '工作区尚未明确绑定角色';
      else if (session.parentId || session.origin === 'subagent') reason = '子代理不能绑定长期记忆';
      const companionEligible = !reason && !!role.privateChat?.enabled && role.privateChat.localSessions.includes(session.id);
      result.push({ sessionId: session.id, title: session.title || session.id, workspace: session.workspace || '', roleId: role?.id || '', roleLabel: role?.label || '',
        workEligible: !reason, companionEligible, reason: reason || (!companionEligible ? '陪伴记忆需先在“与我私聊”选择这间本机会话' : '') });
    }
    return result;
  }
  function refreshConfig() {
    if (savingConfig || activeWrites) return;
    const disk = loadMemoryConfig(paths.configFile);
    if (revision(disk.config) !== currentRevision() || disk.error) { extraction?.cancel('CONFIG_CHANGED'); semantic?.cancel(); previews.clear(); }
    // External edits become visible on an explicit management refresh.
    config = disk.config; configError = disk.error;
    if (config.enabled && !store) ensureStore();
    if (extractionSettings().enabled) ensureExtraction();
  }
  async function overview({ reload = true } = {}) {
    if (reload) refreshConfig();
    const choices = await candidates();
    return { protocolVersion: 1, config: structuredClone(config), baseRevision: currentRevision(), status: status(), spaces: spaces(), candidates: choices };
  }
  async function save(body) {
    fields(body, ['config', 'baseRevision']); assertExpected(body);
    if (configError) throw fail(configError, 503);
    const started = currentRevision(), next = cleanMemoryConfig(body.config), previous = config;
    const choices = await candidates(), catalog = new Map(choices.map(choice => [choice.sessionId, choice]));
    const old = new Map(previous.bindings.map(row => [row.sessionId, row]));
    for (const row of next.bindings) {
      const changed = revision(row) !== revision(old.get(row.sessionId) || null);
      if (next.enabled || changed) {
        const candidate = catalog.get(row.sessionId);
        if (!candidate || !(row.kind === 'companion' ? candidate.companionEligible : candidate.workEligible)
          || candidate.workspace !== row.workspace || candidate.roleId !== row.roleId) throw fail('新绑定必须选择角色、工作区和私聊权限均符合条件的已知会话');
        if ((await getRouteIssues([row.sessionId])).length) throw fail('所选会话连接了平台路由或路由无法确认，请选择独立本机会话');
        if (store) {
          const fence = await store.sessionBinding({ profile, sessionId: row.sessionId });
          if (fence && (fence.blocked || revision(fence.scope) !== revision(scopeOf(profile, row)))) throw fail('这间会话已使用另一归属的记忆或已被隔离，请新建会话后绑定', 409);
        }
      }
    }
    // Validate activation before persisting enabled=true. A failed registration
    // must not leave a closed Worker in use or claim the feature is running.
    if (next.enabled) await ensureStore().stats();
    if (next.enabled && next.extraction?.enabled) ensureExtraction();
    if (currentRevision() !== started) throw stale();
    updateJson(paths.configFile, raw => {
      const disk = Object.keys(raw).length ? cleanMemoryConfig(raw) : { version: 1, enabled: false, bindings: [] };
      if (revision(disk) !== started) throw stale();
      return next;
    }, path.join(paths.directory, 'backups'), 'memory-config');
    const persisted = loadMemoryConfig(paths.configFile);
    if (persisted.error || revision(persisted.config) !== revision(next)) throw fail('记忆设置保存后回读不一致，请刷新检查', 409);
    config = persisted.config; configError = null;
    return overview({ reload: false });
  }
  async function records(body) {
    fields(body, ['space', 'query', 'offset', 'limit', 'kind', 'taskStatus', 'occurredFrom', 'occurredTo']);
    const auth = authorized(body.space), input = paging(body);
    for (const key of ['kind', 'taskStatus', 'occurredFrom', 'occurredTo']) if (body[key] !== undefined && body[key] !== '') input[key] = body[key];
    const result = store ? await store.list({ scope: auth.scope, ...input }) : { records: [], total: 0, limit: input.limit, offset: input.offset };
    recheck(auth); return { ...result, baseRevision: auth.revision };
  }
  async function remember(body) {
    fields(body, ['space', 'baseRevision', 'requestId', 'text', 'kind', 'pinned', 'occurredAt']); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision);
    if (typeof body.requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId)) throw fail('手动记录缺少有效请求标识');
    const memory = await ensureStore().remember({ scope: auth.scope, sourceId: 'console:' + body.requestId,
      source: { sessionId: 'fish-console', eventId: body.requestId, kind: 'manual' },
      text: body.text, kind: body.kind ?? 'fact', pinned: body.pinned ?? false, occurredAt: body.occurredAt ?? null });
    recheck(auth); return { memory };
  }
  async function edit(body, method) {
    fields(body, ['space', 'baseRevision', 'id', 'expectedRevision', ...(method === 'pin' ? ['pinned'] : [])]); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision);
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1) throw fail('记录修订号无效');
    if (!store) throw fail('记忆记录不存在', 404);
    const result = await store[method]({ scope: auth.scope, id: body.id, expectedRevision: body.expectedRevision,
      ...(method === 'pin' ? { pinned: body.pinned } : {}) });
    recheck(auth); return method === 'pin' ? { memory: result } : { result };
  }
  async function listCandidates(body) {
    fields(body, ['space', 'offset', 'limit']);
    const auth = authorized(body.space), { offset, limit } = paging(body);
    const result = store ? await store.listCandidates({ scope: auth.scope, offset, limit, status: 'pending' }) : { candidates: [], total: 0, offset, limit };
    recheck(auth); return { ...result, baseRevision: auth.revision };
  }
  async function reviewCandidate(body) {
    fields(body, ['space', 'baseRevision', 'id', 'expectedRevision', 'decision']); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision);
    if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 1 || !['accept', 'dismiss'].includes(body.decision)) throw fail('候选修订号或审核操作无效');
    if (!store) throw fail('候选记忆不存在', 404);
    const result = await store.reviewCandidate({ scope: auth.scope, id: body.id, expectedRevision: body.expectedRevision, decision: body.decision });
    recheck(auth); return result;
  }
  async function revise(body) {
    fields(body, ['space', 'baseRevision', 'id', 'expectedRevision', 'text', 'kind', 'occurredAt', 'taskStatus']); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision);
    if (!store) throw fail('记忆记录不存在', 404);
    const input = { scope: auth.scope, id: body.id, expectedRevision: body.expectedRevision };
    for (const key of ['text', 'kind', 'occurredAt', 'taskStatus']) if (Object.hasOwn(body, key)) input[key] = body[key];
    const memory = await store.revise(input); recheck(auth); return { memory };
  }
  async function history(body) {
    fields(body, ['space', 'id']); const auth = authorized(body.space);
    if (!store) throw fail('记忆记录不存在', 404);
    const history = await store.history({ scope: auth.scope, id: body.id });
    recheck(auth); return { history, baseRevision: auth.revision };
  }
  function importPreview(body) {
    fields(body, ['space', 'sourceKey', 'payload']); const auth = authorized(body.space);
    const result = previewMemoryImport(body), now = Date.now();
    for (const [id, row] of previews) if (row.expires < now) previews.delete(id);
    while (previews.size >= 8) previews.delete(previews.keys().next().value);
    const previewId = randomUUID();
    previews.set(previewId, { auth, ...result, expires: now + 600000, committing: false });
    return { ...result, previewId, baseRevision: auth.revision };
  }
  async function importCommit(body) {
    fields(body, ['space', 'baseRevision', 'previewId']); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision), preview = previews.get(body.previewId);
    if (!preview || preview.expires < Date.now() || preview.auth.revision !== auth.revision || revision(preview.auth.scope) !== revision(auth.scope)) throw fail('导入预览已过期或空间已变化，请重新预览', 409);
    if (preview.committing) throw fail('这份预览正在导入，请稍后刷新记录', 409);
    if (!preview.count) throw fail('这份预览没有可导入的记录');
    preview.committing = true;
    try {
      const result = await ensureStore().importRecords({ scope: auth.scope, sourceKey: preview.sourceKey, records: preview.records });
      recheck(auth);
      return { imported: result.imported, duplicates: result.duplicates };
    } finally { preview.committing = false; }
  }
  async function indexSemantic(body) {
    fields(body, ['space', 'baseRevision']); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision);
    if (!semanticSettings().enabled) throw fail('请先保存并启用语义检索设置');
    ensureStore();
    const result = await ensureSemantic().index({ scope: auth.scope, limit: 100 });
    recheck(auth); return result;
  }
  async function rebuildIndexes(body) {
    fields(body, ['space', 'baseRevision']); assertExpected(body);
    const auth = authorized(body.space, body.baseRevision);
    if (rebuilding) throw fail('正在重建索引，请稍后刷新', 409);
    rebuilding = true;
    try {
      // A same-tag model update can change dimensionality. Disposing clears
      // in-memory dimension signatures after all earlier writes have settled.
      await semantic?.dispose(); semantic = undefined;
      const result = await ensureStore().rebuildIndexes({ scope: auth.scope });
      recheck(auth); return result;
    } finally { rebuilding = false; }
  }
  async function saveExclusive(body) {
    if (savingConfig || activeWrites) throw fail('正在保存记忆或设置，请稍后重试；本次设置尚未保存', 409);
    savingConfig = true;
    extraction?.cancel('CONFIG_SAVE');
    semantic?.cancel(); previews.clear();
    try { return await save(body); } finally { savingConfig = false; }
  }
  async function mutate(action) {
    if (savingConfig) throw fail('记忆设置正在更新，请稍后重试；本次操作尚未执行', 409);
    activeWrites++;
    try { return await action(); } finally { activeWrites--; }
  }
  return { status, dispose, overview, save: saveExclusive, records, listCandidates, history, importPreview, indexSemantic,
    rebuildIndexes: body => mutate(() => rebuildIndexes(body)),
    revise: body => mutate(() => revise(body)), importCommit: body => mutate(() => importCommit(body)),
    reviewCandidate: body => mutate(() => reviewCandidate(body)), remember: body => mutate(() => remember(body)),
    pin: body => mutate(() => edit(body, 'pin')), forget: body => mutate(() => edit(body, 'forget')) };
}

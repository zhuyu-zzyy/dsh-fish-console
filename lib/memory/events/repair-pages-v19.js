import { parseModelJson } from '../model-json.js';
// One bounded repair round, split only when the full request cannot fit.
// Pages are never independently approved or accepted as resumable job input.
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import * as contract from './contract-v19.js';
import { buildContextMembershipConflictsV19 } from './audit-hints-v19.js';
import { prepareEventEvidenceRequest, EVENT_EVIDENCE_DEFAULT_MAX_INPUT_BYTES_V19 } from './request-evidence-v19.js';
import { measureEventRequestBytesV19 } from './request-view-v19.js';

const fail = code => Object.assign(new Error('Invalid complete-event repair page'), { code });
const same = isDeepStrictEqual;
const stable = value => Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const hash = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const exact = (value, keys) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || Reflect.ownKeys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) throw fail('MEMORY_EVENT_REPAIR_PAGE');
};
const round = value => { if (typeof value !== 'string' || !/^[a-f0-9]{32}$/u.test(value)) throw fail('MEMORY_EVENT_REPAIR_PAGE'); return value; };
const ordered = values => [...new Set(values)].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
const sourceDigest = context => hash([context.input.inputFingerprint, context.purpose.fingerprint, context.plan, context.audits]);
// Keep only digests, never source bodies, and never persist this cache. Reusing
// a round in one process must not rebuild every greedy packing prefix for each
// page. Only this module's deeply frozen allocations enter the cache; external
// objects and Worker clones always receive a full verification.
const verifiedAllocations = new WeakMap();
function rememberAllocation(value) {
  verifiedAllocations.set(value, { contextHash: value.baseHash, allocationHash: hash(value) });
  return value;
}
const PAGE_RULES = '\n本次是同一轮修订中的完整组件页，不是新的任务或批准。只返回本页targetEventIds的完整替换组；其它事项只读。完整窗口、固定purpose、全局旧图及本页全部审核意见仍需核对。组件只是共同调度范围，不表示事项应合并。所有原owner都要在替换组中保留，允许本页内合理共享/拆分/合并；不能从页外增加owner。纯context_only不能成为owner，uncertain字段必须为空，原protectedMatterIds保护不会被改名解除。需要修改或新引用页外有owner的原句时返回expansionEventIds，不能私自越页。\n只输出一个对象，恰含pageVersion、pageId、baseHash、result。pageVersion为1，pageId/baseHash原样回传。正常result恰为{"v":19,"owned":[完整具名owner组]}，组格式仍为id/kind/anchorIds/owners/dependencies。不能返回其它页或全图、不能省略尾组。需扩展时result恰为{"expansionEventIds":[页外现有事件ID]}。所有页收齐后宿主仍做全图严格覆盖和独立审核；本页无批准权。';

function checkedContext({ input, purpose, initialPlan, initialAudits }) {
  const batch = contract.sealEventBatchV19({ input, purpose, eventPlan: initialPlan, audits: initialAudits });
  const scope = contract.getEventRepairScopeV19({ input, purpose, eventPlan: batch.eventPlan, audits: batch.audits });
  if (!scope.repairable) throw fail('MEMORY_EVENT_REPAIR_INPUT');
  return { input, purpose, plan: batch.eventPlan, audits: batch.audits, scope };
}

function components(context) {
  const events = context.plan.events, order = new Map(events.map((event, index) => [event.id, index]));
  const parents = events.map((_, index) => index);
  const find = n => { while (parents[n] !== n) n = parents[n]; return n; };
  const join = (left, right) => { const a = find(order.get(left)), b = find(order.get(right)); parents[Math.max(a, b)] = Math.min(a, b); };
  const owners = new Map(context.input.matters.map(matter => [matter.id,
    events.filter(event => [...event.assertionIds, ...event.uncertainIds].includes(matter.id)).map(event => event.id)]));
  for (const ids of owners.values()) for (const id of ids.slice(1)) join(ids[0], id);
  for (const event of events) for (const edge of event.dependencies) for (const matterId of [edge.fromId, edge.toId]) {
    for (const owner of owners.get(matterId)) join(event.id, owner);
  }
  for (const check of context.audits.flatMap(audit => audit.checks)) for (const issue of check.issues) {
    for (const eventId of issue.relatedEventIds) join(check.eventId, eventId);
    for (const matterId of issue.matterIds) for (const owner of owners.get(matterId)) join(check.eventId, owner);
  }
  const groups = new Map();
  for (const event of events) { const id = find(order.get(event.id)); if (!groups.has(id)) groups.set(id, []); groups.get(id).push(event.id); }
  const repairable = new Set(context.audits.flatMap(audit => audit.checks)
    .filter(check => check.issues.some(issue => contract.EVENT_REPAIRABLE_ISSUES_V19.includes(issue.code))).map(check => check.eventId));
  return [...groups.values()].filter(ids => ids.some(id => repairable.has(id)));
}

function pageRequest(context, binding) {
  const request = context.pageBaseRequest ??= contract.buildEventRepairPageBaseRequestV19({ input: context.input, purpose: context.purpose, plan: context.plan, audits: context.audits });
  const data = JSON.parse(request.messages[1].content), targets = new Set(binding.targetEventIds);
  data.audits = context.audits.map(audit => ({ ...contract.eventAuditWireV19(audit),
    checks: contract.eventAuditWireV19(audit).checks.filter(check => targets.has(check.eventId)) })).filter(audit => audit.checks.length);
  // These optional mechanical hints are not a replacement for the full page
  // opinions. Remove rather than leak opinions assigned to another page.
  delete data.membershipHints; delete data.existingDependencyClaims; delete data.contradictoryAuditClaims;
  delete data.contextMembershipConflicts;
  const contextMembershipConflicts = buildContextMembershipConflictsV19(data.audits);
  if (contextMembershipConflicts.items.length) data.contextMembershipConflicts = contextMembershipConflicts;
  data.repairPage = binding;
  const envelope = JSON.stringify({ pageVersion: 1, pageId: binding.pageId, baseHash: binding.baseHash, result: { v: 19, owned: [] } });
  const responseFormat = `\n本页必须返回以下外层JSON结构，pageId和baseHash逐字保留：${envelope}\n把result.owned的空数组替换为本页全部有效组，覆盖${JSON.stringify(binding.ownerIds)}；不要仅返回内部result。`;
  return { maxTokens: 4096, messages: [{ role: 'system', content: request.messages[0].content + PAGE_RULES + responseFormat },
    { role: 'user', content: JSON.stringify(data) }] };
}

function descriptor(context, roundId, baseHash, targetEventIds, index, maxInputBytes) {
  const targets = new Set(targetEventIds);
  const binding = { version: 1, roundId, baseHash, pageId: 'rp_' + hash([roundId, baseHash, targetEventIds]).slice(0, 24), index,
    targetEventIds, readOnlyEventIds: context.plan.events.filter(event => !targets.has(event.id)).map(event => event.id),
    ownerIds: ordered(context.plan.events.filter(event => targets.has(event.id)).flatMap(event => [...event.assertionIds, ...event.uncertainIds])) };
  const request = pageRequest(context, binding), transport = prepareEventEvidenceRequest(request, { maxInputBytes });
  return { ...binding, requestHash: hash(request), preparedBytes: measureEventRequestBytesV19(transport).preparedMessageBytes };
}

/** No job, timer or model dispatch exists here. The caller retains the original
 * absolute deadline and actual admission ledger, and must reserve re-audits. */
export function allocateRepairPagesV19({ input, purpose, initialPlan, initialAudits, roundId,
  maxInputBytes = EVENT_EVIDENCE_DEFAULT_MAX_INPUT_BYTES_V19 } = {}) {
  round(roundId);
  if (!Number.isSafeInteger(maxInputBytes) || maxInputBytes < 1 || maxInputBytes > EVENT_EVIDENCE_DEFAULT_MAX_INPUT_BYTES_V19) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const context = checkedContext({ input, purpose, initialPlan, initialAudits }), baseHash = sourceDigest(context);
  const whole = contract.buildEventRepairRequestV19({ input, purpose, plan: context.plan, audits: context.audits });
  try {
    prepareEventEvidenceRequest(whole, { maxInputBytes });
    return rememberAllocation(freeze({ version: 1, mode: 'single', roundId, baseHash, maxInputBytes, pages: [] }));
  } catch (error) { if (error.code !== 'MEMORY_EVENT_INPUT_CAPACITY') throw error; }
  const pages = []; let pending = [];
  for (const group of components(context)) {
    // A complete component must fit on its own; no partial source or opinion
    // can make an oversized component appear dispatchable.
    descriptor(context, roundId, baseHash, group, pages.length, maxInputBytes);
    try { descriptor(context, roundId, baseHash, [...pending, ...group], pages.length, maxInputBytes); pending.push(...group); }
    catch (error) {
      if (error.code !== 'MEMORY_EVENT_INPUT_CAPACITY' || !pending.length) throw error;
      pages.push(descriptor(context, roundId, baseHash, pending, pages.length, maxInputBytes)); pending = [...group];
    }
  }
  if (pending.length) pages.push(descriptor(context, roundId, baseHash, pending, pages.length, maxInputBytes));
  if (!pages.length) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  return rememberAllocation(freeze({ version: 1, mode: 'paged', roundId, baseHash, maxInputBytes, pages }));
}

function allocationContext(options) {
  const { allocation } = options;
  exact(allocation, ['version', 'mode', 'roundId', 'baseHash', 'maxInputBytes', 'pages']);
  const context = checkedContext(options), cached = verifiedAllocations.get(allocation);
  if (allocation.mode === 'paged' && cached?.contextHash === sourceDigest(context) && cached.allocationHash === hash(allocation)) return context;
  const expected = allocateRepairPagesV19({ ...options, roundId: allocation.roundId, maxInputBytes: allocation.maxInputBytes });
  if (expected.mode !== 'paged' || !same(expected, allocation)) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  return context;
}

export function buildRepairPageRequestV19(options = {}) {
  const context = allocationContext(options), { allocation, pageIndex } = options;
  if (!Number.isSafeInteger(pageIndex) || !allocation.pages[pageIndex]) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const { requestHash, preparedBytes, ...binding } = allocation.pages[pageIndex];
  const request = pageRequest(context, binding);
  if (hash(request) !== requestHash) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  return request;
}

function replace(context, pages) {
  const positions = new Map();
  for (const page of pages) for (const id of page.targetEventIds) {
    if (positions.has(id)) throw fail('MEMORY_EVENT_REPAIR_PAGE'); positions.set(id, page);
  }
  const emitted = new Set(), owned = [];
  for (const event of context.plan.events) {
    const page = positions.get(event.id);
    if (!page) owned.push(...contract.eventOwnedPlanWireV19([event], { compact: false }).owned);
    else if (!emitted.has(page.index)) { emitted.add(page.index); owned.push(...page.owned); }
  }
  // Same global validator as ordinary model plans, without reapplying a raw
  // model text limit to the larger assembled in-memory representation.
  return contract.validateEventPlanObjectV19({ v: 19, owned }, { input: context.input, purpose: context.purpose });
}

function parseWithContext(text, context, allocation, pageIndex) {
  if (typeof text !== 'string' || text.length > contract.EVENT_LIMITS_V19.planMaxChars) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  let value;
  const wrapped = /^```json[ \t]*\r?\n([\s\S]*)\r?\n```$/iu.exec(text.trim());
  try { value = parseModelJson(wrapped ? wrapped[1] : text); } catch { throw fail('MEMORY_EVENT_REPAIR_PAGE'); }
  exact(value, ['pageVersion', 'pageId', 'baseHash', 'result']);
  const page = allocation.pages[pageIndex];
  if (!page || value.pageVersion !== 1 || value.pageId !== page.pageId || value.baseHash !== allocation.baseHash) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  if (value.result && Object.hasOwn(value.result, 'expansionEventIds')) {
    exact(value.result, ['expansionEventIds']); const ids = value.result.expansionEventIds;
    if (!Array.isArray(ids) || !ids.length || ids.length > 64 || new Set(ids).size !== ids.length
      || ids.some(id => !page.readOnlyEventIds.includes(id))) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    throw fail('MEMORY_EVENT_REPAIR_EXPANSION');
  }
  exact(value.result, ['v', 'owned']);
  if (value.result.v !== 19 || !Array.isArray(value.result.owned) || !value.result.owned.length || value.result.owned.length > 64) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const local = new Set(), reserved = new Set(context.plan.events.map(event => event.id)), outside = new Set(context.plan.events
    .filter(event => page.readOnlyEventIds.includes(event.id)).flatMap(event => [...event.assertionIds, ...event.uncertainIds]));
  const ownIds = [];
  const owned = value.result.owned.map((event, index) => {
    exact(event, ['id', 'kind', 'anchorIds', 'owners', 'dependencies']);
    if (typeof event.id !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/u.test(event.id) || local.has(event.id)
      || !Array.isArray(event.owners) || !Array.isArray(event.dependencies)) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    local.add(event.id);
    for (const owner of event.owners) { exact(owner, ['id', 'fields']); ownIds.push(owner.id); }
    for (const edge of event.dependencies) {
      exact(edge, ['fromId', 'toId', 'kind']);
      if (outside.has(edge.fromId) || outside.has(edge.toId)) throw fail('MEMORY_EVENT_REPAIR_EXPANSION');
    }
    let suffix = 0, id;
    do { id = `rp${pageIndex}e${index}_${suffix++}`; } while (reserved.has(id));
    reserved.add(id); return { ...structuredClone(event), id };
  });
  if (!same(ordered(ownIds), page.ownerIds)) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const replacement = { index: pageIndex, targetEventIds: page.targetEventIds, owned };
  contract.validateEventPlanPageObjectV19({ v: 19, owned }, { input: context.input, purpose: context.purpose, ownerIds: page.ownerIds });
  return replacement;
}

export function parseRepairPageV19(text, options = {}) {
  const context = allocationContext(options), { allocation, pageIndex } = options;
  if (!Number.isSafeInteger(pageIndex) || !allocation.pages[pageIndex]) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  return freeze(parseWithContext(text, context, allocation, pageIndex));
}

function mergedRepair(context, pages, version) {
  const plan = replace(context, pages);
  if (version === 1) return plan;
  if (version !== 2) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const eligibleEventIds = new Set(pages.flatMap(page => page.owned.map(group => group.id)));
  return contract.attachSourceReferencesV19(plan, context, {eligibleEventIds, protectedMatterIds:context.scope.protectedMatterIds});
}

export function mergeRepairPagesV19({ receipts, version = 1, ...options } = {}) {
  const context = allocationContext(options), { allocation } = options;
  if (!Array.isArray(receipts) || receipts.length !== allocation.pages.length) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const pages = receipts.map((receipt, index) => {
    exact(receipt, ['pageId', 'requestHash', 'responseText', 'errorCode']);
    if (receipt.pageId !== allocation.pages[index].pageId || receipt.requestHash !== allocation.pages[index].requestHash || receipt.errorCode !== null) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    return parseWithContext(receipt.responseText, context, allocation, index);
  });
  return mergedRepair(context, pages, version);
}

/** Completion proof is ephemeral. It cannot import or resume a different job.
 * Failed raw responses stay in the caller's transport evidence, not in facts. */
export function validateRepairPaginationV19(value, options = {}) {
  exact(value, ['version', 'allocation', 'receipts', 'mergeErrorCode']);
  if (![1,2].includes(value.version)) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const allocation = value.allocation;
  if (allocation?.maxInputBytes !== EVENT_EVIDENCE_DEFAULT_MAX_INPUT_BYTES_V19) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  const context = allocationContext({ ...options, allocation });
  if (!Array.isArray(value.receipts) || !value.receipts.length || value.receipts.length > allocation.pages.length) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  let failure = null, bytes = 0;
  const parsedPages = [];
  for (const [index, receipt] of value.receipts.entries()) {
    exact(receipt, ['pageId', 'requestHash', 'responseText', 'errorCode']);
    if (receipt.pageId !== allocation.pages[index].pageId || receipt.requestHash !== allocation.pages[index].requestHash) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    if (receipt.responseText !== null && (typeof receipt.responseText !== 'string' || receipt.responseText.length > 40000)) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    bytes += Buffer.byteLength(receipt.responseText ?? ''); if (bytes > 1048576) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    if (receipt.errorCode !== null) {
      if (index !== value.receipts.length - 1 || typeof receipt.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]{0,95}$/u.test(receipt.errorCode)) throw fail('MEMORY_EVENT_REPAIR_PAGE');
      failure = receipt.errorCode;
    } else parsedPages.push(parseWithContext(receipt.responseText, context, allocation, index));
  }
  if (failure) {
    if (value.mergeErrorCode !== null) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    return freeze({ plan: null, failureCode: failure, calls: value.receipts.length });
  }
  if (value.receipts.length !== allocation.pages.length) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  let plan;
  try { plan = mergedRepair(context, parsedPages, value.version); }
  catch (error) {
    if (value.mergeErrorCode !== error.code) throw fail('MEMORY_EVENT_REPAIR_PAGE');
    return freeze({ plan: null, failureCode: error.code, calls: value.receipts.length });
  }
  if (value.mergeErrorCode !== null) throw fail('MEMORY_EVENT_REPAIR_PAGE');
  return freeze({ plan, failureCode: null, calls: value.receipts.length });
}

import { createHash } from 'node:crypto';
import { approvedValue } from '../memory/companion-evidence.js';
import { grantScope } from '../memory/session-policy.js';
import { categoryNames } from '../memory/confirmation.js';

export const MAX_FILE = 12 * 1024 * 1024;
export const fault = (message, httpStatus = 400) => Object.assign(new Error(message), { httpStatus });
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const canonical = (value) =>
  JSON.stringify(value, (_, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]])
        )
      : v
  );
export const kinds = ['communication', 'food', 'hobby', 'habit'];
export const logicalScope = ({ roleId, principalId, spaceId }) => ({ roleId, principalId, spaceId });
const manifest = 'manifest.json',
  memories = 'memory/memories.json',
  sources = 'memory/sources.json';
const categories = 'memory/categories.json',
  relationships = 'memory/relationships.json',
  tombstones = 'memory/tombstones.json';
const integrity = 'integrity.json';
const entries = [manifest, memories, sources, categories, relationships, tombstones];
export const hashId = (v) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
export const uuid = (v) => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(v);
const label = (v) => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f\x7f]/u.test(v);
const date = (s) =>
  typeof s === 'string' && s.length === 24 && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const version = (n) => Number.isSafeInteger(n) && n > 0 && n < Number.MAX_SAFE_INTEGER;
const list = Array.isArray;
const check = (ok) => {
  if (!ok) throw fault('备份内容、来源证据或结构无效。');
};
export function fields(value, names) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((k) => Object.hasOwn(value, k))
  );
}
const catalog = kinds.map((id) => ({ id, name: categoryNames[id] }));
export function pack(scope, instanceId, records, deleted, generatedAt = new Date().toISOString()) {
  const parts = {
    [manifest]: { format: 'fishmemory', version: 2, instanceId, generatedAt, scope: logicalScope(scope) },
    [memories]: records.map(({ source, ...row }) => ({ ...row, sourceId: source.id })),
    [categories]: catalog,
    [relationships]: [],
    [sources]: records.map((r) => r.source),
    [tombstones]: deleted,
  };
  parts[integrity] = Object.fromEntries(entries.map((name) => [name, sha(canonical(parts[name]))]));
  return parts;
}
export function unpack(parts) {
  check(fields(parts, [...entries, integrity]) && fields(parts[integrity], entries));
  for (const name of entries)
    if (parts[integrity][name] !== sha(canonical(parts[name]))) throw fault('备份分项校验失败。');
  const header = parts[manifest];
  check(header && header.format === 'fishmemory' && date(header.generatedAt));
  if (![1, 2].includes(header.version)) throw fault('此备份格式版本尚不受支持。');
  check(
    fields(header, ['format', 'version', 'generatedAt', 'scope', ...(header.version === 2 ? ['instanceId'] : [])]) &&
      (header.version === 1 || hashId(header.instanceId))
  );
  const scope = header.scope;
  check(fields(scope, ['roleId', 'principalId', 'spaceId']) && Object.values(scope).every(label));
  check(canonical(parts[categories]) === canonical(catalog));
  if (!list(parts[relationships]) || parts[relationships].length) throw fault('当前陪伴记忆版本无法恢复此关系类型。');
  for (const name of [memories, sources, tombstones]) check(list(parts[name]) && parts[name].length <= 50000);
  const evidence = new Map(),
    ids = new Set();
  for (const s of parts[sources]) {
    check(
      fields(s, [
        'id',
        'device',
        'profile',
        'writer',
        'epoch',
        'message',
        'confirmation',
        'quote',
        'offset',
        'proof',
      ]) &&
        hashId(s.id) &&
        !evidence.has(s.id) &&
        uuid(s.device) &&
        label(s.profile) &&
        label(s.writer) &&
        version(s.epoch) &&
        label(s.message) &&
        label(s.confirmation) &&
        typeof s.quote === 'string' &&
        Number.isSafeInteger(s.offset) &&
        s.offset >= 0 &&
        hashId(s.proof)
    );
    evidence.set(s.id, s);
  }
  const records = parts[memories].map((row) => {
    const old = header.version === 1;
    check(
      fields(row, [
        'id',
        'version',
        'createdAt',
        old ? 'category' : 'kind',
        'value',
        'sourceId',
        ...(old ? [] : ['updatedAt']),
      ])
    );
    const kind = old ? row.category : row.kind,
      updatedAt = old ? null : row.updatedAt;
    check(
      hashId(row.id) &&
        !ids.has(row.id) &&
        version(row.version) &&
        kinds.includes(kind) &&
        (row.createdAt === null || date(row.createdAt)) &&
        (updatedAt === null || date(updatedAt)) &&
        (row.version !== 1 || row.sourceId === row.id)
    );
    const s = evidence.get(row.sourceId);
    check(s);
    const originScope = grantScope(s.profile, { ...scope, kind: 'companion' });
    check(
      approvedValue(
        s.id,
        sha(JSON.stringify(originScope)),
        scope.principalId,
        s.writer,
        s.epoch,
        s.message,
        s.confirmation,
        kind,
        row.value,
        s.quote,
        s.offset,
        s.proof
      )
    );
    evidence.delete(s.id);
    ids.add(row.id);
    return { id: row.id, version: row.version, kind, value: row.value, createdAt: row.createdAt, updatedAt, source: s };
  });
  check(evidence.size === 0);
  const deleted = parts[tombstones].map((t) => {
    check(
      fields(t, ['id', 'version', 'deletedAt']) &&
        hashId(t.id) &&
        !ids.has(t.id) &&
        version(t.version) &&
        date(t.deletedAt)
    );
    ids.add(t.id);
    return t;
  });
  for (const r of records) check(r.source.id === r.id || !ids.has(r.source.id));
  return {
    scope: logicalScope(scope),
    instanceId: header.instanceId ?? null,
    records,
    deleted,
    generatedAt: header.generatedAt,
    version: header.version,
  };
}

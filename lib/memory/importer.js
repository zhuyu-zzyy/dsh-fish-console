import { createHash } from 'node:crypto';

const fail = message => Object.assign(new Error(message), { httpStatus: 400 });
const hash = value => createHash('sha256').update(value).digest('hex');
const kinds = new Set(['fact', 'preference', 'event', 'task', 'reference']);
const credential = text => /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----|\b(?:sk-[\w-]{12,}|gh[pousr]_[a-zA-Z0-9]{16,}|github_pat_[\w]{16,}|AKIA[A-Z0-9]{16}|Bearer\s+\S{8,})\b|(?:api[_ -]?key|password|secret|access[_ -]?token|密码|口令|密钥|令牌)\s*[:：=]\s*\S+/i.test(text);
function date(value, label) {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value.slice(0, 10)) throw fail(label + '需要有效日期或 UTC 时间');
  return value;
}

// Pure conversion of operator-supplied JSON. Never opens a path or discovers an
// old plugin database, and never trusts imported ownership/routing fields.
export function previewMemoryImport({ sourceKey, payload } = {}) {
  if (typeof sourceKey !== 'string' || !sourceKey.trim() || sourceKey.length > 200 || /[\u0000-\u001f]/.test(sourceKey)) throw fail('请为这份来源填写稳定的名称（1–200 字符）');
  sourceKey = sourceKey.trim();
  let data = payload;
  if (typeof data === 'string') {
    if (Buffer.byteLength(data) > 512000) throw fail('每批导入最多 500 KB');
    try { data = JSON.parse(data); } catch { throw fail('导入内容不是有效 JSON'); }
  }
  if (!data || Buffer.byteLength(JSON.stringify(data)) > 512000) throw fail('导入内容无效或超过 500 KB');
  const legacy = !Array.isArray(data) && Array.isArray(data.memories);
  if (!Array.isArray(data) && (!legacy || Object.keys(data).some(key => !['version', 'memories', 'deleted', 'traces', 'policy', 'purgeEpoch'].includes(key)))) throw fail('仅支持记录数组或旧插件单份 memories 导出；请先分开不同会话');
  if (legacy && data.version !== undefined && ![1, 2].includes(data.version)) throw fail('不支持这份旧记忆的版本');
  if (legacy && data.deleted !== undefined && !Array.isArray(data.deleted)) throw fail('旧记忆 deleted 字段必须是数组');
  const input = legacy ? data.memories : data;
  if (!input.length || input.length > 200) throw fail('每批需包含 1–200 条记录');
  const deleted = new Set((legacy ? data.deleted || [] : []).map(row => String(row?.id)));
  const records = [], warnings = [], ids = new Set();
  if (legacy) warnings.push('旧插件的重要性、衰减和事实键不自动映射；导入记录默认不固定。旧创建时间仅保留为来源时间。');
  for (let index = 0; index < input.length; index++) {
    const row = input[index], label = `第 ${index + 1} 条`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw fail(label + '不是记录对象');
    if (!legacy && Object.keys(row).some(key => !['id', 'externalId', 'text', 'kind', 'pinned', 'occurredAt', 'recordedAt'].includes(key))) throw fail(label + '包含不支持的字段；导入不能指定身份或空间');
    const rawId = row.externalId ?? row.id;
    if (!['string', 'number'].includes(typeof rawId) || !String(rawId).trim() || String(rawId).length > 200 || /[\u0000-\u001f]/.test(String(rawId))) throw fail(label + '缺少稳定的 id');
    const externalId = String(rawId);
    if (ids.has(externalId)) throw fail(label + '的 id 重复');
    ids.add(externalId);
    if (deleted.has(externalId) || row.已被取代 || row.refinedSkip || row.deletedAt || row.status === 'deleted') { warnings.push(label + '已删除、被替代或跳过，本次不导入'); continue; }
    if (typeof row.text !== 'string' || !row.text.trim() || row.text.length > 16384 || row.text.includes('\0')) throw fail(label + '正文无效或超过 16384 字符');
    if (credential(row.text)) { warnings.push(label + '疑似包含凭据，本次不导入'); continue; }
    const kind = kinds.has(row.kind) ? row.kind : legacy ? 'fact' : row.kind ?? 'fact';
    if (!kinds.has(kind) || (!legacy && row.pinned !== undefined && typeof row.pinned !== 'boolean')) throw fail(label + '类型或固定标记无效');
    const recordedAt = date(legacy ? row.createdAt : row.recordedAt, label + '来源时间');
    records.push({ externalId, text: row.text.trim(), kind, pinned: legacy ? false : row.pinned ?? false,
      occurredAt: date(row.occurredAt, label + '发生时间'), source: { sessionId: 'legacy:' + hash(sourceKey).slice(0, 32), eventId: externalId,
        kind: 'legacy-import', excerpt: row.text.slice(0, 2048), ...(recordedAt ? { recordedAt } : {}) } });
  }
  return { sourceKey, records, count: records.length, warnings };
}

import { canonical, fault } from './format.js';

export function contents(state) {
  const order = (a, b) => a.id.localeCompare(b.id);
  return {
    records: [...state.live.values()].map((r) => r.record).sort(order),
    deleted: [...state.dead.values()].sort(order),
  };
}
export function planRestore(state, backup, mode, decisions = {}) {
  if (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)) throw fault('冲突选择无效。');
  if (!['full', 'merge', 'overwrite'].includes(mode)) throw fault('恢复模式无效。');
  if (mode === 'full' && state.occupied.size) throw fault('完整恢复需要空的目标空间。请选择合并或覆盖。', 409);
  const actions = [],
    conflicts = [],
    preview = [],
    seen = new Set();
  const counts = { add: 0, same: 0, remove: 0, protected: 0, conflict: 0, replace: 0, withheld: 0 };
  const summary = (row) => ({
    id: row.id,
    version: row.version,
    kind: row.kind,
    value: row.value,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    sourceWriter: row.source.writer,
    message: row.source.message,
    confirmation: row.source.confirmation,
    quote: row.source.quote,
  });
  const hidden = (id) => state.occupied.has(id) && !state.live.has(id) && !state.dead.has(id);
  for (const r of backup.records) {
    seen.add(r.id);
    if (
      hidden(r.id) ||
      (state.occupied.has(r.source.id) && state.occupied.get(r.source.id) !== r.id) ||
      !state.permits(r.source)
    ) {
      counts.withheld++;
      continue;
    }
    const local = state.live.get(r.id)?.record;
    if (state.dead.has(r.id) && mode !== 'overwrite') {
      counts.protected++;
      continue;
    }
    if (local && canonical(local) !== canonical(r)) {
      conflicts.push({ id: r.id, local: summary(local), incoming: summary(r) });
      counts.conflict++;
      if (decisions[r.id] === 'incoming') {
        actions.push({ id: r.id, record: r });
        counts.replace++;
      }
      continue;
    }
    preview.push(summary(r));
    if (local) counts.same++;
    else {
      actions.push({ id: r.id, record: r });
      counts.add++;
    }
  }
  for (const t of backup.deleted) {
    seen.add(t.id);
    if (hidden(t.id)) {
      counts.withheld++;
      continue;
    }
    const old = state.dead.get(t.id);
    if (old && (old.version > t.version || (old.version === t.version && old.deletedAt >= t.deletedAt))) counts.same++;
    else {
      actions.push({ id: t.id, tombstone: t });
      counts.remove++;
    }
  }
  if (mode === 'overwrite')
    for (const [id] of state.live) {
      if (!seen.has(id)) {
        actions.push({ id });
        counts.remove++;
      }
    }
  const choices = new Set(conflicts.map((c) => c.id));
  if (Object.entries(decisions).some(([id, v]) => !choices.has(id) || !['local', 'incoming'].includes(v)))
    throw fault('冲突选择无效，请重新预览。');
  return { actions, counts, conflicts, preview };
}

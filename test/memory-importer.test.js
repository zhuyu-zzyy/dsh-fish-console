import test from 'node:test';
import assert from 'node:assert/strict';
import { previewMemoryImport } from '../lib/memory/importer.js';

test('legacy preview excludes deleted and superseded rows and separates source time from occurred time', () => {
  const result = previewMemoryImport({ sourceKey: '合成陪伴导出', payload: JSON.stringify({ version: 2,
    memories: [{ id: '1', text: '喜欢乌龙茶', createdAt: '2026-11-01T00:00:00.000Z', importance: 1 },
      { id: '2', text: '曾经偏好咖啡', 已被取代: { 被谁: '1' } }, { id: '3', text: '已删除的事实' }], deleted: [{ id: '3' }] }) });
  assert.equal(result.count, 1); assert.equal(result.records[0].occurredAt, null); assert.equal(result.records[0].pinned, false);
  assert.equal(result.records[0].source.recordedAt, '2026-11-01T00:00:00.000Z');
  assert.equal(result.warnings.length, 3);
});
test('portable JSON preview is deterministic and refuses ownership, duplicates, bad dates, excessive input', () => {
  const input = { sourceKey: 'synthetic-work', payload: [{ id: 'task-a', text: '容器离线打包', kind: 'task', occurredAt: '2026-11-10' }] };
  assert.deepEqual(previewMemoryImport(input), previewMemoryImport(input));
  assert.equal(previewMemoryImport(input).records[0].source.kind, 'legacy-import');
  for (const payload of [[{ ...input.payload[0], scope: {} }], [input.payload[0], input.payload[0]],
    [{ ...input.payload[0], occurredAt: '2026-02-30' }], Array(201).fill(input.payload[0]), '/some/old-memory.json', { sessions: [] }]) {
    assert.throws(() => previewMemoryImport({ sourceKey: input.sourceKey, payload }));
  }
});
test('credential-like rows are omitted from preview and never echoed in warnings', () => {
  const result = previewMemoryImport({ sourceKey: 'synthetic', payload: [{ id: 'secret', text: 'password=synthetic-password-value' }, { id: 'safe', text: '项目需要备份' }] });
  assert.equal(result.count, 1); assert.equal(result.records[0].externalId, 'safe');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-password-value/);
});

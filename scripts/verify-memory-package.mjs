import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const sourceRoot = fileURLToPath(new URL('../', import.meta.url));
const sourceMeta = JSON.parse(fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'));
const archive = path.resolve(process.argv[2] || `artifacts/release/${sourceMeta.name}-${sourceMeta.version}.tgz`);
const run = args => {
  const result = spawnSync('tar', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) throw result.error || new Error(result.stderr);
  return result.stdout;
};
const members = run(['-tzf', archive]).trim().split('\n');
assert.ok(members.every(name => name.startsWith('package/') && !name.split('/').includes('..')));
assert.ok(!members.some(name => /(?:^|\/)(?:test|node_modules|artifacts|sessions|backups)\//.test(name) || /\.(?:sqlite(?:-wal|-shm)?|log|tgz)$/.test(name)));
for (const name of ['lib/memory/worker.js', 'lib/memory/store.js', 'lib/memory/client.js', 'lib/memory/semantic.js', 'lib/memory/importer.js', 'lib/client.js', 'docs/memory-system.md',
  'lib/memory-backup/service.js', 'lib/memory-backup/panel.js', 'docs/memory-backup.md',
  'lib/memory/companion-host.js', 'lib/memory/companion-candidates.js', 'lib/memory/companion-profile.js', 'lib/memory/session-policy.js', 'bin/prepare-memory.mjs', 'lib/proactive/service.js', 'lib/avatar/proactive-settings.js']) assert.ok(members.includes('package/' + name), 'missing ' + name);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-package-'));
let store;
try {
  run(['-xzf', archive, '-C', temporary]);
  const root = path.join(temporary, 'package'), meta = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(meta.name, sourceMeta.name);
  assert.equal(meta.version, sourceMeta.version);
  for (const member of members) {
    const relative = member.slice('package/'.length), packaged = path.join(root, relative);
    if (fs.statSync(packaged).isFile()) assert.deepEqual(fs.readFileSync(packaged), fs.readFileSync(path.join(sourceRoot, relative)), 'package/source differ: ' + relative);
  }
  const host = await import(pathToFileURL(path.join(root, 'lib/host.js')));
  assert.equal(host.RUNTIME_VERSION, sourceMeta.version);
  const { createMemoryStore } = await import(pathToFileURL(path.join(root, 'lib/memory/client.js')));
  const { loadMemoryConfig } = await import(pathToFileURL(path.join(root, 'lib/memory/config.js')));
  const configPath = path.join(temporary, 'new-home', 'config.json');
  assert.equal(loadMemoryConfig(configPath).config.enabled, false); assert.equal(fs.existsSync(path.dirname(configPath)), false);
  store = createMemoryStore({ file: path.join(temporary, 'synthetic.sqlite') });
  for (const kind of ['companion', 'work']) {
    const scope = { profile: 'package-test', kind, roleId: 'fish', principalId: 'synthetic', audience: kind === 'work' ? 'project' : 'private', spaceId: kind };
    const memory = await store.remember({ scope, sourceId: 'synthetic:' + kind, text: kind === 'work' ? 'SQLite 离线部署任务' : '偏好无糖乌龙茶', kind: kind === 'work' ? 'task' : 'preference' });
    assert.equal((await store.search({ scope, query: kind === 'work' ? '离线部署' : '乌龙茶' }))[0].id, memory.id);
    assert.equal((await store.search({ scope, query: kind === 'work' ? '乌龙茶' : '离线部署' })).length, 0);
    const revised = await store.revise({ scope, id: memory.id, expectedRevision: 1, text: memory.text + '（合成修订）' });
    assert.equal(revised.revision, 2); assert.equal((await store.history({ scope, id: memory.id })).length, 2);
    await store.forget({ scope, id: memory.id, expectedRevision: 2 });
    assert.equal((await store.list({ scope })).total, 0);
  }
  await store.close(); store = null;
  console.log(JSON.stringify({ ok: true, version: meta.version, archive, bytes: fs.statSync(archive).size,
    sha256: createHash('sha256').update(fs.readFileSync(archive)).digest('hex'), packagedFiles: members.length,
    checks: ['runtime-files', 'matches-current-source', 'no-runtime-data', 'default-off', 'packaged-worker', 'two-domain-chinese-search', 'revision-history', 'deletion'], temporaryDataRemoved: true }));
} finally { await store?.close(); fs.rmSync(temporary, { recursive: true, force: true }); }

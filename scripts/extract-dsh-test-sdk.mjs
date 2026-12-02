#!/usr/bin/env node
// Read the locally installed desktop bundle; never install a package or contact
// a registry. The destination is a fresh standalone test SDK, not a DSH profile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
let archive = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar', destination;
for (let index = 0; index < args.length; index++) {
  if (args[index] === '--asar' && args[index + 1]) archive = args[++index];
  else if (args[index] === '--out' && args[index + 1]) destination = args[++index];
  else throw new Error('Usage: node scripts/extract-dsh-test-sdk.mjs [--asar APP_ASAR] [--out NEW_DIRECTORY]');
}
archive = path.resolve(archive);
if (destination) {
  destination = path.resolve(destination);
  if (fs.existsSync(destination)) throw new Error('The output directory must not exist; existing SDKs and profiles are never overwritten.');
} else destination = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-memory-dsh-sdk-'));
const modules = path.join(destination, 'node_modules');
const descriptor = fs.openSync(archive, 'r');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const required = ['cordis', 'dsh-agent', 'dsh-agent-loop', 'dsh-api-session-controller', 'dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', 'dsh-tool-executor-native', 'dsh-tool-executor-ptc', 'dsh-llm'].map(name => '@deepseek-ai/' + name);
const read = (offset, size) => {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(size) || size < 0) throw new Error('Invalid archive offset');
  const value = Buffer.alloc(size);
  if (fs.readSync(descriptor, value, 0, size, offset) !== size) throw new Error('Truncated archive');
  return value;
};
try {
  const prefix = read(0, 16), headerLength = prefix.readUInt32LE(12), dataOffset = 8 + prefix.readUInt32LE(4);
  if (headerLength > 64 * 1024 * 1024) throw new Error('Archive header is too large');
  const header = JSON.parse(read(16, headerLength).toString('utf8'));
  const safeName = value => typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.split('/').some(part => part === '.' || part === '..' || part === '');
  function entry(name, followed = new Set()) {
    if (!safeName(name) || followed.has(name)) throw new Error('Invalid archive path or link');
    followed.add(name);
    let node = header;
    for (const part of name.split('/')) {
      node = node.files?.[part];
      if (!node) return null;
    }
    return node.link ? entry(node.link, followed) : { node, name };
  }
  function bytes(item) {
    if (item.node.unpacked) return fs.readFileSync(path.join(archive + '.unpacked', item.name));
    return read(dataOffset + Number(item.node.offset), item.node.size);
  }
  function copy(item, target) {
    if (item.node.files) {
      for (const name of Object.keys(item.node.files)) {
        if (!safeName(name) || name.includes('/')) throw new Error('Invalid archive child');
        const child = entry(item.name + '/' + name);
        if (!child) throw new Error('Missing archive child');
        copy(child, path.join(target, name));
      }
    } else {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes(item), { flag: 'wx' });
    }
  }
  const seen = new Set(), missing = new Set(), packages = {}, queue = [...required];
  for (let name = queue.shift(); name; name = queue.shift()) {
    if (seen.has(name) || missing.has(name)) continue;
    if (!safeName(name)) throw new Error('Invalid dependency name');
    const item = entry('dsh/node_modules/' + name) || entry('node_modules/' + name);
    if (!item) { missing.add(name); continue; }
    const metadataEntry = entry(item.name + '/package.json');
    if (!metadataEntry) throw new Error('Package is missing metadata: ' + name);
    const metadata = JSON.parse(bytes(metadataEntry).toString('utf8'));
    seen.add(name); packages[name] = metadata.version;
    copy(item, path.join(modules, name));
    queue.push(...Object.keys(metadata.dependencies || {}), ...Object.keys(metadata.peerDependencies || {}));
  }
  if (required.some(name => missing.has(name))) throw new Error('The installed archive lacks a required test module: ' + [...missing].join(', '));
  const verification = {};
  for (const name of required) {
    const item = entry('dsh/node_modules/' + name + '/lib/index.js') || entry('node_modules/' + name + '/lib/index.js');
    if (!item) throw new Error('Missing native entrypoint: ' + name);
    const source = sha256(bytes(item)), extracted = sha256(fs.readFileSync(path.join(modules, name, 'lib/index.js')));
    if (source !== extracted) throw new Error('Extracted module hash mismatch: ' + name);
    verification[name] = { version: packages[name], sha256: source };
  }
  const result = { archive, modules, packageCount: seen.size, missingOptionalOrPeerPackages: [...missing].sort(), verification };
  fs.writeFileSync(path.join(destination, 'sdk-verification.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
} finally { fs.closeSync(descriptor); }

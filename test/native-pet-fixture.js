import {execFile} from 'node:child_process';
import {readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';

// Compile from the active sources inside a disposable copy. Use the standalone
// geometry store here too, so a probe cannot read the user's window state.
export async function testPet(root) {
  const desktop = path.join(root, 'desktop');
  const src = path.join(desktop, 'FishPet.m');
  const original = await readFile(src, 'utf8');
  const marker = '#ifdef FISH_STANDALONE\n// Only the independent host';
  if (!original.includes(marker)) throw Error('无法隔离窗口偏好');
  await writeFile(src, original.replace(marker, '#if 1\n// Only the independent host')
    .replace('NSProcessInfo.processInfo.environment[@"FISH_PET_GEOMETRY"]',
      '[NSProcessInfo.processInfo.arguments[1] stringByAppendingPathComponent:@"geometry.plist"]')
    .replaceAll('DSHFishPet', 'FishFixture' + path.basename(root)));
  await promisify(execFile)('sh',[path.join(desktop,'build.sh')]);
  return path.join(desktop,'FishPet');
}

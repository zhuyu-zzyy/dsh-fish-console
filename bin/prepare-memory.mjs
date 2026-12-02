#!/usr/bin/env node
import { prepareOfflineMemory } from '../lib/memory/offline-prepare.js';

const usage = `用法：dsh-fish-console-prepare-memory --file /绝对路径/独立记忆数据库.sqlite

请先完整退出使用该数据库的 DSH 并等待 Worker 关闭，保留且核验包含 SQLite 旁文件的整目录备份。
如果停机后仍有旁文件，请保留原备份。从整目录的另一份独立工作副本，用 SQLite 的 .backup 生成独立数据库，再传入该文件。
只接收显式路径，并在本地核验数据库版本及完整性。`;
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--help') console.log(usage);
else if (args.length !== 2 || args[0] !== '--file') {
  console.error(usage);
  process.exitCode = 1;
} else {
  try { console.log(JSON.stringify(prepareOfflineMemory(args[1]))); }
  catch (error) {
    console.error(`[${error.code ?? 'MEMORY_OFFLINE_ERROR'}] ${error.message}`);
    process.exitCode = 1;
  }
}

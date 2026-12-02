import { readFileSync } from 'node:fs';
import { MAX_FILE, fault } from './format.js';

const limit = 4 * Math.ceil(MAX_FILE / 3) + 1024 * 1024;
async function bodyOf(req) {
  const chunks = [];
  let size = 0;
  for await (const part of req) {
    const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
    size += bytes.length;
    if (size > limit) throw fault('备份请求过大。', 413);
    chunks.push(bytes);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  throw fault('备份请求格式无效。');
}
export function registerBackupRoutes(service, route, respond) {
  route('/fish-console/memory-backup/panel.js', async (req, res) => {
    if (req.method !== 'GET') return respond(res, 405, { ok: false, error: '请使用 GET。' });
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
    res.end(readFileSync(new URL('./panel.js', import.meta.url)));
  });
  for (const action of ['status', 'access', 'export', 'inspect', 'preview', 'restore', 'settings', 'delete']) {
    route('/fish-console/memory-backup/' + action, async (req, res) => {
      if (req.method !== 'POST') return respond(res, 405, { ok: false, error: '请使用 POST。' });
      try {
        const value = await service.action(action, await bodyOf(req));
        return respond(res, 200, { ok: true, ...value });
      } catch (e) {
        return respond(res, e.httpStatus || 503, {
          ok: false,
          error: e.httpStatus ? e.message : '备份操作失败，请检查本机存储、备份目录和授权。',
        });
      }
    });
  }
}

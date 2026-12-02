import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonical, fault, hashId, logicalScope, MAX_FILE, pack, sha, unpack } from './format.js';
import { createRecipient, seal, unseal } from './encryption.js';
import { contents, planRestore } from './restore.js';

function fromUpload(data) {
  if (typeof data !== 'string' || !data.length || data.length > 4 * Math.ceil(MAX_FILE / 3))
    throw fault('备份文件为空或过大。');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.length > MAX_FILE || bytes.toString('base64') !== data) throw fault('备份文件编码无效。');
  return bytes;
}
export function createBackupService({
  context,
  spaces,
  localHistory = () => null,
  due = () => true,
  changed,
  now = Date.now,
}) {
  const secret = randomBytes(32),
    errors = new Map();
  let busy = false,
    closed = false;
  const alive = () => {
    if (closed) throw fault('记忆备份服务已关闭。', 503);
  };
  async function exclusive(run) {
    alive();
    if (busy) throw fault('另一项备份操作正在进行。', 409);
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  }
  const snapshot = (ctx, write, fn) => {
    alive();
    ctx.guard();
    return ctx.backup.withSnapshot(ctx.scope, ctx.sid, ctx.allowed, write, fn);
  };
  async function recheckGrant(ctx) {
    alive();
    const current = await context(ctx.space, false);
    if (current.stamp !== ctx.stamp || canonical([...current.allowed].sort()) !== canonical([...ctx.allowed].sort()))
      throw fault('备份期间访问授权已变化，请重试。', 409);
    alive();
    current.guard();
  }
  function encrypted(ctx, state, recipient) {
    const data = contents(state);
    const parts = pack(ctx.scope, state.instanceId, data.records, data.deleted, new Date(now()).toISOString());
    unpack(parts); // Fail export if the current reader could not restore all selected records.
    return seal(parts, recipient);
  }
  const overview = async (space) => {
    const available = spaces();
    if (!space)
      return { spaces: available, detached: localHistory()?.detached(new Set(available.map((r) => r.id))) ?? [] };
    const ctx = await context(space, false);
    return {
      spaces: available,
      settings: ctx.history.settings(space),
      history: ctx.history.list(space),
      schedulerError: errors.get(space) || '',
      main: ctx.main,
    };
  };
  async function load(body) {
    if ((body.historyId !== undefined) === (body.data !== undefined)) throw fault('请选择一份备份文件。');
    const bytes =
      body.historyId === undefined
        ? fromUpload(body.data)
        : (await context(body.space, false)).history.load(body.space, body.historyId);
    const opened = await unseal(bytes, body.password);
    alive();
    return { backup: unpack(opened.parts), recipient: opened.recipient, digest: sha(bytes) };
  }
  function accessStamp(ctx) {
    return sha(canonical([ctx.stamp, ctx.revision(), [...ctx.allowed].sort()]));
  }
  function signature(ctx, state, digest, mode, expires) {
    const material = [
      ctx.stamp,
      state.instanceId,
      ctx.sid,
      [...ctx.allowed].sort(),
      ctx.revision(),
      contents(state),
      [...state.occupied].sort(([a], [b]) => a.localeCompare(b)),
      digest,
      mode,
      expires,
    ];
    return createHmac('sha256', secret).update(canonical(material)).digest('hex');
  }
  function ticketMatches(token, expected) {
    return hashId(token) && timingSafeEqual(Buffer.from(token, 'hex'), Buffer.from(expected, 'hex'));
  }
  async function restore(body, committing) {
    const { backup, recipient, digest } = await load(body);
    const ctx = await context(body.space, true);
    if (canonical(backup.scope) !== canonical(logicalScope(ctx.scope)))
      throw fault('备份的角色、使用者或空间与陪伴主对话不一致。', 403);
    const expires = committing ? body.ticket?.expires : now() + 5 * 60_000;
    const review = (state) => {
      const signatureNow = signature(ctx, state, digest, body.mode, expires);
      if (
        committing &&
        (!Number.isSafeInteger(expires) || now() >= expires || !ticketMatches(body.ticket?.signature, signatureNow))
      )
        throw fault('预览已过期，或记忆、文件、授权已变化。请重新预览。', 409);
      const plan = planRestore(state, backup, body.mode, committing ? body.decisions : {});
      if (
        committing &&
        (body.confirm !== true || plan.conflicts.some((c) => !Object.hasOwn(body.decisions ?? {}, c.id)))
      )
        throw fault('请确认恢复，并逐条选择冲突的处理方式。', 409);
      return { plan, ticket: { expires, signature: signatureNow } };
    };
    if (!committing)
      return snapshot(ctx, false, (state) => {
        const { plan, ticket } = review(state);
        return {
          destinationInstance: state.occupied.size ? state.instanceId : (backup.instanceId ?? state.instanceId),
          counts: plan.counts,
          records: plan.preview,
          conflicts: plan.conflicts,
          ticket,
          access: accessStamp(ctx),
          generatedAt: backup.generatedAt,
        };
      });
    let rollback;
    if (body.mode === 'overwrite') {
      // Publish and register the rollback file before touching the target. A later rollback of SQLite keeps it usable.
      const bytes = snapshot(ctx, false, (state) => {
        review(state);
        return encrypted(ctx, state, recipient);
      });
      rollback = await ctx.history.save(ctx.space, 'rollback', bytes, { guard: () => recheckGrant(ctx) });
    }
    const counts = snapshot(ctx, true, (state, apply) => {
      const { plan } = review(state);
      apply(plan.actions, backup.instanceId);
      return plan.counts;
    });
    changed(ctx.scope);
    return { counts, rollback };
  }
  async function tick() {
    if (busy || closed) return;
    return exclusive(async () => {
      for (const space of spaces()) {
        try {
          if (!due(space.id)) continue;
          const ctx = await context(space.id, false);
          const when = now(),
            schedule = ctx.history.due(ctx.space, when);
          if (!schedule) continue;
          const bytes = snapshot(ctx, false, (state) => encrypted(ctx, state, schedule.recipient));
          const saved = await ctx.history.save(ctx.space, 'auto', bytes, {
            created: new Date(when).toISOString(),
            schedule,
            guard: () => recheckGrant(ctx),
          });
          if (saved) ctx.history.prune(ctx.space);
          errors.delete(ctx.space);
        } catch (e) {
          errors.set(space.id, e.httpStatus ? e.message : '请检查备份目录和陪伴授权。');
        }
      }
    });
  }
  const timer = setInterval(() => {
    void tick().catch(() => {});
  }, 60_000);
  timer.unref?.();
  return {
    overview,
    tick,
    close() {
      closed = true;
      clearInterval(timer);
      secret.fill(0);
    },
    async action(action, body) {
      if (action === 'status') return overview(body.space);
      if (action === 'access') {
        const ctx = await context(body.space, true);
        ctx.guard();
        return { access: accessStamp(ctx) };
      }
      return exclusive(async () => {
        if (action === 'delete' && !body.space) {
          if (body.confirm !== true || !localHistory()) throw fault('请确认要删除的本机历史文件。');
          localHistory().removeDetached(body.historyId, new Set(spaces().map((s) => s.id)));
          return {};
        }
        if (action === 'inspect') {
          const { backup } = await load(body);
          return {
            scope: backup.scope,
            instanceId: backup.instanceId,
            generatedAt: backup.generatedAt,
            version: backup.version,
          };
        }
        if (action === 'preview' || action === 'restore') return restore(body, action === 'restore');
        const recipient =
          action === 'export' || (action === 'settings' && body.password) ? await createRecipient(body.password) : null;
        const ctx = await context(body.space, false);
        alive();
        ctx.guard();
        if (action === 'export') {
          const bytes = snapshot(ctx, false, (state) => encrypted(ctx, state, recipient));
          const file = await ctx.history.save(ctx.space, 'manual', bytes, { guard: () => recheckGrant(ctx) });
          return { ...file, data: bytes.toString('base64') };
        }
        if (action === 'settings') {
          ctx.history.configure(ctx.space, body.settings, recipient);
          ctx.history.prune(ctx.space);
          errors.delete(ctx.space);
        } else if (action === 'delete') {
          if (body.confirm !== true) throw fault('请确认删除这份历史文件。');
          ctx.history.remove(ctx.space, body.historyId);
        } else throw fault('未知的备份操作。');
        return { settings: ctx.history.settings(ctx.space), history: ctx.history.list(ctx.space) };
      });
    },
  };
}

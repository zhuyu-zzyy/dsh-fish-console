import { randomUUID } from 'node:crypto';
import { describeAgent } from './catalog.js';
import { canonicalDirectory, sessionKey } from './paths.js';
import { fault } from './proactive/store.js';

const title = '与小肥鱼聊天';
const changed = () => fault('陪伴工作区已变化，请刷新后重试。', 409);

export function createCompanionHome({ ctx, state, getConfig, getRouteIssues }) {
  let pending, disposed = false;
  ctx.effect(() => () => { disposed = true; });
  const registry = () => ctx.workspaceRegistry;
  const controller = () => ctx.get?.('sessionController');
  const selected = choice => choice.rooms.find(room => room.key === choice.active);
  function readChoice() {
    try { return state.home(); }
    catch { return null; }
  }

  function location(room) {
    if (!room || !getConfig()?.roles.some(r => r.id === room.roleId)) return null;
    const record = registry().get?.(room.workspaceId);
    if (!record || canonicalDirectory(record.path) !== room.workspace) return null;
    if (!record.sessionIds.includes(room.nativeId) || registry().archivedSessionIds?.includes(room.nativeId)) return null;
    if (registry().list().some(w => w.id !== record.id && w.sessionIds?.includes(room.nativeId))) return null;
    const agent = ctx.agents.get?.(room.nativeId);
    if (agent) {
      const s = describeAgent(agent);
      if (s.nativeId !== room.nativeId || s.workspace !== room.workspace || s.parentId || s.origin === 'subagent') return null;
    }
    return record;
  }
  function current(choice = readChoice()) {
    if (!choice) return null;
    const room = selected(choice);
    return !disposed && room?.ready && location(room) ? { ...room, grant: choice.grant } : null;
  }
  function snapshot() {
    const choice = readChoice();
    if (!choice) return { status: 'error', revision: null, workspaceId: '', nativeId: '', title };
    const room = selected(choice);
    const status = !choice.revision ? 'new' : !room ? 'paused' : !room.ready ? 'pending' : current(choice) ? 'active' : 'unavailable';
    const prior = room || choice.rooms.find(r => r.key === choice.last);
    return { status, revision: choice.revision, workspaceId: prior?.workspaceId || '', workspace: prior?.workspace || '',
      roleId: prior?.roleId || '', nativeId: status === 'active' ? room.nativeId : '', title,
      principalId: prior?.principalId, spaceId: prior?.spaceId };
  }
  function guard(choice) {
    if (disposed || state.home().revision !== choice.revision) throw changed();
  }
  async function provision(choice) {
    let room = selected(choice);
    const api = controller();
    if (!api?.create || !api.rename) throw fault('DSH 的会话服务还没有就绪，请稍后重试。', 503);
    const record = registry().get(room.workspaceId);
    if (!record || canonicalDirectory(record.path) !== room.workspace) throw fault('原工作区暂不可用。', 409);
    if (registry().archivedSessionIds?.includes(room.nativeId)) throw fault('主对话已归档。请恢复对话，或重新建立主对话。', 409);
    // The random native ID was reserved durably before calling DSH. Recover an
    // interrupted create/rename by its exact identity, including after restart.
    if (!record.sessionIds.includes(room.nativeId)) {
      const known = new Set(registry().list().flatMap(w => [...(w.sessionIds || [])]));
      const created = await api.create({ workspaceId: room.workspaceId, sessionId: room.nativeId });
      guard(choice);
      if (!created?.sessionId || known.has(created.sessionId)) throw fault('DSH 没有返回这次创建的新会话。', 409);
      if (created.sessionId !== room.nativeId) {
        room = { ...room, nativeId: created.sessionId, sessionId: sessionKey(created.sessionId) };
        choice = state.saveHome(choice, { ...choice, rooms: choice.rooms.map(r => r.key === room.key ? room : r) });
      }
    }
    const agent = ctx.agents.get?.(room.nativeId) || (await api.resolveAgent?.(room.nativeId))?.agent;
    const fresh = () => {
      const s = describeAgent(agent);
      return location(room) && s.nativeId === room.nativeId && s.workspace === room.workspace && s.memoryGrantFresh;
    };
    if (!fresh()) throw fault('无法确认这是一间新建的本地主对话。请重新建立主对话。', 409);
    if ((await getRouteIssues([room.sessionId])).length) throw fault('主对话的平台路由无法确认，请稍后重试。', 409);
    guard(choice);
    await api.rename({ sessionId: room.nativeId, title });
    guard(choice);
    if (!fresh()) throw fault('主对话归属已变化，请刷新后重试。', 409);
    state.saveHome(choice, { ...choice, rooms: choice.rooms.map(r => r.key === room.key ? { ...r, ready: true } : r) });
    return snapshot();
  }
  async function activate(body) {
    const before = state.home(), old = selected(before);
    const workspace = registry().get?.(body.workspaceId), dir = workspace && canonicalDirectory(workspace.path);
    const config = getConfig();
    if (!dir || !config || !config.roles.some(r => r.id === body.roleId)) throw fault('请选择已登记的工作区和已保存的角色。');
    const same = old?.workspaceId === body.workspaceId && old.roleId === body.roleId && old.workspace === dir;
    const found = before.rooms.find(r => r.workspaceId === workspace.id && r.workspace === dir && r.roleId === body.roleId);
    if (body.requireScope && found && (found.principalId !== body.principalId || found.spaceId !== body.spaceId))
      throw fault('该主对话已有其他个人空间，请选择匹配的陪伴工作区。',409);
    if (same && current(before) && body.action !== 'replace') return snapshot();
    if (before.revision !== body.revision) throw changed();
    if (!controller()?.create) throw fault('DSH 的会话服务还没有就绪，请稍后重试。', 503);
    if (body.action === 'replace' && (!same || current(before))) throw changed();
    let room = found;
    if (!room || body.action === 'replace') {
      const id = randomUUID();
      room = { key: id, sessionId: id, nativeId: 'session-' + id, workspaceId: workspace.id, workspace: dir, roleId: body.roleId,
        principalId: found?.principalId || body.principalId || '本人', spaceId: found?.spaceId || body.spaceId || '日常', ready: false };
    }
    let choice = before;
    if (before.active !== room.key) {
      const rooms = before.rooms.filter(r => r !== found).concat(room);
      choice = state.saveHome(before, { active: room.key, last: room.key, grant: randomUUID(), rooms });
    }
    return room.ready ? snapshot() : provision(choice);
  }
  function action(body) {
    if (disposed) throw fault('插件正在关闭。', 503);
    if (body.action === 'pause') {
      const before = state.home();
      if (before.revision !== body.revision) throw changed();
      if (before.active) state.saveHome(before, { ...before, active: '', grant: '' });
      return snapshot();
    }
    if (!['activate', 'replace'].includes(body.action)) throw fault('未知的陪伴工作区操作。');
    const key = JSON.stringify([body.action, body.workspaceId, body.roleId, body.principalId, body.spaceId, !!body.requireScope]);
    if (pending) {
      if (pending.key !== key) throw changed();
      return pending.promise;
    }
    const promise = activate(body).finally(() => { pending = undefined; });
    pending = { key, promise };
    return promise;
  }
  return { current, snapshot, action,
    managesDelivery: () => readChoice()?.revision !== 0,
    // A confirmed preference keeps its enrolled writer when the delivery home moves.
    memorySource(binding) {
      const room = readChoice()?.rooms.find(r => r.ready && r.sessionId === binding.sessionId &&
        r.workspace === binding.workspace && r.roleId === binding.roleId && r.principalId === binding.principalId && r.spaceId === binding.spaceId);
      return !!location(room);
    },
    // undefined preserves the legacy target until the first workspace opt-in.
    desktopTarget() {
      const choice = readChoice();
      return choice?.revision === 0 ? undefined : current(choice)?.nativeId || '';
    },
    async local(sid) {
      const room = current();
      return !!room && room.sessionId === sid && !(await getRouteIssues([sid])).length && current()?.grant === room.grant;
    },
  };
}

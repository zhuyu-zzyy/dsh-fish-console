import { createHash } from 'node:crypto';
import { describeAgent } from '../catalog.js';
import { sessionId } from '../paths.js';
import { resolveRole } from '../roles.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const internal = new Set(['runtime-context', 'tool-registry', 'ptc-mode']);
const sameScope = (a, b) => digest(a) === digest(b);
const headerWitness = agent => [agent?.session?.id, agent?.id, agent?.session?.header, agent?.session?.cwd];

// The local native-user source plus an explicit operator binding is the
// authority in phase 1. Tool arguments, role names and retrieved text are not.
export function createMemoryIdentity({ store, profile, getMemoryConfig, getConfig, getCatalog, refreshCatalog = async () => {}, privateRuntime, getRouteIssues = async () => [], ready }) {
  const claims = new WeakMap(), witnesses = new WeakMap(), blocked = new Set();
  let lastError = null;
  const currentConfig = () => ({ memory: getMemoryConfig(), console: getConfig() });
  function configured(agent) {
    const { memory, console: config } = currentConfig();
    if (!memory?.enabled || !config || !agent || agent.session?.header?.parentSession || agent.session?.header?.origin === 'subagent' || agent.session?.header?.delegationDepth > 0) return null;
    return memory.bindings.find(row => row.sessionId === sessionId(agent)) || null;
  }
  function evidence(agent) {
    const frame = claims.get(agent);
    return frame && !frame.blocked && frame.count > 0 && agent.phase?.kind === 'running' && agent.phase.turn === frame.turn ? frame : null;
  }
  // Adding a second session to the same space must not invalidate a turn
  // already running in the first. Its own grant and host identity still fence it.
  const ownershipRevision = agent => digest([configured(agent), getConfig(), headerWitness(agent)]);
  function version(agent) {
    return digest([ownershipRevision(agent), agent.phase?.turn, claims.get(agent)]);
  }
  function scopeOf(binding) {
    return Object.freeze({ profile, kind: binding.kind, roleId: binding.roleId, principalId: binding.principalId,
      audience: binding.kind === 'companion' ? 'private' : 'project', spaceId: binding.spaceId });
  }
  const service = {
    claim({ agent, message, turn } = {}) {
      if (!agent || !message || !Number.isSafeInteger(turn) || internal.has(message.source?.kind)) return;
      let frame = claims.get(agent);
      if (!frame || frame.turn !== turn) { frame = { turn, count: 0, blocked: false }; claims.set(agent, frame); }
      frame.count++;
      if (frame.count > 128 || message.role !== 'user' || message.source?.kind !== 'user') frame.blocked = true;
      witnesses.delete(agent);
    },
    eligible: agent => !!configured(agent) && !blocked.has(sessionId(agent)),
    checkTurn(agent) {
      const found = witnesses.get(agent);
      if (!found || !configured(agent) || !evidence(agent) || blocked.has(sessionId(agent)) || found.revision !== version(agent)) return null;
      return found;
    },
    captureExtraction(agent) {
      const authorized = service.checkTurn(agent);
      return authorized ? Object.freeze({ scope: authorized.scope, sessionId: sessionId(agent), revision: ownershipRevision(agent) }) : null;
    },
    async verifyExtraction(agent, grant) {
      if (!grant || grant.sessionId !== sessionId(agent) || grant.revision !== ownershipRevision(agent) || blocked.has(grant.sessionId)) return false;
      const binding = configured(agent);
      if (!binding || !sameScope(scopeOf(binding), grant.scope)) return false;
      await refreshCatalog();
      const catalog = getCatalog(agent), descriptor = catalog.lookup(grant.sessionId), native = describeAgent(agent);
      const config = getConfig(), role = config && descriptor && resolveRole(config, descriptor).role;
      if (!descriptor || descriptor.ambiguous || (catalog.isLive && !catalog.isLive(agent)) || descriptor.workspace !== binding.workspace
        || native.workspace !== binding.workspace || descriptor.parentId || descriptor.origin === 'subagent' || native.parentId || native.origin === 'subagent'
        || !role || role.id !== binding.roleId) return false;
      if ((await getRouteIssues([grant.sessionId])).length) return false;
      // The original committed input was verified while its turn was running.
      // In the background, only recheck that its local audience is unchanged.
      if (binding.kind === 'companion' && (!role.privateChat?.enabled || !role.privateChat.localSessions.includes(grant.sessionId))) return false;
      const fence = await store.sessionBinding({ profile, sessionId: grant.sessionId });
      return !!fence && !fence.blocked && sameScope(fence.scope, grant.scope) && grant.revision === ownershipRevision(agent);
    },
    async resolveTurn(agent) {
      if (ready) await ready();
      witnesses.delete(agent);
      const binding = configured(agent);
      if (!binding || !evidence(agent) || blocked.has(sessionId(agent))) return null;
      const start = version(agent);
      await refreshCatalog();
      const catalog = getCatalog(agent), descriptor = catalog.lookup(sessionId(agent)), native = describeAgent(agent);
      if (!descriptor || descriptor.ambiguous || (catalog.isLive && !catalog.isLive(agent)) || descriptor.workspace !== binding.workspace || native.workspace !== binding.workspace
        || descriptor.parentId || descriptor.origin === 'subagent' || native.parentId || native.origin === 'subagent') return null;
      const config = getConfig(), role = config && resolveRole(config, descriptor).role;
      if (!role || role.id !== binding.roleId) return null;
      // No platform-bound sessions in phase 1, even when a human types locally:
      // those replies may be forwarded by a bridge to a different audience.
      if ((await getRouteIssues([binding.sessionId])).length) return null;
      if (binding.kind === 'companion') {
        if (!role.privateChat?.enabled || !role.privateChat.localSessions.includes(binding.sessionId)) return null;
        await privateRuntime?.verify(agent, role);
        if (privateRuntime?.current(agent, role)?.channel !== 'local') return null;
      }
      if (start !== version(agent) || !evidence(agent)) return null;
      const scope = scopeOf(binding);
      const fence = ready ? await store.sessionBinding({ profile, sessionId: binding.sessionId })
        : await store.bindSession({ profile, sessionId: binding.sessionId, scope });
      if (!fence || fence.blocked || !sameScope(fence.scope, scope)) { blocked.add(binding.sessionId); lastError = '会话记忆归属已改变，请使用新会话'; return null; }
      if (start !== version(agent) || !evidence(agent)) return null;
      const result = Object.freeze({ scope, revision: start, sessionId: binding.sessionId });
      witnesses.set(agent, result);
      return result;
    },
    async rejectTurn(agent) {
      witnesses.delete(agent);
      const id = sessionId(agent);
      if (!id) return false;
      if (blocked.has(id)) return true;
      try {
        const fence = await store.sessionBinding({ profile, sessionId: id });
        if (!fence) return false;
        blocked.add(id);
        await store.blockSession({ profile, sessionId: id });
        lastError = '这间会话已使用记忆，身份或权限失效后须使用新会话';
        return true;
      } catch {
        // Without the durable fence we cannot know whether existing history
        // contains memory. Keep this running session closed until recovery.
        blocked.add(id);
        lastError = '记忆存储暂不可用，无法核验会话历史归属';
        return true;
      }
    },
    status: () => ({ blockedSessions: blocked.size, lastError }),
  };
  return service;
}

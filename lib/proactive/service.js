import { createHash, randomUUID } from 'node:crypto';
import { IDLE, LEASE, fault, openOutreach, validatedConfig } from './store.js';
import { inWindow, topics } from './topics.js';
import { sessionId, sessionKey } from '../paths.js';
import { reminderCommand } from './reminders.js';

const prefix = 'fish-outreach/';
export const wakeId = (message) =>
  message?.source?.kind === 'runtime-context' && message.id?.startsWith(prefix)
    ? message.id.slice(prefix.length)
    : null;
const human = (m) => m?.role === 'user' && m.source?.kind === 'user';
const questionText = (m) =>
  m?.content
    ?.filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('') || '';
const timeLabel = (ms) =>
  new Date(ms).toLocaleString('zh-CN', {
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
const scheduleKey = (sid, id) =>
  createHash('sha256')
    .update(JSON.stringify([sid, id]))
    .digest('hex');
const validWhen = (due, now) => Number.isSafeInteger(due) && due > now && due - now <= 366 * 86400000;
const safeQuestion = (text) =>
  typeof text === 'string' &&
  text.trim().length >= 2 &&
  text.trim().length <= 240 &&
  !/[\u0000-\u001f]/u.test(text);

export function makeOutreach({
  file,
  state = openOutreach(file),
  grant,
  checkGrant,
  targets,
  targetSetup,
  companion,
  getAgent,
  refresh = async () => {},
  now = Date.now,
  interval = 10000,
}) {
  let ticking = false,
    stopped = false,
    lastStatus = '',
    timer;
  const stamped = (sid, stamp) => !!sid && !!stamp && !stopped && grant(sid) === stamp;
  const available = async (sid, stamp) =>
    stamped(sid, stamp) && (await checkGrant(sid)) && stamped(sid, stamp);
  function live(row) {
    return !!row && !stopped && state.current(row) && stamped(row.sid, row.stamp);
  }
  function permitted(row) {
    const c = state.config(),
      t = now();
    return live(row) && t <= row.expires && inWindow(t, c.start, c.end);
  }
  function markSent(row, message) {
    if (!row || row.status !== 'rendering' || !message?.id || questionText(message) !== row.wording)
      return false;
    const ok = state.change('settle', message.id, now(), row.id);
    if (ok) lastStatus = '问题已发到接收私聊';
    return ok;
  }
  function reconcile(agent, row) {
    if (row.status === 'rendering') {
      const event = agent.session.log.findLast(
        (e) =>
          e.type === 'assistant/message' &&
          e.data.turn === row.turn &&
          agent.session.isOwnSeq?.(e.seq) === true &&
          !e.data.interrupted &&
          questionText(e.data.message) === row.wording,
      );
      if (event && markSent(row, event.data.message)) return;
    }
    if (agent.inbox?.nextTurn?.some((m) => wakeId(m) === row.id)) {
      // A restored durable inbox can be idle. Wake the existing driver without inserting the job twice.
      if (agent.phase.kind === 'idle') agent.wakeDriver?.();
      return;
    }
    if (row.lease <= now()) state.change('retry', row.id);
  }
  async function tick() {
    if (stopped || ticking) return;
    ticking = true;
    try {
      const c = state.config(),
        t = now();
      if (!c.enabled || !c.sessionId) return;
      if (!inWindow(t, c.start, c.end)) {
        lastStatus = '当前是免打扰时段';
        return;
      }
      let row = state.due(c, t);
      if (!row && t - c.lastActive < IDLE) {
        lastStatus = '等待私聊空闲';
        return;
      }
      if (!stamped(c.sessionId, c.stamp)) await refresh();
      if (!stamped(c.sessionId, c.stamp)) {
        lastStatus = '接收私聊授权已失效';
        return;
      }
      if (!row) {
        // Avoid reopening a closed session or checking external platform routes on every idle tick.
        row = state.casual(c, t);
        if (!row) {
          lastStatus = '等待回复或下一天的搭话机会';
          return;
        }
      }
      if (!(await available(c.sessionId, c.stamp))) {
        lastStatus = '私聊路由暂时无法确认';
        return;
      }
      const agent = await getAgent(c.sessionId);
      if (stopped) return;
      if (!agent || sessionId(agent) !== c.sessionId) {
        lastStatus = '等待接收私聊就绪';
        return;
      }
      if (agent.phase?.kind !== 'idle') {
        lastStatus = '接收私聊正在对话';
        return;
      }
      row = state.get(row.id);
      if (!row || !live(row)) return;
      if (row.status === 'queued' || row.status === 'rendering') {
        reconcile(agent, row);
        return;
      }
      if (row.status !== 'pending' || agent.inbox?.hasPending || !permitted(row)) return;
      if (row.kind !== 'reminder' && state.waiting(c.sessionId, c.stamp)) {
        lastStatus = '等待回复';
        return;
      }
      if (row.kind === 'casual' && now() - state.config().lastActive < IDLE) {
        lastStatus = '等待私聊空闲';
        return;
      }
      if (!state.change('queue', now() + LEASE, row.id)) return;
      // DSH consumes a runtime-context wake internally. It never becomes a local human utterance.
      agent.followup({
        id: prefix + row.id,
        role: 'user',
        source: { kind: 'runtime-context', form: 'notice', summary: '主动提问唤起' },
        content: [],
      });
      lastStatus = '正在准备本次提问';
    } catch {
      if (!stopped) lastStatus = '本次检查暂未完成，将自动重试';
    } finally {
      ticking = false;
    }
  }
  async function prepare(agent, id, wordQuestion) {
    const row = state.get(id);
    if (
      !row ||
      row.sid !== sessionId(agent) ||
      row.status !== 'queued' ||
      !permitted(row) ||
      !(await available(row.sid, row.stamp))
    )
      return null;
    let wording = row.wording || row.seed;
    if (row.kind !== 'reminder' && !row.wording) {
      // The opening request receives only this selected topic seed. Never pass chat or memory history.
      try {
        const candidate = (await wordQuestion(row.seed)).trim();
        if (
          candidate.length >= 5 &&
          candidate.length <= 90 &&
          /^[^\n\r？?。！!]+[？?]$/u.test(candidate) &&
          !state.recentWording(row.sid, row.stamp, candidate, now())
        )
          wording = candidate;
      } catch {
        /* An offline model can still use a curated opening. */
      }
    }
    if (
      stopped ||
      !permitted(row) ||
      !(await available(row.sid, row.stamp)) ||
      !state.change('render', agent.phase.turn, wording, now() + LEASE, id)
    )
      return null;
    return {
      text: wording,
      check() {
        const current = !stopped && state.get(id);
        if (!current || current.status !== 'rendering' || !permitted(current))
          throw fault('本次主动提问已取消', 409);
      },
    };
  }
  async function input(agent, message, verify) {
    if (!human(message)) return null;
    const c = state.config(),
      sid = sessionId(agent),
      text = questionText(message);
    const command = reminderCommand(text, now());
    const pause = /^(?:小肥鱼[，,、 ]*)?(?:关闭主动提问|暂停主动搭话|以后别主动问我了)[！!。]?$/u.test(
      text.trim(),
    );
    const unavailable = {
      response: companion?.snapshot().status === 'new' && c.sessionId
        ? '请在「主动提问」选择已授权的接收私聊，然后在那间私聊里和我约时间。也可以启用陪伴工作区。'
        : '请在「大肥鱼工作区」启用陪伴工作区和主动提问，然后在主对话里和我约时间。',
    };
    if (!c.enabled || c.sessionId !== sid || !stamped(sid, c.stamp))
      return command || pause ? unavailable : null;
    const waiting = state.waiting(sid, c.stamp);
    if (!command && !pause && !waiting) return null;
    if (!(await verify()) || !(await available(sid, c.stamp))) return command || pause ? unavailable : null;
    if (pause) {
      state.configure({ ...c, enabled: false }, '', now());
      return { response: '主动提问已关闭，待发的回访也已取消。' };
    }
    if (command) {
      if (command.error) return { response: command.error };
      try {
        const row = state.add(
          sid,
          c.stamp,
          'reminder',
          command.due,
          command.question,
          scheduleKey(sid, message.id),
          now(),
        );
        return {
          response:
            '约好了。我会在' +
            timeLabel(row.due) +
            '问你「' +
            row.seed +
            '」' +
            (inWindow(row.due, c.start, c.end) ? '。' : '。这个时间在免打扰时段，我会在下一个可打扰时段问。'),
        };
      } catch (e) {
        return { response: e.message };
      }
    }
    // Re-admit only the exact assistant message committed in this private session, also after reopening.
    const event = agent.session.log.findLast(
      (e) =>
        e.type === 'assistant/message' &&
        e.data.message?.id === waiting.mid &&
        agent.session.isOwnSeq?.(e.seq) === true &&
        questionText(e.data.message) === waiting.wording,
    );
    if (!state.current(waiting) || !stamped(sid, c.stamp)) return null;
    state.answered(sid, c.stamp, message.id);
    return event
      ? { context: event.data.message, check: () => stamped(sid, c.stamp) && state.current(waiting) }
      : null;
  }
  async function snapshot(withTargets = true) {
    const choices = withTargets ? await targets() : undefined;
    if (stopped) throw fault('主动提问已关闭', 503);
    const c = state.config(),
      { stamp, lastActive, ...config } = c;
    const valid = c.enabled && (await available(c.sessionId, stamp));
    const records = valid && state.config().revision === c.revision ? state.list(c.sessionId, stamp) : [];
    let status = lastStatus || '等待可打扰时段和私聊空闲';
    if (!c.enabled) status = '已关闭';
    else if (!c.sessionId) status = companion ? '等待启用陪伴工作区' : '等待选择接收私聊';
    else if (!valid) status = '接收私聊授权已失效或暂不可用';
    return {
      config,
      valid,
      targets: choices,
      ...(companion ? { companion: companion.snapshot() } : {}),
      ...(choices?.length === 0 && targetSetup ? { setup: targetSetup() } : {}),
      topicLabels: Object.fromEntries(Object.entries(topics).map(([k, v]) => [k, v.label])),
      questions: records,
      lastStatus: status,
    };
  }
  async function action(body) {
    if (body.action === 'settings') {
      const home = companion?.snapshot();
      const value = validatedConfig(home && home.status !== 'new'
        ? { ...body, sessionId: sessionKey(home.nativeId) } : body);
      let stamp = '';
      if (value.enabled && value.sessionId) {
        stamp = grant(value.sessionId);
        if (!(await available(value.sessionId, stamp))) throw fault('请选择已授权的本人陪伴私聊', 403);
      }
      state.configure(value, stamp, now());
      lastStatus = '';
      return snapshot();
    }
    const c = state.config();
    if (
      !c.enabled ||
      c.revision !== body.revision ||
      !(await available(c.sessionId, c.stamp)) ||
      state.config().revision !== c.revision
    )
      throw fault('设置或私聊授权已变化，请刷新后重试。', 409);
    if (body.action === 'cancel') {
      const row = state.get(String(body.id));
      if (!row || !state.current(row) || !state.change('cancel', row.id))
        throw fault('这条提问已失效，请刷新。', 409);
    } else if (body.action === 'reminder') {
      if (
        !validWhen(body.due, now()) ||
        !safeQuestion(body.question) ||
        typeof body.requestId !== 'string' ||
        !/^[a-f0-9-]{36}$/iu.test(body.requestId)
      )
        throw fault('请选择将来的时间并填写 2 至 240 字的问题。');
      state.add(
        c.sessionId,
        c.stamp,
        'reminder',
        body.due,
        body.question.trim(),
        scheduleKey(c.sessionId, body.requestId),
        now(),
      );
    } else if (body.action === 'trial') {
      const due = now() + 15000;
      if (!inWindow(due, c.start, c.end)) throw fault('当前是免打扰时段，可调整可打扰时段后再试。');
      if (!state.add(c.sessionId, c.stamp, 'trial', due, '', randomUUID(), now()))
        throw fault('已有待回复的问题或今天已安排普通搭话。可以新增一条约定回访试用。', 409);
    } else throw fault('未知的主动提问操作');
    return snapshot();
  }
  function start() {
    if (!timer) {
      timer = setInterval(tick, interval);
      timer.unref?.();
    }
  }
  return {
    start,
    tick,
    snapshot,
    action,
    prepare,
    input,
    activity: (sid) => {
      if (!stopped) state.noteActivity(sessionKey(sid), now());
    },
    settled: (agent, id, e) => {
      if (stopped || e.data.interrupted) return;
      const row = state.get(id);
      if (row?.sid === sessionId(agent) && row.turn === e.data.turn) markSent(row, e.data.message);
    },
    close() {
      stopped = true;
      clearInterval(timer);
      state.close();
    },
  };
}

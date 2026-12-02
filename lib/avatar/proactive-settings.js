export function proactiveSettings(React, request) {
  const h = React.createElement;
  const endpoint = '/fish-console/proactive';
  return function ProactivePanel({ openTab } = {}) {
    const [data, setData] = React.useState(null),
      [edits, setEdits] = React.useState(null);
    const draft = edits || data?.config;
    const [busy, setBusy] = React.useState(false),
      [feedback, setFeedback] = React.useState(null),
      [loadError, setLoadError] = React.useState('');
    const [when, setWhen] = React.useState(''),
      [question, setQuestion] = React.useState('');
    const revision = React.useRef(0),
      writing = React.useRef(false),
      alive = React.useRef(false),
      requestId = React.useRef('');
    function accept(value, replace) {
      setData(value);
      setLoadError('');
      if (replace) setEdits(null);
    }
    async function refresh(replace = false) {
      if (writing.current) return;
      const generation = ++revision.current;
      try {
        const result = await request(endpoint);
        if (alive.current && generation === revision.current) {
          accept(result, replace);
          if (replace) setFeedback(null);
        }
      } catch (e) {
        if (alive.current && generation === revision.current) {
          setLoadError(e.message);
        }
      }
    }
    React.useEffect(() => {
      alive.current = true;
      void refresh(true);
      const timer = setInterval(() => {
        if (!document.hidden) void refresh();
      }, 12000);
      return () => {
        alive.current = false;
        revision.current++;
        clearInterval(timer);
      };
    }, []);
    async function submit(body, ok) {
      if (writing.current) return;
      writing.current = true;
      revision.current++;
      setBusy(true);
      setFeedback(null);
      try {
        const value = await request(endpoint, { ...body, revision: draft.revision });
        if (!alive.current) return;
        accept(value, true);
        setFeedback({ action: body.action, role: 'status', text: ok });
        if (body.action === 'reminder') {
          setWhen('');
          setQuestion('');
          requestId.current = '';
        }
      } catch (e) {
        if (alive.current) setFeedback({ action: body.action, role: 'alert', text: e.message });
      } finally {
        writing.current = false;
        if (alive.current) setBusy(false);
      }
    }
    const edit = (patch) => {
      revision.current++;
      setEdits((current) => {
        const next = { ...(current || data.config), ...patch };
        return JSON.stringify(next) === JSON.stringify(data.config) ? null : next;
      });
      setFeedback(null);
    };
    if (!data || !draft)
      return h(
        'div',
        null,
        h('p', { role: loadError ? 'alert' : 'status' }, loadError || '正在读取主动提问设置…'),
        loadError && h('button', { onClick: () => refresh(true) }, '重新读取'),
      );
    const dirty = edits !== null;
    const stale = draft.revision !== data.config.revision;
    const operational = data.valid && !dirty && !busy;
    const available = data.targets || [];
    const setup = data.setup;
    const home = data.companion;
    const legacyTarget = !home || (home.status === 'new' && !!draft.sessionId);
    const oldWorkspaceTab = setup?.tab === 'bindings';
    const setupTab = oldWorkspaceTab ? 'role' : setup?.tab;
    const setupActions = { private: '打开与我私聊', memory: '打开记忆授权', role: '打开统一角色' };
    const pickTopic = (key) =>
      edit({
        topics: draft.topics.includes(key) ? draft.topics.filter((k) => k !== key) : [...draft.topics, key],
      });
    const listLabels = { pending: '等待发送', queued: '准备提问', rendering: '正在提问', sent: '等待回复' };
    const notice = feedback && h('p', { role: feedback.role }, feedback.text);
    return h(
      'section',
      null,
      h('h3', null, '主动搭话'),
      h('p', null, '普通搭话每天最多一次。你还没回复时，小肥鱼会等你。'),
      h(
        'fieldset',
        { disabled: busy, className: 'fc-card' },
        h(
          'label',
          null,
          h('input', {
            type: 'checkbox',
            checked: draft.enabled,
            onChange: (e) => edit({ enabled: e.target.checked }),
          }),
          '允许小肥鱼主动提问',
        ),
        home?.status === 'active' && h('p', null, '发送到陪伴工作区的主对话「', home.title, '」。'),
        !legacyTarget && home.status !== 'active' && h('p', null, '选好上方的陪伴工作区后，小肥鱼会自动使用主对话。'),
        legacyTarget && h(
          'p',
          null,
          h(
            'label',
            null,
            '接收私聊 ',
            h(
              'select',
              { value: draft.sessionId, disabled: !available.length && !draft.sessionId, onChange: (e) => edit({ sessionId: e.target.value }) },
              h('option', { value: '' }, available.length ? '选择已授权的陪伴私聊' : '暂无可接收提问的私聊'),
              draft.sessionId &&
                !available.some((t) => t.id === draft.sessionId) &&
                h('option', { value: draft.sessionId }, '原接收私聊（授权已失效）'),
              ...available.map((t) => h('option', { key: t.id, value: t.id }, t.title)),
            ),
          ),
        ),
        legacyTarget && !available.length &&
          h(
            'div',
            null,
            h(
              'p',
              null,
              oldWorkspaceTab ? '打开「统一角色」可查看工作区设置。' : setup?.message || '请先在绑定小肥鱼的工作区打开一间新会话，在「与我私聊」勾选并保存，再到「记忆 → 授权私聊」填写使用者和空间并授权。',
            ),
            openTab &&
              h(
                'p',
                { className: 'fc-actions' },
                ...Object.entries(setupActions).filter(([key]) => setup ? key === setupTab : key !== 'role')
                  .map(([key, label]) => h('button', { key, onClick: () => openTab(key) }, label)),
              ),
          ),
        h(
          'p',
          null,
          '可打扰时段（本机时间） ',
          h('input', {
            'aria-label': '开始时间',
            type: 'time',
            value: draft.start,
            onChange: (e) => edit({ start: e.target.value }),
          }),
          ' 至 ',
          h('input', {
            'aria-label': '结束时间',
            type: 'time',
            value: draft.end,
            onChange: (e) => edit({ end: e.target.value }),
          }),
          '。两项相同表示全天。',
        ),
        h('p', null, '可以主动聊的话题'),
        h(
          'div',
          { className: 'fc-actions' },
          ...Object.entries(data.topicLabels).map(([key, label]) =>
            h(
              'label',
              { key },
              h('input', {
                type: 'checkbox',
                checked: draft.topics.includes(key),
                onChange: () => pickTopic(key),
              }),
              label,
            ),
          ),
        ),
        h(
          'p',
          { className: 'fc-actions' },
          h(
            'button',
            {
              className: 'fc-primary',
              disabled: !dirty || stale,
              onClick: () => submit({ ...draft, action: 'settings' }, '主动提问设置已保存。'),
            },
            '保存主动提问设置',
          ),
          h('button', { onClick: () => refresh(true) }, '重新读取'),
        ),
        feedback?.action === 'settings' && notice,
        loadError && h('p', { role: 'alert' }, loadError),
        stale && h('p', { role: 'alert' }, '另一窗口已修改设置。请重新读取后再保存。'),
        data.config.enabled && h('p', null, '当前状态 · ' + data.lastStatus),
      ),
      h(
        'div',
        { className: 'fc-actions' },
        h(
          'button',
          {
            disabled: !operational,
            onClick: () =>
              submit(
                { action: 'trial' },
                '已安排试问。15 秒后进入发送队列，可留意接收私聊或当前指向它的桌宠。',
              ),
          },
          '15 秒后试问一次',
        ),
      ),
      h('h3', null, '约定回访'),
      h('p', null, '也可以在接收私聊说「两分钟后问我，水彩画完了吗？」。回访优先于普通搭话。'),
      h(
        'fieldset',
        { disabled: !operational, className: 'fc-card' },
        h(
          'label',
          null,
          '回访时间 ',
          h('input', {
            type: 'datetime-local',
            value: when,
            onChange: (e) => {
              requestId.current = '';
              setWhen(e.target.value);
            },
          }),
        ),
        h(
          'p',
          null,
          h(
            'label',
            null,
            '到时问什么 ',
            h('input', {
              type: 'text',
              maxLength: 240,
              value: question,
              placeholder: '那幅水彩画完了吗？',
              onChange: (e) => {
                requestId.current = '';
                setQuestion(e.target.value);
              },
            }),
          ),
        ),
        h(
          'button',
          {
            disabled: !when || question.trim().length < 2,
            onClick: () => {
              if (!requestId.current) requestId.current = crypto.randomUUID();
              void submit(
                { action: 'reminder', due: new Date(when).getTime(), question, requestId: requestId.current },
                '已安排回访。',
              );
            },
          },
          '添加回访',
        ),
      ),
      !!data.questions?.length &&
        h(
          'div',
          null,
          h('h3', null, '已安排的提问'),
          h(
            'ul',
            null,
            ...data.questions.map((q) =>
              h(
                'li',
                { key: q.id },
                (q.kind === 'reminder' ? q.seed : '普通搭话') +
                  ' · ' +
                  new Date(q.due).toLocaleString() +
                  ' · ' +
                  listLabels[q.status] +
                  ' ',
                h(
                  'button',
                  {
                    disabled: !operational,
                    onClick: () => submit({ action: 'cancel', id: q.id }, '已结束这次提问。'),
                  },
                  q.status === 'sent' ? '结束等待' : '取消',
                ),
              ),
            ),
          ),
        ),
      feedback?.action !== 'settings' && notice,
    );
  };
}

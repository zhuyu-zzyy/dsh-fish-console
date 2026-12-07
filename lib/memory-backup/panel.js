const categories = { communication: '沟通偏好', food: '饮食偏好', hobby: '兴趣爱好', habit: '生活习惯' };
const typeName = { auto: '自动', manual: '手动', rollback: '覆盖前回滚' };
const at = (s) => (s ? new Date(s).toLocaleString() : '原记录未记载');
const scopeName = (s) => s.principalId + ' / ' + s.spaceId + ' · ' + (s.roleLabel || s.roleId);
const sameScope = (a, b) => a && b && ['roleId', 'principalId', 'spaceId'].every((k) => a[k] === b[k]);
async function fileData(file) {
  if (!file || file.size > 12 * 1024 * 1024 || !file.size) throw Error('请选择 12 MiB 以内的 .fishmemory 文件。');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(Error('备份文件读取失败。'));
    reader.readAsDataURL(file);
  });
}
function download(name, data) {
  const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export function backupPanel(React, json) {
  const h = React.createElement,
    { useState, useEffect, useRef } = React;
  const api = (action, body) => json('/fish-console/memory-backup/' + action, body);
  const card = (name, ...children) => h('section', { className: 'fc-card' }, h('h3', null, name), ...children);
  const field = (label, element) => h('label', { className: 'fc-field' }, label, element);
  const passField = (label, value, onChange, disabled) =>
    field(
      label,
      h('input', {
        type: 'password',
        autoComplete: 'off',
        value,
        maxLength: 1024,
        disabled,
        onChange: (e) => onChange(e.target.value),
      })
    );
  const select = (label, value, options, onChange, disabled) =>
    field(
      label,
      h(
        'select',
        { value, disabled, onChange: (e) => onChange(e.target.value) },
        ...options.map(([k, v]) => h('option', { key: k, value: k }, v))
      )
    );
  const button = (label, onClick, disabled, primary) =>
    h('button', { type: 'button', className: primary ? 'fc-primary' : undefined, onClick, disabled }, label);
  return function BackupPanel({ home, workspaces = [], roleIds = [], createRole, onHome, openMemory }) {
    const [spaces, setSpaces] = useState([]),
      [space, choose] = useState(''),
      [status, setStatus] = useState(null),
      [reload, refresh] = useState(0);
    const [detached, setDetached] = useState([]);
    const [exportPass, setExportPass] = useState(''),
      [password, setPassword] = useState(''),
      [autoPass, setAutoPass] = useState('');
    const [file, setFile] = useState(null),
      [historyId, setHistory] = useState(''),
      [manifest, setManifest] = useState(null);
    const [mode, setMode] = useState('merge'),
      [preview, setPreview] = useState(null),
      [decisions, decide] = useState({});
    const [recordPage, pageRecords] = useState(0),
      [conflictPage, pageConflicts] = useState(0);
    const [settings, setSettings] = useState(null),
      [removing, setRemoving] = useState(''),
      [workspace, pick] = useState('');
    const [busy, setBusy] = useState(false),
      [notice, tell] = useState(''),
      [error, warn] = useState('');
    const pending = useRef(false),
      desired = useRef(null),
      input = useRef(null),
      alive = useRef(true);
    useEffect(() => {
      alive.current = true;
      return () => {
        alive.current = false;
      };
    }, []);
    const view = useRef('');
    view.current = space + '/' + (home?.revision ?? '');
    const resetPreview = () => {
      setPreview(null);
      decide({});
      pageRecords(0);
      pageConflicts(0);
    };
    useEffect(() => {
      let live = true;
      api('status', {}).then(
        (v) => {
          if (!live) return;
          setSpaces(v.spaces);
          setDetached(v.detached || []);
          choose(
            (current) =>
              v.spaces.find((s) => sameScope(s, desired.current))?.id ||
              v.spaces.find((s) => s.id === current)?.id ||
              v.spaces.find((s) => sameScope(s, home))?.id ||
              v.spaces[0]?.id ||
              ''
          );
        },
        (e) => {
          if (live) warn(e.message);
        }
      );
      return () => {
        live = false;
      };
    }, [reload, home?.revision]);
    useEffect(() => {
      let live = true;
      setStatus(null);
      setSettings(null);
      setRemoving('');
      resetPreview();
      if (space)
        api('status', { space }).then(
          (v) => {
            if (live) {
              setStatus(v);
              setSettings(v.settings);
            }
          },
          (e) => {
            if (live) warn(e.message);
          }
        );
      return () => {
        live = false;
      };
    }, [space, reload, home?.revision]);
    useEffect(() => {
      if (!preview) return;
      let live = true,
        checking = false;
      const hide = () => {
        if (live) {
          resetPreview();
          tell('请重新校验当前空间的恢复预览。');
        }
      };
      const timer = setTimeout(hide, Math.max(0, preview.ticket.expires - Date.now()));
      let lease = setTimeout(hide, 5500);
      const poll = setInterval(async () => {
        if (checking) return;
        checking = true;
        try {
          const v = await api('access', { space });
          if (!live) return;
          if (v.access !== preview.access) {
            hide();
            return;
          }
          clearTimeout(lease);
          lease = setTimeout(hide, 5500);
        } catch {
          hide();
        } finally {
          checking = false;
        }
      }, 2000);
      const visibility = () => {
        if (document.visibilityState === 'hidden') hide();
      };
      window.addEventListener('blur', hide);
      document.addEventListener('visibilitychange', visibility);
      return () => {
        live = false;
        clearTimeout(lease);
        clearTimeout(timer);
        clearInterval(poll);
        window.removeEventListener('blur', hide);
        document.removeEventListener('visibilitychange', visibility);
      };
    }, [preview, space]);
    const run = (action) => async () => {
      if (pending.current) return;
      pending.current = true;
      setBusy(true);
      warn('');
      tell('');
      try {
        await action();
      } catch (e) {
        if (alive.current) {
          warn(e.message);
          resetPreview();
        }
      } finally {
        pending.current = false;
        if (alive.current) setBusy(false);
      }
    };
    const source = async () => (historyId ? { historyId, space } : { data: await fileData(file) });
    const selected = spaces.find((s) => s.id === space);
    const missingRole = manifest && !roleIds.includes(manifest.scope.roleId);
    const ready = !!manifest && sameScope(manifest.scope, selected) && status?.main;
    const setOption = (key, value) => setSettings((old) => ({ ...old, [key]: value }));
    const clearSource = () => {
      setManifest(null);
      resetPreview();
      desired.current = null;
    };
    const actExport = run(async () => {
      const v = await api('export', { space, password: exportPass });
      download(v.name, v.data);
      setExportPass('');
      tell('已生成加密文件，并保留了一份本地历史备份。');
      refresh((n) => n + 1);
    });
    const inspect = run(async () => {
      const m = await api('inspect', { ...(await source()), password });
      setManifest(m);
      desired.current = m.scope;
      const match = spaces.find((s) => sameScope(s, m.scope));
      if (match) choose(match.id);
      resetPreview();
      tell('备份完整性校验通过。');
    });
    const openPreview = run(async () => {
      const started = view.current,
        v = await api('preview', { ...(await source()), space, password, mode });
      if (alive.current && view.current === started) {
        pageRecords(0);
        pageConflicts(0);
        setPreview(v);
        decide({});
      }
    });
    const commit = run(async () => {
      const v = await api('restore', {
        ...(await source()),
        space,
        password,
        mode,
        ticket: preview.ticket,
        decisions,
        confirm: true,
      });
      setPassword('');
      setFile(null);
      setHistory('');
      if (input.current) input.current.value = '';
      clearSource();
      refresh((n) => n + 1);
      tell(
        '恢复完成。新增 ' +
          v.counts.add +
          ' 条，按选择替换 ' +
          v.counts.replace +
          ' 条，处理删除标记 ' +
          v.counts.remove +
          ' 条。' +
          (v.rollback ? ' 回滚文件已保存在历史备份中。' : '')
      );
    });
    const mapHome = run(async () => {
      const v = await api('workspace', {
        scope: manifest.scope,
        workspaceId: workspace,
        revision: home.revision,
        confirm: true,
      });
      desired.current = manifest.scope;
      onHome(v.companion);
      refresh((n) => n + 1);
      tell('陪伴主对话已接入这个个人空间。');
    });
    const pageSize = 25;
    const pager = (page, size, setPage) =>
      size > pageSize &&
      h(
        'div',
        { className: 'fc-actions' },
        button('上一页', () => setPage(page - 1), busy || !page),
        h('span', null, page + 1 + ' / ' + Math.ceil(size / pageSize)),
        button('下一页', () => setPage(page + 1), busy || (page + 1) * pageSize >= size)
      );
    const showRecord = (r, key = r.id) =>
      h(
        'details',
        { key },
        h('summary', null, categories[r.kind] + ' · ' + r.value),
        h('p', null, '来源会话 ' + r.sourceWriter + ' · 消息 ' + r.message + ' · 确认 ' + r.confirmation),
        h('blockquote', { className: 'fc-memory-evidence' }, r.quote),
        h(
          'p',
          { className: 'fc-memory-meta' },
          '创建 ' + at(r.createdAt) + ' · 修改 ' + at(r.updatedAt) + ' · 版本 ' + r.version
        )
      );
    return h(
      'div',
      { 'aria-label': '记忆备份中心' },
      h('h2', null, '小肥鱼 · 记忆备份中心'),
      h('p', null, 'SQLite · 本地全量备份 · AES-256-GCM 加密'),
      spaces.length
        ? select(
            '个人记忆空间',
            space,
            spaces.map((s) => [s.id, scopeName(s)]),
            (id) => {
              choose(id);
              desired.current = null;
              setHistory('');
              setPassword('');
              clearSource();
              setAutoPass('');
              setExportPass('');
            },
            busy
          )
        : h('p', null, '可以先校验备份，或在记忆页开启长期个人偏好。 ', button('打开记忆设置', openMemory, busy)),
      selected &&
        h(
          'p',
          { role: 'status' },
          '记忆状态 · ' + (status ? (status.main ? '主对话已授权' : '已授权私聊可导出') : '正在核验授权')
        ),
      notice && h('p', { role: 'status' }, notice),
      error && h('p', { role: 'alert' }, error),
      card(
        '导出小鱼记忆',
        h('p', null, '备份包含手动确认的偏好。自动保存的偏好保存在本机。'),
        passField('新备份密码（至少 8 个字符）', exportPass, setExportPass, busy),
        button('导出备份', actExport, busy || !status || [...exportPass].length < 8, true)
      ),
      card(
        '恢复小鱼记忆',
        field(
          '选择 .fishmemory 文件',
          h('input', {
            type: 'file',
            accept: '.fishmemory',
            ref: input,
            disabled: busy,
            onChange: (e) => {
              setFile(e.target.files[0] || null);
              setHistory('');
              setPassword('');
              clearSource();
            },
          })
        ),
        historyId && h('p', null, '已选历史备份 · ' + (status?.history.find((r) => r.id === historyId)?.name || '')),
        passField(
          '文件密码',
          password,
          (v) => {
            setPassword(v);
            clearSource();
          },
          busy
        ),
        button('校验备份', inspect, busy || (!file && !historyId) || !password),
        manifest &&
          h(
            'div',
            null,
            h('p', null, scopeName(manifest.scope) + ' · ' + at(manifest.generatedAt) + ' · 格式 v' + manifest.version),
            manifest.instanceId && h('p', { className: 'fc-memory-meta' }, '小鱼实例 ' + manifest.instanceId),
            missingRole &&
              h(
                'div',
                null,
                h('p', null, '本机尚无该角色。可用原标识建立角色，使用本机默认人设。'),
                button(
                  '建立备份中的角色标识',
                  run(() => createRole(manifest.scope.roleId)),
                  busy
                )
              ),
            !ready &&
              home &&
              h(
                'div',
                null,
                select(
                  '目标陪伴工作区',
                  workspace,
                  [['', '请选择工作区'], ...workspaces.filter((w) => w.available && w.id).map((w) => [w.id, w.title])],
                  pick,
                  busy
                ),
                button('在所选工作区启用此空间的陪伴记忆', mapHome, busy || !workspace || missingRole)
              ),
            select(
              '恢复模式',
              mode,
              [
                ['full', '完整恢复（空空间）'],
                ['merge', '合并记忆'],
                ['overwrite', '覆盖到历史版本'],
              ],
              (v) => {
                setMode(v);
                resetPreview();
              },
              busy
            ),
            h('p', null, '旧备份可能含有后来删除的记忆。合并时保留删除标记。覆盖前会用本次文件密码创建回滚备份。'),
            button('预览恢复', openPreview, busy || !ready)
          ),
        preview &&
          h(
            'div',
            { className: 'fc-memory-confirm' },
            h('h4', null, '恢复预览'),
            manifest?.instanceId &&
              preview.destinationInstance !== manifest.instanceId &&
              h(
                'p',
                null,
                '当前空间已有另一条小鱼。确认恢复会把所选记忆写入本机实例 ' + preview.destinationInstance + '。'
              ),
            h(
              'p',
              null,
              '新增 ' +
                preview.counts.add +
                ' · 已一致 ' +
                preview.counts.same +
                ' · 删除处理 ' +
                preview.counts.remove +
                ' · 删除保护 ' +
                preview.counts.protected +
                ' · 冲突 ' +
                preview.counts.conflict +
                ' · 权限隔离 ' +
                preview.counts.withheld
            ),
            h(
              'details',
              null,
              h('summary', null, '查看可恢复记忆（' + preview.records.length + '）'),
              ...preview.records.slice(recordPage * pageSize, (recordPage + 1) * pageSize).map((r) => showRecord(r)),
              pager(recordPage, preview.records.length, pageRecords)
            ),
            ...preview.conflicts.slice(conflictPage * pageSize, (conflictPage + 1) * pageSize).map((c) =>
              h(
                'div',
                { className: 'fc-card', key: c.id },
                h('h4', null, '选择保留的版本'),
                h('strong', null, '当前记录'),
                showRecord(c.local, 'local'),
                h('strong', null, '备份记录'),
                showRecord(c.incoming, 'incoming'),
                select(
                  '冲突处理',
                  decisions[c.id] || '',
                  [
                    ['', '请选择'],
                    ['local', '保留当前记录'],
                    ['incoming', '使用备份记录'],
                  ],
                  (v) => decide((old) => ({ ...old, [c.id]: v })),
                  busy
                )
              )
            ),
            pager(conflictPage, preview.conflicts.length, pageConflicts),
            button(
              mode === 'overwrite' ? '创建回滚备份并确认覆盖' : '确认恢复',
              commit,
              busy || preview.conflicts.some((c) => !decisions[c.id]),
              true
            )
          )
      ),
      status &&
        card(
          '历史备份管理',
          !status.history.length && h('p', null, '还没有历史备份。'),
          ...status.history.map((row) =>
            h(
              'div',
              { className: 'fc-row', key: row.id },
              h(
                'div',
                null,
                h('strong', null, typeName[row.kind] + '备份'),
                h('p', { className: 'fc-memory-meta' }, at(row.created) + ' · ' + row.name)
              ),
              button(
                '恢复此备份',
                () => {
                  setFile(null);
                  if (input.current) input.current.value = '';
                  setHistory(row.id);
                  setPassword('');
                  clearSource();
                  tell('已选历史文件，请在恢复区域输入文件密码。');
                },
                busy
              ),
              removing === row.id
                ? h(
                    'span',
                    null,
                    button(
                      '确认删除文件',
                      run(async () => {
                        await api('delete', { space, historyId: row.id, confirm: true });
                        if (historyId === row.id) {
                          setHistory('');
                          clearSource();
                        }
                        refresh((n) => n + 1);
                        tell('已删除历史备份文件。');
                      }),
                      busy
                    ),
                    button('取消', () => setRemoving(''), busy)
                  )
                : button('删除文件', () => setRemoving(row.id), busy)
            )
          )
        ),
      detached.length > 0 &&
        card(
          '未连接空间的历史文件',
          h('p', null, '本机仍保存这些加密文件，可在此删除。'),
          ...detached.map((row) =>
            h(
              'div',
              { className: 'fc-row', key: row.id },
              h('span', null, row.name + ' · ' + at(row.created)),
              removing === row.id
                ? h(
                    'span',
                    null,
                    button(
                      '确认删除文件',
                      run(async () => {
                        await api('delete', { historyId: row.id, confirm: true });
                        setRemoving('');
                        refresh((n) => n + 1);
                        tell('已删除历史备份文件。');
                      }),
                      busy
                    ),
                    button('取消', () => setRemoving(''), busy)
                  )
                : button('删除文件', () => setRemoving(row.id), busy)
            )
          )
        ),
      settings &&
        card(
          '自动备份设置',
          field(
            '启用自动备份',
            h('input', {
              type: 'checkbox',
              checked: settings.enabled,
              disabled: busy,
              onChange: (e) => setOption('enabled', e.target.checked),
            })
          ),
          select(
            '备份频率',
            settings.frequency,
            [
              ['daily', '每天'],
              ['weekly', '每周'],
            ],
            (v) => setOption('frequency', v),
            busy
          ),
          field(
            '保留最近几份自动备份',
            h('input', {
              type: 'number',
              min: 1,
              max: 100,
              value: settings.keep,
              disabled: busy,
              onChange: (e) => setOption('keep', Number(e.target.value)),
            })
          ),
          field(
            '备份目录（可选择已挂载的同步目录）',
            h('input', {
              value: settings.directory,
              disabled: busy,
              onChange: (e) => setOption('directory', e.target.value),
            })
          ),
          settings.enabled &&
            passField(
              status.settings.enabled ? '新自动备份密码（留空沿用）' : '自动备份密码（至少 8 个字符）',
              autoPass,
              setAutoPass,
              busy
            ),
          h('p', { className: 'fc-memory-meta' }, '服务运行期间自动备份。手动备份和回滚文件由你管理。'),
          settings.lastAuto && h('p', null, '上次自动备份 · ' + at(settings.lastAuto)),
          status.schedulerError && h('p', { role: 'alert' }, status.schedulerError),
          button(
            '保存备份设置',
            run(async () => {
              await api('settings', {
                space,
                settings: {
                  enabled: settings.enabled,
                  frequency: settings.frequency,
                  keep: settings.keep,
                  directory: settings.directory,
                },
                ...(settings.enabled && autoPass ? { password: autoPass } : {}),
              });
              setAutoPass('');
              refresh((n) => n + 1);
              tell('备份设置已保存。');
            }),
            busy
          )
        )
    );
  };
}

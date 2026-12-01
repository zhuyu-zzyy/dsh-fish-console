// Operator management selects configured opaque space IDs, never arbitrary scopes.
export function registerMemoryAdmin(memory, route, readBody, respond) {
  const errors = {
    MEMORY_CONFLICT: [409, '这条记忆已被其他操作更新，请刷新后重试'],
    MEMORY_NOT_FOUND: [404, '记忆记录不存在或不属于当前空间'],
    MEMORY_SOURCE_CONFLICT: [409, '这次记录请求已保存为其他内容，请检查记录后重新提交'],
    MEMORY_SOURCE_DELETED: [409, '这次请求对应的记忆已删除，不能通过重试恢复'],
    MEMORY_INVALID_INPUT: [400, '记忆正文、类型、日期或请求参数无效'],
    MEMORY_SEMANTIC_INVALID_INPUT: [400, '语义检索配置无效；请检查模型名称、服务地址和远程访问开关'],
  };
  function handle(method, action) {
    return async (req, res) => {
      if (req.method !== method) return respond(res, 405, { ok: false, error: '请使用 ' + method + ' 访问记忆接口' });
      try { return respond(res, 200, { ok: true, ...await action(method === 'POST' ? await readBody(req) : undefined) }); }
      catch (error) {
        const mapped = errors[error.code];
        if (mapped) return respond(res, mapped[0], { ok: false, error: mapped[1] });
        if (error.code?.startsWith('MEMORY_')) return respond(res, 503, { ok: false, error: '记忆存储暂不可用，请稍后重试' });
        throw error;
      }
    };
  }
  route('/fish-console/memory', handle('GET', () => memory.overview()));
  route('/fish-console/memory/config', handle('POST', body => memory.save(body)));
  route('/fish-console/memory/records', handle('POST', body => memory.records(body)));
  route('/fish-console/memory/remember', handle('POST', body => memory.remember(body)));
  route('/fish-console/memory/pin', handle('POST', body => memory.pin(body)));
  route('/fish-console/memory/forget', handle('POST', body => memory.forget(body)));
  route('/fish-console/memory/candidates', handle('POST', body => memory.listCandidates(body)));
  route('/fish-console/memory/candidates/review', handle('POST', body => memory.reviewCandidate(body)));
  route('/fish-console/memory/revise', handle('POST', body => memory.revise(body)));
  route('/fish-console/memory/history', handle('POST', body => memory.history(body)));
  route('/fish-console/memory/import/preview', handle('POST', body => memory.importPreview(body)));
  route('/fish-console/memory/import/commit', handle('POST', body => memory.importCommit(body)));
  route('/fish-console/memory/semantic/index', handle('POST', body => memory.indexSemantic(body)));
  route('/fish-console/memory/indexes/rebuild', handle('POST', body => memory.rebuildIndexes(body)));
}

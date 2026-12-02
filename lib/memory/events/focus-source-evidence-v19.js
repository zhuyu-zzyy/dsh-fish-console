// Index existing source hints by this page's focus. No evidence is copied into
// a new record, and an index does not assign an owner, add an edge or decide an issue.
export function buildFocusSourceEvidenceV19({ focusEventIds, crossEventSourceMatches, dateNoticeContinuities }) {
  if (focusEventIds.length < 2) return null;
  const items = focusEventIds.flatMap(eventId => {
    const dateNoticeIndices = dateNoticeContinuities.items.flatMap((row, index) =>
      row.dateEventId === eventId || row.noticeEventId === eventId ? [index] : []);
    const sourceMatchIndices = crossEventSourceMatches.items.flatMap((row, index) => row.eventIds.includes(eventId) ? [index] : []);
    if (!dateNoticeIndices.length && !sourceMatchIndices.length) return [];
    return [{ eventId, ...(dateNoticeIndices.length ? { dateNoticeIndices } : {}),
      ...(sourceMatchIndices.length ? { sourceMatchIndices } : {}) }];
  });
  if (!items.length) return null;
  return { semanticReview: false, items, truncated: dateNoticeContinuities.truncated || crossEventSourceMatches.truncated };
}

export const FOCUS_SOURCE_EVIDENCE_INSTRUCTIONS_V19 = '\n逐个核对focusEventIds时，先查focusSourceEvidence中该事项的原话线索。dateNoticeIndices指dateNoticeContinuities.items的位置，sourceMatchIndices指crossEventSourceMatches.items的位置，都从0开始。用对应条目的原句ID和已有边定位证据，检查日期与通知、交付与使用等环节是否属于同一次事项。确认存在当前事项的具体问题才在它的检查中写出，以原句为证；线索本身无审核结论，也不会增加本页目标。每个焦点仍须核对完整来源和全部计划，无索引或truncated为真时也照常检查。';

// The validated graph has already proved reachability within memberIds.
// Nearby or related events provide evidence without granting source ownership.
export function buildAuditDependencyOriginsV19({ plan, focusEventIds, diagnostics }) {
  if (!diagnostics?.issues.some(issue => ['DEPENDENCY_SOURCE_NOT_REACHABLE', 'DEPENDENCY_ENDPOINT_NOT_MEMBER'].includes(issue.code))) return null;
  const items = focusEventIds.map(eventId => {
    const event = plan.events.find(row => row.id === eventId);
    return { eventId, fromIds: event.memberIds, existingEdgeIndices: event.dependencies.map((_, index) => index) };
  });
  return { semanticReview: false, items };
}

export const AUDIT_DEPENDENCY_ORIGINS_INSTRUCTIONS_V19 = '\n上次依赖意见的端点越过了事项边界。先看auditDependencyOrigins中当前检查对应的eventId。报告依赖时，fromId（紧凑三元组第一项对应的原句）须是该项fromIds之一。relatedEventIds只标关联事项，不能借其原句作为本项起点。missing_dependency的toId可以在事项外，仍须有原话依据。wrong_dependency先用existingEdgeIndices在当前events事项的dependencies中核对已有边的精确起点、终点和类型；索引只用于查阅。若原文只支持跨事项的拆分问题，保留有证据的归属意见，不为换端点、改方向或满足格式而捏造依赖。';

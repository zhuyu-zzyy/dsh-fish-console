const MAX_PREDECESSORS = 3;
const MAX_QUOTE_CHARS_PER_REVIEW = 96;
const MAX_REFERENCES_PER_REVIEW = 4;

// The contract supplies validated source segmentation, plan, and review IDs.
// This is a local reading aid. It does not choose an instance or a new edge.
export function buildFragmentReviewContextV19({ input, plan, readingView, fragmentReview }) {
  const previousReviews = fragmentReview?.items.filter(review => review.source === 'previous_review');
  if (!previousReviews?.length) return null;
  const segments = input.segments;
  const indexBySegment = new Map(segments.map((segment, index) => [segment.id, index]));
  const matterBySegment = new Map(input.matters.map(matter => [matter.segmentIds[0], matter.id]));
  const rowByMatter = new Map(readingView.rows.map(row => [row.matterId, row]));
  const items = [];
  for (const review of previousReviews) {
    const related = plan.events.find(event => event.id === review.relatedEventId);
    const current = input.matters.find(matter => review.currentMatterIds.includes(matter.id));
    const index = indexBySegment.get(current?.segmentIds[0]);
    if (!related || index === undefined) continue;
    const neighbors = [];
    let next = segments[index], quoteChars = 0;
    for (let i = index - 1; i >= 0 && neighbors.length < MAX_PREDECESSORS; i--) {
      const segment = segments[i], matterId = matterBySegment.get(segment.id), row = rowByMatter.get(matterId);
      if (segment.sourceId !== next.sourceId || segment.end !== next.start
        || row?.purpose !== 'asserted' || row.ownerEventIds.length !== 1 || row.ownerEventIds[0] !== related.id
        || quoteChars + segment.quote.length > MAX_QUOTE_CHARS_PER_REVIEW) break;
      neighbors.unshift({ matterId, start: segment.start, end: segment.end, quote: segment.quote });
      quoteChars += segment.quote.length;
      next = segment;
    }
    if (!neighbors.length) continue;
    const neighborIds = new Set(neighbors.map(row => row.matterId));
    const visibleIds = new Set([...neighborIds, ...review.relatedMatterIds]);
    const references = related.dependencies.filter(edge => edge.kind === 'reference'
      && visibleIds.has(edge.fromId) && visibleIds.has(edge.toId)
      && (neighborIds.has(edge.fromId) || neighborIds.has(edge.toId))).slice(0, MAX_REFERENCES_PER_REVIEW);
    items.push({ reviewId: review.reviewId, beforeMatterId: current.id, sourceId: segments[index].sourceId,
      neighbors, ...(references.length ? { existingReferences: references } : {}) });
  }
  return items.length ? { semanticReview: false, items } : null;
}

export const FRAGMENT_REVIEW_CONTEXT_INSTRUCTIONS_V19 = '\nfragmentReviewContext只给指定reviewId的原句上下文。neighbors按同一原消息的原顺序排列，紧接在beforeMatterId之前，start/end是原消息UTF‑16位置，quote是原文。existingReferences仅列当前相关事项已有的引用。相邻、同名、词语重合和已有边单独不足以确认同一次。先找原话引入的事项，再检查后文能否用回指、复核延续、准备工作或启动前提承接该事项。若两组原话能共同说明具体承接，且没有另起场次或同样合理的其他前件，可判same_instance；无需每句重复事项全名或场次编号。原文明示不同场次时保留边界；多个合理前件无法分辨时选insufficient。结合完整来源核对，不能凭提示补ID、加边或改归属。没有此提示也须照常核对全部来源。';

const CHINESE_DIGITS = '一二三四五六七八九';
const ordinalActivity = /^(?<ordinal>首|第(?:[1-9][0-9]?|[一二三四五六七八九](?:十[一二三四五六七八九]?)?|十[一二三四五六七八九]?))(?<unit>[批场轮次])(?<label>[\p{Script=Han}]{0,16}?(?:验收|联审|会审|演练|巡查|巡检|会议|培训|活动|检修|交接))(?=的?(?:具体日期|日期|时间|仍未定|尚未定|未定|待确认|举行|将于|定于|安排在|周[一二三四五六日天]|[一二三四五六七八九十0-9]+月))/u;
const reassignment = /原称|也称|又称|改称|改名|更名|更正为|重编号|改编号|原编号|改为同一|合并为同一/u;

function ordinalNumber(spelling) {
  if (spelling === '首') return 1;
  const value = spelling.slice(1);
  if (/^[0-9]+$/u.test(value)) return Number(value);
  const [tens, ones] = value.split('十');
  if (ones === undefined) return CHINESE_DIGITS.indexOf(tens) + 1;
  return (tens ? CHINESE_DIGITS.indexOf(tens) + 1 : 1) * 10 + (ones ? CHINESE_DIGITS.indexOf(ones) + 1 : 0);
}

function ownedOrdinal(input, plan, matterId, eventId) {
  const owners = plan.events.filter(event => event.assertionIds.includes(matterId) || event.uncertainIds.includes(matterId));
  if (owners.length !== 1 || owners[0].id !== eventId || !owners[0].assertionIds.includes(matterId)) return null;
  const matter = input.matters.find(row => row.id === matterId);
  if (matter?.segmentIds.length !== 1) return null;
  const quote = input.segments.find(segment => segment.id === matter.segmentIds[0])?.quote;
  if (!quote || reassignment.test(quote)) return null;
  const found = ordinalActivity.exec(quote.trimStart());
  return found ? found.groups : null;
}

// Source-side positive evidence for a narrow case. Different dates alone can
// be updates to one activity, and an absence of identity is not separation.
export function hasFragmentSeparationBoundaryV19({ input, plan, evidence, boundaryMatterIds }) {
  if (!Array.isArray(boundaryMatterIds) || boundaryMatterIds.length !== 2
    || boundaryMatterIds.some(id => typeof id !== 'string') || boundaryMatterIds[0] === boundaryMatterIds[1]) return false;
  const current = ownedOrdinal(input, plan, boundaryMatterIds[0], evidence.eventId);
  const related = ownedOrdinal(input, plan, boundaryMatterIds[1], evidence.relatedEventId);
  return distinctOrdinals(input, current, related);
}

function distinctOrdinals(input, current, related) {
  return !!current && !!related && current.unit === related.unit && current.label === related.label
    && ordinalNumber(current.ordinal) !== ordinalNumber(related.ordinal)
    && !input.sources.some(source => source.text.includes(current.label) && reassignment.test(source.text));
}

const MAX_DISPLAYED_PAIRS = 4;

function ownedOrdinals(input, plan, event) {
  return event.assertionIds.flatMap(id => {
    const ordinal = ownedOrdinal(input, plan, id, event.id);
    return ordinal ? [{ id, ordinal }] : [];
  });
}

export function hasExplicitFragmentBoundaryV19(input, plan, events) {
  const groups = events.map(event => ownedOrdinals(input, plan, event));
  return groups.some((group, index) => groups.slice(index + 1).some(other =>
    group.some(left => other.some(right => distinctOrdinals(input, left.ordinal, right.ordinal)))));
}

// Use the same exact source predicate as the response guard. An empty list
// proves no literal boundary is available in this contract, not same-instance.
export function buildFragmentSeparationViewV19({ input, plan, fragmentReview }) {
  const previous = fragmentReview?.items.filter(item => item.source === 'previous_review');
  if (!previous?.length) return null;
  const events = new Map(plan.events.map(event => [event.id, event]));
  const items = previous.map(({ reviewId, eventId, relatedEventId }) => {
    const current = ownedOrdinals(input, plan, events.get(eventId));
    const related = ownedOrdinals(input, plan, events.get(relatedEventId)), boundaryPairs = [];
    for (const first of current) for (const second of related) {
      if (!distinctOrdinals(input, first.ordinal, second.ordinal)) continue;
      if (boundaryPairs.length === MAX_DISPLAYED_PAIRS) return { reviewId, boundaryPairs, truncated: true };
      boundaryPairs.push([first.id, second.id]);
    }
    return { reviewId, boundaryPairs, truncated: false };
  });
  return { semanticReview: false, items };
}

export const FRAGMENT_SEPARATION_VIEW_INSTRUCTIONS_V19 = '\nfragmentSeparation.items按reviewId给出宿主核实的字面分场原句对，顺序为当前事项、关联事项。boundaryPairs非空时仍须读原话确认分场结论；选separate_instances才把相应原句对写入boundaryMatterIds。boundaryPairs为空且truncated为false时，这条复核没有符合本次验证规则的分场证据，不能选separate_instances。空表不证明同一事项。只有完整原话支持同一次时才选same_instance；仍有歧义就写insufficient。';

// Host-side eligibility for a NEW manual correction draft. This is never a
// model approval, a purpose override, or a direct candidate-accept permission.
import { validateCandidateReviewBatch } from './audit-review.js';
import { EVENT_REPAIRABLE_ISSUES_V19 } from './contract-v19.js';

export const MANUAL_CORRECTION_SOFT_REASONS = Object.freeze(['audit_uncertain', 'review_issues',
  'audit_issue', 'affected_by_review', 'owns_affected_evidence', 'shares_quarantined_evidence',
  'repair_failed', 'repair_no_change']);

/** The caller additionally verifies live source authorization, candidate
 * payload/slot identity and the exact stored review hash. Reasons are never
 * classified by their free-form text. All affected phases remain evidence. */
export function reviewAllowsManualCorrectionV19(value, eventSlot) {
  const review = validateCandidateReviewBatch(value);
  if (review.memoryVersion !== 19 || !Number.isSafeInteger(eventSlot)) return false;
  const current = review.phases[review.currentPhase];
  if (!current.events[eventSlot]) return false;
  const selected = new Set(current.events[eventSlot].members);
  const intersects = ids => ids.some(id => selected.has(id));
  const add = ids => { let changed = false; for (const id of ids) if (!selected.has(id)) { selected.add(id); changed = true; } return changed; };
  // A shared original or an audit relationship may carry a hard guard from a
  // different event. Close over every initial/final phase before inspecting
  // any issue or host reason; do not stop at the UI's first twenty opinions.
  let changed = true;
  while (changed) {
    changed = false;
    for (const phase of review.phases) for (const event of phase.events) {
      for (const issue of event.issues) {
        const affected = [...event.members, ...issue.clauses,
          ...issue.related.flatMap(slot => phase.events[slot].members)];
        if (intersects(affected)) changed = add(affected) || changed;
      }
      if (intersects(event.members)) changed = add(event.members) || changed;
    }
  }
  let issueCount = 0;
  for (const phase of review.phases) for (const event of phase.events) {
    if (!intersects(event.members)) continue;
    for (const issue of event.issues) {
      if (!EVENT_REPAIRABLE_ISSUES_V19.includes(issue.code)) return false;
      issueCount++;
    }
  }
  for (const [slot, event] of current.events.entries()) if (intersects(event.members)) {
    if (review.hostReasons[slot].some(reason => !MANUAL_CORRECTION_SOFT_REASONS.includes(reason))) return false;
  }
  return issueCount > 0;
}

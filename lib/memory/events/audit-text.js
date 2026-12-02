// Reasons explain a model's review claim; they never become source facts.
// Brevity is a request preference, not an independent acceptance criterion.
// v19 keeps the full explanation under the existing page/batch budgets.
export const EVENT_AUDIT_TEXT_LIMITS = Object.freeze({
  preferredReasonChars: 160,
  pageMaxChars: 20000,
  reviewMaxChars: 1000000,
});
export const eventAuditReasonMaxChars = memoryVersion => memoryVersion === 19
  ? EVENT_AUDIT_TEXT_LIMITS.pageMaxChars : EVENT_AUDIT_TEXT_LIMITS.preferredReasonChars;

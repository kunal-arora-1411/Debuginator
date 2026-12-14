/**
 * PII redaction, run in the worker (ingest-pipeline.md §3.2 — "worker's job. Mark the record's
 * trust level at capture so the worker knows what to scrub."). v1 covers the common, cheap
 * patterns; this is the seam where stricter per-org redaction rules would plug in later.
 */
const EMAIL_RE = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
const BEARER_TOKEN_RE = /\b(Bearer|token)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const CREDIT_CARD_RE = /\b(?:\d[ -]*?){13,16}\b/g;

/**
 * Whether any pattern above could match `input`, decided without running them. Each pattern needs
 * something this checks for: an email needs "@", the token pattern needs "bearer" or "token"
 * (any case), and a card number needs at least 13 digits. So a string failing all three cannot
 * change, and most log text (paths, statuses, ids) fails all three — skipping three regex scans.
 */
const MAYBE_SECRET_RE = /@|bearer|token/i;
function mightContainSecret(input: string): boolean {
  if (MAYBE_SECRET_RE.test(input)) return true;
  let digits = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c >= 48 && c <= 57 && ++digits >= 13) return true;
  }
  return false;
}

export function redactString(input: string): string {
  if (!mightContainSecret(input)) return input;
  return input
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(BEARER_TOKEN_RE, "[redacted-token]")
    .replace(CREDIT_CARD_RE, "[redacted-number]");
}

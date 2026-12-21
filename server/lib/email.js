// The one place PMS sends email from: the invitation that tells an external
// partner the Director has given them access.
//
// Sent through Resend (provisioned from the Vercel Marketplace), over its HTTP
// API, so there is no SDK and nothing else in the app knows which service is
// behind it. Two settings switch it on: RESEND_API_KEY, which the Marketplace
// integration puts in the project's environment, and EMAIL_FROM, an address on
// a domain verified in Resend ("GISUMA PMS <pms@example.com>") -- Resend only
// delivers to other people's inboxes from a verified domain.
//
// Every failure answers { sent: false } instead of throwing: an invitation the
// mail service refused must never undo the account the Director just created.
// The caller then shows the Director the link to pass on by hand, which is how
// the app behaves when email is not set up at all.

const RESEND_URL = 'https://api.resend.com/emails';
const TIMEOUT_MS = 10000;
// The tests point this at a fake Resend on this machine. Nothing else may: an
// address set here receives every email and the key with it.
export const resendUrl = () => {
  const override = process.env.RESEND_API_URL || '';
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/|$)/.test(override) ? override : RESEND_URL;
};

export function emailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.EMAIL_FROM);
}

// Answers { sent, status, id, error, reason }. `status` is Resend's HTTP answer
// (0 when there was none) and `error` its error name (`validation_error`,
// `rate_limit_exceeded` ...): the notification queue decides from those whether
// to try again. `idempotencyKey` makes Resend send one email however many times
// the same request reaches it in 24 hours.
export async function sendEmail({ to, subject, text, html, idempotencyKey = '', timeoutMs = TIMEOUT_MS }) {
  if (!emailConfigured()) return { sent: false, status: 0, reason: 'not_configured' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(resendUrl(), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {})
      },
      body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, text, html }),
      signal: controller.signal
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      // The status and Resend's error name only. Its message can repeat the
      // address it refused, and the server log is not the place for that.
      const error = typeof body?.name === 'string' ? body.name.slice(0, 40) : '';
      console.error(`An email was not sent: ${response.status} ${error}`.trim());
      return { sent: false, status: response.status, error, reason: 'refused' };
    }
    return { sent: true, status: response.status, id: typeof body?.id === 'string' ? body.id : '' };
  } catch (error) {
    const late = error.name === 'AbortError';
    console.error(`An email was not sent: ${late ? 'timed out' : error.cause?.code || error.name}`);
    return { sent: false, status: 0, reason: late ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

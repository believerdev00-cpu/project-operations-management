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

import { pool } from '../db/database.js';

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
//
// `record` ({ purpose: 'code' | 'invitation' | 'notice', userId, deliveryId })
// writes the outcome to `email_sends` (see notificationSchema.js) -- refused
// or accepted, and Resend's id -- so what became of it can be asked later.
export async function sendEmail({ to, subject, text, html, idempotencyKey = '', timeoutMs = TIMEOUT_MS, record = null }) {
  if (!emailConfigured()) return { sent: false, status: 0, reason: 'not_configured' };
  const result = await post({ to, subject, text, html, idempotencyKey, timeoutMs });
  if (result.sent) {
    // Accepted is not delivered: the id is what the status check and the log
    // are read by. Never the address.
    console.log(`An email was accepted by Resend: ${record?.purpose || 'email'} ${result.id || '(no id)'}`);
  }
  if (record) await recordSend(record, result);
  return result;
}

// Never fails the send it describes: a code that went out is not taken back
// because its record could not be written.
async function recordSend({ purpose, userId = null, deliveryId = null }, result) {
  try {
    await pool.query(
      `INSERT INTO email_sends (purpose, user_id, delivery_id, accepted, http_status, error, provider_id, last_event, last_event_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::varchar, CASE WHEN $8::varchar = '' THEN NULL ELSE NOW() END)`,
      [purpose, userId, deliveryId, result.sent, result.status || 0, String(result.error || result.reason || '').slice(0, 80),
        String(result.id || '').slice(0, 255), result.sent ? '' : 'refused']
    );
  } catch (error) {
    console.error(`An email's record was not written: ${error.code || error.name}`);
  }
}

async function post({ to, subject, text, html, idempotencyKey, timeoutMs }) {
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

// ---- what became of it ----------------------------------------------------------
// Resend's own answer to "what happened to email X", read with GET /emails/:id.
// After a final event nothing more is learned about delivery; until then a row
// is asked again (backing off), at most CHECKS_MAX times, for at most 3 days.
export const FINAL_EVENTS = ['delivered', 'bounced', 'complained', 'failed', 'suppressed', 'canceled', 'opened', 'clicked', 'refused'];
const UNDELIVERED = ['bounced', 'complained', 'failed', 'suppressed'];
const CHECKS_MAX = 12;
// A key made for sending only may not read: Resend answers 401/403. The row
// then says so once instead of being asked forever.
export const UNREADABLE = 'status_unavailable';

export async function emailStatus(providerId, timeoutMs = TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${resendUrl()}/${encodeURIComponent(providerId)}`, {
      headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, signal: controller.signal
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 || response.status === 403) return { event: UNREADABLE };
    if (!response.ok) return { event: null, error: `http_${response.status}` };
    return { event: typeof body?.last_event === 'string' && body.last_event ? body.last_event.slice(0, 40) : null };
  } catch (error) {
    return { event: null, error: error.name === 'AbortError' ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// Asks Resend about the emails whose fate is not known yet, a few at a time,
// and copies a final answer onto the notice's delivery row: `delivered`, or
// `failed` with the event as its reason -- so a bounced notice no longer reads
// "sent" for ever. Called at the end of every delivery run.
export async function refreshEmailStatuses({ limit = 10 } = {}) {
  if (!emailConfigured()) return 0;
  const due = await pool.query(
    `SELECT id, provider_id, delivery_id FROM email_sends
      WHERE accepted AND provider_id <> '' AND NOT (last_event = ANY($1::text[])) AND last_event <> $2
        AND checks < $3 AND created_at > NOW() - INTERVAL '3 days' AND created_at < NOW() - INTERVAL '20 seconds'
        AND (checked_at IS NULL OR checked_at < NOW() - make_interval(secs => 30 * (checks + 1)))
      ORDER BY created_at LIMIT $4`,
    [FINAL_EVENTS, UNREADABLE, CHECKS_MAX, limit]
  );
  let learned = 0;
  for (const row of due.rows) {
    const { event } = await emailStatus(row.provider_id, 5000);
    await pool.query(
      `UPDATE email_sends SET checks = checks + 1, checked_at = NOW(),
              last_event_at = CASE WHEN $2::varchar IS NOT NULL AND $2::varchar <> last_event THEN NOW() ELSE last_event_at END,
              last_event = COALESCE($2::varchar, last_event)
        WHERE id = $1`,
      [row.id, event]
    );
    if (!event) continue;
    learned += 1;
    if (row.delivery_id && (event === 'delivered' || UNDELIVERED.includes(event))) {
      await pool.query(
        `UPDATE notification_deliveries
            SET status = $2::varchar, last_error = CASE WHEN $2::varchar = 'failed' THEN $3::varchar ELSE last_error END, updated_at = NOW()
          WHERE id = $1 AND status = 'sent'`,
        [row.delivery_id, event === 'delivered' ? 'delivered' : 'failed', event]
      );
    }
  }
  return learned;
}

// What the screens are told about one email: what Resend last said about it,
// `refused` when Resend would not take it, `accepted` while nothing more is known.
export const emailState = (row) => (!row.accepted ? 'refused' : row.last_event || 'accepted');

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (ch) => ESCAPES[ch]);

// Email: a notification also carried to the person's own inbox, through Resend.
//
// A channel of the delivery queue (deliveries.js), like web push. It exists only
// when RESEND_API_KEY and EMAIL_FROM are both set (`emailConfigured`), and it is
// sent only to an address its owner proved with a six-digit code -- or, for a
// partner, by opening the invitation that was emailed there. A mistyped address
// would otherwise send the organisation's business to a stranger.
//
// WHAT IT SAYS. The same as a push: the topic and nothing else. No amount, no
// name, no reason, no record title. An inbox is read on shared computers, is
// forwarded and is kept for years; the sentence itself is under the bell,
// behind the sign-in, one press away.
//
// NEVER TWICE. Each delivery is sent with the Idempotency-Key
// `pms-delivery-<id>`. Resend keeps it for 24 hours, the same time after which
// the queue stops trying (EXPIRES_AFTER_HOURS), so a retry after a timeout, or a
// second worker after a crash, reaches Resend as the same request and is not
// sent again. That is why `resendAfterCrash` can be true here.

import { pool } from '../db/database.js';
import { emailConfigured, escapeHtml, sendEmail } from './email.js';
import { deliveryChoices } from './notificationSettings.js';
import { topicOf, wantsDelivery } from '../../shared/notificationRules.js';
import { knownLanguage, translate } from '../../shared/strings.js';

// Under the queue's own limit (SEND_TIMEOUT_MS, 10 s), so a send the queue gave
// up on is never still running.
const SEND_LIMIT_MS = 8000;

// Answers that asking again cannot change: a malformed request (400, 422), a
// refused key or unverified domain (401, 403), a wrong address (404), or a key
// already used for another email (409 invalid_idempotent_request). 429 (too
// fast, or the day's quota), 409 concurrent_idempotent_requests (the first try
// is still being handled) and 5xx are tried again by the queue.
const FINAL = [400, 401, 403, 404, 422];

// The address only while it is proven. Read again at send time: it may have
// been changed or removed since the email was queued, and a changed address is
// unproven until its new code is typed.
const ADDRESS_SQL = `SELECT email, language FROM users
  WHERE id = $1 AND email IS NOT NULL AND email <> '' AND email_verified_at IS NOT NULL`;

// The link to the record, on the address people use. Without APP_URL there is
// no link at all rather than one guessed from a request this worker never saw.
function appLink(link) {
  const base = String(process.env.APP_URL || '').replace(/\/+$/, '');
  if (!/^https?:\/\/\S+$/.test(base)) return '';
  return `${base}/${/^#\//.test(link || '') ? link : '#/'}`;
}

export function noticeEmail({ language, kind, link }) {
  const lang = knownLanguage(language);
  const sentence = translate(lang, `push.topic.${topicOf(kind)}`);
  const button = translate(lang, 'email.notice.button');
  const footer = translate(lang, 'email.notice.footer');
  const url = appLink(link);
  const text = [sentence, url ? `${button}: ${url}` : '', footer].filter(Boolean).join('\n\n');
  const html = `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1d2b3a;max-width:560px">
<p>${escapeHtml(sentence)}</p>
${url ? `<p><a href="${escapeHtml(url)}" style="display:inline-block;background:#1565c0;color:#fff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:bold">${escapeHtml(button)}</a></p>` : ''}
<p style="font-size:13px;color:#5b6b7b">${escapeHtml(footer)}</p>
</div>`;
  return { subject: translate(lang, 'email.notice.subject'), text, html };
}

export const emailChannel = {
  ready: emailConfigured,
  resendAfterCrash: true,
  async targets(db, userId, kind) {
    const choice = await deliveryChoices(db, userId);
    if (!choice?.active || !wantsDelivery({ ...choice, channel: 'email', kind })) return [];
    // One address per person: the destination is empty and the address is read
    // when it is sent, so the queue never holds one.
    return (await db.query(ADDRESS_SQL, [userId])).rowCount ? [''] : [];
  },
  async send({ delivery, notification, user }) {
    const choice = await deliveryChoices(pool, user.id);
    if (!choice || !wantsDelivery({ ...choice, channel: 'email', kind: notification.kind })) return { ok: false, skip: true, reason: 'switched_off' };
    const person = (await pool.query(ADDRESS_SQL, [user.id])).rows[0];
    if (!person) return { ok: false, skip: true, reason: 'no_address' };
    const message = noticeEmail({ language: person.language, kind: notification.kind, link: notification.link });
    const result = await sendEmail({
      to: person.email, ...message, idempotencyKey: `pms-delivery-${delivery.id}`, timeoutMs: SEND_LIMIT_MS,
      record: { purpose: 'notice', userId: user.id, deliveryId: delivery.id }
    });
    if (result.sent) return { ok: true, providerId: result.id };
    if (!result.status) return { ok: false, reason: result.reason };
    const permanent = FINAL.includes(result.status) || (result.status === 409 && result.error === 'invalid_idempotent_request');
    return { ok: false, permanent, reason: `http_${result.status}${result.error ? ` ${result.error}` : ''}` };
  }
};

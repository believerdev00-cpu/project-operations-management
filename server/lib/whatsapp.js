// WhatsApp: a notification, or a confirmation code, carried by Meta's
// WhatsApp Cloud API (graph.facebook.com), directly -- no middleman, no
// unofficial client.
//
// SETTINGS (Vercel environment, all secret but the version and languages):
//   WHATSAPP_ACCESS_TOKEN      a System User's permanent token with
//                              whatsapp_business_messaging
//   WHATSAPP_PHONE_NUMBER_ID   the sending number's id (not the number)
//   WHATSAPP_APP_SECRET        the Meta app's secret: signs every webhook call
//   WHATSAPP_VERIFY_TOKEN      a long random string typed into the webhook
//                              setup, echoed back when Meta checks the address
//   WHATSAPP_API_VERSION       optional, default v21.0
//   WHATSAPP_TEMPLATE_LANGUAGES  optional, the approved languages (default en)
// Without the token and the number id the channel does not exist: nothing is
// queued, numbers cannot be confirmed, the screen says WhatsApp is not set up.
//
// NEVER TWICE. The Cloud API has no idempotency key. A message Meta may have
// taken -- the request timed out, or the worker died mid-send -- is therefore
// never sent again (`resendAfterCrash: false`: the queue marks it `unknown`).
// Only an answer that proves Meta did not take it (an error body, a 5xx,
// no connection) is tried again. A missing message is read under the bell; a
// double one costs money and is spam.
//
// WHAT IT SAYS: a template naming the kind of thing that waits, nothing more
// (whatsappTemplates.js). The variables ever sent are the verification code
// and the evening summary's two counts.
//
// WHAT BECAME OF IT: Meta reports sent / delivered / read / failed to the
// webhook (`handleWebhook`), signed with the app secret. Each message is a row
// in `whatsapp_messages` with Meta's id (wamid); a report only ever moves a row
// forward, so a replayed or out-of-order call changes nothing.

import crypto from 'node:crypto';
import { pool } from '../db/database.js';
import { deliveryChoices } from './notificationSettings.js';
import { wantsDelivery } from '../../shared/notificationRules.js';
import { TEMPLATE_FOR_KIND, TEMPLATE_PARAMS, VERIFICATION_TEMPLATE, templateLanguage } from './whatsappTemplates.js';

const GRAPH_URL = 'https://graph.facebook.com';
const SEND_LIMIT_MS = 8000;

export function whatsappConfigured() {
  return Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID);
}

// The tests point this at a fake Meta on this machine. Nothing else may: an
// address set here would receive every message and the token with it.
export function graphUrl() {
  const override = process.env.WHATSAPP_API_URL || '';
  return /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/.test(override) ? override.replace(/\/$/, '') : GRAPH_URL;
}
const messagesUrl = () => `${graphUrl()}/${process.env.WHATSAPP_API_VERSION || 'v21.0'}/${encodeURIComponent(process.env.WHATSAPP_PHONE_NUMBER_ID)}/messages`;

// ---- Meta's error codes -----------------------------------------------------------
// Asking again cannot help: a bad or expired token (190), missing permission
// (10, 200), a bad request (100), a template that does not exist, is paused or
// does not match (132xxx), a number that is not on WhatsApp or cannot receive
// (131026, 133010), a test number's allow-list (131030), the account locked or
// unpaid (131031, 131042), and a blocked app (368).
const PERMANENT = new Set([10, 100, 190, 200, 368, 131008, 131009, 131021, 131026, 131030, 131031, 131042, 131045, 131047, 131051,
  132000, 132001, 132005, 132007, 132012, 132015, 132016, 132068, 132069, 133010]);
// Worth another try later: throttling (4, 80007, 130429, 131048, 131056) and
// Meta's own trouble (1, 2, 131000, 131016).
const TEMPORARY = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 131048, 131056]);

export function classify(status, code) {
  if (TEMPORARY.has(code)) return 'temporary';
  if (PERMANENT.has(code) || status === 401 || status === 403) return 'permanent';
  if (status >= 500 || status === 429) return 'temporary';
  return status >= 400 ? 'permanent' : 'temporary';
}

// ---- sending ----------------------------------------------------------------------

// Answers { sent, id } or { sent: false, status, code, permanent, unknown, reason }.
// `unknown`: Meta may have taken it (no answer in time) -- never repeat it.
async function post(body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(messagesUrl(), {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const answer = await response.json().catch(() => ({}));
    const id = answer?.messages?.[0]?.id;
    if (response.ok && typeof id === 'string') return { sent: true, status: response.status, id };
    // The code only: Meta's message can repeat the number it refused.
    const code = Number(answer?.error?.code) || 0;
    const kind = classify(response.status, code);
    console.error(`A WhatsApp message was not sent: ${response.status}${code ? ` code ${code}` : ''}`);
    return { sent: false, status: response.status, code, permanent: kind === 'permanent', reason: `http_${response.status}${code ? ` wa_${code}` : ''}` };
  } catch (error) {
    const late = error.name === 'AbortError';
    console.error(`A WhatsApp message was not sent: ${late ? 'timed out' : error.cause?.code || error.name}`);
    // A request that never connected was not taken; one that timed out may have been.
    return { sent: false, status: 0, unknown: late, reason: late ? 'timeout' : 'unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

// Meta wants the number without its plus.
const recipient = (phone) => String(phone).replace(/^\+/, '');

function templateBody(phone, name, language, components = []) {
  return {
    messaging_product: 'whatsapp', recipient_type: 'individual', to: recipient(phone), type: 'template',
    template: { name, language: { code: templateLanguage(language) }, ...(components.length ? { components } : {}) }
  };
}

// One row per message asked of Meta, accepted or not. No number, no text.
async function record({ purpose, userId = null, deliveryId = null, template }, result) {
  try {
    await pool.query(
      `INSERT INTO whatsapp_messages (purpose, user_id, delivery_id, template, accepted, http_status, error, provider_id, last_event, last_event_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::varchar, CASE WHEN $9::varchar = '' THEN NULL ELSE NOW() END)`,
      [purpose, userId, deliveryId, template, result.sent, result.status || 0, result.sent ? '' : String(result.reason || '').slice(0, 80),
        result.sent ? result.id.slice(0, 255) : '', result.sent ? '' : (result.unknown ? 'unknown' : 'refused')]
    );
  } catch (error) {
    console.error(`A WhatsApp message's record was not written: ${error.code || error.name}`);
  }
}

// The six-digit code that proves a number, by the authentication template:
// the code fills the body and the copy-code button. Answers true when Meta took it.
export async function sendVerificationCode({ phone, code, language, userId = null }) {
  if (!whatsappConfigured()) return false;
  const body = templateBody(phone, VERIFICATION_TEMPLATE, language, [
    { type: 'body', parameters: [{ type: 'text', text: code }] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }
  ]);
  const result = await post(body, SEND_LIMIT_MS);
  if (result.sent) console.log(`A WhatsApp message was accepted by Meta: code ${result.id}`);
  await record({ purpose: 'code', userId, template: VERIFICATION_TEMPLATE }, result);
  return result.sent;
}

// The number only while it is proven, read again at send time.
const PHONE_SQL = `SELECT phone, language FROM users
  WHERE id = $1 AND phone IS NOT NULL AND phone <> '' AND phone_verified_at IS NOT NULL`;

export const whatsappChannel = {
  ready: whatsappConfigured,
  resendAfterCrash: false,
  async targets(db, userId, kind) {
    if (!TEMPLATE_FOR_KIND[kind]) return [];
    const choice = await deliveryChoices(db, userId);
    if (!choice?.active || !wantsDelivery({ ...choice, channel: 'whatsapp', kind })) return [];
    return (await db.query(PHONE_SQL, [userId])).rowCount ? [''] : [];
  },
  async send({ delivery, notification, user }) {
    const template = TEMPLATE_FOR_KIND[notification.kind];
    const choice = await deliveryChoices(pool, user.id);
    if (!template || !choice || !wantsDelivery({ ...choice, channel: 'whatsapp', kind: notification.kind })) return { ok: false, skip: true, reason: 'switched_off' };
    const person = (await pool.query(PHONE_SQL, [user.id])).rows[0];
    if (!person) return { ok: false, skip: true, reason: 'no_address' };
    const values = TEMPLATE_PARAMS[template]?.(notification.params || {}) || [];
    const components = values.length ? [{ type: 'body', parameters: values.map((text) => ({ type: 'text', text })) }] : [];
    const result = await post(templateBody(person.phone, template, person.language, components), SEND_LIMIT_MS);
    if (result.sent) console.log(`A WhatsApp message was accepted by Meta: notice ${result.id}`);
    await record({ purpose: 'notice', userId: user.id, deliveryId: delivery.id, template }, result);
    if (result.sent) return { ok: true, providerId: result.id };
    if (result.unknown) return { ok: false, unknown: true, reason: result.reason };
    return { ok: false, permanent: Boolean(result.permanent), reason: result.reason };
  }
};

// ---- the webhook --------------------------------------------------------------------

const safeEqual = (a, b) => {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

// GET: Meta checks the address once, when the webhook is set up, by asking for
// `hub.challenge` back with the verify token we gave it.
export function verifyWebhook(req, res) {
  const token = process.env.WHATSAPP_VERIFY_TOKEN || '';
  if (token.length < 16) return res.sendStatus(404);
  if (req.query['hub.mode'] === 'subscribe' && safeEqual(req.query['hub.verify_token'] || '', token)) {
    return res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
  }
  return res.sendStatus(403);
}

// The signature Meta puts on every call: HMAC-SHA256 of the exact bytes, keyed
// with the app secret.
export function validSignature(raw, header) {
  const secret = process.env.WHATSAPP_APP_SECRET || '';
  if (!secret || !Buffer.isBuffer(raw)) return false;
  const expected = `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
  return safeEqual(header || '', expected);
}

// How far along a message is. A report is applied only when it moves a row
// forward: a replayed `delivered` after `read`, or a `sent` arriving late,
// changes nothing. `failed` is final.
const RANK = { '': 0, unknown: 0, sent: 1, delivered: 2, read: 3, failed: 4 };
const rankSql = (column) => `CASE ${column} WHEN 'sent' THEN 1 WHEN 'delivered' THEN 2 WHEN 'read' THEN 3 WHEN 'failed' THEN 4 ELSE 0 END`;

export async function applyStatus({ id, status, errors }) {
  if (typeof id !== 'string' || !id || !Object.hasOwn(RANK, status) || !RANK[status]) return false;
  const code = Number(errors?.[0]?.code) || 0;
  const updated = await pool.query(
    `UPDATE whatsapp_messages
        SET last_event = $2::varchar, last_event_at = NOW(),
            error = CASE WHEN $2::varchar = 'failed' AND $3::int > 0 THEN 'wa_' || $3::int ELSE error END
      WHERE provider_id = $1 AND ${rankSql('last_event')} < $4
      RETURNING delivery_id`,
    [id, status, code, RANK[status]]
  );
  const deliveryId = updated.rows[0]?.delivery_id;
  if (deliveryId && status !== 'sent') {
    await pool.query(
      `UPDATE notification_deliveries
          SET status = $2::varchar, last_error = CASE WHEN $2::varchar = 'failed' THEN $3::varchar ELSE last_error END, updated_at = NOW()
        WHERE id = $1 AND status IN ('sent', 'unknown', 'delivered')
          AND NOT (status = 'delivered' AND $2::varchar = 'delivered')`,
      [deliveryId, status === 'failed' ? 'failed' : 'delivered', code ? `wa_${code}` : 'failed']
    );
  }
  return updated.rowCount > 0;
}

// POST: delivery reports. Answered 200 as soon as they are read -- Meta
// retries anything else for days -- and refused with 401 when the signature
// does not match, so a forged call changes nothing. Reports for another number
// on the same business account are ignored.
export async function handleWebhook(req, res) {
  if (!process.env.WHATSAPP_APP_SECRET) return res.sendStatus(404);
  if (!validSignature(req.body, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  let payload;
  try {
    payload = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.sendStatus(400);
  }
  const ours = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '');
  let applied = 0;
  for (const entry of Array.isArray(payload?.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value || {};
      if (ours && String(value?.metadata?.phone_number_id || '') !== ours) continue;
      for (const status of Array.isArray(value.statuses) ? value.statuses.slice(0, 100) : []) {
        if (await applyStatus(status)) applied += 1;
      }
    }
  }
  return res.json({ applied });
}

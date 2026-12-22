// What one person chose about their own notifications, and the proof that an
// email address or a phone number is theirs.

import crypto from 'node:crypto';
import { jwtSecret } from './auth.js';
import { emailConfigured, emailState, escapeHtml, sendEmail } from './email.js';
import { channelSends } from './deliveries.js';
import { sendVerificationCode, whatsappConfigured } from './whatsapp.js';
import { CHANNEL_DEFAULTS, DEVICE_DAYS, TOPICS, channelOn, topicOn } from '../../shared/notificationRules.js';
import { fill, knownLanguage, translate } from '../../shared/strings.js';

export const CODE_MINUTES = 15;
const CODE_ATTEMPTS = 5;
const CODES_PER_HOUR = 4;

export const CONTACTS = {
  email: { column: 'email', verified: 'email_verified_at' },
  whatsapp: { column: 'phone', verified: 'phone_verified_at' }
};

// A code can be sent: email through Resend, WhatsApp through Meta's Cloud API.
// Without its settings a number or address is kept and stays unconfirmed.
export const contactReady = (channel) => (channel === 'email' ? emailConfigured() : channel === 'whatsapp' ? whatsappConfigured() : false);

// The choices `targets` needs, read once per notice on the caller's client.
export async function deliveryChoices(db, userId) {
  const found = await db.query(
    `SELECT u.role, u.status, s.push, s.email, s.whatsapp, COALESCE(s.topics, '{}'::jsonb) AS topics
       FROM users u LEFT JOIN notification_settings s ON s.user_id = u.id WHERE u.id = $1`,
    [userId]
  );
  const row = found.rows[0];
  return row ? { role: row.role, active: row.status === 'active', settings: row } : null;
}

export async function readSettings(db, userId, { pushKey = '' } = {}) {
  const found = await db.query(
    `SELECT u.role, u.language, u.email AS address_email, u.email_verified_at, u.phone, u.phone_verified_at,
            s.push, s.email, s.whatsapp, COALESCE(s.topics, '{}'::jsonb) AS topics,
            (SELECT COUNT(*)::int FROM push_devices d
              WHERE d.user_id = u.id AND d.updated_at > NOW() - make_interval(days => $2)) AS devices,
            -- A code still waiting for the address now on the account: the box
            -- to type it in stays on screen when the sheet is opened again.
            EXISTS (SELECT 1 FROM contact_confirmations c WHERE c.user_id = u.id AND c.channel = 'email'
                     AND c.address = u.email AND c.expires_at > NOW() AND c.attempts < $3) AS email_code_pending,
            (SELECT row_to_json(e) FROM (SELECT accepted, last_event, created_at FROM email_sends
               WHERE user_id = u.id AND purpose = 'code' ORDER BY created_at DESC LIMIT 1) e) AS last_code,
            EXISTS (SELECT 1 FROM contact_confirmations c WHERE c.user_id = u.id AND c.channel = 'whatsapp'
                     AND c.address = u.phone AND c.expires_at > NOW() AND c.attempts < $3) AS phone_code_pending,
            (SELECT row_to_json(w) FROM (SELECT accepted, last_event, created_at FROM whatsapp_messages
               WHERE user_id = u.id AND purpose = 'code' ORDER BY created_at DESC LIMIT 1) w) AS last_phone_code
       FROM users u LEFT JOIN notification_settings s ON s.user_id = u.id WHERE u.id = $1`,
    [userId, DEVICE_DAYS, CODE_ATTEMPTS]
  );
  const row = found.rows[0];
  if (!row) return null;
  return {
    language: row.language || null,
    push: { on: channelOn(row, 'push'), ready: Boolean(pushKey), key: pushKey, devices: row.devices },
    // `ready`: an address can be confirmed (a code can be sent). `sends`:
    // notifications go out by it. Email can be ready before it sends -- the
    // Resend settings serve the codes and partner invitations first.
    email: { on: channelOn(row, 'email'), ready: contactReady('email'), sends: channelSends('email'), address: row.address_email || '', confirmed: Boolean(row.email_verified_at),
      // Whether a code can still be typed, and what Resend last said about the
      // newest one -- so "it never came" can be told apart from "it bounced".
      codePending: !row.email_verified_at && row.email_code_pending,
      lastCode: row.last_code ? { state: emailState(row.last_code), at: row.last_code.created_at } : null },
    whatsapp: { on: channelOn(row, 'whatsapp'), ready: contactReady('whatsapp'), sends: channelSends('whatsapp'), address: row.phone || '', confirmed: Boolean(row.phone_verified_at),
      codePending: !row.phone_verified_at && row.phone_code_pending,
      lastCode: row.last_phone_code ? { state: emailState(row.last_phone_code), at: row.last_phone_code.created_at } : null },
    // A partner's address is the one the Director invited them at.
    addressLocked: row.role === 'partner',
    topics: Object.fromEntries(TOPICS.map((topic) => [topic, topicOn(row, topic, row.role)]))
  };
}

// Only known channels and topics, only yes or no; anything else is refused by
// the route. Returns null for a body that asks for nothing valid.
export function readChoices(body) {
  const channels = {};
  const topics = {};
  for (const [key, value] of Object.entries(body?.channels || {})) {
    if (!(key in CHANNEL_DEFAULTS) || typeof value !== 'boolean') return null;
    channels[key] = value;
  }
  for (const [key, value] of Object.entries(body?.topics || {})) {
    if (!TOPICS.includes(key) || typeof value !== 'boolean') return null;
    topics[key] = value;
  }
  return Object.keys(channels).length || Object.keys(topics).length ? { channels, topics } : null;
}

export async function saveChoices(db, userId, { channels, topics }) {
  await db.query(
    `INSERT INTO notification_settings (user_id, push, email, whatsapp, topics) VALUES ($1, $2, $3, $4, $5::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET push = COALESCE($2, notification_settings.push), email = COALESCE($3, notification_settings.email),
       whatsapp = COALESCE($4, notification_settings.whatsapp), topics = notification_settings.topics || $5::jsonb, updated_at = NOW()`,
    [userId, channels.push ?? null, channels.email ?? null, channels.whatsapp ?? null, JSON.stringify(topics)]
  );
}

// ---- proving an address ------------------------------------------------------------

// Keyed with the server's secret: a million plain hashes would give every
// six-digit code away to anybody holding a copy of the table.
const codeHash = (userId, channel, address, code) => crypto.createHmac('sha256', jwtSecret)
  .update(`${userId}|${channel}|${address}|${code}`).digest('hex');

// A new code for the address, replacing any earlier one, or null when this
// person has asked for too many in the last hour.
export async function createCode(db, userId, channel, address) {
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const saved = await db.query(
    `INSERT INTO contact_confirmations (user_id, channel, address, code_hash, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + make_interval(mins => $5))
     ON CONFLICT (user_id, channel) DO UPDATE SET address = $3, code_hash = $4, attempts = 0, expires_at = EXCLUDED.expires_at,
       codes = CASE WHEN contact_confirmations.window_start < NOW() - INTERVAL '1 hour' THEN 1 ELSE contact_confirmations.codes + 1 END,
       window_start = CASE WHEN contact_confirmations.window_start < NOW() - INTERVAL '1 hour' THEN NOW() ELSE contact_confirmations.window_start END
     WHERE contact_confirmations.codes < $6 OR contact_confirmations.window_start < NOW() - INTERVAL '1 hour'
     RETURNING user_id`,
    [userId, channel, address, codeHash(userId, channel, address, code), CODE_MINUTES, CODES_PER_HOUR]
  );
  return saved.rowCount ? code : null;
}

export async function sendCode({ channel, address, code, language, userId = null }) {
  if (channel === 'whatsapp') return sendVerificationCode({ phone: address, code, language: knownLanguage(language), userId });
  if (channel !== 'email') return false;
  const lang = knownLanguage(language);
  const values = { code, minutes: CODE_MINUTES };
  const text = fill(translate(lang, 'email.code.body'), values);
  const result = await sendEmail({
    to: address, subject: translate(lang, 'email.code.subject'), text,
    html: `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1d2b3a">${escapeHtml(text).replace(/\n/g, '<br>')}</div>`,
    record: { purpose: 'code', userId }
  });
  return result.sent;
}

// 'confirmed', or 'wrong' for every other outcome: wrong, expired, used up,
// never asked for, or the address changed since. The try is counted before it
// is compared, so guesses sent together cannot all be the first.
export async function confirmCode(db, userId, channel, code) {
  const { column, verified } = CONTACTS[channel];
  const row = (await db.query(
    `UPDATE contact_confirmations SET attempts = attempts + 1
      WHERE user_id = $1 AND channel = $2 AND expires_at > NOW() AND attempts < $3 RETURNING address, code_hash`,
    [userId, channel, CODE_ATTEMPTS]
  )).rows[0];
  if (!row) return 'wrong';
  const given = Buffer.from(codeHash(userId, channel, row.address, String(code || '').trim()));
  if (!crypto.timingSafeEqual(given, Buffer.from(row.code_hash))) return 'wrong';
  const marked = await db.query(
    `UPDATE users SET ${verified} = NOW() WHERE id = $1 AND ${column} = $2 RETURNING id`, [userId, row.address]
  );
  // Spent, and unusable: the row stays only to keep counting codes per hour.
  await db.query("UPDATE contact_confirmations SET expires_at = NOW() WHERE user_id = $1 AND channel = $2", [userId, channel]);
  return marked.rowCount ? 'confirmed' : 'wrong';
}

// A person's own notifications, and nothing else.
//
// Every route here reads and writes rows WHERE user_id = the signed-in account.
// There is no "list somebody else's" and no Director override: what the system
// told a manager is theirs, and the Director has their own list. Partners reach
// this router too (authMiddleware's allowlist), which is why nothing here may
// ever take an account id from the request: their settings, addresses and
// devices are their own, like everybody's.

import express from 'express';
import { pool } from '../db/database.js';
import { asyncRoute, isAdmin, parseId } from '../lib/http.js';
import { emailState, refreshEmailStatuses } from '../lib/email.js';
import { mapNotification } from '../lib/notifications.js';
import rateLimit from 'express-rate-limit';
import { sweepSoon } from '../lib/deliveries.js';
import { CONTACTS, confirmCode, contactReady, createCode, readChoices, readSettings, saveChoices, sendCode } from '../lib/notificationSettings.js';
import { pushKey, pushReady, readSubscription, saveDevice, sendTest } from '../lib/push.js';
import { normaliseEmail, normalisePhone } from '../../shared/notificationRules.js';
import { LANGUAGE_CODES } from '../../shared/strings.js';

const router = express.Router();

router.use((req, res, next) => {
  if (!req.user) return res.status(401).json({ message: 'Authentication required.' });
  next();
});

// Newest first, with the unread count beside the list so the bell and the list
// come from one request and cannot disagree.
router.get('/', asyncRoute(async (req, res) => {
  const limit = Math.min(Math.max(parseId(req.query.limit) || 30, 1), 100);
  const [items, unread] = await Promise.all([
    pool.query(
      `SELECT * FROM notifications WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2`,
      [req.user.id, limit]
    ),
    pool.query('SELECT COUNT(*)::int AS unread FROM notifications WHERE user_id = $1 AND read_at IS NULL', [req.user.id])
  ]);
  sweepSoon();
  res.json({ items: items.rows.map(mapNotification), unread: unread.rows[0].unread });
}));

// Opening one marks it read. Idempotent: a second press changes nothing.
router.patch('/:id/read', asyncRoute(async (req, res) => {
  const id = parseId(req.params.id);
  if (!id) return res.status(404).json({ message: 'Notification not found.' });
  const updated = await pool.query(
    `UPDATE notifications SET read_at = COALESCE(read_at, NOW())
     WHERE id = $1 AND user_id = $2 RETURNING *`,
    [id, req.user.id]
  );
  if (!updated.rowCount) return res.status(404).json({ message: 'Notification not found.' });
  res.json(mapNotification(updated.rows[0]));
}));

router.post('/read-all', asyncRoute(async (req, res) => {
  const updated = await pool.query(
    'UPDATE notifications SET read_at = NOW() WHERE user_id = $1 AND read_at IS NULL',
    [req.user.id]
  );
  res.json({ marked: updated.rowCount });
}));

// ---- settings ----------------------------------------------------------------

const settingsFor = (userId) => readSettings(pool, userId, { pushKey: pushKey() });

router.get('/settings', asyncRoute(async (req, res) => {
  res.json(await settingsFor(req.user.id));
}));

// The Director's view of what became of the emails and WhatsApp messages the
// app sent: whom it was for, why it was sent, and what Resend or Meta last said
// -- accepted, delivered, read, bounced, failed, refused ... No address, number
// or content. Opening it asks Resend about
// the newest ones still unknown, so it is never older than the press. Partners
// reach /api/notifications, so the role is checked here.
router.get('/emails', asyncRoute(async (req, res) => {
  if (!isAdmin(req.user)) return res.status(403).json({ message: 'Only the Director can see the emails the system sent.' });
  await refreshEmailStatuses({ limit: 5 }).catch(() => 0);
  const found = await pool.query(
    `SELECT * FROM (
       SELECT 'email' AS channel, e.id, e.purpose, e.accepted, e.error, e.last_event, e.last_event_at, e.created_at, u.name
         FROM email_sends e LEFT JOIN users u ON u.id = e.user_id
       UNION ALL
       SELECT 'whatsapp', w.id, w.purpose, w.accepted, w.error, w.last_event, w.last_event_at, w.created_at, u.name
         FROM whatsapp_messages w LEFT JOIN users u ON u.id = w.user_id
     ) m ORDER BY created_at DESC, id DESC LIMIT 40`
  );
  res.json({
    emails: found.rows.map((row) => ({
      id: `${row.channel}-${row.id}`, channel: row.channel, purpose: row.purpose, person: row.name || '', state: emailState(row),
      error: row.accepted && row.last_event !== 'failed' ? '' : row.error, at: row.created_at, changedAt: row.last_event_at
    }))
  });
}));

router.put('/settings', asyncRoute(async (req, res) => {
  const { language } = req.body || {};
  if (language !== undefined) {
    if (!LANGUAGE_CODES.includes(language)) return res.status(400).json({ message: 'Choose one of the app languages.' });
    await pool.query('UPDATE users SET language = $2 WHERE id = $1', [req.user.id, language]);
  }
  if (req.body?.channels !== undefined || req.body?.topics !== undefined) {
    const choices = readChoices(req.body);
    if (!choices) return res.status(400).json({ message: 'That notification choice is not known.' });
    await saveChoices(pool, req.user.id, choices);
  }
  res.json(await settingsFor(req.user.id));
}));

// ---- an email address or a phone number, and the proof it is theirs ------------

// Saves the address unconfirmed and sends a code to it. Where the channel has
// no sender yet the address is kept and `sent` is false: the screen says it
// will be confirmed later instead of asking for a code that never comes.
router.put('/contact/:channel', asyncRoute(async (req, res) => {
  const { channel } = req.params;
  if (!Object.hasOwn(CONTACTS, channel)) return res.status(404).json({ message: 'Endpoint not found.' });
  const address = channel === 'email' ? normaliseEmail(req.body?.address) : normalisePhone(req.body?.address);
  if (!address && channel === 'email') return res.status(400).json({ message: 'Type a valid email address.' });
  if (!address) return res.status(400).json({ message: 'Type the phone number with its country code, for example +250 788 123 456.' });
  const { column, verified } = CONTACTS[channel];
  // A partner's email is the Director's to choose: it is where they were invited.
  if (channel === 'email' && req.user.role === 'partner' && address.toLowerCase() !== String(req.user.email || '').toLowerCase()) {
    return res.status(403).json({ message: 'Ask the Director to change your email address.' });
  }
  const current = (await pool.query(`SELECT ${column} AS address, ${verified} AS verified, language FROM users WHERE id = $1`, [req.user.id])).rows[0];
  // Saving the confirmed address again changes nothing and sends nothing.
  if (current.address === address && current.verified) return res.json({ sent: false, settings: await settingsFor(req.user.id) });

  let code = null;
  if (contactReady(channel)) {
    code = await createCode(pool, req.user.id, channel, address);
    if (!code) return res.status(429).json({ message: 'Too many codes were asked for. Try again in an hour.' });
  }
  await pool.query(`UPDATE users SET ${column} = $2, ${verified} = NULL WHERE id = $1`, [req.user.id, address]);
  const sent = code ? await sendCode({ channel, address, code, language: current.language, userId: req.user.id }) : false;
  res.json({ sent, settings: await settingsFor(req.user.id) });
}));

router.post('/contact/:channel/confirm', asyncRoute(async (req, res) => {
  const { channel } = req.params;
  if (!Object.hasOwn(CONTACTS, channel)) return res.status(404).json({ message: 'Endpoint not found.' });
  if (await confirmCode(pool, req.user.id, channel, req.body?.code) !== 'confirmed') {
    return res.status(400).json({ message: 'That code is not correct, or it is too old. Ask for a new one.' });
  }
  res.json({ settings: await settingsFor(req.user.id) });
}));

router.delete('/contact/:channel', asyncRoute(async (req, res) => {
  const { channel } = req.params;
  if (!Object.hasOwn(CONTACTS, channel)) return res.status(404).json({ message: 'Endpoint not found.' });
  if (channel === 'email' && req.user.role === 'partner') return res.status(403).json({ message: 'Ask the Director to change your email address.' });
  const { column, verified } = CONTACTS[channel];
  await pool.query(`UPDATE users SET ${column} = NULL, ${verified} = NULL WHERE id = $1`, [req.user.id]);
  await pool.query('UPDATE contact_confirmations SET expires_at = NOW() WHERE user_id = $1 AND channel = $2', [req.user.id, channel]);
  res.json({ settings: await settingsFor(req.user.id) });
}));

// ---- this browser, for web push ------------------------------------------------

router.post('/devices', asyncRoute(async (req, res) => {
  if (!pushReady()) return res.status(409).json({ message: 'Phone notifications are not set up yet.' });
  const subscription = readSubscription(req.body?.subscription);
  if (!subscription) return res.status(400).json({ message: 'This browser cannot receive notifications.' });
  await saveDevice(pool, req.user.id, subscription);
  res.status(201).json(await settingsFor(req.user.id));
}));

// One browser by its own endpoint, or every one of this person's: the way to
// silence a phone that was lost.
router.delete('/devices', asyncRoute(async (req, res) => {
  const { endpoint, all } = req.body || {};
  await pool.query(
    'DELETE FROM push_devices WHERE user_id = $1 AND ($2::boolean OR endpoint = $3)',
    [req.user.id, all === true, typeof endpoint === 'string' ? endpoint : '']
  );
  // Remembered as a choice, or the other phone would register itself again the
  // next time the app is opened on it.
  if (all === true) await saveChoices(pool, req.user.id, { channels: { push: false }, topics: {} });
  res.json(await settingsFor(req.user.id));
}));

const testLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: false,
  legacyHeaders: false,
  keyGenerator: (req) => `push-test:${req.user?.id}`,
  message: { message: 'Too many tests. Try again in a few minutes.' }
});
router.post('/devices/test', testLimiter, asyncRoute(async (req, res) => {
  if (!pushReady()) return res.status(409).json({ message: 'Phone notifications are not set up yet.' });
  const result = await sendTest(req.user.id, String(req.body?.endpoint || ''));
  // Two different things to do: a registration that will never work again (410)
  // is made anew; a push service that did not answer just now (503) is asked
  // again in a moment.
  if (!result.ok && result.permanent) return res.status(410).json({ message: 'The test could not be sent. Turn notifications off and on again on this device.' });
  if (!result.ok) return res.status(503).json({ message: 'The test could not be sent just now. Try again in a moment.' });
  res.json({ sent: true });
}));

export default router;

// Web push: the notice on a phone's or computer's own screen, app closed.
//
// The browser's maker (Google, Mozilla, Apple, Microsoft) delivers it; this
// server only hands it over, encrypted for the one browser it is for and signed
// with the VAPID key pair (VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, and
// VAPID_SUBJECT or APP_URL). Without them the channel does not exist.
//
// WHAT IT SAYS. A locked phone on a table is read by whoever walks past, so a
// push names the topic and nothing else: no amount, no name, no reason. The
// sentence itself is under the bell, behind the sign-in.

import https from 'node:https';
import webpush from 'web-push';
import { pool } from '../db/database.js';
import { deliveryChoices } from './notificationSettings.js';
import { DEVICE_DAYS, topicOf, wantsDelivery } from '../../shared/notificationRules.js';
import { knownLanguage, translate } from '../../shared/strings.js';

const DEVICES_PER_PERSON = 10;

// Node gives each address of a host only 250 to 500 ms to connect before it
// moves to the next. On a slow line it can leave the one that works for an IPv6
// one that does not, and the send fails with ETIMEDOUT: so each gets 3 seconds,
// inside the 8 of the whole request. Connections are not kept: a serverless
// function is frozen between requests, and one kept through that is dead when it
// is used again.
const newAgent = () => new https.Agent({ keepAlive: false, autoSelectFamilyAttemptTimeout: 3000 });

// The whole send, from looking up the address to the answer; under the queue's
// own limit (SEND_TIMEOUT_MS), so a send it gave up on is never still running.
// The library's `timeout` is not used: it counts silence and starts again after
// connecting, which made 8 seconds 16. Each send has its own agent so that
// ending it really closes its connection.
const SEND_LIMIT_MS = 8000;

const vapid = () => ({
  publicKey: process.env.VAPID_PUBLIC_KEY || '',
  privateKey: process.env.VAPID_PRIVATE_KEY || '',
  subject: process.env.VAPID_SUBJECT || process.env.APP_URL || ''
});
export function pushReady() {
  const { publicKey, privateKey, subject } = vapid();
  // The push services take no other kind of subject; a wrong one would fail
  // every single send.
  return Boolean(publicKey && privateKey && /^(https:\/\/|mailto:)\S+$/.test(subject));
}
export const pushKey = () => (pushReady() ? vapid().publicKey : '');

// The address a browser hands over is one this server will POST to, so it may
// only be one of the browser makers' own push services: anything else would let
// an account aim the server at an address of its choosing.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^([a-z0-9-]+\.)*notify\.windows\.com$/];

export function readSubscription(body) {
  const { endpoint, keys } = body || {};
  if (typeof endpoint !== 'string' || endpoint.length > 1000) return null;
  let url;
  try { url = new URL(endpoint); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || !PUSH_HOSTS.some((host) => host.test(url.hostname))) return null;
  const bytes = (value) => (typeof value === 'string' && /^[A-Za-z0-9_-]+=*$/.test(value) ? Buffer.from(value, 'base64url').length : 0);
  if (bytes(keys?.p256dh) !== 65 || bytes(keys?.auth) !== 16) return null;
  return { endpoint: url.href, p256dh: keys.p256dh, auth: keys.auth };
}

export async function saveDevice(db, userId, { endpoint, p256dh, auth }) {
  await db.query(
    `INSERT INTO push_devices (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, p256dh = $3, auth = $4, updated_at = NOW()`,
    [userId, endpoint, p256dh, auth]
  );
  await db.query(
    `DELETE FROM push_devices WHERE user_id = $1 AND id NOT IN
       (SELECT id FROM push_devices WHERE user_id = $1 ORDER BY updated_at DESC, id DESC LIMIT $2)`,
    [userId, DEVICES_PER_PERSON]
  );
}

// Answers of a push service that asking again cannot change: the request is
// malformed (400), too big (413), or signed with a key this browser was not
// registered with (401, 403) -- turning it off and on again cures that one.
// Everything else (429, 5xx, no connection) is tried again by the queue.
const FINAL_ANSWERS = [400, 401, 403, 413];

async function sendTo(device, message, { urgent = false } = {}) {
  const agent = newAgent();
  let late = false;
  const limit = setTimeout(() => { late = true; agent.destroy(); }, SEND_LIMIT_MS);
  try {
    await webpush.sendNotification(
      { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify(message),
      { vapidDetails: vapid(), TTL: 86400, urgency: urgent ? 'high' : 'normal', agent }
    );
  } catch (error) {
    const status = error.statusCode || 0;
    // The browser was cleared, or the person took the permission back: that
    // address will never work again.
    if (status === 404 || status === 410) {
      await pool.query('DELETE FROM push_devices WHERE id = $1 AND endpoint = $2', [device.id, device.endpoint]);
      return { ok: false, permanent: true, reason: 'device_gone' };
    }
    const reason = late ? 'timeout' : status ? `http_${status}` : error.code || 'unreachable';
    console.error(`Push to device ${device.id} was not sent: ${reason}`);
    return { ok: false, permanent: FINAL_ANSWERS.includes(status), reason };
  } finally {
    clearTimeout(limit);
  }
  // Outside the try: it has been sent, and a database error here must not have
  // it sent again.
  await pool.query('UPDATE push_devices SET last_sent_at = NOW() WHERE id = $1', [device.id])
    .catch((error) => console.error('The time of a push was not written:', error.code || error.name));
  return { ok: true };
}

export const pushChannel = {
  ready: pushReady,
  // The same notice twice carries the same tag, and the phone replaces the
  // first with the second: repeating is harmless.
  resendAfterCrash: true,
  async targets(db, userId, kind) {
    const choice = await deliveryChoices(db, userId);
    if (!choice?.active || !wantsDelivery({ ...choice, channel: 'push', kind })) return [];
    // `updated_at` moves each time the app opens there with a working session.
    await db.query('DELETE FROM push_devices WHERE user_id = $1 AND updated_at <= NOW() - make_interval(days => $2)', [userId, DEVICE_DAYS]);
    const devices = await db.query('SELECT id FROM push_devices WHERE user_id = $1 ORDER BY id', [userId]);
    return devices.rows.map((row) => row.id);
  },
  async send({ delivery, notification, user }) {
    // Read again now: the browser may have been signed over to somebody else,
    // and the person may have switched this off, since it was queued.
    const choice = await deliveryChoices(pool, user.id);
    if (!choice || !wantsDelivery({ ...choice, channel: 'push', kind: notification.kind })) return { ok: false, skip: true, reason: 'switched_off' };
    const found = await pool.query(
      'SELECT d.*, u.language FROM push_devices d JOIN users u ON u.id = d.user_id WHERE d.id = $1 AND d.user_id = $2 AND d.updated_at > NOW() - make_interval(days => $3)',
      [Number(delivery.destination), user.id, DEVICE_DAYS]
    );
    const device = found.rows[0];
    if (!device) return { ok: false, skip: true, reason: 'device_removed' };
    const language = knownLanguage(device.language);
    return sendTo(device, {
      title: translate(language, 'push.title'),
      body: translate(language, `push.topic.${topicOf(notification.kind)}`),
      url: /^#\//.test(notification.link) ? notification.link : '#/',
      tag: `notice-${notification.id}`
    }, { urgent: notification.kind === 'farm_issue_urgent' });
  }
};

// "Send a test" in the settings: straight to the device being held, so the
// answer on screen is what really happened.
export async function sendTest(userId, endpoint) {
  const found = await pool.query(
    'SELECT d.*, u.language FROM push_devices d JOIN users u ON u.id = d.user_id WHERE d.user_id = $1 AND d.endpoint = $2', [userId, endpoint]
  );
  if (!found.rowCount) return { ok: false, permanent: true, reason: 'device_removed' };
  const language = knownLanguage(found.rows[0].language);
  return sendTo(found.rows[0], { title: translate(language, 'push.title'), body: translate(language, 'push.test'), url: '#/', tag: 'notice-test' });
}

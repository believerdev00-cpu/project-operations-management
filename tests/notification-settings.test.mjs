// What a person chooses about notifications outside the app, and web push.
//
//   1. every kind has a topic, and the defaults are the agreed ones;
//   2. settings, addresses and devices are only ever the caller's own;
//   3. an address counts once its owner typed the code: guesses, old codes and
//      a changed address do not;
//   4. only a real browser push service is accepted as a device;
//   5. a push is queued for the right devices, encrypted, and says nothing
//      private; a device that is gone is removed.
//
// The push service is replaced in this process; nothing leaves this machine.

import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import https from 'node:https';
import net from 'node:net';
import jwt from 'jsonwebtoken';
import webpush from 'web-push';
import { pool } from '../server/db/database.js';
import { NOTIFICATION_KINDS } from '../server/db/monthlySchema.js';
import { TOPICS, normalisePhone, topicOf, wantsDelivery } from '../shared/notificationRules.js';

const API = process.env.API || 'http://localhost:5000';
let passed = 0;
let failed = 0;
const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}${detail ? ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}` : ''}`); }
};
const section = (title) => console.log(`\n=== ${title} ===`);
async function call(token, method, path, body) {
  const response = await fetch(`${API}/api/notifications${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const users = [];
async function account(username, role, sector, extra = {}) {
  const row = await pool.query(
    'INSERT INTO users (username, password_hash, name, role, sector, email) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [username, bcrypt.hashSync('zz-settings-unused-1', 4), `ZZTEST ${username}`, role, sector, extra.email || null]
  );
  const id = row.rows[0].id;
  users.push(id);
  return { id, token: jwt.sign({ id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }) };
}
// A real browser's key pair, so the encryption is the real one.
function browser(name, host = 'https://fcm.googleapis.com/fcm/send') {
  const keys = crypto.createECDH('prime256v1');
  keys.generateKeys();
  return { endpoint: `${host}/zz-${name}`, keys: { p256dh: keys.getPublicKey('base64url'), auth: crypto.randomBytes(16).toString('base64url') } };
}

try {
  section('1. topics and defaults');
  const loose = NOTIFICATION_KINDS.filter((kind) => !topicOf(kind));
  check('every kind of notification has a topic', loose.length === 0, loose);
  const wants = (role, channel, kind, settings = null) => wantsDelivery({ settings, role, channel, kind });
  check('days recorded stay off a Director’s phone, until they ask for them', !wants('super-admin', 'push', 'day_recorded')
    && wants('super-admin', 'push', 'day_recorded', { topics: { daily: true } }));
  check('a money request reaches phone and inbox', wants('super-admin', 'push', 'week_requested') && wants('super-admin', 'email', 'week_requested'));
  check('WhatsApp is silent until somebody says yes', !wants('super-admin', 'whatsapp', 'farm_issue_urgent')
    && wants('super-admin', 'whatsapp', 'farm_issue_urgent', { whatsapp: true }));
  check('  and then only for what is urgent or waiting', !wants('super-admin', 'whatsapp', 'plan_changed', { whatsapp: true }));
  check('a topic switched off is off on every channel', !wants('manager', 'push', 'work_assigned', { topics: { work: false } })
    && !wants('manager', 'email', 'work_assigned', { topics: { work: false } }));
  check('phone numbers: local, spaced, international, refused', normalisePhone('0788 123 456') === '+250788123456'
    && normalisePhone('+243 81-234-5678') === '+243812345678' && normalisePhone('00250788123456') === '+250788123456'
    && normalisePhone('12345') === null && normalisePhone('javascript:1') === null);

  section('2. your own settings, nobody else’s');
  const a = await account('zz-settings-a', 'manager', 'farming');
  const b = await account('zz-settings-b', 'staff', 'farming');
  const partner = await account('zz-settings-partner', 'partner', 'farming', { email: 'zz-partner@example.test' });
  await pool.query('INSERT INTO partner_operations (partner_id, sector) VALUES ($1, $2) ON CONFLICT DO NOTHING', [partner.id, 'farming']);
  let mine = (await call(a.token, 'GET', '/settings')).body;
  check('the defaults: phone and email on, WhatsApp off, every topic on', mine.push?.on && mine.email?.on && mine.whatsapp?.on === false && TOPICS.every((topic) => mine.topics[topic]), mine);
  const changed = await call(a.token, 'PUT', '/settings', { channels: { email: false }, topics: { work: false }, language: 'rw', userId: b.id });
  check('one change keeps the rest', changed.status === 200 && changed.body.email.on === false && changed.body.push.on && changed.body.topics.work === false && changed.body.topics.reports && changed.body.language === 'rw', changed.body);
  check('  and naming somebody else changes nothing for them', (await call(b.token, 'GET', '/settings')).body.topics.work === true);
  const bad = [{ channels: { sms: true } }, { channels: { email: 'yes' } }, { topics: { all: false } }, { language: 'de' }, { topics: {} }];
  check('nonsense is refused', (await Promise.all(bad.map((body) => call(a.token, 'PUT', '/settings', body)))).every((result) => result.status === 400));
  check('no session, no settings', (await call(null, 'GET', '/settings')).status === 401);
  check('no notification is promised by email or WhatsApp while neither sends', mine.email.sends === false && mine.whatsapp.sends === false);
  check('a partner has settings too', (await call(partner.token, 'GET', '/settings')).body.addressLocked === true);

  section('3. whose address is it');
  const kept = await call(a.token, 'PUT', '/contact/email', { address: ' zz-a@example.test ' });
  check('with no email service the address is kept, unconfirmed, and no code is promised', kept.status === 200 && kept.body.sent === false
    && kept.body.settings.email.address === 'zz-a@example.test' && kept.body.settings.email.confirmed === false, kept.body);
  check('a bad address and a bad number are refused', (await call(a.token, 'PUT', '/contact/email', { address: 'zz-a@' })).status === 400
    && (await call(a.token, 'PUT', '/contact/whatsapp', { address: '123' })).status === 400 && (await call(a.token, 'PUT', '/contact/toString', { address: 'x' })).status === 404);
  check('a partner cannot move their own email', (await call(partner.token, 'PUT', '/contact/email', { address: 'other@example.test' })).status === 403
    && (await call(partner.token, 'DELETE', '/contact/email')).status === 403);
  const { confirmCode, createCode } = await import('../server/lib/notificationSettings.js');
  const address = 'zz-a@example.test';
  let code = await createCode(pool, a.id, 'email', address);
  const wrong = code === '000000' ? '111111' : '000000';
  check('a wrong code is refused', (await call(a.token, 'POST', '/contact/email/confirm', { code: wrong })).status === 400);
  check('somebody else cannot use the code', (await call(b.token, 'POST', '/contact/email/confirm', { code })).status === 400);
  const proved = await call(a.token, 'POST', '/contact/email/confirm', { code });
  check('the right one confirms the address', proved.status === 200 && proved.body.settings.email.confirmed === true, proved.body);
  check('  once', (await call(a.token, 'POST', '/contact/email/confirm', { code })).status === 400);
  await call(a.token, 'PUT', '/contact/email', { address: 'zz-new@example.test' });
  check('a new address starts unconfirmed', (await call(a.token, 'GET', '/settings')).body.email.confirmed === false);
  code = await createCode(pool, a.id, 'email', address);
  check('a code for the old address does not confirm the new one', await confirmCode(pool, a.id, 'email', code) === 'wrong');
  code = await createCode(pool, a.id, 'email', 'zz-new@example.test');
  const guesses = await Promise.all(Array.from({ length: 12 }, (_, n) => confirmCode(pool, a.id, 'email', String(n).padStart(6, 'x'))));
  check('five guesses, even sent together, and the code is dead', guesses.every((result) => result === 'wrong') && await confirmCode(pool, a.id, 'email', code) === 'wrong');
  await createCode(pool, a.id, 'email', 'zz-new@example.test');
  check('the fifth code in an hour is not sent', await createCode(pool, a.id, 'email', 'zz-new@example.test') === null);
  check('the table holds no code in the clear', !(await pool.query('SELECT code_hash FROM contact_confirmations WHERE user_id = $1', [a.id])).rows[0].code_hash.includes(code));
  await call(a.token, 'DELETE', '/contact/email');
  check('an address can be taken back', (await call(a.token, 'GET', '/settings')).body.email.address === '');

  section('4. devices');
  const phone = browser('phone');
  const ready = (await call(a.token, 'GET', '/settings')).body.push.ready;
  if (!ready) console.log('  (the API has no VAPID keys: run it with test keys to check its device routes)');
  else {
    check('a browser is registered', (await call(a.token, 'POST', '/devices', { subscription: phone })).body.push?.devices === 1);
    await call(a.token, 'POST', '/devices', { subscription: phone });
    check('  once, however often the app opens', (await call(a.token, 'GET', '/settings')).body.push.devices === 1);
    const bads = ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://fcm.googleapis.com.evil.test/x', 'https://fcm.googleapis.com:8443/x', 'https://localhost/x', 'https://u:p@fcm.googleapis.com/x', 'nonsense'];
    const refusals = await Promise.all(bads.map((endpoint) => call(a.token, 'POST', '/devices', { subscription: { ...phone, endpoint } })));
    check('an address that is not a browser’s push service is refused', refusals.every((result) => result.status === 400), refusals.map((r) => r.status));
    check('so are broken keys', (await call(a.token, 'POST', '/devices', { subscription: { ...phone, keys: { p256dh: 'abc', auth: 'abc' } } })).status === 400);
    await call(b.token, 'DELETE', '/devices', { endpoint: phone.endpoint });
    check('nobody removes somebody else’s device', (await call(a.token, 'GET', '/settings')).body.push.devices === 1);
    await call(b.token, 'POST', '/devices', { subscription: phone });
    check('the same browser belongs to whoever turned it on last', (await call(a.token, 'GET', '/settings')).body.push.devices === 0
      && (await call(b.token, 'GET', '/settings')).body.push.devices === 1);
    await call(b.token, 'DELETE', '/devices', { all: true });
    const off = (await call(b.token, 'GET', '/settings')).body.push;
    check('everywhere off, and remembered as a choice', off.devices === 0 && off.on === false, off);
    const gone = await call(a.token, 'POST', '/devices/test', { endpoint: 'https://fcm.googleapis.com/fcm/send/zz-nobody' });
    check('a test to a device that is not registered: 410, turn it off and on', gone.status === 410 && gone.body.message.includes('off and on again'), gone);
    // Nothing listens on port 1: the API cannot reach it, which is temporary.
    await pool.query('INSERT INTO push_devices (user_id, endpoint, p256dh, auth) VALUES ($1, $2, $3, $4)', [a.id, 'https://127.0.0.1:1/zz', phone.keys.p256dh, phone.keys.auth]);
    const unreachable = await call(a.token, 'POST', '/devices/test', { endpoint: 'https://127.0.0.1:1/zz' });
    check('a test that could not reach the push service: 503, try again', unreachable.status === 503 && unreachable.body.message.includes('Try again in a moment'), unreachable);
    check('  and the device is kept', (await call(a.token, 'GET', '/settings')).body.push.devices === 1);
    await pool.query('DELETE FROM push_devices WHERE user_id = $1', [a.id]);
  }

  section('5. the push itself');
  const pair = webpush.generateVAPIDKeys();
  Object.assign(process.env, { VAPID_PUBLIC_KEY: pair.publicKey, VAPID_PRIVATE_KEY: pair.privateKey, VAPID_SUBJECT: 'mailto:zz@example.test' });
  const { pushChannel, pushReady, saveDevice, sendTest } = await import('../server/lib/push.js');
  const { deliverDue, registerChannel, unregisterChannel } = await import('../server/lib/deliveries.js');
  const { notify } = await import('../server/lib/notifications.js');
  const real = webpush.sendNotification;
  const out = [];
  let refusal = null;
  webpush.sendNotification = async (subscription, payload, options) => {
    out.push({ endpoint: subscription.endpoint, message: JSON.parse(payload), request: webpush.generateRequestDetails(subscription, payload, options) });
    if (refusal) throw Object.assign(new Error('refused'), { statusCode: refusal });
    return { statusCode: 201 };
  };
  registerChannel('push', pushChannel);
  const [one, two] = [browser('one'), browser('two')];
  for (const item of [one, two]) await saveDevice(pool, a.id, { endpoint: item.endpoint, ...item.keys });
  const event = { userId: a.id, kind: 'farm_expense_submitted', params: { title: 'ZZTEST secret rope', count: '12,500 RWF' }, link: '#/farming/expenses' };
  await notify(pool, { ...event, kind: 'work_assigned' });
  check('a topic switched off is not even queued', (await pool.query('SELECT 1 FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id WHERE n.user_id = $1', [a.id])).rowCount === 0);
  const id = await notify(pool, event);
  await deliverDue();
  check('both of the person’s devices get it', out.map((item) => item.endpoint).sort().join() === [one.endpoint, two.endpoint].sort().join());
  const said = JSON.stringify(out[0].message);
  check('in their language, with the page to open', out[0].message.url === '#/farming/expenses' && out[0].message.body.includes('Fungura porogaramu') && out[0].message.tag === `notice-${id}`, said);
  check('with no amount, title or name in it', !/12,500|secret|ZZTEST/.test(said), said);
  check('encrypted on the way: the body is not readable', !out[0].request.body.toString('latin1').includes('Fungura') && out[0].request.headers['Content-Encoding'] === 'aes128gcm');
  refusal = 410;
  const gone = await notify(pool, event);
  await deliverDue();
  const log = (await pool.query('SELECT status, last_error, attempts FROM notification_deliveries WHERE notification_id = $1', [gone])).rows;
  check('a browser that is gone is removed and not tried again', log.length === 2 && log.every((row) => row.status === 'failed' && row.last_error === 'device_gone' && row.attempts === 1)
    && (await pool.query('SELECT 1 FROM push_devices WHERE user_id = $1', [a.id])).rowCount === 0, log);
  refusal = null;
  await saveDevice(pool, a.id, { endpoint: one.endpoint, ...one.keys });
  const late = await notify(pool, event);
  await saveDevice(pool, b.id, { endpoint: one.endpoint, ...one.keys });
  out.length = 0;
  await deliverDue();
  check('a phone handed to somebody else before it was sent gets nothing', out.length === 0
    && (await pool.query('SELECT status FROM notification_deliveries WHERE notification_id = $1', [late])).rows[0].status === 'skipped');

  const age = (days) => pool.query('UPDATE push_devices SET updated_at = NOW() - make_interval(days => $2) WHERE user_id = $1', [a.id, days]);
  await saveDevice(pool, a.id, { endpoint: two.endpoint, ...two.keys });
  await age(6);
  out.length = 0;
  await notify(pool, event);
  await deliverDue();
  check('a device its owner used six days ago is still told', out.length === 1);
  const queued = await notify(pool, event);
  await age(8);
  out.length = 0;
  await deliverDue();
  check('after eight days it is not, even for what was already waiting', out.length === 0
    && (await pool.query('SELECT status FROM notification_deliveries WHERE notification_id = $1', [queued])).rows[0].status === 'skipped');
  check('  nor is it counted in the settings', (await call(a.token, 'GET', '/settings')).body.push.devices === 0);
  await notify(pool, event);
  check('  and the next notice removes it', (await pool.query('SELECT 1 FROM push_devices WHERE user_id = $1', [a.id])).rowCount === 0);
  await saveDevice(pool, a.id, { endpoint: two.endpoint, ...two.keys });
  await pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [a.id]);
  await notify(pool, event);
  out.length = 0;
  await deliverDue();
  check('a suspended account’s phone is told nothing', out.length === 0);
  await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [a.id]);

  section('6. when it cannot be sent');
  let options;
  let answer = null;
  webpush.sendNotification = async (subscription, payload, given) => { options = given; if (answer) throw answer; return { statusCode: 201 }; };
  const three = browser('three');
  const stillThere = async () => (await pool.query('SELECT 1 FROM push_devices WHERE endpoint = $1', [three.endpoint])).rowCount === 1;
  const trySending = async (error) => {
    await saveDevice(pool, a.id, { endpoint: three.endpoint, ...three.keys });
    answer = error;
    const notice = await notify(pool, event);
    await deliverDue();
    const row = (await pool.query("SELECT status, attempts, last_error, round(extract(epoch FROM next_attempt_at - updated_at)) AS wait FROM notification_deliveries WHERE notification_id = $1", [notice])).rows[0];
    const test = await sendTest(a.id, three.endpoint);
    await pool.query('DELETE FROM notifications WHERE id = $1', [notice]);
    return { ...row, kept: await stillThere(), test };
  };
  const http = (statusCode) => Object.assign(new Error('Received unexpected response code'), { statusCode });
  for (const status of [429, 500, 503]) {
    const row = await trySending(http(status));
    check(`${status}: tried again in a minute, device kept`, row.status === 'pending' && Number(row.wait) === 60 && row.kept && !row.test.permanent, row);
  }
  for (const code of ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND']) {
    const row = await trySending(Object.assign(new Error(code), { code }));
    check(`${code}: the same`, row.status === 'pending' && row.last_error === code && row.kept && !row.test.permanent, row);
  }
  for (const status of [400, 401, 403, 413]) {
    const row = await trySending(http(status));
    check(`${status}: not tried again, device kept`, row.status === 'failed' && row.attempts === 1 && row.kept && row.test.permanent, row);
  }
  for (const status of [404, 410]) {
    const row = await trySending(http(status));
    check(`${status}: not tried again, device removed`, row.status === 'failed' && row.last_error === 'device_gone' && !row.kept && row.test.permanent, row);
  }
  check('one set of sending options: our own HTTPS agent, no kept connections', options.agent instanceof https.Agent
    && options.agent.options.autoSelectFamilyAttemptTimeout === 3000 && options.agent.keepAlive === false && Object.keys(options).sort().join() === 'TTL,agent,urgency,vapidDetails', Object.keys(options));

  // The library itself, against a server that takes the call and says nothing.
  webpush.sendNotification = real;
  let open = 0;
  const silent = net.createServer((socket) => { open += 1; socket.on('error', () => {}).on('close', () => { open -= 1; }).resume(); }).listen(0, '127.0.0.1');
  await new Promise((resolve) => silent.once('listening', resolve));
  const deaf = `https://127.0.0.1:${silent.address().port}/zz`;
  await saveDevice(pool, a.id, { endpoint: deaf, ...three.keys });
  const started = Date.now();
  const timedOut = await sendTest(a.id, deaf);
  const took = Date.now() - started;
  check(`a push service that never answers is given up after 8 seconds (${took} ms)`, timedOut.reason === 'timeout' && !timedOut.permanent && took > 7500 && took < 9900, timedOut);
  await new Promise((resolve) => setTimeout(resolve, 300));
  check('  and its connection is closed', open === 0, open);
  silent.close();

  const subject = process.env.VAPID_SUBJECT;
  process.env.VAPID_SUBJECT = 'someone@example.test';
  check('a subject the push services refuse counts as not set up', pushReady() === false);
  process.env.VAPID_SUBJECT = subject;
  unregisterChannel('push');
} catch (error) {
  failed += 1;
  console.error('  FAIL  the suite stopped:', error);
} finally {
  await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [users]);
  await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.end();
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);

// Email notifications (server/lib/emailChannel.js), against a fake Resend on
// this machine: the real adapter, the real queue and a real HTTP request, with
// nothing able to reach a real inbox.
//
//   1. nothing is queued without the settings, or for an address nobody proved;
//   2. what is sent: to the proven address, from EMAIL_FROM, in the reader's
//      language, naming the topic only -- no amount, name or reason;
//   3. sent once: three workers at once, a retry after a failure, and a worker
//      that died after Resend took it all carry the same Idempotency-Key;
//   4. failures: busy and down are tried again, a refusal is not, and the log
//      keeps no address;
//   5. changed since it was queued: unproven or switched off is not sent;
//   6. what became of it: every email is recorded with Resend's id, and what
//      Resend later says (delivered, bounced) reaches the record and the queue.
//
// The email settings live in this process only. The API process the other
// suites use has none, so no other suite can send an email.

import http from 'node:http';
import bcrypt from 'bcryptjs';
import { pool } from '../server/db/database.js';
import { notify } from '../server/lib/notifications.js';
import { deliverDue, registerChannel, unregisterChannel } from '../server/lib/deliveries.js';
import { emailChannel, noticeEmail } from '../server/lib/emailChannel.js';
import { refreshEmailStatuses, resendUrl } from '../server/lib/email.js';
import { sendCode } from '../server/lib/notificationSettings.js';

let passed = 0;
let failed = 0;
const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}${detail ? ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}` : ''}`); }
};
const section = (title) => console.log(`\n=== ${title} ===`);

// ---- the fake Resend --------------------------------------------------------------
// Keeps idempotency keys as Resend does: the same key again answers the first
// email and sends nothing more. `answer` decides the next reply.
const requests = [];
const delivered = new Map();
let answer = () => ({ status: 200 });
// GET /emails/:id -- "what became of it". Kept apart from `requests`, which
// counts emails sent. `fate` maps an id to Resend's last_event.
const lookups = [];
const fate = new Map();
let lookupStatus = 200;
const resend = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', async () => {
    if (req.method === 'GET') {
      const id = decodeURIComponent(req.url.split('/').pop());
      lookups.push({ id, auth: req.headers.authorization });
      res.writeHead(lookupStatus, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(lookupStatus === 200 ? { id, last_event: fate.get(id) || 'sent' } : { name: 'restricted_api_key' }));
    }
    const body = JSON.parse(raw || '{}');
    const key = req.headers['idempotency-key'] || '';
    requests.push({ key, auth: req.headers.authorization, body });
    const reply = await answer(body);
    if (reply.hang) return; // never answers
    if (reply.status !== 200) {
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      // Resend's message can repeat the address: the log must not.
      return res.end(JSON.stringify({ statusCode: reply.status, name: reply.name || 'application_error', message: `Refused ${body.to?.[0]}` }));
    }
    if (!delivered.has(key)) delivered.set(key, `fake-${delivered.size + 1}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: delivered.get(key) }));
  });
});
await new Promise((resolve) => resend.listen(0, '127.0.0.1', resolve));
const fakeUrl = `http://127.0.0.1:${resend.address().port}/emails`;

const ADDRESS = 'zz-mail-reader@example.test';
const users = [];
async function account(username, { email = ADDRESS, proven = true, language = 'en', status = 'active' } = {}) {
  const row = await pool.query(
    `INSERT INTO users (username, password_hash, name, role, sector, email, email_verified_at, language, status)
     VALUES ($1, $2, $3, 'staff', 'mining', $4, $5, $6, $7) RETURNING id`,
    [username, bcrypt.hashSync('zz-mail-unused-1', 4), `ZZTEST Secret Person ${username}`, email, proven ? new Date() : null, language, status]
  );
  users.push(row.rows[0].id);
  return row.rows[0].id;
}
const rows = async (id) => (await pool.query("SELECT * FROM notification_deliveries WHERE notification_id = $1 AND channel = 'email' ORDER BY id", [id])).rows;
const makeDue = (id) => pool.query("UPDATE notification_deliveries SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE notification_id = $1", [id]);
// What only the bell may show: if any of it reaches an email, the test fails.
const SECRET = { amount: 98765, reason: 'ZZSECRET the reason', title: 'ZZSECRET record title', name: 'ZZSECRET Somebody' };
const event = (userId, extra = {}) => notify(pool, { userId, kind: 'approval_decided', params: { ...SECRET }, link: '#/activities/12345', actor: { id: null, name: SECRET.name }, ...extra });
const setEnv = (values) => { for (const [key, value] of Object.entries(values)) { if (value === null) delete process.env[key]; else process.env[key] = value; } };
const SAVED = Object.fromEntries(['RESEND_API_KEY', 'EMAIL_FROM', 'APP_URL', 'RESEND_API_URL'].map((key) => [key, process.env[key] ?? null]));

// Captures what is written to the error log while `job` runs.
async function logged(job) {
  const lines = [];
  const original = console.error;
  console.error = (...parts) => { lines.push(parts.join(' ')); };
  try { await job(); } finally { console.error = original; }
  return lines.join('\n');
}

try {
  registerChannel('email', emailChannel);

  section('1. queued only when it can be sent, to a proven address');
  setEnv({ RESEND_API_KEY: null, EMAIL_FROM: null });
  const reader = await account('zz-mail-reader', { language: 'rw' });
  let id = await event(reader);
  check('without the Resend settings nothing is queued', Boolean(id) && (await rows(id)).length === 0);
  setEnv({ RESEND_API_KEY: 're_zz_fake_key', EMAIL_FROM: 'ZZTEST PMS <notifications@example.test>', APP_URL: 'https://app.example.test/', RESEND_API_URL: fakeUrl });
  check('the fake service on this machine is used', resendUrl() === fakeUrl);
  setEnv({ RESEND_API_URL: 'https://somewhere-else.example/emails' });
  check('  but no other address can take the emails', resendUrl() === 'https://api.resend.com/emails');
  setEnv({ RESEND_API_URL: fakeUrl });
  const unproven = await account('zz-mail-unproven', { email: 'zz-mail-unproven@example.test', proven: false });
  const noAddress = await account('zz-mail-none', { email: null });
  const suspended = await account('zz-mail-suspended', { status: 'suspended' });
  const switchedOff = await account('zz-mail-off');
  await pool.query('INSERT INTO notification_settings (user_id, email) VALUES ($1, FALSE)', [switchedOff]);
  check('an address nobody proved is not emailed', (await rows(await event(unproven))).length === 0);
  check('nor somebody with no address', (await rows(await event(noAddress))).length === 0);
  check('nor a suspended account', (await rows(await event(suspended))).length === 0);
  check('nor somebody who switched email off', (await rows(await event(switchedOff))).length === 0);
  check('nor the routine day records', (await rows(await notify(pool, { userId: reader, kind: 'day_recorded', params: {} }))).length === 0);
  id = await event(reader);
  const queued = await rows(id);
  check('a proven address gets one email, and the queue holds no address', queued.length === 1 && queued[0].destination === '' && !JSON.stringify(queued[0]).includes(ADDRESS), queued);

  section('2. what is sent');
  let outcome = await deliverDue();
  let row = (await rows(id))[0];
  check('it is sent and logged with Resend’s number', row.status === 'sent' && row.provider_id === 'fake-1' && outcome.sent >= 1, { row, outcome });
  const sent = requests.at(-1);
  check('to the proven address, from EMAIL_FROM, with the key', sent.body.to?.join() === ADDRESS && sent.body.from === 'ZZTEST PMS <notifications@example.test>' && sent.auth === 'Bearer re_zz_fake_key', { to: sent.body.to, from: sent.body.from });
  check('with a key that makes a repeat harmless', sent.key === `pms-delivery-${row.id}`, sent.key);
  check('in the reader’s language', sent.body.subject === 'Amakuru mashya mu Micungire y’Imishinga', sent.body.subject);
  const everything = JSON.stringify(sent.body);
  check('naming the topic only: no amount, reason, title or name', !/98765|ZZSECRET|Secret Person/.test(everything), everything.slice(0, 300));
  check('with a link to the record in the app', sent.body.html.includes('href="https://app.example.test/#/activities/12345"') && sent.body.text.includes('https://app.example.test/#/activities/12345'));
  check('and a line on how to switch it off', sent.body.text.includes('Igenamiterere ry’ubutumwa'));
  setEnv({ APP_URL: 'not a web address' });
  check('without a usable APP_URL there is no link rather than a guessed one', !/href|http/.test(JSON.stringify(noticeEmail({ language: 'en', kind: 'approval_decided', link: '#/x' }))));
  setEnv({ APP_URL: 'https://app.example.test' });
  check('a link that is not an app address goes to the app’s home', noticeEmail({ language: 'en', kind: 'approval_decided', link: 'https://elsewhere.example' }).text.includes('https://app.example.test/#/'));
  const html = noticeEmail({ language: 'fr', kind: 'partner_reply', link: '#/a"><script>' }).html;
  check('nothing in the link can break out of the email’s HTML', !html.includes('<script>') && !html.includes('"><'), html);

  section('3. sent once');
  const before = requests.length;
  id = await event(reader);
  const runs = await Promise.all([deliverDue(), deliverDue(), deliverDue()]);
  check('three workers at once send it once', requests.length === before + 1 && (await rows(id))[0].status === 'sent', runs);
  answer = () => ({ status: 429, name: 'rate_limit_exceeded' });
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  const firstKey = requests.at(-1).key;
  check('too fast: waits about a minute and tries again', row.status === 'pending' && row.attempts === 1 && row.last_error === 'http_429 rate_limit_exceeded'
    && new Date(row.next_attempt_at) - Date.now() > 50000, row);
  answer = () => ({ status: 200 });
  await makeDue(id);
  await deliverDue();
  row = (await rows(id))[0];
  check('  then is sent, with the same key', row.status === 'sent' && row.attempts === 2 && requests.at(-1).key === firstKey, row);
  // Resend took it, then the worker died before writing "sent": the lease runs
  // out and the next worker sends it again -- and Resend answers the first one.
  id = await event(reader);
  await deliverDue();
  const emailsBefore = delivered.size;
  await pool.query("UPDATE notification_deliveries SET status = 'sending', next_attempt_at = NOW() - INTERVAL '1 second' WHERE notification_id = $1", [id]);
  await deliverDue();
  row = (await rows(id))[0];
  check('a worker that died after Resend took it: sent again with the same key, so it is one email', row.status === 'sent' && row.attempts === 2
    && delivered.size === emailsBefore && requests.at(-1).key === requests.at(-2).key, row);

  section('4. failures');
  const tryOnce = async (reply) => {
    answer = reply;
    const notice = await event(reader);
    const log = await logged(() => deliverDue());
    answer = () => ({ status: 200 });
    return { row: (await rows(notice))[0], log };
  };
  let result = await tryOnce(() => ({ status: 500 }));
  check('Resend down (500): tried again', result.row.status === 'pending' && result.row.last_error.startsWith('http_500'), result.row);
  result = await tryOnce(() => ({ status: 409, name: 'concurrent_idempotent_requests' }));
  check('the first try still being handled (409): tried again', result.row.status === 'pending', result.row);
  result = await tryOnce(() => ({ status: 422, name: 'validation_error' }));
  check('refused as invalid (422): given up at once', result.row.status === 'failed' && result.row.attempts === 1, result.row);
  check('  and neither the log nor the queue keeps the address', !result.log.includes(ADDRESS) && !JSON.stringify(result.row).includes(ADDRESS), result.log);
  result = await tryOnce(() => ({ status: 403, name: 'validation_error' }));
  check('a refused key or unverified domain (403): given up, not repeated all day', result.row.status === 'failed' && result.row.attempts === 1, result.row);
  result = await tryOnce(() => ({ status: 409, name: 'invalid_idempotent_request' }));
  check('a key already used for another email (409): given up', result.row.status === 'failed', result.row);
  setEnv({ RESEND_API_URL: 'http://127.0.0.1:9/emails' });
  result = await tryOnce(() => ({ status: 200 }));
  setEnv({ RESEND_API_URL: fakeUrl });
  check('Resend unreachable: tried again', result.row.status === 'pending' && result.row.last_error === 'unreachable', result.row);
  const started = Date.now();
  result = await tryOnce(() => ({ hang: true }));
  check('no answer: stopped after 8 seconds and tried again later', result.row.status === 'pending' && result.row.last_error === 'timeout'
    && Date.now() - started < 10000, { row: result.row, ms: Date.now() - started });

  section('5. changed since it was queued');
  id = await event(reader);
  await pool.query('UPDATE users SET email_verified_at = NULL WHERE id = $1', [reader]);
  let count = requests.length;
  await deliverDue();
  check('the address is no longer proven: not sent', (await rows(id))[0].status === 'skipped' && (await rows(id))[0].last_error === 'no_address' && requests.length === count);
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [reader]);
  id = await event(reader);
  await pool.query('INSERT INTO notification_settings (user_id, email) VALUES ($1, FALSE) ON CONFLICT (user_id) DO UPDATE SET email = FALSE', [reader]);
  count = requests.length;
  await deliverDue();
  check('email switched off: not sent', (await rows(id))[0].status === 'skipped' && (await rows(id))[0].last_error === 'switched_off' && requests.length === count);

  section('6. what became of it');
  await pool.query('UPDATE users SET email_verified_at = NOW() WHERE id = $1', [reader]);
  await pool.query('UPDATE notification_settings SET email = TRUE WHERE user_id = $1', [reader]);
  const sends = async (where, values) => (await pool.query(`SELECT * FROM email_sends WHERE ${where} ORDER BY id`, values)).rows;
  const age = (deliveryId) => pool.query("UPDATE email_sends SET created_at = NOW() - INTERVAL '1 minute' WHERE delivery_id = $1", [deliveryId]);
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  let record = (await sends('delivery_id = $1', [row.id]))[0];
  check('an accepted email is recorded with Resend’s id, whose it was and why', record?.accepted === true && record.provider_id === row.provider_id
    && record.user_id === reader && record.purpose === 'notice', record);
  check('  and the record keeps no address', !JSON.stringify(record).includes(ADDRESS));
  await age(row.id);
  fate.set(row.provider_id, 'delivered');
  await refreshEmailStatuses();
  record = (await sends('delivery_id = $1', [row.id]))[0];
  check('Resend says delivered: the record and the queue say so', record.last_event === 'delivered' && (await rows(id))[0].status === 'delivered'
    && lookups.at(-1).auth === 'Bearer re_zz_fake_key', { record, queue: (await rows(id))[0] });
  const asked = lookups.length;
  await pool.query("UPDATE email_sends SET checked_at = NOW() - INTERVAL '1 hour' WHERE delivery_id = $1", [row.id]);
  await refreshEmailStatuses();
  check('  and a delivered email is not asked about again', lookups.length === asked);
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  await age(row.id);
  fate.set(row.provider_id, 'bounced');
  await refreshEmailStatuses();
  row = (await rows(id))[0];
  check('Resend says bounced: no longer "sent" but failed, with the reason', row.status === 'failed' && row.last_error === 'bounced', row);
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  await age(row.id);
  await refreshEmailStatuses();
  record = (await sends('delivery_id = $1', [row.id]))[0];
  check('only "sent" so far: asked again later, the queue untouched', record.last_event === 'sent' && record.checks === 1 && (await rows(id))[0].status === 'sent', record);
  lookupStatus = 401;
  await pool.query("UPDATE email_sends SET checked_at = NOW() - INTERVAL '1 hour' WHERE delivery_id = $1", [row.id]);
  await refreshEmailStatuses();
  lookupStatus = 200;
  record = (await sends('delivery_id = $1', [row.id]))[0];
  check('a key that may not read the status: said once, not asked for ever', record.last_event === 'status_unavailable', record);
  answer = () => ({ status: 422, name: 'validation_error' });
  id = await event(reader);
  await deliverDue();
  answer = () => ({ status: 200 });
  record = (await sends('delivery_id = $1', [(await rows(id))[0].id]))[0];
  check('a refused email is recorded as refused, with Resend’s reason', record?.accepted === false && record.last_event === 'refused' && record.error === 'validation_error', record);
  const codeSent = await sendCode({ channel: 'email', address: ADDRESS, code: '123456', language: 'en', userId: reader });
  record = (await sends("user_id = $1 AND purpose = 'code'", [reader])).at(-1);
  check('a confirmation code is recorded as well', codeSent === true && record?.accepted === true && record.provider_id !== '', record);
} finally {
  unregisterChannel('email');
  setEnv(SAVED);
  resend.close();
  await pool.query('DELETE FROM email_sends WHERE user_id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.end();
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);

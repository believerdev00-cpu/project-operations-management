// WhatsApp (server/lib/whatsapp.js), against a fake Meta Cloud API on this
// machine: the real app in this process, the real queue, real HTTP -- and no
// way to reach a real phone.
//
//   1. switched on only by its settings, and only towards this machine in tests;
//   2. every urgent kind has a template, every template a definition;
//   3. a number is proven with a code sent by the authentication template,
//      which expires and cannot be guessed past its tries;
//   4. only what the person asked for: off until they say yes, urgent kinds
//      only, their topics respected, proven numbers only;
//   5. what is sent: the template, the reader's approved language, nothing
//      about the record, the token, and a record of it without the number;
//   6. failures: a bad token or a refused template is given up at once,
//      throttling and Meta's own trouble are tried again, a timeout is never
//      repeated (Meta may have it), three workers send once;
//   7. the webhook: the address check, the signature, statuses moving
//      forward only, replays changing nothing, another number ignored;
//   8. "Send on WhatsApp": the day as text, to the Director's number;
//   9. the evening summary: off until WhatsApp is set up, at the hour in
//      Kigali, the two counts, once a day, WhatsApp and the bell only.
//
// The settings live in this process only: the API process the other suites
// use has none, so no other suite can send a WhatsApp message.

import http from 'node:http';
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../server/db/database.js';
import app from '../server/index.js';
import { notify } from '../server/lib/notifications.js';
import { deliverDue } from '../server/lib/deliveries.js';
import { classify, graphUrl } from '../server/lib/whatsapp.js';
import { META_LANGUAGE, TEMPLATE_DEFINITIONS, TEMPLATE_FOR_KIND, VERIFICATION_TEMPLATE } from '../server/lib/whatsappTemplates.js';
import { NOTIFICATION_KINDS } from '../server/db/monthlySchema.js';
import { wantsDelivery } from '../shared/notificationRules.js';
import { translate } from '../shared/strings.js';
import { DAILY_REPORT_WHATSAPP, dayShareText, whatsappLink } from '../src/whatsappShare.js';
import { dailyProgress, localClock, sendDailySummary } from '../server/lib/dailySummary.js';

let passed = 0;
let failed = 0;
const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}${detail ? ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 400)}` : ''}`); }
};
const section = (title) => console.log(`\n=== ${title} ===`);

// ---- the fake Meta -------------------------------------------------------------------
const PHONE_ID = '109876543210';
const sent = [];
let answer = () => ({ status: 200 });
let wamids = 0;
const meta = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => { raw += chunk; });
  req.on('end', async () => {
    const body = JSON.parse(raw || '{}');
    sent.push({ path: req.url, auth: req.headers.authorization, body });
    const reply = await answer(body);
    if (reply.hang) return;
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    if (reply.status !== 200) {
      // Meta's message can repeat the number: the log must not.
      return res.end(JSON.stringify({ error: { message: `Refused ${body.to}`, type: 'OAuthException', code: reply.code || 100, fbtrace_id: 'zz' } }));
    }
    wamids += 1;
    res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [{ input: body.to, wa_id: body.to }], messages: [{ id: `wamid.ZZ${wamids}` }] }));
  });
});
await new Promise((resolve) => meta.listen(0, '127.0.0.1', resolve));
const fakeUrl = `http://127.0.0.1:${meta.address().port}`;

// ---- the app, in this process ----------------------------------------------------------
const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const API = `http://127.0.0.1:${server.address().port}`;
const SECRET_APP = 'zz-app-secret-for-signatures';
const VERIFY = 'zz-verify-token-0123456789';

const setEnv = (values) => { for (const [key, value] of Object.entries(values)) { if (value === null) delete process.env[key]; else process.env[key] = value; } };
const KEYS = ['CRON_SECRET', 'DAILY_SUMMARY', 'DAILY_SUMMARY_HOUR', 'WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN', 'WHATSAPP_API_URL', 'WHATSAPP_TEMPLATE_LANGUAGES', 'WHATSAPP_API_VERSION'];
const SAVED = Object.fromEntries(KEYS.map((key) => [key, process.env[key] ?? null]));
const ON = { WHATSAPP_ACCESS_TOKEN: 'zz-fake-token', WHATSAPP_PHONE_NUMBER_ID: PHONE_ID, WHATSAPP_APP_SECRET: SECRET_APP,
  WHATSAPP_VERIFY_TOKEN: VERIFY, WHATSAPP_API_URL: fakeUrl, WHATSAPP_TEMPLATE_LANGUAGES: 'en,fr', WHATSAPP_API_VERSION: null };

const users = [];
const plans = [];
const testStart = new Date();
async function account(username, { phone = '+250788000111', proven = true, language = 'en' } = {}) {
  const row = await pool.query(
    `INSERT INTO users (username, password_hash, name, role, sector, phone, phone_verified_at, language)
     VALUES ($1, $2, $3, 'staff', 'mining', $4, $5, $6) RETURNING id`,
    [username, bcrypt.hashSync('zz-wa-unused-1', 4), `ZZTEST Secret Person ${username}`, phone, proven ? new Date() : null, language]
  );
  users.push(row.rows[0].id);
  return row.rows[0].id;
}
const tokenFor = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' });
async function call(id, method, path, body) {
  const response = await fetch(`${API}/api/notifications${path}`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenFor(id)}` }, body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const rows = async (id) => (await pool.query("SELECT * FROM notification_deliveries WHERE notification_id = $1 AND channel = 'whatsapp' ORDER BY id", [id])).rows;
const record = async (deliveryId) => (await pool.query('SELECT * FROM whatsapp_messages WHERE delivery_id = $1', [deliveryId])).rows[0];
const SECRET = { amount: 98765, reason: 'ZZSECRET the reason', title: 'ZZSECRET record title' };
const event = (userId, kind = 'approval_requested') => notify(pool, { userId, kind, params: { ...SECRET }, link: '#/activities/12345', actor: { id: null, name: 'ZZSECRET Somebody' } });
const sign = (raw, secret = SECRET_APP) => `sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`;
async function hook(payload, signature) {
  const raw = JSON.stringify(payload);
  const response = await fetch(`${API}/api/webhooks/whatsapp`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': signature ?? sign(raw) }, body: raw
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const report = (id, status, extra = {}, phoneNumberId = PHONE_ID) => ({
  object: 'whatsapp_business_account',
  entry: [{ id: 'zz-waba', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId },
    statuses: [{ id, status, timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '250788000111', ...extra }] } }] }]
});
let captured = '';
const logged = async (job) => {
  const original = console.error;
  captured = '';
  console.error = (...parts) => { captured += `${parts.join(' ')}\n`; };
  try { return await job(); } finally { console.error = original; }
};

try {
  section('1. switched on by its settings only');
  setEnv(Object.fromEntries(KEYS.map((key) => [key, null])));
  const owner = await account('zz-wa-owner', { phone: null, proven: false });
  let mine = await call(owner, 'GET', '/settings');
  check('without the settings the screen says WhatsApp is not set up', mine.body.whatsapp?.ready === false && mine.body.whatsapp?.sends === false, mine.body.whatsapp);
  const early = await account('zz-wa-early');
  await pool.query('INSERT INTO notification_settings (user_id, whatsapp) VALUES ($1, TRUE)', [early]);
  check('and nothing is queued', (await rows(await event(early))).length === 0);
  check('the webhook does not exist without its secret', (await hook(report('x', 'sent'))).status === 404);
  setEnv(ON);
  check('the fake Meta on this machine is used', graphUrl() === fakeUrl);
  setEnv({ WHATSAPP_API_URL: 'https://somewhere-else.example' });
  check('  but no other address can take the messages', graphUrl() === 'https://graph.facebook.com');
  setEnv({ WHATSAPP_API_URL: fakeUrl });

  section('2. templates');
  const urgent = NOTIFICATION_KINDS.filter((kind) => wantsDelivery({ settings: { whatsapp: true }, role: 'super-admin', channel: 'whatsapp', kind }));
  check('every kind WhatsApp may carry has a template', urgent.length > 0 && urgent.every((kind) => TEMPLATE_FOR_KIND[kind]), urgent.filter((kind) => !TEMPLATE_FOR_KIND[kind]));
  check('  and nothing else has one', Object.keys(TEMPLATE_FOR_KIND).every((kind) => urgent.includes(kind)));
  const names = TEMPLATE_DEFINITIONS.map((item) => item.name);
  check('every template used is defined for Meta', [VERIFICATION_TEMPLATE, ...Object.values(TEMPLATE_FOR_KIND)].every((name) => names.includes(name)));
  check('every message template is written in the four languages; variables only where declared, with examples for Meta',
    TEMPLATE_DEFINITIONS.filter((item) => item.body).every((item) => Object.keys(META_LANGUAGE).every((lang) => item.body[lang]
      && (item.body[lang].match(/\{\{\d\}\}/g) || []).length === (item.variables || []).length)));

  section('3. proving a number');
  let before = sent.length;
  let answerTo = await call(owner, 'PUT', '/contact/whatsapp', { address: '0788 123 456' });
  const codeMessage = sent.at(-1)?.body;
  const code = codeMessage?.template?.components?.[0]?.parameters?.[0]?.text || '';
  check('a code is sent by WhatsApp', answerTo.status === 200 && answerTo.body.sent === true && sent.length === before + 1, answerTo);
  check('  to the number as Meta wants it, by the authentication template', codeMessage.to === '250788123456' && codeMessage.template.name === VERIFICATION_TEMPLATE
    && codeMessage.messaging_product === 'whatsapp' && sent.at(-1).path === `/v21.0/${PHONE_ID}/messages`, codeMessage);
  check('  with the six digits in the body and in the copy button', /^\d{6}$/.test(code) && codeMessage.template.components[1].parameters[0].text === code
    && codeMessage.template.components[1].sub_type === 'url');
  check('  and the token', sent.at(-1).auth === 'Bearer zz-fake-token');
  mine = await call(owner, 'GET', '/settings');
  check('the code box stays on screen, and the code reads accepted', mine.body.whatsapp.codePending === true && mine.body.whatsapp.lastCode?.state === 'accepted', mine.body.whatsapp);
  const kept = (await pool.query("SELECT * FROM contact_confirmations WHERE user_id = $1 AND channel = 'whatsapp'", [owner])).rows[0];
  check('only a keyed hash of the code is kept', kept && !JSON.stringify(kept).includes(code));
  const wrong = code === '000000' ? '111111' : '000000';
  check('a wrong code is refused', (await call(owner, 'POST', '/contact/whatsapp/confirm', { code: wrong })).status === 400);
  check('the right one proves the number', (await call(owner, 'POST', '/contact/whatsapp/confirm', { code })).body.settings?.whatsapp?.confirmed === true);
  const late = await account('zz-wa-late', { phone: null, proven: false });
  await call(late, 'PUT', '/contact/whatsapp', { address: '+250788000222' });
  const lateCode = sent.at(-1).body.template.components[0].parameters[0].text;
  await pool.query("UPDATE contact_confirmations SET expires_at = NOW() - INTERVAL '1 second' WHERE user_id = $1", [late]);
  check('an expired code is refused, even when right', (await call(late, 'POST', '/contact/whatsapp/confirm', { code: lateCode })).status === 400
    && !(await pool.query('SELECT phone_verified_at FROM users WHERE id = $1', [late])).rows[0].phone_verified_at);
  const guesser = await account('zz-wa-guess', { phone: null, proven: false });
  await call(guesser, 'PUT', '/contact/whatsapp', { address: '+250788000333' });
  const guessCode = sent.at(-1).body.template.components[0].parameters[0].text;
  for (let i = 0; i < 5; i += 1) await call(guesser, 'POST', '/contact/whatsapp/confirm', { code: guessCode === '000000' ? '111111' : '000000' });
  check('after five wrong tries even the right code is refused', (await call(guesser, 'POST', '/contact/whatsapp/confirm', { code: guessCode })).status === 400);
  answer = () => ({ status: 400, code: 132001 });
  answerTo = await call(late, 'PUT', '/contact/whatsapp', { address: '+250788000444' });
  answer = () => ({ status: 200 });
  mine = await call(late, 'GET', '/settings');
  check('a code Meta refused is said to be refused (the screen then says so)', answerTo.body.sent === false && mine.body.whatsapp.lastCode?.state === 'refused', mine.body.whatsapp);

  section('4. only what the person asked for');
  const reader = await account('zz-wa-reader', { language: 'fr' });
  check('off until the person says yes', (await rows(await event(reader))).length === 0);
  await call(reader, 'PUT', '/settings', { channels: { whatsapp: true } });
  check('then an approval request is queued, with no number in the queue', (await rows(await event(reader))).length === 1);
  check('but not what is not urgent', (await rows(await event(reader, 'plan_changed'))).length === 0);
  await call(reader, 'PUT', '/settings', { topics: { decisions: false } });
  check('nor a topic they switched off', (await rows(await event(reader))).length === 0);
  await call(reader, 'PUT', '/settings', { topics: { decisions: true } });
  const unproven = await account('zz-wa-unproven', { proven: false });
  await pool.query('INSERT INTO notification_settings (user_id, whatsapp) VALUES ($1, TRUE)', [unproven]);
  check('nor a number nobody proved', (await rows(await event(unproven))).length === 0);
  await pool.query("UPDATE notification_deliveries SET status = 'skipped' WHERE status = 'pending' AND channel = 'whatsapp'");

  section('5. what is sent');
  let id = await event(reader);
  let outcome = await deliverDue();
  let row = (await rows(id))[0];
  const message = sent.at(-1).body;
  check('it is sent and kept with Meta’s id', row.status === 'sent' && row.provider_id.startsWith('wamid.ZZ') && outcome.sent >= 1, { row, outcome });
  check('as the approval template, in the reader’s approved language', message.template.name === 'pms_approval_request' && message.template.language.code === 'fr', message);
  check('with nothing about the record: no amount, reason, title or name', !/98765|ZZSECRET|Secret Person/.test(JSON.stringify(message)) && !message.template.components, message);
  let kept2 = await record(row.id);
  check('a record of it, without the number', kept2?.accepted && kept2.provider_id === row.provider_id && kept2.purpose === 'notice' && !JSON.stringify(kept2).includes('250788'), kept2);
  await pool.query("UPDATE users SET language = 'sw' WHERE id = $1", [reader]);
  id = await event(reader, 'week_requested');
  await deliverDue();
  check('a language Meta has not approved falls back to English; a weekly plan has its own template',
    sent.at(-1).body.template.language.code === 'en' && sent.at(-1).body.template.name === 'pms_weekly_plan_request', sent.at(-1).body.template);

  section('6. failures');
  const tryOnce = async (reply) => {
    answer = reply;
    const notice = await event(reader);
    await logged(() => deliverDue());
    answer = () => ({ status: 200 });
    return (await rows(notice))[0];
  };
  row = await tryOnce(() => ({ status: 401, code: 190 }));
  check('a bad or expired token (190): given up at once', row.status === 'failed' && row.attempts === 1 && row.last_error === 'http_401 wa_190', row);
  check('  and the log keeps neither the number nor Meta’s text', !captured.includes('250788') && !captured.includes('Refused'), captured);
  row = await tryOnce(() => ({ status: 404, code: 132001 }));
  check('a template Meta has not approved (132001): given up, recorded with the code', row.status === 'failed' && (await record(row.id)).error.includes('wa_132001'), row);
  row = await tryOnce(() => ({ status: 400, code: 131026 }));
  check('a number that cannot receive (131026): given up', row.status === 'failed', row);
  row = await tryOnce(() => ({ status: 429, code: 130429 }));
  check('throttled (130429): tried again about a minute later', row.status === 'pending' && row.last_error === 'http_429 wa_130429'
    && new Date(row.next_attempt_at) - Date.now() > 50000, row);
  await pool.query('UPDATE notification_deliveries SET next_attempt_at = NOW() - INTERVAL \'1 second\' WHERE id = $1', [row.id]);
  await deliverDue();
  const retried = (await pool.query('SELECT * FROM notification_deliveries WHERE id = $1', [row.id])).rows[0];
  check('  then sent', retried.status === 'sent' && retried.attempts === 2, retried);
  row = await tryOnce(() => ({ status: 500, code: 131000 }));
  check('Meta’s own trouble (500): tried again', row.status === 'pending', row);
  await pool.query("UPDATE notification_deliveries SET status = 'skipped' WHERE status = 'pending' AND channel = 'whatsapp'");
  check('the rules agree', classify(400, 131048) === 'temporary' && classify(400, 100) === 'permanent' && classify(503, 0) === 'temporary');
  before = sent.length;
  id = await event(reader);
  await Promise.all([deliverDue(), deliverDue(), deliverDue()]);
  check('three workers at once send it once', sent.length === before + 1 && (await rows(id))[0].status === 'sent');
  const started = Date.now();
  row = await tryOnce(() => ({ hang: true }));
  check('no answer: stopped in time, marked unknown, not failed', row.status === 'unknown' && Date.now() - started < 12000, row);
  before = sent.length;
  await pool.query('UPDATE notification_deliveries SET next_attempt_at = NOW() - INTERVAL \'1 second\' WHERE id = $1', [row.id]);
  await deliverDue();
  check('  and never sent again: Meta may have it, and a double message costs money', sent.length === before);
  const unknownDelivery = row.id;

  section('7. the webhook');
  let check1 = await fetch(`${API}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=zz12345`);
  check('Meta’s address check gets its challenge back', check1.status === 200 && (await check1.text()) === 'zz12345');
  check1 = await fetch(`${API}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong-token-zz&hub.challenge=zz12345`);
  check('  but not with the wrong verify token', check1.status === 403);
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  const forged = report(row.provider_id, 'failed', { errors: [{ code: 131026 }] });
  check('a call without the right signature is refused and changes nothing',
    (await hook(forged, sign(JSON.stringify(forged), 'not-the-secret'))).status === 401 && (await hook(forged, '')).status === 401
    && (await rows(id))[0].status === 'sent');
  let result = await hook(report(row.provider_id, 'delivered'));
  check('delivered: the queue and the record say so', result.status === 200 && (await rows(id))[0].status === 'delivered' && (await record(row.id)).last_event === 'delivered', result);
  await hook(report(row.provider_id, 'read'));
  check('read', (await record(row.id)).last_event === 'read');
  result = await hook(report(row.provider_id, 'delivered'));
  check('a replayed or late "delivered" changes nothing', result.body.applied === 0 && (await record(row.id)).last_event === 'read', result.body);
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  await hook(report(row.provider_id, 'failed', { errors: [{ code: 131049, title: 'zz' }] }));
  check('failed after Meta took it: the queue says failed, with Meta’s code', (await rows(id))[0].status === 'failed' && (await rows(id))[0].last_error === 'wa_131049'
    && (await record(row.id)).error === 'wa_131049');
  id = await event(reader);
  await deliverDue();
  row = (await rows(id))[0];
  result = await hook(report(row.provider_id, 'delivered', {}, '999999999'));
  check('a report for another number of the business is ignored', result.body.applied === 0 && (await rows(id))[0].status === 'sent');
  const lost = await pool.query('SELECT provider_id FROM whatsapp_messages WHERE delivery_id = $1', [unknownDelivery]);
  check('a timed-out message has no id to be reported on, and stays unknown', lost.rows[0]?.provider_id === '' && (await pool.query('SELECT status FROM notification_deliveries WHERE id = $1', [unknownDelivery])).rows[0].status === 'unknown');
  const badJson = '{not json';
  const response = await fetch(`${API}/api/webhooks/whatsapp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': sign(badJson) }, body: badJson });
  check('a signed body that is not JSON is refused', response.status === 400);
  const log = await call(owner, 'GET', '/emails');
  check('only the Director reads the list of messages sent', log.status === 403);

  section('8. "Send on WhatsApp"');
  const en = (key) => translate('en', key);
  const day = { operation: 'mining', date: '2026-12-22', objective: 'Extract ore', notes: 'Good day at pit 2', quantityDone: 3, unit: 'tonnes',
    percent: 60, cost: 120, workStatus: 'On track', remarks: '', photos: 2 };
  const text = dayShareText(day, en, 'en');
  check('the day is written out with the day form’s own headers', text.startsWith('*GISUMA PMS · Daily report*') && text.includes('Activity: Extract ore')
    && text.includes('Description: Good day at pit 2') && text.includes('Quantity: 3 tonnes (60% of the target)') && text.includes('Cost (USD): $120')
    && text.includes('Status: On track') && text.includes('Photos: 2 in the app'), text);
  check('  and an empty field is left out, not printed blank', !text.includes('Remarks'));
  const link = whatsappLink(text);
  check('it is addressed to the number the Director chose', DAILY_REPORT_WHATSAPP === '+250788676047' && link.startsWith('https://wa.me/250788676047?text=')
    && decodeURIComponent(link.split('?text=')[1]) === text, link.slice(0, 60));
  check('in the manager’s language', dayShareText(day, (key) => translate('rw', key), 'rw').includes('Igikorwa: Extract ore'));

  section('9. the evening summary');
  const at = (iso) => new Date(iso);
  check('the day and hour are Kigali’s', localClock(at('2026-12-22T16:30:00Z')).date === '2026-12-22' && localClock(at('2026-12-22T16:30:00Z')).hour === 18
    && localClock(at('2026-12-22T22:30:00Z')).date === '2026-12-23');
  const boss = await account('zz-wa-boss');
  await pool.query("UPDATE users SET role = 'super-admin', sector = NULL WHERE id = $1", [boss]);
  await pool.query('INSERT INTO notification_settings (user_id, whatsapp) VALUES ($1, TRUE)', [boss]);
  const DAY = '2031-06-17';
  for (const status of ['Confirmed', 'In Progress', 'Confirmed', 'Draft', 'Closed']) {
    plans.push((await pool.query("INSERT INTO monthly_plans (sector, month, status, notes) VALUES ('mining', '2031-06-01', $1, 'ZZTEST summary') RETURNING id", [status])).rows[0].id);
  }
  for (const planId of [plans[0], plans[0], plans[1], plans[3]]) {
    await pool.query("INSERT INTO plan_daily_reports (plan_id, report_date, notes) VALUES ($1, $2, 'ZZTEST')", [planId, DAY]);
  }
  const counts = await dailyProgress(pool, DAY);
  check('the counts: plans with a day today, of the plans being worked', counts.recorded >= 2 && counts.plans >= 3 && counts.recorded <= counts.plans, counts);
  setEnv({ WHATSAPP_ACCESS_TOKEN: null });
  check('off while WhatsApp is not set up', (await sendDailySummary({ now: at(`${DAY}T16:30:00Z`) })).skipped === 'disabled');
  setEnv({ WHATSAPP_ACCESS_TOKEN: 'zz-fake-token', DAILY_SUMMARY: 'off' });
  check('off when DAILY_SUMMARY=off', (await sendDailySummary({ now: at(`${DAY}T16:30:00Z`) })).skipped === 'disabled');
  setEnv({ DAILY_SUMMARY: null });
  check('not before the hour', (await sendDailySummary({ now: at(`${DAY}T10:00:00Z`) })).skipped === 'too_early');
  before = sent.length;
  const summary = await sendDailySummary({ now: at(`${DAY}T16:30:00Z`) });
  const notice = (await pool.query("SELECT * FROM notifications WHERE user_id = $1 AND kind = 'daily_summary'", [boss])).rows[0];
  check('at the hour, every Director is told, with the two counts only', summary.sent >= 1 && notice?.params.recorded === counts.recorded
    && notice.params.plans === counts.plans && !JSON.stringify(notice.params).match(/ZZTEST|name|amount/), { summary, params: notice?.params });
  const channels = (await pool.query('SELECT channel, status FROM notification_deliveries WHERE notification_id = $1', [notice.id])).rows;
  check('on WhatsApp only (and the bell) -- not email, not push', channels.length === 1 && channels[0].channel === 'whatsapp' && channels[0].status === 'sent', channels);
  const daily = sent.slice(before).find((item) => item.body.template?.name === 'pms_daily_progress')?.body;
  check('by the daily progress template, the counts filling it', daily?.template.components?.[0]?.parameters?.map((item) => item.text).join('/') === `${counts.recorded}/${counts.plans}`, daily?.template);
  before = sent.length;
  const again = await sendDailySummary({ now: at(`${DAY}T17:30:00Z`) });
  check('once a day: a second run tells nobody again', again.sent === 0 && sent.length === before, again);
  setEnv({ CRON_SECRET: 'zz-cron-secret-0123456789' });
  check('the scheduler’s address needs its key', (await fetch(`${API}/api/internal/daily-summary`)).status === 404);
  const scheduled = await fetch(`${API}/api/internal/daily-summary`, { headers: { Authorization: 'Bearer zz-cron-secret-0123456789' } });
  check('  and with it, answers what it did', scheduled.status === 200 && typeof (await scheduled.json()).sent === 'number');
} finally {
  setEnv(SAVED);
  meta.close();
  server.close();
  await pool.query("DELETE FROM notifications WHERE kind = 'daily_summary' AND created_at >= $1", [testStart]).catch((error) => console.error('  cleanup:', error.message));
  await pool.query('DELETE FROM monthly_plans WHERE id = ANY($1::int[])', [plans]).catch((error) => console.error('  cleanup:', error.message));
  await pool.query('DELETE FROM whatsapp_messages WHERE user_id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [users]).catch((error) => console.error('  cleanup:', error.message));
  await pool.end();
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);

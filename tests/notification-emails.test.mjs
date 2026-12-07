// Notifications by email, besides the bell.
//
//   1. the email's words: the bell's own sentence in the reader's language,
//      HTML escaped, a link only when APP_URL is set, a short subject;
//   2. the switch: on by default, the person changes only their own, bad
//      values are refused, nothing else on the account can be changed this way;
//   3. delivery: a notification is still written when email is not set up,
//      nobody is mailed who switched it off or has no address, and a
//      notification whose transaction rolled back is never mailed.
//
// RESEND_API_KEY / EMAIL_FROM are never set for the tests, so nothing is sent:
// the checks read what the code decided, not an inbox. Drives the live API for
// section 2; its rows are ZZTEST accounts, removed in `finally`.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../server/db/database.js';
import { notify } from '../server/lib/notifications.js';
import { appBaseUrl, buildNotificationEmail, deliverNotificationEmail } from '../server/lib/notificationEmail.js';
import { emailConfigured } from '../server/lib/email.js';

const API = process.env.API || 'http://localhost:5000';
let passed = 0;
let failed = 0;
const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}${detail ? ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 300)}` : ''}`); }
};
const section = (title) => console.log(`\n=== ${title} ===`);

async function call(token, method, path, body) {
  const response = await fetch(`${API}${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const created = [];
async function account(username, name, email) {
  const row = await pool.query(
    "INSERT INTO users (username, password_hash, name, role, sector, email) VALUES ($1, $2, $3, 'manager', 'farming', $4) RETURNING id",
    [username, bcrypt.hashSync('zz-email-unused-1', 4), name, email]
  );
  created.push(row.rows[0].id);
  return { id: row.rows[0].id, token: jwt.sign({ id: row.rows[0].id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }) };
}
const flags = async (id) => (await pool.query('SELECT email, email_notifications, language, name FROM users WHERE id = $1', [id])).rows[0];

try {
  section('1. the email itself (no database)');
  const notice = { kind: 'report_returned', params: { operation: 'farming', month: '2096-04', reason: '<b>Fix & resend</b>' }, link: '#/monthly/7', actorName: 'Director' };
  const en = buildNotificationEmail({ notice, name: 'Amina', language: 'en', appUrl: 'https://www.example.test' });
  const fr = buildNotificationEmail({ notice, name: 'Amina', language: 'fr', appUrl: 'https://www.example.test' });
  check('subject is the bell sentence, not empty', en.subject.length > 10 && !en.subject.includes('notice.kind'), en.subject);
  check('French reader gets French words', fr.text !== en.text && fr.text.includes('Bonjour Amina'), fr.text.slice(0, 120));
  check('unknown language falls back to English', buildNotificationEmail({ notice, language: 'xx' }).text === buildNotificationEmail({ notice, language: 'en' }).text);
  check('HTML part escapes the values', en.html.includes('&lt;b&gt;Fix &amp; resend&lt;/b&gt;') && !en.html.includes('<b>Fix'), en.html);
  check('plain text keeps the words as written', en.text.includes('<b>Fix & resend</b>'));
  check('link joins APP_URL and the record', en.link === 'https://www.example.test/#/monthly/7' && en.html.includes('href="https://www.example.test/#/monthly/7"'), en.link);
  const noLink = buildNotificationEmail({ notice, name: 'Amina', language: 'en', appUrl: '' });
  check('no APP_URL: no link at all', noLink.link === '' && !noLink.html.includes('href=') && !noLink.text.includes('http'), noLink.text);
  check('no name: no greeting line', !buildNotificationEmail({ notice, language: 'en' }).text.startsWith('Hello'));
  check('every email says how to switch it off', en.text.includes('account menu') && en.html.includes('account menu'));
  const long = buildNotificationEmail({ notice: { ...notice, params: { ...notice.params, reason: 'x'.repeat(400) } }, language: 'en' });
  check('a long sentence makes a short subject', long.subject.length <= 110 && long.subject.endsWith('…'), long.subject.length);
  check('APP_URL trailing slash trimmed', appBaseUrl({ APP_URL: 'https://a.test//' }) === 'https://a.test' && appBaseUrl({}) === '');

  section('2. the switch, on the person\'s own account');
  const a = await account('zz-email-a', 'ZZTEST Email A', 'zz-email-a@example.test');
  const b = await account('zz-email-b', 'ZZTEST Email B', 'zz-email-b@example.test');
  let session = await call(a.token, 'GET', '/api/auth/session');
  check('on by default', session.status === 200 && session.body.user?.emailNotifications === true, session.body);
  check('no language chosen yet', session.body.user?.language === null, session.body.user?.language);

  let changed = await call(a.token, 'PATCH', '/api/auth/preferences', { emailNotifications: false });
  check('A switches their own emails off', changed.status === 200 && changed.body.user?.emailNotifications === false, changed);
  check('stored off for A', (await flags(a.id)).email_notifications === false);

  changed = await call(b.token, 'PATCH', '/api/auth/preferences', { emailNotifications: true, id: a.id, userId: a.id });
  check('B naming A changes only B', changed.status === 200 && changed.body.user?.id === b.id, changed.body.user?.id);
  check('A is still off after B\'s request', (await flags(a.id)).email_notifications === false);

  changed = await call(b.token, 'PATCH', '/api/auth/preferences', { language: 'fr', email: 'stolen@example.test', name: 'Hacked', role: 'super-admin' });
  const bNow = await flags(b.id);
  check('B sets their language', changed.status === 200 && bNow.language === 'fr', bNow);
  check('nothing else on the account changes this way', bNow.email === 'zz-email-b@example.test' && bNow.name === 'ZZTEST Email B'
    && (await pool.query('SELECT role FROM users WHERE id = $1', [b.id])).rows[0].role === 'manager', bNow);

  check('refused: not a yes/no', (await call(a.token, 'PATCH', '/api/auth/preferences', { emailNotifications: 'no' })).status === 400);
  check('refused: an unknown language', (await call(a.token, 'PATCH', '/api/auth/preferences', { language: 'de' })).status === 400);
  check('refused: nothing to change', (await call(a.token, 'PATCH', '/api/auth/preferences', {})).status === 400);
  check('refused: no session', (await call(null, 'PATCH', '/api/auth/preferences', { emailNotifications: true })).status === 401);
  check('A switches back on', (await call(a.token, 'PATCH', '/api/auth/preferences', { emailNotifications: true })).body.user?.emailNotifications === true);

  section('3. delivery never gets in the way');
  check('email is not set up in the tests', emailConfigured() === false);
  const id = await notify(pool, { userId: a.id, kind: 'plan_assigned', params: { operation: 'farming', month: '2096-04' }, link: '#/monthly/1' });
  check('the notification is still written', Boolean(id) && (await pool.query('SELECT 1 FROM notifications WHERE id = $1', [id])).rowCount === 1);
  let outcome = await deliverNotificationEmail(id);
  check('wanted, but nothing sent without the email settings', outcome.sent === false && outcome.reason === 'not_configured', outcome);

  await call(a.token, 'PATCH', '/api/auth/preferences', { emailNotifications: false });
  outcome = await deliverNotificationEmail(id);
  check('switched off: not wanted', outcome.reason === 'not_wanted', outcome);
  await pool.query('UPDATE users SET email_notifications = TRUE, email = NULL WHERE id = $1', [a.id]);
  outcome = await deliverNotificationEmail(id);
  check('no address: not wanted', outcome.reason === 'not_wanted', outcome);

  const client = await pool.connect();
  let rolledBack = null;
  try {
    await client.query('BEGIN');
    rolledBack = await notify(client, { userId: b.id, kind: 'plan_assigned', params: { operation: 'farming', month: '2096-04' } });
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  outcome = await deliverNotificationEmail(rolledBack);
  check('rolled back: never mailed', outcome.reason === 'not_committed', outcome);
} catch (error) {
  failed += 1;
  console.log(`  FAIL  unexpected error -- ${error.stack || error.message}`);
} finally {
  await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [created]);
  await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [created]);
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}

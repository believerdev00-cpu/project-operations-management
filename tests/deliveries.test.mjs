// The delivery queue, and the events that used to be silent.
//
//   1. a notice queues one delivery per channel and device, in the same
//      transaction: a rolled-back change sends nothing;
//   2. sent once, however many workers look at the queue at the same time;
//   3. a failure is tried again later and later, then given up; a permanent
//      refusal is not repeated; a crash half way is picked up, except on a
//      channel that cannot repeat safely;
//   4. what is no longer wanted is not sent: read, expired, account closed,
//      moved off the operation, project no longer shared;
//   5. the farm, the till, accounts and partner answers tell the right people,
//      once, and nobody is told about their own act.
//
// The provider is a fake registered in this process only; the API process has
// no channel set up, so nothing here can reach a real person.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../server/db/database.js';
import { notify } from '../server/lib/notifications.js';
import { MAX_ATTEMPTS, RETRY_AFTER_SECONDS, deliverDue, registerChannel, unregisterChannel, wakeWith } from '../server/lib/deliveries.js';
import { directorSession } from './director.mjs';
import { createProject, removeProject } from './fixtures.mjs';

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

const users = [];
let projectId = null;
async function account(username, role, sector) {
  const row = await pool.query(
    'INSERT INTO users (username, password_hash, name, role, sector) VALUES ($1, $2, $3, $4, $5) RETURNING id',
    [username, bcrypt.hashSync('zz-deliver-unused-1', 4), `ZZTEST ${username}`, role, sector]
  );
  const id = row.rows[0].id;
  users.push(id);
  return { id, token: jwt.sign({ id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }) };
}

// The fake provider: what it was asked to send, and what it answers.
const sent = [];
let answer = async () => ({ ok: true, providerId: 'fake-1' });
let devices = ['a'];
const fake = (resendAfterCrash = true) => ({
  ready: () => true,
  targets: async () => devices,
  resendAfterCrash,
  send: async (job) => { sent.push(`${job.delivery.channel}:${job.delivery.destination}:${job.notification.id}`); return answer(job); }
});
const rows = async (id) => (await pool.query('SELECT * FROM notification_deliveries WHERE notification_id = $1 ORDER BY id', [id])).rows;
const makeDue = (id) => pool.query("UPDATE notification_deliveries SET next_attempt_at = NOW() - INTERVAL '1 second' WHERE notification_id = $1", [id]);
const told = async (userId, kind) => (await pool.query('SELECT * FROM notifications WHERE user_id = $1 AND kind = $2 ORDER BY id', [userId, kind])).rows;

try {
  section('setup');
  const { id: directorId, token: director } = await directorSession();
  const farmer = await account('zz-deliver-farm', 'manager', 'farming');
  const hand = await account('zz-deliver-hand', 'staff', 'farming');
  const miner = await account('zz-deliver-mine', 'manager', 'mining');
  const keeper = await account('zz-deliver-shop', 'manager', 'boutique');
  const cashier = await account('zz-deliver-till', 'staff', 'boutique');
  const partner = await account('zz-deliver-partner', 'partner', 'farming');
  await pool.query("UPDATE users SET access_level = 'view-only' WHERE id = $1", [partner.id]);
  await pool.query('INSERT INTO partner_operations (partner_id, sector) VALUES ($1, $2) ON CONFLICT DO NOTHING', [partner.id, 'farming']);
  projectId = await createProject('farming', { managerId: farmer.id, name: 'ZZTEST Deliver farm' });
  const event = { userId: farmer.id, kind: 'farm_issue_raised', params: { reason: 'ZZTEST' } };

  section('1. queued with the change, or not at all');
  let id = await notify(pool, event);
  check('no channel set up: the notice is written and nothing is queued', Boolean(id) && (await rows(id)).length === 0);
  registerChannel('push', fake());
  devices = ['a', 'b'];
  id = await notify(pool, event);
  check('one row per device', (await rows(id)).map((row) => row.destination).join() === 'a,b');
  const client = await pool.connect();
  await client.query('BEGIN');
  const undone = await notify(client, event);
  await client.query('ROLLBACK');
  client.release();
  check('a change that rolled back leaves neither notice nor delivery', (await rows(undone)).length === 0
    && (await pool.query('SELECT 1 FROM notifications WHERE id = $1', [undone])).rowCount === 0);
  devices = [];
  const unwanted = await notify(pool, event);
  check('somebody who does not want the channel is not queued for it', (await rows(unwanted)).length === 0);
  devices = ['a'];
  const first = await notify(pool, { ...event, eventKey: 'zz:1' });
  const second = await notify(pool, { ...event, eventKey: 'zz:1' });
  const other = await notify(pool, { ...event, userId: hand.id, eventKey: 'zz:1' });
  check('the same event tells the same person once, and another person too', Boolean(first) && second === null && Boolean(other));

  section('2. sent once');
  sent.length = 0;
  const runs = await Promise.all([deliverDue(), deliverDue(), deliverDue()]);
  check('three workers at once send each delivery exactly once', sent.length === 4 && new Set(sent).size === 4, sent);
  check('  and their counts add up', runs.reduce((sum, run) => sum + (run.sent || 0), 0) === 4, runs);
  const done = (await rows(id))[0];
  check('the log says sent, when, and the provider’s number', done.status === 'sent' && Boolean(done.sent_at) && done.provider_id === 'fake-1' && done.attempts === 1, done);
  await deliverDue();
  check('nothing is sent again afterwards', sent.length === 4);

  section('3. failures');
  answer = async () => ({ ok: false, reason: 'busy' });
  id = await notify(pool, event);
  const waits = [];
  for (let n = 1; n <= MAX_ATTEMPTS; n += 1) {
    await makeDue(id);
    await deliverDue();
    const row = (await pool.query('SELECT status, attempts, EXTRACT(EPOCH FROM next_attempt_at - NOW())::int AS wait FROM notification_deliveries WHERE notification_id = $1', [id])).rows[0];
    if (row.status === 'pending') waits.push(row.wait);
  }
  check('each retry waits longer: 1 min, 5 min, 30 min, 2 h, 12 h', waits.length === RETRY_AFTER_SECONDS.length
    && waits.every((wait, n) => Math.abs(wait - RETRY_AFTER_SECONDS[n]) <= 5), waits);
  let row = (await rows(id))[0];
  check('the sixth failure is the last', row.status === 'failed' && row.attempts === MAX_ATTEMPTS && row.last_error === 'busy', row);
  const count = sent.length;
  await makeDue(id); await deliverDue();
  check('  and it is never tried again', sent.length === count);
  answer = async () => ({ ok: false, reason: 'address_refused', permanent: true });
  id = await notify(pool, event); await deliverDue();
  row = (await rows(id))[0];
  check('a permanent refusal is not retried', row.status === 'failed' && row.attempts === 1, row);
  answer = async () => { throw Object.assign(new Error('to person@example.test refused'), { code: 'ECONNRESET' }); };
  id = await notify(pool, event); await deliverDue();
  row = (await rows(id))[0];
  check('a provider that blows up is a retry, and the log keeps no address', row.status === 'pending' && row.last_error === 'ECONNRESET', row);
  answer = async () => ({ ok: true });
  await pool.query("UPDATE notification_deliveries SET status = 'sending', next_attempt_at = NOW() - INTERVAL '1 second' WHERE notification_id = $1", [id]);
  await deliverDue();
  check('a worker that died half way: the next one sends it', (await rows(id))[0].status === 'sent');
  registerChannel('whatsapp', fake(false));
  id = await notify(pool, event);
  await pool.query("UPDATE notification_deliveries SET status = 'sending', attempts = 1, next_attempt_at = NOW() - INTERVAL '1 second' WHERE notification_id = $1 AND channel = 'whatsapp'", [id]);
  sent.length = 0;
  await deliverDue();
  check('  but not on a channel that cannot repeat safely: it is marked unknown', sent.join() === `push:a:${id}`
    && (await rows(id)).find((item) => item.channel === 'whatsapp').status === 'unknown', sent);
  unregisterChannel('whatsapp');

  // On a host with no timer the queue books its own next look (wakeups.js).
  const booked = [];
  wakeWith(async (seconds) => { booked.push(Math.round(seconds)); });
  await pool.query("UPDATE notification_deliveries SET status = 'failed' WHERE status IN ('pending', 'sending')");
  await deliverDue();
  check('nothing waiting books no wake-up', booked.length === 0, booked);
  answer = async () => ({ ok: true });
  id = await notify(pool, event); await deliverDue();
  check('a send books only the look that covers a crash', booked.length === 1 && booked[0] === 300, booked);
  booked.length = 0;
  answer = async () => ({ ok: false, reason: 'busy' });
  id = await notify(pool, event); await deliverDue();
  check('a failure books a wake-up for the minute it is due', booked.length === 2 && Math.abs(booked[1] - RETRY_AFTER_SECONDS[0]) <= 2, booked);
  answer = async () => ({ ok: true });
  await makeDue(id); await deliverDue();
  check('  and that wake-up sends it', (await rows(id))[0].status === 'sent');
  wakeWith(async () => {});

  section('4. no longer wanted');
  const outcome = async (make, spoil) => {
    const notice = await make();
    await spoil(notice);
    sent.length = 0;
    await deliverDue();
    const item = (await rows(notice))[0];
    return { item, quiet: sent.length === 0 && item.status === 'skipped' };
  };
  let result = await outcome(() => notify(pool, event), (notice) => pool.query('UPDATE notifications SET read_at = NOW() WHERE id = $1', [notice]));
  check('already read in the app', result.quiet && result.item.last_error === 'already_read', result.item);
  result = await outcome(() => notify(pool, event), (notice) => pool.query("UPDATE notifications SET created_at = NOW() - INTERVAL '25 hours' WHERE id = $1", [notice]));
  check('a day old', result.quiet && result.item.last_error === 'expired', result.item);
  result = await outcome(() => notify(pool, event), () => pool.query("UPDATE users SET status = 'suspended' WHERE id = $1", [farmer.id]));
  check('the account was suspended', result.quiet && result.item.last_error === 'account_closed', result.item);
  await pool.query("UPDATE users SET status = 'active' WHERE id = $1", [farmer.id]);
  result = await outcome(() => notify(pool, { ...event, userId: miner.id }), async () => {});
  check('a farm notice to somebody not on the farm', result.quiet && result.item.last_error === 'no_access', result.item);
  await pool.query('INSERT INTO partner_projects (partner_id, project_id, granted_by) VALUES ($1, $2, $3)', [partner.id, projectId, directorId]);
  const toPartner = { userId: partner.id, kind: 'partner_shared', params: { project: 'ZZTEST', projectId } };
  id = await notify(pool, toPartner); await deliverDue();
  check('a partner is sent a project they hold', (await rows(id))[0].status === 'sent');
  result = await outcome(() => notify(pool, toPartner), () => pool.query('DELETE FROM partner_projects WHERE partner_id = $1', [partner.id]));
  check('  but not once the share is gone', result.quiet && result.item.last_error === 'no_access', result.item);
  unregisterChannel('push');

  section('5. the scheduler’s door');
  check('without the key it does not exist', (await call(null, 'GET', '/api/internal/deliveries')).status === 404
    && (await call(director, 'GET', '/api/internal/deliveries')).status === 404);
  if (process.env.CRON_SECRET) {
    const opened = await call(process.env.CRON_SECRET, 'GET', '/api/internal/deliveries');
    check('with it, it answers counts only', opened.status === 200 && Object.keys(opened.body).join() === 'outcomes', opened);
  }

  section('6. the farm');
  const clear = () => pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[]) OR actor_id = ANY($1::int[])', [users]);
  await clear();
  const raised = await call(hand.token, 'POST', '/api/farming/issues', { kind: 'equipment', description: 'ZZTEST the pump is broken', urgent: false });
  check('a team member raises a problem', raised.status === 201, raised.body);
  let notes = await told(farmer.id, 'farm_issue_raised');
  check('  the Farming Manager is told, with the words', notes.length === 1 && notes[0].params.reason === 'ZZTEST the pump is broken' && notes[0].link === '#/farming/problems', notes);
  check('  the Director is not, nor the person who raised it', (await told(directorId, 'farm_issue_raised')).filter((n) => n.actor_id === hand.id).length === 0 && (await told(hand.id, 'farm_issue_raised')).length === 0);
  const urgent = await call(hand.token, 'POST', '/api/farming/issues', { kind: 'animal_welfare', description: 'ZZTEST a cow cannot stand' });
  check('an urgent problem reaches the Farming Manager and the Director', urgent.status === 201 && (await told(farmer.id, 'farm_issue_urgent')).length === 1
    && (await told(directorId, 'farm_issue_urgent')).filter((n) => n.actor_id === hand.id).length === 1, urgent.body);
  check('  and nobody outside the farm', (await told(miner.id, 'farm_issue_urgent')).length === 0);
  await call(farmer.token, 'POST', `/api/farming/issues/${raised.body.id}/resolve`, { note: 'ZZTEST pump replaced' });
  notes = await told(hand.id, 'farm_issue_resolved');
  check('solved: whoever raised it is told', notes.length === 1 && notes[0].params.reason === 'ZZTEST pump replaced', notes);
  const cost = { date: new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10), amount: 12500, currency: 'RWF', scope: 'shared', category: 'other', description: 'ZZTEST rope', confirmDuplicate: true };
  const expense = await call(hand.token, 'POST', '/api/farming/expenses', cost);
  check('a team member submits a cost', expense.status === 201, expense.body);
  notes = await told(farmer.id, 'farm_expense_submitted');
  check('  the Farming Manager is asked, with the amount', notes.length === 1 && notes[0].params.count === '12,500 RWF', notes.map((n) => n.params));
  await call(farmer.token, 'POST', `/api/farming/expenses/${expense.body.id}/decision`, { approve: false, note: 'ZZTEST bring the receipt first' });
  notes = await told(hand.id, 'farm_expense_decided');
  check('  the answer and its reason go back', notes.length === 1 && notes[0].params.outcome === 'refused' && notes[0].params.reason === 'ZZTEST bring the receipt first', notes.map((n) => n.params));
  await call(farmer.token, 'POST', `/api/farming/expenses/${expense.body.id}/decision`, { approve: true });
  check('  answered once: a second answer is refused and says nothing', (await told(hand.id, 'farm_expense_decided')).length === 1);
  await call(farmer.token, 'POST', '/api/farming/expenses', { ...cost, description: 'ZZTEST nails' });
  check('the manager’s own cost asks nobody', (await told(farmer.id, 'farm_expense_submitted')).length === 1);
  await call(director, 'PUT', '/api/farming/budget/2097-03', { amountUsd: 400 });
  await call(director, 'PUT', '/api/farming/budget/2097-03', { amountUsd: 400 });
  notes = await told(farmer.id, 'farm_budget_set');
  check('the farm’s budget is told once, not again for the same figure', notes.length === 1 && notes[0].params.month === '2097-03', notes.map((n) => n.params));

  section('7. the till');
  const open = await call(cashier.token, 'POST', '/api/boutique/cash/sessions', { openingCash: 10000 });
  check('a cashier opens a till', open.status === 201, open.body);
  const short = await call(cashier.token, 'POST', `/api/boutique/cash/sessions/${open.body.id}/close`, { countedCash: 9000 });
  check('and closes it 1,000 short', short.status === 200, short.body);
  notes = await told(keeper.id, 'boutique_till_short');
  check('  the Boutique Manager and the Director are told how much', notes.length === 1 && notes[0].params.count === '1,000 RWF'
    && (await told(directorId, 'boutique_till_short')).filter((n) => n.actor_id === cashier.id).length === 1, notes.map((n) => n.params));
  check('  the cashier is not', (await told(cashier.id, 'boutique_till_short')).length === 0);
  const again = await call(cashier.token, 'POST', '/api/boutique/cash/sessions', { openingCash: 5000 });
  await call(cashier.token, 'POST', `/api/boutique/cash/sessions/${again.body.id}/close`, { countedCash: 5000 });
  check('a till that agrees tells nobody', (await told(keeper.id, 'boutique_till_short')).length === 1 && (await told(keeper.id, 'boutique_till_over')).length === 0);

  section('8. accounts and partners');
  await call(director, 'PATCH', `/api/users/${hand.id}/assignment`, { managerId: farmer.id });
  await call(director, 'PATCH', `/api/users/${hand.id}/assignment`, { managerId: farmer.id });
  check('a new reporting line tells the person, and the same one again does not', (await told(hand.id, 'account_assignment_changed')).length === 1);
  await call(director, 'PATCH', `/api/users/${miner.id}/status`, { status: 'suspended' });
  await call(director, 'PATCH', `/api/users/${miner.id}/status`, { status: 'active' });
  check('a recovered account says so', (await told(miner.id, 'account_recovered')).length === 1);
  const reset = await call(director, 'PATCH', `/api/users/${miner.id}/password`, { password: 'zz-new-password-77' });
  notes = await told(miner.id, 'account_password_reset');
  check('a reset password says so, and never says the password', reset.status === 200 && notes.length === 1 && !JSON.stringify(notes).includes('zz-new-password-77'), notes);
  const asked = await call(partner.token, 'POST', '/api/partner/comments', { body: 'ZZTEST a question', operation: 'farming' });
  const threadId = (await pool.query('SELECT id FROM partner_comments WHERE partner_id = $1 AND parent_id IS NULL ORDER BY id DESC LIMIT 1', [partner.id])).rows[0]?.id;
  const replied = await call(director, 'POST', `/api/partner-comments/${threadId}/replies`, { body: 'ZZTEST the answer' });
  notes = await told(partner.id, 'partner_reply');
  check('the Director’s private answer tells that partner', asked.status === 201 && replied.status === 201 && notes.length === 1 && notes[0].link === '#/messages', [asked.body, replied.status, notes]);
} catch (error) {
  failed += 1;
  console.error('  FAIL  the suite stopped:', error);
} finally {
  unregisterChannel('push');
  unregisterChannel('whatsapp');
  const ids = [users];
  for (const sql of [
    'DELETE FROM notifications WHERE user_id = ANY($1::int[]) OR actor_id = ANY($1::int[])',
    'DELETE FROM farm_issues WHERE raised_by = ANY($1::int[])',
    'DELETE FROM farm_expenses WHERE submitted_by = ANY($1::int[])',
    'DELETE FROM farm_audit WHERE actor_id = ANY($1::int[])',
    'DELETE FROM boutique_cash_movements WHERE session_id IN (SELECT id FROM boutique_cash_sessions WHERE opened_by = ANY($1::int[]))',
    'DELETE FROM boutique_cash_sessions WHERE opened_by = ANY($1::int[])',
    'DELETE FROM boutique_audit WHERE actor_id = ANY($1::int[])',
    'DELETE FROM partner_comments WHERE partner_id = ANY($1::int[])',
    'DELETE FROM organization_history WHERE subject_user_id = ANY($1::int[])'
  ]) await pool.query(sql, ids).catch((error) => console.error('  cleanup:', error.message));
  await pool.query("DELETE FROM farm_budgets WHERE month = '2097-03-01'");
  await pool.query("DELETE FROM farm_audit WHERE details->>'month' = '2097-03'");
  if (projectId) await removeProject('farming').catch((error) => console.error('  cleanup:', error.message));
  await pool.query('UPDATE users SET manager_id = NULL WHERE id = ANY($1::int[])', ids);
  await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', ids).catch((error) => console.error('  cleanup:', error.message));
  await pool.end();
}

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);

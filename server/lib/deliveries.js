// The delivery queue: carrying a notification outside the app.
//
// `notify()` (notifications.js) is still the only place a notification is
// written. In the same statement's transaction it calls `enqueue` here, which
// writes one `notification_deliveries` row per channel and device. Nothing is
// sent at that moment: the change may still roll back, and then the rows go
// with it. Sending happens in `deliverDue`, which runs
//   1. right after the request that wrote the rows has answered,
//   2. when something is due later: every minute on an ordinary host (a timer),
//      at a booked minute on Vercel (wakeups.js),
//   3. at most once a minute while somebody has the app open, and
//   4. once a day on Vercel (its cron calls GET /api/internal/deliveries).
// 1 makes it quick; the others pick up retries and anything a dead process left.
//
// NEVER TWICE, NEVER LOST. A worker claims rows with FOR UPDATE SKIP LOCKED and
// a lease, so two workers cannot hold one row. A worker that dies leaves the
// lease to run out and the row is claimed again -- except on a channel that
// cannot repeat a send safely (`resendAfterCrash: false`), where it becomes
// 'unknown': a missing WhatsApp message is read in the app, a double one is spam
// that costs money. Every result is written only if the row still carries this
// worker's attempt number.
//
// A CHANNEL registers an adapter:
//   ready()                         its settings are present; otherwise nothing is queued for it
//   targets(db, userId, kind)       the destinations to queue ([] when the person does not want it)
//   resendAfterCrash                see above
//   send({ delivery, notification, user })
//                                   { ok: true, providerId? }
//                                   { ok: false, reason, permanent?, skip?, unknown? }
// With no channel ready -- every local run and test database -- this module
// writes and sends nothing at all.

import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { waitUntil } from '@vercel/functions';
import { pool } from '../db/database.js';
import { operationsSql, withinScope } from './http.js';
import { refreshEmailStatuses } from './email.js';
import { FARM_OPERATION, RETAIL_OPERATION } from '../../shared/businessOperations.js';

// Waits after the 1st, 2nd ... attempt. The sixth failure is the last.
export const RETRY_AFTER_SECONDS = [60, 300, 1800, 7200, 43200];
export const MAX_ATTEMPTS = RETRY_AFTER_SECONDS.length + 1;
// Yesterday's news is not worth waking a phone for; it is under the bell.
const EXPIRES_AFTER_HOURS = 24;
const LEASE_SECONDS = 300;
const BATCH = 10;
const SEND_TIMEOUT_MS = 10000;
// A serverless function is stopped at 30 seconds; a run stops starting batches
// well before that.
const RUN_BUDGET_MS = 15000;

const channels = new Map();
export function registerChannel(name, adapter) { channels.set(name, adapter); }
export function unregisterChannel(name) { channels.delete(name); }
// Whether notifications really go out by this channel: its sender is written and
// its settings are present. Being able to confirm an address is not enough.
export const channelSends = (name) => Boolean(channels.get(name)?.ready());
// How this host is woken later (channels.js gives it Vercel's); by default it is
// not, because the timer of an ordinary host needs no booking.
let bookWake = async () => {};
export function wakeWith(book) { bookWake = book; }
const readyChannels = () => [...channels].filter(([, adapter]) => adapter.ready());

// ---- writing the queue ------------------------------------------------------------

const requestStore = new AsyncLocalStorage();

// Called by notify() with the client of the transaction that wrote the notice.
export async function enqueue(db, { notificationId, userId, kind }) {
  let queued = 0;
  for (const [channel, adapter] of readyChannels()) {
    for (const destination of await adapter.targets(db, userId, kind)) {
      const inserted = await db.query(
        `INSERT INTO notification_deliveries (notification_id, channel, destination)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [notificationId, channel, String(destination)]
      );
      queued += inserted.rowCount;
    }
  }
  if (queued) requestStore.getStore()?.sendAfterwards();
  return queued;
}

function inBackground(job) {
  const quiet = Promise.resolve(job).catch((error) => console.error('Notification delivery run failed:', error.message));
  try {
    // Keeps a serverless function alive past its response; elsewhere the
    // promise simply runs on its own.
    waitUntil(quiet);
  } catch { /* no request context */ }
  return quiet;
}

// Express middleware. A request that queues something gets a delivery run once
// its response is out, by which time its transaction has ended either way.
export function deliverAfterResponse(req, res, next) {
  let wanted = false;
  const sendAfterwards = () => {
    if (wanted) return;
    wanted = true;
    inBackground(new Promise((resolve) => { res.once('close', resolve); }).then(() => deliverDue()));
  };
  requestStore.run({ sendAfterwards }, next);
}

let lastSweep = 0;
// The retry of a phone that was off must not wait for somebody to save
// something. Called from the bell's own refresh; at most once a minute.
export function sweepSoon() {
  if (Date.now() - lastSweep < 60000 || !readyChannels().length) return;
  lastSweep = Date.now();
  inBackground(deliverDue());
}

export function startDeliveryTimer() {
  const timer = setInterval(() => { inBackground(deliverDue()); }, 60000);
  timer.unref?.();
  return timer;
}

// ---- sending it ----------------------------------------------------------------------

async function claim(names) {
  const unsafe = readyChannels().filter(([, adapter]) => adapter.resendAfterCrash === false).map(([name]) => name);
  if (unsafe.length) {
    await pool.query(
      `UPDATE notification_deliveries SET status = 'unknown', last_error = 'interrupted', updated_at = NOW()
        WHERE status = 'sending' AND next_attempt_at <= NOW() AND channel = ANY($1::text[])`,
      [unsafe]
    );
  }
  const claimed = await pool.query(
    `UPDATE notification_deliveries SET status = 'sending', attempts = attempts + 1,
            next_attempt_at = NOW() + make_interval(secs => $3), updated_at = NOW()
      WHERE id IN (
        SELECT id FROM notification_deliveries
         WHERE status IN ('pending', 'sending') AND next_attempt_at <= NOW() AND channel = ANY($1::text[])
         ORDER BY next_attempt_at, id LIMIT $2 FOR UPDATE SKIP LOCKED)
      RETURNING *`,
    [names, BATCH, LEASE_SECONDS]
  );
  return claimed.rows;
}

// The result is written only by the worker that still holds the row: one whose
// lease ran out and whose row was claimed again must not overwrite the newer
// attempt.
async function settle(delivery, status, { reason = '', providerId = '', retryIn = null } = {}) {
  await pool.query(
    `UPDATE notification_deliveries
        SET status = $3::varchar, last_error = $4, provider_id = CASE WHEN $5::varchar = '' THEN provider_id ELSE $5::varchar END,
            sent_at = CASE WHEN $3::varchar = 'sent' THEN NOW() ELSE sent_at END,
            next_attempt_at = CASE WHEN $6::int IS NULL THEN next_attempt_at ELSE NOW() + make_interval(secs => $6::int) END,
            updated_at = NOW()
      WHERE id = $1 AND attempts = $2 AND status = 'sending'`,
    [delivery.id, delivery.attempts, status, String(reason).slice(0, 80), String(providerId || '').slice(0, 255), retryIn]
  );
  return status;
}

async function readContext(notificationId) {
  const found = await pool.query(
    `SELECT n.id, n.user_id, n.kind, n.params, n.link, n.plan_id, n.activity_id, n.actor_name, n.read_at, n.created_at,
            n.created_at < NOW() - make_interval(hours => $2) AS expired,
            u.name AS user_name, u.role, u.status AS user_status, u.sector AS user_sector, u.covers_all_sectors,
            ${operationsSql('u')} AS operations,
            COALESCE(p.sector, a.sector) AS record_sector, p.manager_id AS plan_manager,
            a.assigned_to, a.created_by, a.approval_required_from, a.completion_checker_id
       FROM notifications n JOIN users u ON u.id = n.user_id
       LEFT JOIN monthly_plans p ON p.id = n.plan_id
       LEFT JOIN activities a ON a.id = n.activity_id
      WHERE n.id = $1`,
    [notificationId, EXPIRES_AFTER_HOURS]
  );
  const row = found.rows[0];
  if (!row) return null;
  return {
    notification: {
      id: row.id, kind: row.kind, params: row.params || {}, link: row.link || '', planId: row.plan_id,
      activityId: row.activity_id, actorName: row.actor_name || '', read: Boolean(row.read_at), expired: row.expired,
      sector: row.record_sector
    },
    user: {
      id: row.user_id, name: row.user_name, role: row.role, status: row.user_status, sector: row.user_sector,
      coversAllSectors: Boolean(row.covers_all_sectors), operations: row.operations || []
    },
    people: [row.plan_manager, row.assigned_to, row.created_by, row.approval_required_from, row.completion_checker_id].filter(Boolean).map(Number)
  };
}

// Is it still this person's business? Hours can pass between the event and a
// retry, and in between they may have been moved, suspended or lost a project.
async function noLongerWanted({ notification, user, people }) {
  if (user.status !== 'active') return 'account_closed';
  if (notification.read) return 'already_read';
  if (notification.expired) return 'expired';
  if (user.role === 'partner') {
    const projectId = notification.params.projectId;
    if (!projectId) return null;
    const shared = await pool.query('SELECT 1 FROM partner_projects WHERE partner_id = $1 AND project_id = $2', [user.id, projectId]);
    return shared.rowCount ? null : 'no_access';
  }
  if (people.includes(Number(user.id))) return null;
  const sector = notification.sector
    || (notification.kind.startsWith('farm_') ? FARM_OPERATION : notification.kind.startsWith('boutique_') ? RETAIL_OPERATION : null);
  return sector && !withinScope(user, sector) ? 'no_access' : null;
}

async function attempt(delivery) {
  const adapter = channels.get(delivery.channel);
  // Only a lease that ran out on the last attempt gets here.
  if (delivery.attempts > MAX_ATTEMPTS) return settle(delivery, 'failed', { reason: 'interrupted' });
  let result;
  let timer;
  try {
    const context = await readContext(delivery.notification_id);
    if (!context) return settle(delivery, 'skipped', { reason: 'gone' });
    const refusal = await noLongerWanted(context);
    if (refusal) return settle(delivery, 'skipped', { reason: refusal });
    result = await Promise.race([
      adapter.send({ delivery, notification: context.notification, user: context.user }),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, reason: 'timeout', unknown: true }), SEND_TIMEOUT_MS); })
    ]);
  } catch (error) {
    // The code only: a provider's message can repeat the address it refused.
    console.error(`Delivery ${delivery.id} (${delivery.channel}) failed: ${error.code || error.name}`);
    result = { ok: false, reason: error.code || 'error' };
  } finally {
    clearTimeout(timer);
  }
  if (result.ok) return settle(delivery, 'sent', { providerId: result.providerId });
  if (result.skip) return settle(delivery, 'skipped', { reason: result.reason });
  if (result.unknown && adapter.resendAfterCrash === false) return settle(delivery, 'unknown', { reason: result.reason });
  if (result.permanent || delivery.attempts >= MAX_ATTEMPTS) return settle(delivery, 'failed', { reason: result.reason });
  return settle(delivery, 'pending', { reason: result.reason, retryIn: RETRY_AFTER_SECONDS[delivery.attempts - 1] });
}

// Sends everything that is due, in small batches, and counts what happened.
// No database connection is held while a provider is being waited for: on a
// serverless host this process has exactly one.
export async function deliverDue() {
  const counts = {};
  const names = readyChannels().map(([name]) => name);
  if (!names.length) return counts;
  const stopAt = Date.now() + RUN_BUDGET_MS;
  while (Date.now() < stopAt) {
    const rows = await claim(names);
    if (!rows.length) break;
    // Booked beside the sending: if this process dies half way, somebody comes
    // back when the lease has run out.
    const [outcomes] = await Promise.all([Promise.all(rows.map(attempt)), bookWake(LEASE_SECONDS)]);
    for (const outcome of outcomes) counts[outcome] = (counts[outcome] || 0) + 1;
  }
  // Whatever is left -- a retry, another worker's lease, more than one run could
  // send -- is due at a known time, and that is when to come back.
  const next = await pool.query(
    `SELECT EXTRACT(EPOCH FROM MIN(next_attempt_at) - NOW())::float AS seconds FROM notification_deliveries
      WHERE status IN ('pending', 'sending') AND channel = ANY($1::text[])`,
    [names]
  );
  if (next.rows[0].seconds !== null) await bookWake(next.rows[0].seconds);
  // What became of the emails Resend took: a run is the one moment this host
  // is awake with time to ask. Failing to ask is never a failed run.
  if (Date.now() < stopAt) await refreshEmailStatuses().catch((error) => console.error(`Email status check failed: ${error.code || error.name}`));
  return counts;
}

// GET /api/internal/deliveries, for the scheduler. There is no account behind
// it: the key is CRON_SECRET, compared in constant time, and without one set
// the route does not exist. It answers counts and nothing about anybody.
export async function scheduledRun(req, res) {
  const secret = process.env.CRON_SECRET || '';
  const digest = (value) => crypto.createHash('sha256').update(value).digest();
  const given = String(req.headers.authorization || '');
  if (secret.length < 16 || !crypto.timingSafeEqual(digest(given), digest(`Bearer ${secret}`))) {
    return res.status(404).json({ message: 'Endpoint not found.' });
  }
  return res.json({ outcomes: await deliverDue() });
}

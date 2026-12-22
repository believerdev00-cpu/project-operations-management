// The evening summary: once a day, the Director and the General Manager are
// told how many of the month's plans had their day recorded -- on WhatsApp,
// and under the bell.
//
// Asked for by the Director on 22 Dec 2026 ("WhatsApp working by itself, the
// daily progress"). It is a `daily_summary` notification like any other, so it
// goes through notify() and the delivery queue: the WhatsApp template
// `pms_daily_progress`, retries, the record of what Meta did with it, the
// person's own choices (WhatsApp switched on, a proven number, the `reports`
// topic). shared/notificationRules.js keeps it off email and push: one more
// email a day is noise, and the bell has it anyway.
//
// WHAT IT SAYS: two counts -- plans with a day recorded today, plans active this
// month. No money, no names, no project: WhatsApp is read on a locked phone.
//
// SWITCHED OFF until WhatsApp is set up (`whatsappConfigured`), and by
// DAILY_SUMMARY=off at any time. Once a day per person whatever runs it:
// the notification's event key is the date, so a cron and a timer that both
// fire, or a retried cron, tell nobody twice.
//
// WHEN: at DAILY_SUMMARY_HOUR (default 18) in Kigali. On Vercel the cron in
// vercel.json calls GET /api/internal/daily-summary at 16:00 UTC (Hobby fires
// some time in that hour); under `npm start` a timer looks every minute.

import crypto from 'node:crypto';
import { pool, safeRollback } from '../db/database.js';
import { notify } from './notifications.js';
import { deliverDue } from './deliveries.js';
import { whatsappConfigured } from './whatsapp.js';

const TIMEZONE = process.env.DAILY_SUMMARY_TIMEZONE || 'Africa/Kigali';
export const summaryHour = () => {
  const hour = Number(process.env.DAILY_SUMMARY_HOUR ?? 18);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 18;
};
export const summaryEnabled = () => whatsappConfigured() && process.env.DAILY_SUMMARY !== 'off';

// The date and hour in Kigali: a day recorded at 00:30 there belongs to that day.
export function localClock(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23'
  }).formatToParts(now).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

// The two counts. A plan is active when it is this month's and still being
// worked (not Draft, not Closed); recorded when it has a day dated today.
export async function dailyProgress(db, date) {
  const found = await db.query(
    `SELECT COUNT(*)::int AS plans,
            COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM plan_daily_reports r
                                            WHERE r.plan_id = p.id AND r.report_date = $1::date))::int AS recorded
       FROM monthly_plans p
      WHERE date_trunc('month', p.month::date) = date_trunc('month', $1::date)
        AND p.status IN ('Confirmed', 'In Progress', 'Completed')`,
    [date]
  );
  const days = await db.query('SELECT COUNT(*)::int AS days FROM plan_daily_reports WHERE report_date = $1::date', [date]);
  return { date, plans: found.rows[0].plans, recorded: found.rows[0].recorded, days: days.rows[0].days };
}

// Tells every active Director and General Manager once for `date`. Answers
// what it did, and nothing about anybody.
export async function sendDailySummary({ now = new Date(), force = false } = {}) {
  if (!summaryEnabled()) return { sent: 0, skipped: 'disabled' };
  const { date, hour } = localClock(now);
  if (!force && hour < summaryHour()) return { sent: 0, skipped: 'too_early' };
  const client = await pool.connect();
  let told = 0;
  let progress;
  try {
    await client.query('BEGIN');
    progress = await dailyProgress(client, date);
    const people = await client.query(
      "SELECT id FROM users WHERE role IN ('super-admin', 'general-manager') AND status = 'active' ORDER BY id"
    );
    for (const { id } of people.rows) {
      const written = await notify(client, {
        userId: id, kind: 'daily_summary', params: progress, link: '#/', eventKey: `daily_summary:${date}`
      });
      if (written) told += 1;
    }
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  if (told) await deliverDue();
  return { sent: told, date, plans: progress.plans, recorded: progress.recorded };
}

// GET /api/internal/daily-summary, for the scheduler: the key is CRON_SECRET,
// compared in constant time, and without one the route does not exist.
export async function scheduledSummary(req, res) {
  const secret = process.env.CRON_SECRET || '';
  const digest = (value) => crypto.createHash('sha256').update(value).digest();
  if (secret.length < 16 || !crypto.timingSafeEqual(digest(String(req.headers.authorization || '')), digest(`Bearer ${secret}`))) {
    return res.status(404).json({ message: 'Endpoint not found.' });
  }
  return res.json(await sendDailySummary());
}

// Under `npm start`: looks every minute, sends once the hour has come.
export function startSummaryTimer() {
  const timer = setInterval(() => {
    sendDailySummary().catch((error) => console.error(`Daily summary failed: ${error.code || error.name}`));
  }, 60000);
  timer.unref?.();
  return timer;
}

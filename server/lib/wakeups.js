// Waking the delivery queue later, on a host with no process of its own.
//
// Under `npm start` a timer looks at the queue every minute. On Vercel nothing
// runs between requests, and the Hobby plan's cron runs once a day, so a retry
// due in five minutes would wait until somebody opened the app. Instead the run
// that leaves something for later books its own wake-up: one Vercel Queues
// message, delayed until the minute it is due, whose consumer
// (api/deliveries-wake.js) runs `deliverDue` again.
//
// WHY NOT A CLOCK EVERY MINUTE. It would also keep the database awake day and
// night, and Neon's free allowance is counted in hours awake. With nothing to
// retry, nothing is booked and nothing wakes.
//
// The message is empty: what to send, and whether it is still wanted, is read
// from the database when it arrives. So one that is lost, late or delivered twice
// can never send anything twice. If booking fails the retry is still in the
// table, and the next request, the bell's refresh or the daily cron finds it.
//
// `QueueClient`, not `Queue`: the newer client's "follow" routing is refused on
// this project (403, "Vqs-Routing: follow is not enabled for this project"). A
// wake-up is answered by the deployment that booked it, also after a newer one
// has gone live; both read the same rows.

import { QueueClient } from '@vercel/queue';

export const WAKE_TOPIC = 'notification-wake';
const SEND_LIMIT_MS = 3000;

// One wake-up per minute is enough however many rows are due in it: the target is
// rounded up to a whole minute and names the message, so two runs asking for the
// same minute book it once.
export function wakePlan(seconds, now = Date.now()) {
  const minute = Math.ceil((now + Math.max(0, seconds) * 1000) / 60000);
  // Two seconds past it, so that a small difference between this clock and the
  // database's does not wake it just too early.
  const delaySeconds = Math.ceil((minute * 60000 - now) / 1000) + 2;
  return { idempotencyKey: `wake-${minute}`, delaySeconds, retentionSeconds: delaySeconds + 3600 };
}

export const wakeupsReady = (env = process.env) => env.VERCEL === '1' && env.VERCEL_ENV === 'production';

let queue = null;
const booked = new Set();

export async function bookWake(seconds) {
  if (!wakeupsReady()) return false;
  const plan = wakePlan(seconds);
  if (booked.has(plan.idempotencyKey)) return true;
  let timer;
  try {
    queue ||= new QueueClient();
    await Promise.race([
      queue.send(WAKE_TOPIC, {}, plan),
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { name: 'Timeout' })), SEND_LIMIT_MS); })
    ]);
    if (booked.size > 200) booked.clear();
    booked.add(plan.idempotencyKey);
    return true;
  } catch (error) {
    // The queue service's own words: they name a setting, never a person.
    console.error(`A notification retry could not be booked: ${error.name} ${String(error.message).slice(0, 200)}`);
    return false;
  } finally {
    clearTimeout(timer);
  }
}

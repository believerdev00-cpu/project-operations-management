// A booked wake-up has arrived (server/lib/wakeups.js): send whatever is due.
//
// Its trigger in vercel.json makes this function private: only Vercel Queues can
// call it. A run that throws (the database did not answer) is repeated a minute
// later, five times at most; after that the rows still wait in the table for the
// next run.

import { QueueClient } from '@vercel/queue';
import { deliverDue } from '../server/lib/deliveries.js';
import '../server/lib/channels.js';

export default new QueueClient().handleNodeCallback(async () => {
  const outcomes = await deliverDue();
  console.log('Notification wake-up:', JSON.stringify(outcomes));
}, { retry: (error, metadata) => (metadata.deliveryCount >= 5 ? { acknowledge: true } : { afterSeconds: 60 }) });

// The ways a notification leaves the app, registered once for every process that
// sends: the API (server/index.js) and the queue's consumer on Vercel
// (api/deliveries-wake.js). Each channel does nothing until its settings are
// present -- push: the VAPID keys; email: RESEND_API_KEY and EMAIL_FROM.

import { registerChannel, wakeWith } from './deliveries.js';
import { emailChannel } from './emailChannel.js';
import { pushChannel } from './push.js';
import { bookWake } from './wakeups.js';

registerChannel('push', pushChannel);
registerChannel('email', emailChannel);
wakeWith(bookWake);

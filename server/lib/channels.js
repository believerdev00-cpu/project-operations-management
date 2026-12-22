// The ways a notification leaves the app, registered once for every process that
// sends: the API (server/index.js) and the queue's consumer on Vercel
// (api/deliveries-wake.js). Each channel does nothing until its settings are
// present -- push: the VAPID keys; email: RESEND_API_KEY and EMAIL_FROM;
// WhatsApp: WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.

import { registerChannel, wakeWith } from './deliveries.js';
import { emailChannel } from './emailChannel.js';
import { pushChannel } from './push.js';
import { whatsappChannel } from './whatsapp.js';
import { bookWake } from './wakeups.js';

registerChannel('push', pushChannel);
registerChannel('email', emailChannel);
registerChannel('whatsapp', whatsappChannel);
wakeWith(bookWake);

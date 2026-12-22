// What leaves the app: the delivery queue behind `notify()`.
//
// A notification (monthlySchema.js) is the fact that somebody was told
// something; it is always readable under the bell. A DELIVERY is one attempt to
// also carry it outside -- to one phone, one inbox, one WhatsApp number. It is
// written in the same transaction as the notification, so a change that rolls
// back never sends anything, and it stays afterwards as the record of what
// happened to it (server/lib/deliveries.js does the sending).
//
// No address is kept here. `destination` is the id of a device for web push and
// empty for the channels that have one address per person: the address is read
// from the account when the message is sent, so a corrected email is used and a
// queue row never carries a phone number.

export const DELIVERY_CHANNELS = ['push', 'email', 'whatsapp'];

// pending    waiting for its (next) attempt
// sending    claimed by a worker until next_attempt_at, its lease
// sent       the provider took it
// delivered  the provider reported it arrived (WhatsApp, email webhooks)
// failed     given up: a permanent refusal, or every retry used
// skipped    no longer wanted: read already, switched off, account closed
// unknown    the worker died mid-send on a channel that cannot be repeated safely
export const DELIVERY_STATUSES = ['pending', 'sending', 'sent', 'delivered', 'failed', 'skipped', 'unknown'];

const list = (values) => values.map((value) => `'${value}'`).join(', ');

const statements = [
  // One event tells one person once. Callers that can name their event pass a
  // key; a second notice with the same key for the same person is not written.
  'ALTER TABLE notifications ADD COLUMN IF NOT EXISTS event_key VARCHAR(160)',
  `CREATE UNIQUE INDEX IF NOT EXISTS notifications_event_once
     ON notifications(user_id, event_key) WHERE event_key IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS notification_deliveries (
     id BIGSERIAL PRIMARY KEY,
     notification_id INTEGER NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
     channel VARCHAR(20) NOT NULL,
     destination VARCHAR(40) NOT NULL DEFAULT '',
     status VARCHAR(20) NOT NULL DEFAULT 'pending',
     attempts INTEGER NOT NULL DEFAULT 0,
     next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     provider_id VARCHAR(255) NOT NULL DEFAULT '',
     -- A short code, never the provider's own text: that can carry an address.
     last_error VARCHAR(80) NOT NULL DEFAULT '',
     sent_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     UNIQUE (notification_id, channel, destination)
   )`,
  'ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_channel_check',
  `ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_channel_check
     CHECK (channel IN (${list(DELIVERY_CHANNELS)}))`,
  'ALTER TABLE notification_deliveries DROP CONSTRAINT IF EXISTS notification_deliveries_status_check',
  `ALTER TABLE notification_deliveries ADD CONSTRAINT notification_deliveries_status_check
     CHECK (status IN (${list(DELIVERY_STATUSES)}))`,
  `CREATE INDEX IF NOT EXISTS notification_deliveries_due_idx
     ON notification_deliveries(next_attempt_at) WHERE status IN ('pending', 'sending')`,

  // ---- what each person chose ------------------------------------------------
  // The language they last used, so a message reads the way the app does.
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS language VARCHAR(5)',
  // An address counts only once its owner has proved it is theirs: a mistyped
  // number would otherwise send the organisation's business to a stranger.
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ',
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(20)',
  'ALTER TABLE users ADD COLUMN IF NOT EXISTS phone_verified_at TIMESTAMPTZ',
  // No row, or a NULL, means the defaults in shared/notificationRules.js.
  `CREATE TABLE IF NOT EXISTS notification_settings (
     user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     push BOOLEAN,
     email BOOLEAN,
     whatsapp BOOLEAN,
     topics JSONB NOT NULL DEFAULT '{}'::jsonb,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  // The six-digit code that proves an address. One live code per person and
  // channel; only a keyed hash of it is kept.
  `CREATE TABLE IF NOT EXISTS contact_confirmations (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     channel VARCHAR(20) NOT NULL CHECK (channel IN ('email', 'whatsapp')),
     address VARCHAR(255) NOT NULL,
     code_hash CHAR(64) NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     expires_at TIMESTAMPTZ NOT NULL,
     -- How many codes were asked for since window_start: a code is a message to
     -- an address nobody has proved yet, so it is rationed.
     codes INTEGER NOT NULL DEFAULT 1,
     window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     PRIMARY KEY (user_id, channel)
   )`,

  // ---- what became of each email -------------------------------------------------
  // Resend answering 200 means it TOOK the email, not that the inbox did. On
  // 22 Dec 2026 the Director's confirmation code was accepted and never arrived,
  // and nothing in the app could say where it went: the id Resend answered was
  // thrown away. One row per email the app asked Resend to send -- a code, an
  // invitation, a notice -- with that id and the last thing Resend reported
  // about it (`last_event`: sent, delivered, bounced, complained, suppressed,
  // failed, delivery_delayed ...), asked again by `refreshEmailStatuses`
  // (email.js) until it is final. No address and no text: `user_id` says whose
  // it was, the address is on the account, the content was a code or a topic.
  `CREATE TABLE IF NOT EXISTS email_sends (
     id BIGSERIAL PRIMARY KEY,
     purpose VARCHAR(20) NOT NULL CHECK (purpose IN ('code', 'invitation', 'notice')),
     user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     delivery_id BIGINT REFERENCES notification_deliveries(id) ON DELETE SET NULL,
     accepted BOOLEAN NOT NULL,
     http_status INTEGER NOT NULL DEFAULT 0,
     -- Resend's error name or our reason (timeout, unreachable): never its message.
     error VARCHAR(80) NOT NULL DEFAULT '',
     provider_id VARCHAR(255) NOT NULL DEFAULT '',
     last_event VARCHAR(40) NOT NULL DEFAULT '',
     last_event_at TIMESTAMPTZ,
     checks INTEGER NOT NULL DEFAULT 0,
     checked_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  'CREATE INDEX IF NOT EXISTS email_sends_recent_idx ON email_sends(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS email_sends_user_idx ON email_sends(user_id, purpose, created_at DESC)',

  // ---- what became of each WhatsApp message ------------------------------------
  // The same idea for WhatsApp (server/lib/whatsapp.js): one row per message
  // asked of Meta, with its id (wamid) and the last status Meta's webhook
  // reported -- sent, delivered, read, failed -- or `refused` (Meta answered an
  // error) / `unknown` (no answer in time: never sent again). The webhook only
  // moves a row forward, found by `provider_id`. No number and no text.
  `CREATE TABLE IF NOT EXISTS whatsapp_messages (
     id BIGSERIAL PRIMARY KEY,
     purpose VARCHAR(20) NOT NULL CHECK (purpose IN ('code', 'notice')),
     user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
     delivery_id BIGINT REFERENCES notification_deliveries(id) ON DELETE SET NULL,
     template VARCHAR(80) NOT NULL DEFAULT '',
     accepted BOOLEAN NOT NULL,
     http_status INTEGER NOT NULL DEFAULT 0,
     error VARCHAR(80) NOT NULL DEFAULT '',
     provider_id VARCHAR(255) NOT NULL DEFAULT '',
     last_event VARCHAR(20) NOT NULL DEFAULT '',
     last_event_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_messages_provider_idx
     ON whatsapp_messages(provider_id) WHERE provider_id <> ''`,
  'CREATE INDEX IF NOT EXISTS whatsapp_messages_recent_idx ON whatsapp_messages(created_at DESC)',
  'CREATE INDEX IF NOT EXISTS whatsapp_messages_user_idx ON whatsapp_messages(user_id, purpose, created_at DESC)',

  // ---- web push --------------------------------------------------------------
  // One row per browser that said yes. An endpoint is one browser, so it belongs
  // to one person at a time: whoever signed in on it last.
  `CREATE TABLE IF NOT EXISTS push_devices (
     id SERIAL PRIMARY KEY,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     endpoint TEXT NOT NULL UNIQUE,
     p256dh VARCHAR(120) NOT NULL,
     auth VARCHAR(40) NOT NULL,
     last_sent_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  'CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices(user_id)'
];

export async function migrateNotificationModule(pool) {
  for (const statement of statements) await pool.query(statement);
}

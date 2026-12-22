// Which notifications leave the app, on which channel, for whom by default.
//
// Read by the API (what to queue) and by the settings screen (what can be
// switched off). The bell is not in here: it always shows everything.
//
// A person chooses channels and TOPICS, not the forty-odd kinds one by one.
// Every kind belongs to exactly one topic; a kind with no topic never leaves the
// app, and tests/notification-settings.test.mjs fails until it is given one.

export const TOPICS = ['decisions', 'work', 'reports', 'problems', 'messages', 'account', 'daily'];

const KINDS = {
  // Money asked for and answered, and requests waiting for a yes or a no.
  decisions: ['approval_requested', 'approval_decided', 'budget_change_requested', 'budget_change_decided', 'week_requested', 'week_decided',
    'boutique_approval_requested', 'boutique_approval_decided', 'farm_expense_submitted', 'farm_expense_decided', 'farm_budget_set'],
  work: ['plan_assigned', 'plan_changed', 'change_requested', 'work_submitted', 'work_to_check', 'work_approved', 'work_returned',
    'work_assigned', 'work_handed_over', 'team_added', 'day_removed'],
  reports: ['daily_summary', 'report_submitted', 'report_accepted', 'report_returned', 'boutique_report_submitted', 'boutique_submission_decided', 'farm_daily_report'],
  problems: ['farm_issue_raised', 'farm_issue_urgent', 'farm_issue_resolved', 'boutique_issue_raised', 'boutique_low_stock',
    'boutique_till_short', 'boutique_till_over'],
  messages: ['partner_comment', 'project_comment', 'partner_reply', 'partner_shared'],
  account: ['account_assignment_changed', 'account_password_reset', 'account_recovered'],
  // Every day every manager writes: worth a glance under the bell, not a phone
  // that rings all afternoon.
  daily: ['day_recorded', 'day_corrected']
};

const TOPIC_OF = new Map(Object.entries(KINDS).flatMap(([topic, kinds]) => kinds.map((kind) => [kind, topic])));
export const topicOf = (kind) => TOPIC_OF.get(kind) || null;

// WhatsApp costs money per message and is the most intrusive: only what waits
// on somebody, the answer to a money request, and an urgent farm problem.
// The evening summary (daily_summary) is the one routine message on it: the
// Director asked for the day's progress on WhatsApp, once a day.
const WHATSAPP_KINDS = new Set(['daily_summary', 'farm_issue_urgent', 'week_requested', 'week_decided', 'budget_change_requested', 'budget_change_decided',
  'approval_requested', 'boutique_approval_requested', 'farm_expense_submitted']);

// A browser is sent notifications for this many days after its owner last used
// the app on it while signed in. A session lasts twelve hours and ends without a
// word to the server, so this is what stops a phone that was lost, lent or put
// away. Ending it with the session itself would silence everybody by the evening.
export const DEVICE_DAYS = 7;

// WhatsApp is off until the person says yes: that yes is also the consent its
// rules ask for.
export const CHANNEL_DEFAULTS = { push: true, email: true, whatsapp: false };

export function topicDefault(topic, role) {
  return topic !== 'daily' || role !== 'super-admin';
}

// `settings` is a notification_settings row, or nothing for somebody who never
// opened the screen.
export function channelOn(settings, channel) {
  return settings?.[channel] ?? CHANNEL_DEFAULTS[channel];
}
export function topicOn(settings, topic, role) {
  return settings?.topics?.[topic] ?? topicDefault(topic, role);
}

export function wantsDelivery({ settings, role, channel, kind }) {
  const topic = topicOf(kind);
  if (!topic || !channelOn(settings, channel) || !topicOn(settings, topic, role)) return false;
  // The evening summary is for WhatsApp and the bell: a daily email or push on
  // top of it would be the same news three times.
  if (kind === 'daily_summary') return channel === 'whatsapp';
  if (channel === 'whatsapp') return WHATSAPP_KINDS.has(kind);
  if (channel === 'email') return topic !== 'daily';
  return true;
}

// A phone number as WhatsApp needs it, or null. A Rwandan number typed the way
// people say it (078...) gets its country code; any other country is typed
// with its own.
export function normalisePhone(value) {
  let phone = String(value || '').replace(/[\s().-]/g, '');
  if (/^07[2389]\d{7}$/.test(phone)) phone = `+250${phone.slice(1)}`;
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  return /^\+[1-9]\d{7,14}$/.test(phone) ? phone : null;
}

export function normaliseEmail(value) {
  const email = String(value || '').trim();
  return email.length <= 255 && /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;".]+$/.test(email) ? email : null;
}

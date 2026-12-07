// A notification as an email, besides the bell.
//
// WHO. The person the notification is for, when their account is active, has
// an email address, and has not switched these emails off (users.
// email_notifications, from their own account menu). Nobody else.
//
// WHAT. The same sentence the bell shows (shared/noticeSentence.js), in the
// language the person last chose in the app (users.language), with a link to
// the record when APP_URL is set. Every value is escaped for the HTML part.
//
// WHEN. Never on the request's path: `notify` hands the notification id here
// and returns at once. The email is sent only once the notification row can be
// read from the pool -- that is, once the transaction that wrote it committed
// -- so a change that was rolled back never sends an email about itself. On
// Vercel the work is kept alive past the response with waitUntil; on a normal
// server it simply runs in the background. Every failure is logged and
// swallowed: an email that could not be sent never undoes or delays anything.
//
// Without RESEND_API_KEY and EMAIL_FROM nothing is sent at all (email.js), so
// local runs and the test database never mail anybody.

import { waitUntil } from '@vercel/functions';
import { pool } from '../db/database.js';
import { emailConfigured, escapeHtml, sendEmail } from './email.js';
import { noticeSentence } from '../../shared/noticeSentence.js';
import { fill, knownLanguage, translate } from '../../shared/strings.js';

const SUBJECT_LENGTH = 110;
// How long to wait for the writing transaction to commit before giving up.
const COMMIT_WAITS_MS = [300, 700, 1500, 3000, 6000];

// The address people know, without a trailing slash, or '' when not set.
export function appBaseUrl(env = process.env) {
  return String(env.APP_URL || '').trim().replace(/\/+$/, '');
}

// Pure: the email for one notification. `notice` is a notifications row as
// mapNotification returns it (kind, params, link, actorName).
export function buildNotificationEmail({ notice, name = '', language = 'en', appUrl = '' }) {
  const lang = knownLanguage(language);
  const say = (key, values) => fill(translate(lang, key), values);
  const sentence = noticeSentence(notice, null, lang);
  const link = appUrl ? `${appUrl}/${String(notice.link || '').replace(/^\/+/, '')}` : '';
  const subject = sentence.length > SUBJECT_LENGTH ? `${sentence.slice(0, SUBJECT_LENGTH - 1).trimEnd()}…` : sentence;
  const greeting = name ? say('email.notice.greeting', { name }) : '';
  const optOut = say('email.notice.optOut');
  const open = say('email.notice.open');

  const text = [greeting, sentence, link ? `${open}: ${link}` : '', `— ${optOut}`]
    .filter(Boolean)
    .join('\n\n');

  const html = [
    '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1d2b3a">',
    greeting ? `<p>${escapeHtml(greeting)}</p>` : '',
    `<p>${escapeHtml(sentence)}</p>`,
    link ? `<p><a href="${escapeHtml(link)}" style="color:#1f4e79;font-weight:bold">${escapeHtml(open)}</a></p>` : '',
    `<p style="color:#6b7785;font-size:13px">${escapeHtml(optOut)}</p>`,
    '</div>'
  ].join('');

  return { subject, text, html, link };
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

// The notification and its reader, once committed; null when it never was.
async function committedNotice(notificationId) {
  for (const delay of COMMIT_WAITS_MS) {
    await wait(delay);
    const found = await pool.query(
      `SELECT n.id, n.kind, n.params, n.link, n.actor_name,
              u.name, u.email, u.email_notifications, u.language, u.status
         FROM notifications n JOIN users u ON u.id = n.user_id
        WHERE n.id = $1`,
      [notificationId]
    );
    if (found.rowCount) return found.rows[0];
  }
  return null;
}

export async function deliverNotificationEmail(notificationId) {
  try {
    const row = await committedNotice(notificationId);
    if (!row) return { sent: false, reason: 'not_committed' };
    if (row.status !== 'active' || !row.email || row.email_notifications === false) {
      return { sent: false, reason: 'not_wanted' };
    }
    const email = buildNotificationEmail({
      notice: { kind: row.kind, params: row.params || {}, link: row.link || '', actorName: row.actor_name || '' },
      name: row.name || '',
      language: row.language || 'en',
      appUrl: appBaseUrl()
    });
    return await sendEmail({ to: row.email, subject: email.subject, text: email.text, html: email.html });
  } catch (error) {
    console.error(`Notification email ${notificationId} was not sent: ${error.message}`);
    return { sent: false, reason: 'error' };
  }
}

// Called by notify() with the new row's id. Returns immediately.
export function queueNotificationEmail(notificationId) {
  if (!notificationId || !emailConfigured()) return;
  const job = deliverNotificationEmail(notificationId);
  try {
    waitUntil(job);
  } catch {
    // Not on Vercel, or no request context: the promise runs on its own.
  }
}

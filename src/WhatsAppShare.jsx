// "Send on WhatsApp": a manager passes the day they just recorded to the
// Director's WhatsApp, from their own phone.
//
// The Director asked on 22 Dec 2026 for the daily progress on WhatsApp, today,
// without waiting for Meta to approve anything. A wa.me link does that: it
// opens the manager's own WhatsApp with the day already written and addressed,
// and the manager presses send. Nothing leaves the server, no account or key is
// involved, and nothing is sent without the manager pressing send in WhatsApp
// themselves -- it is their message, from their number.
//
// It is offered only on a day the reader recorded themselves (the callers check
// `submittedBy === user.id`), so nobody passes on somebody else's day as theirs.
//
// The automatic evening summary, sent by the system, is a separate thing:
// server/lib/dailySummary.js.

import { useI18n } from './i18n.js';
import { dayShareText, whatsappLink } from './whatsappShare.js';

export { DAILY_REPORT_WHATSAPP } from './whatsappShare.js';

export default function WhatsAppShare({ day, className = 'secondary-btn whatsapp-btn' }) {
  const { t, language } = useI18n();
  return <a className={className} href={whatsappLink(dayShareText(day, t, language))} target="_blank" rel="noopener noreferrer"
    title={t('share.whatsappHint')}>{t('share.whatsapp')}</a>;
}

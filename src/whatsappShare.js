// The text and the link behind "Send on WhatsApp" (WhatsAppShare.jsx), kept
// free of React so tests/whatsapp.test.mjs can check them in Node.

import { fill } from '../shared/strings.js';
import { formatDate, formatUsd } from './format.js';
import { operationName } from '../shared/businessOperations.js';

// The number the Director chose for the day reports (22 Dec 2026).
export const DAILY_REPORT_WHATSAPP = '+250788676047';

// The day as text, labelled with the same headers as the day form and the
// reports (`day.*`), one line each, empty ones left out.
export function dayShareText(day, t, language) {
  const quantity = day.quantityDone
    ? `${day.quantityDone}${day.unit ? ` ${day.unit}` : ''}${day.percent !== null && day.percent !== undefined ? ` (${fill(t('share.percent'), { percent: day.percent })})` : ''}`
    : '';
  const lines = [
    `*${t('share.title')}*`,
    [day.operation ? operationName(day.operation, language) : '', day.date ? formatDate(day.date, language) : ''].filter(Boolean).join(' · '),
    day.objective ? `${t('day.activity')}: ${day.objective}` : '',
    day.notes ? `${t('day.description')}: ${day.notes}` : '',
    quantity ? `${t('day.quantity')}: ${quantity}` : '',
    day.cost ? `${t('day.cost')}: ${formatUsd(day.cost)}` : '',
    day.workStatus ? `${t('day.status')}: ${day.workStatus}` : '',
    day.remarks ? `${t('day.remarks')}: ${day.remarks}` : '',
    day.photos ? fill(t('share.photos'), { count: day.photos }) : ''
  ];
  return lines.filter(Boolean).join('\n');
}

export function whatsappLink(text, number = DAILY_REPORT_WHATSAPP) {
  return `https://wa.me/${number.replace(/\D/g, '')}?text=${encodeURIComponent(text)}`;
}

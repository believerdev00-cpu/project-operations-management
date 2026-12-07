// One notification as a sentence, in the reader's language. The server stores
// the event's kind and its params, never a sentence, so the same row reads in
// Kinyarwanda for one person and French for the next. Shared by the bell in
// the browser (src/Home.jsx, src/App.jsx) and the notification email
// (server/lib/notificationEmail.js), so both say exactly the same thing.

import { fill, translate } from './strings.js';
import { operationName } from './businessOperations.js';

export function monthLabel(month, language) {
  const [year, index] = String(month).split('-').map(Number);
  if (!year || !index) return String(month || '');
  return new Date(year, index - 1, 1).toLocaleDateString(language, { month: 'long', year: 'numeric' });
}

// `t` is optional: the browser passes its own (the same strings), the server
// leaves it out and the language's table is used directly.
export function noticeSentence(notice, t, language = 'en') {
  const say = t || ((key) => translate(language, key));
  const params = notice.params || {};
  // The Director's change, in the trail's own words. Not every action the
  // server writes has a history.* key (the plan trail falls back to the English
  // action for those, in trailActionLabel), so the same fallback applies here
  // rather than printing "history.Objective set" under the bell.
  const actionLabel = (action) => {
    const key = `history.${action}`;
    const label = say(key);
    return label === key ? action : label;
  };
  const detail = Array.isArray(params.changes) && params.changes.length
    ? params.changes.map(actionLabel).join(', ') + (params.detail ? ` (${params.detail})` : '')
    : (params.detail || '');
  return fill(say(`notice.kind.${notice.kind}`), {
    operation: params.operation ? operationName(params.operation, language) : '',
    month: params.month ? monthLabel(params.month, language) : '',
    detail,
    name: params.managerName || notice.actorName || '',
    reason: params.reason || '',
    activity: params.activity || '',
    // The organisation's events: a team, its project, an issue's title.
    team: params.team || '',
    project: params.project || '',
    title: params.title || '',
    // The boutique's decisions: approved or refused, accepted or returned, in
    // the reader's words; and a figure (the pieces left on a shelf).
    outcome: params.outcome ? say(`btq.outcome.${params.outcome}`) : '',
    count: params.count ?? ''
  });
}

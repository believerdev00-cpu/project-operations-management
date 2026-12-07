// Calendar weeks inside a month, for the weekly plans.
//
// A week runs Monday to Sunday -- the same week the weekly report already uses
// (resolveWeek in server/routes/reports.js) -- so "the week of 6 October" on a
// weekly plan and on a weekly report are the same seven days. A month therefore
// has four to six weeks, and the first and last are usually partial: a week
// belongs to the month when any of its days falls in it, and only the days
// inside the month can carry that month's work (a day outside the month is
// refused by the day form anyway).
//
// Everything here works on 'YYYY-MM-DD' strings through Date.UTC, never on a
// local Date: a bare date read as local time slides a day east or west of
// Greenwich, and that day would be a different week. Shared by the API and the
// browser so both draw the same weeks.

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;

function parts(value) {
  const match = DATE_ONLY.exec(String(value || '').slice(0, 10));
  if (!match) return null;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  // 2026-02-30 rolls into March; a date that does not survive the round trip
  // was never a real day.
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

function format(date) {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

export function addDays(value, days) {
  const date = parts(value);
  if (!date) return null;
  date.setUTCDate(date.getUTCDate() + days);
  return format(date);
}

// The Monday of the week a day falls in. getUTCDay() is 0 for Sunday, which
// closes the week that began six days earlier rather than opening a new one.
export function weekStartOf(value) {
  const date = parts(value);
  if (!date) return null;
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return format(date);
}

export function weekEndOf(value) {
  const start = weekStartOf(value);
  return start ? addDays(start, 6) : null;
}

// First and last day of a 'YYYY-MM' month.
export function monthBounds(month) {
  const match = /^(\d{4})-(\d{2})/.exec(String(month || ''));
  if (!match) return null;
  const year = Number(match[1]);
  const index = Number(match[2]);
  if (index < 1 || index > 12) return null;
  const last = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return { start: `${match[1]}-${match[2]}-01`, end: `${match[1]}-${match[2]}-${String(last).padStart(2, '0')}` };
}

// Every week that touches the month, in order, each with the part of it that
// lies inside the month (`from`/`to`) -- the only days its work can be on.
export function weeksOfMonth(month) {
  const bounds = monthBounds(month);
  if (!bounds) return [];
  const weeks = [];
  for (let start = weekStartOf(bounds.start); start <= bounds.end; start = addDays(start, 7)) {
    const end = addDays(start, 6);
    weeks.push({
      number: weeks.length + 1,
      start,
      end,
      from: start < bounds.start ? bounds.start : start,
      to: end > bounds.end ? bounds.end : end
    });
  }
  return weeks;
}

// Whether a week (by its Monday) touches the month at all.
export function weekInMonth(weekStart, month) {
  return weeksOfMonth(month).some((week) => week.start === weekStart);
}

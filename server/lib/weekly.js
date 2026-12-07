// The rules of the weekly plans, in one place: what a week reads as, and the
// spending limit it puts on the days inside it. The routes that write weeks
// (server/routes/weeklyPlans.js) and the routes that record a day's cost
// (server/routes/monthlyPlans.js) both come here, so the figure a manager is
// shown for a week and the figure the cost check refuses on are one calculation.

import { cents, fromCents, toDateOnly } from './monthly.js';
import { round2 } from './rates.js';
import { addDays, weekStartOf } from '../../shared/weeks.js';

function money(value) {
  return value === null || value === undefined ? null : round2(Number(value));
}

// Every week of a month, with its lines and what has actually happened in it:
// the cost recorded on its days and the quantity done towards each objective.
// Read straight from the rows on every call -- nothing about a week's progress
// or spending is stored.
export async function loadWeeks(db, planId) {
  const [weeks, items, days] = await Promise.all([
    db.query(
      `SELECT w.*, d.name AS decided_by_current_name
         FROM weekly_plans w
         LEFT JOIN users d ON d.id = w.decided_by
        WHERE w.plan_id = $1
        ORDER BY w.week_start`,
      [planId]
    ),
    db.query(
      `SELECT i.*, o.title, o.target_unit, o.target_quantity AS objective_target
         FROM weekly_plan_items i
         JOIN weekly_plans w ON w.id = i.weekly_plan_id
         JOIN plan_objectives o ON o.id = i.objective_id
        WHERE w.plan_id = $1
        ORDER BY i.sort_order, i.id`,
      [planId]
    ),
    db.query(
      `SELECT report_date, objective_id, quantity_done, cost
         FROM plan_daily_reports WHERE plan_id = $1`,
      [planId]
    )
  ]);

  return weeks.rows.map((row) => {
    const start = toDateOnly(row.week_start);
    const end = addDays(start, 6);
    const inWeek = days.rows.filter((day) => {
      const date = toDateOnly(day.report_date);
      return date >= start && date <= end;
    });
    const spentCents = inWeek.reduce((total, day) => total + cents(day.cost), 0);
    const lines = items.rows.filter((item) => item.weekly_plan_id === row.id).map((item) => ({
      id: item.id,
      objectiveId: item.objective_id,
      title: item.title,
      unit: item.target_unit || '',
      targetQuantity: money(item.target_quantity),
      amount: round2(Number(item.amount || 0)),
      notes: item.notes || '',
      // What the week actually did towards this objective, from the days.
      done: fromCents(inWeek
        .filter((day) => day.objective_id === item.objective_id)
        .reduce((total, day) => total + cents(day.quantity_done), 0))
    }));
    const requestedCents = lines.reduce((total, line) => total + cents(line.amount), 0);
    const approved = money(row.approved_amount);
    return {
      id: row.id,
      planId: row.plan_id,
      weekStart: start,
      weekEnd: end,
      status: row.status,
      notes: row.notes || '',
      // What the latest request asks for: the sum of its lines.
      requestedAmount: fromCents(requestedCents),
      // The limit in force. Null until the Director has approved the week once.
      approvedAmount: approved,
      spent: fromCents(spentCents),
      // Left to spend this week under what was approved (0 when nothing was).
      remaining: fromCents(cents(approved || 0) - spentCents),
      decisionNote: row.decision_note || '',
      requestedByName: row.requested_by_name || '',
      requestedAt: row.requested_at,
      decidedByName: row.decided_by_name || row.decided_by_current_name || '',
      decidedAt: row.decided_at ?? null,
      items: lines
    };
  });
}

// THE WEEKLY SPENDING LIMIT, checked when a day's cost is recorded or raised.
//
// Must be called inside the transaction that holds the month row FOR UPDATE --
// the same lock every week decision takes first -- so a cost and an approval
// landing in the same instant cannot both read the old figure.
//
// Returns null when the cost may be recorded, or the refusal to send:
//   * a month with no weekly plan at all is not planned by weeks, and only the
//     monthly ceiling applies (every month written before weekly plans existed);
//   * otherwise the day's week must have money approved, and the week's costs,
//     this one included, must fit inside it to the cent.
//
// `excludeReportId` takes a day's own old cost out when that day is corrected.
export async function weekSpendingRefusal(client, planId, reportDate, cost, excludeReportId = null) {
  if (!(cents(cost) > 0)) return null;
  const planned = await client.query('SELECT 1 FROM weekly_plans WHERE plan_id = $1 LIMIT 1', [planId]);
  if (!planned.rowCount) return null;

  const weekStart = weekStartOf(reportDate);
  const weekEnd = addDays(weekStart, 6);
  const week = await client.query(
    'SELECT approved_amount FROM weekly_plans WHERE plan_id = $1 AND week_start = $2::date',
    [planId, weekStart]
  );
  const approved = round2(Number(week.rows[0]?.approved_amount || 0));
  const spent = await client.query(
    `SELECT COALESCE(SUM(cost), 0) AS spent FROM plan_daily_reports
      WHERE plan_id = $1 AND report_date BETWEEN $2::date AND $3::date
        AND ($4::int IS NULL OR id <> $4::int)`,
    [planId, weekStart, weekEnd, excludeReportId]
  );
  const alreadySpent = round2(Number(spent.rows[0].spent || 0));
  const remaining = fromCents(cents(approved) - cents(alreadySpent));
  if (cents(cost) <= cents(approved) - cents(alreadySpent)) return null;
  return {
    message: 'This cost is more than the money approved for this week. Ask the Director to approve more money for the week.',
    code: 'WEEK_OVER_BUDGET',
    week: weekStart,
    approvedBudget: approved,
    alreadySpent,
    remaining: Math.max(0, remaining)
  };
}

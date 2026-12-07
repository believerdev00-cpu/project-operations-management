// Weekly plans: the project manager breaks their month into calendar weeks and
// asks the Director for each week's money. Mounted at
// /api/monthly-plans/:id/weeks, so every route here starts from a month the
// caller may read (loadPlan scopes it in SQL, exactly as the month's own routes).
//
//   POST   /                     the manager plans a week and asks for its money
//   PUT    /:weekId              the manager revises it (asks again)
//   DELETE /:weekId              the manager withdraws a week never approved
//   POST   /:weekId/decision     the Director approves (an amount) or refuses
//
// The rules (server/db/weeklySchema.js has the why):
//   * only the project manager who works the month plans its weeks -- not the
//     Director, not the General Manager, not a team member;
//   * only the Director decides the money;
//   * a week asks for money objective by objective, and the weeks together may
//     neither plan more of an objective than the month's target nor ask for
//     more money than the month's approved budget (when it has one);
//   * the money approved for a week is the limit on the costs recorded on its
//     days -- enforced where a day is recorded (weekSpendingRefusal).

import express from 'express';
import { pool, safeRollback } from '../db/database.js';
import { asyncRoute, isAdmin, parseId, validNumber } from '../lib/http.js';
import { canReadPlan, canWorkPlan, cents, formatUsd, fromCents, monthKey } from '../lib/monthly.js';
import { round2 } from '../lib/rates.js';
import { notify, notifyDirectors } from '../lib/notifications.js';
import { loadWeeks } from '../lib/weekly.js';
import { addDays, weekInMonth, weekStartOf } from '../../shared/weeks.js';
import { PlanError, loadPlan, logPlanHistory, planDetail } from './monthlyPlans.js';

const router = express.Router({ mergeParams: true });

// The same floor as every other "say why" in the system (MIN_CORRECTION_NOTE in
// routes/activities.js): a refusal the manager has to act on must say what to
// change.
const MIN_REFUSAL_NOTE = 10;
const MAX_LINES = 40;

function optionalText(value, limit) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : '';
}

async function refuse(client, res, status, body) {
  await safeRollback(client);
  return res.status(status).json(body);
}

// Who may write a week, and on which months. Returns the refusal, or null.
function managerRefusal(user, plan) {
  if (isAdmin(user)) {
    return { status: 403, body: { message: 'The project manager plans the weeks. The Director approves the money.' } };
  }
  // A month filed under no project has no Project Manager (shared/planRoles.js).
  // Said plainly to a manager of the operation, so they know whom to ask,
  // rather than the bare "not yours" below.
  if (user.role === 'manager' && canReadPlan(user, plan) && !plan.project_id) {
    return { status: 409, body: { code: 'PLAN_WITHOUT_PROJECT', message: 'This month is not filed under a project yet. Ask the Director to choose its project.' } };
  }
  if (!canWorkPlan(user, plan)) {
    return { status: 403, body: { code: 'NOT_YOUR_PLAN', message: 'Only the manager of this project can plan its weeks.' } };
  }
  if (plan.status === 'Draft') {
    return { status: 409, body: { code: 'PLAN_NOT_CONFIRMED', message: 'The Director has not confirmed this month yet.' } };
  }
  if (plan.status === 'Closed') {
    return { status: 400, body: { code: 'PLAN_CLOSED', message: 'This month has been closed. Ask the Director to reopen it.' } };
  }
  if (['Submitted', 'Accepted'].includes(plan.report_status)) {
    return { status: 409, body: { message: 'The month-end report has been sent to the Director, so its weeks can no longer be changed.' } };
  }
  return null;
}

// The week as the manager sends it: a general note and one line per objective
// worked on that week, with the quantity aimed for and the money it needs.
function readLines(payload, objectives) {
  const raw = payload?.items;
  if (!Array.isArray(raw)) return { message: 'List what the week will do, objective by objective.' };
  if (raw.length > MAX_LINES) return { message: 'A week cannot list more lines than the month has objectives.' };
  const byId = new Map(objectives.map((objective) => [objective.id, objective]));
  const lines = [];
  const seen = new Set();
  for (const entry of raw) {
    const objectiveId = parseId(entry?.objectiveId);
    const quantityGiven = entry?.targetQuantity !== '' && entry?.targetQuantity !== null && entry?.targetQuantity !== undefined;
    const amountGiven = entry?.amount !== '' && entry?.amount !== null && entry?.amount !== undefined;
    const notes = optionalText(entry?.notes, 2000);
    // A line the manager left blank is not part of the week.
    if (!quantityGiven && !amountGiven && !notes) continue;
    const objective = byId.get(objectiveId);
    if (!objective) return { message: 'Each line of the week must be one of this month\'s objectives.' };
    if (seen.has(objectiveId)) return { message: 'Each objective appears once in a week.' };
    seen.add(objectiveId);

    let targetQuantity = null;
    if (quantityGiven) {
      if (!validNumber(entry.targetQuantity) || Number(entry.targetQuantity) <= 0) {
        return { message: `"${objective.title}": the quantity for the week must be a number greater than zero, or left empty.` };
      }
      // An objective with nothing to count has no quantity to aim at; the
      // number is dropped rather than stored against nothing.
      targetQuantity = objective.target_quantity === null ? null : round2(entry.targetQuantity);
    }
    let amount = 0;
    if (amountGiven) {
      if (!validNumber(entry.amount) || Number(entry.amount) < 0) {
        return { message: `"${objective.title}": the money for the week must be a number of US dollars, zero or more.` };
      }
      amount = round2(entry.amount);
    }
    lines.push({ objectiveId, title: objective.title, unit: objective.target_unit || '', objectiveTarget: objective.target_quantity, targetQuantity, amount, notes });
  }
  if (!lines.length) return { message: 'List what the week will do, objective by objective.' };
  return { lines };
}

// The checks that need the other weeks, run under the month's lock:
//   * no objective planned past the month's target across all its weeks;
//   * the money asked of all the weeks within the month's approved budget,
//     when the Director set one. A week waiting for a decision counts at the
//     larger of what is approved and what it asks, so two requests sent the same
//     day cannot each look as if they fit.
async function weekFitRefusal(client, plan, lines, weekId) {
  for (const line of lines) {
    if (line.targetQuantity === null || line.objectiveTarget === null) continue;
    const planned = await client.query(
      `SELECT COALESCE(SUM(i.target_quantity), 0) AS planned
         FROM weekly_plan_items i JOIN weekly_plans w ON w.id = i.weekly_plan_id
        WHERE i.objective_id = $1 AND ($2::int IS NULL OR w.id <> $2::int)`,
      [line.objectiveId, weekId]
    );
    const left = fromCents(cents(line.objectiveTarget) - cents(planned.rows[0].planned));
    if (cents(line.targetQuantity) > cents(left)) {
      return {
        code: 'WEEK_OVER_TARGET',
        message: `"${line.title}": only ${Math.max(0, left)} ${line.unit} of the month's target is left to plan in a week.`,
        remaining: Math.max(0, left), unit: line.unit, title: line.title
      };
    }
  }

  const budget = round2(Number(plan.approved_budget || 0));
  if (!(cents(budget) > 0)) return null;
  const others = await client.query(
    `SELECT w.status, w.approved_amount,
            COALESCE((SELECT SUM(i.amount) FROM weekly_plan_items i WHERE i.weekly_plan_id = w.id), 0) AS requested
       FROM weekly_plans w WHERE w.plan_id = $1 AND ($2::int IS NULL OR w.id <> $2::int)`,
    [plan.id, weekId]
  );
  const takenCents = others.rows.reduce((total, row) => {
    const approved = cents(row.approved_amount || 0);
    return total + (row.status === 'Pending' ? Math.max(approved, cents(row.requested)) : approved);
  }, 0);
  const askedCents = lines.reduce((total, line) => total + cents(line.amount), 0);
  if (askedCents > cents(budget) - takenCents) {
    return {
      code: 'WEEKS_OVER_MONTH',
      message: `The weeks would ask for more than the month's approved budget. ${formatUsd(fromCents(cents(budget) - takenCents))} is left for this week.`,
      remaining: Math.max(0, fromCents(cents(budget) - takenCents))
    };
  }
  return null;
}

async function writeLines(client, weekId, lines) {
  await client.query('DELETE FROM weekly_plan_items WHERE weekly_plan_id = $1', [weekId]);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    await client.query(
      `INSERT INTO weekly_plan_items (weekly_plan_id, objective_id, target_quantity, amount, notes, sort_order)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [weekId, line.objectiveId, line.targetQuantity, line.amount, line.notes, index]
    );
  }
}

function totalOf(lines) {
  return fromCents(lines.reduce((total, line) => total + cents(line.amount), 0));
}

// The month locked, with what the checks read. Every write here takes this lock
// first, as the day routes do, so a cost and a decision never interleave.
async function lockMonth(client, planId) {
  const locked = await client.query(
    `SELECT p.id, p.approved_budget, p.status,
            (SELECT status FROM monthly_reports m WHERE m.plan_id = p.id) AS report_status
       FROM monthly_plans p WHERE p.id = $1 FOR UPDATE`,
    [planId]
  );
  return locked.rows[0];
}

async function objectivesOf(db, planId) {
  return (await db.query(
    'SELECT id, title, target_quantity, target_unit FROM plan_objectives WHERE plan_id = $1 ORDER BY sort_order, id',
    [planId]
  )).rows;
}

// The week's money, spent so far, for the decision checks.
async function weekSpent(client, planId, weekStart) {
  const spent = await client.query(
    `SELECT COALESCE(SUM(cost), 0) AS spent FROM plan_daily_reports
      WHERE plan_id = $1 AND report_date BETWEEN $2::date AND $3::date`,
    [planId, weekStart, addDays(weekStart, 6)]
  );
  return round2(Number(spent.rows[0].spent || 0));
}

function weekParams(plan, weekStart, amount, extra = {}) {
  return { operation: plan.sector, month: monthKey(plan.month), detail: weekStart, count: formatUsd(amount), ...extra };
}

// ---- the manager plans a week ----------------------------------------------

router.post('/', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = managerRefusal(req.user, plan);
  if (refusal) return res.status(refusal.status).json(refusal.body);

  const weekStart = weekStartOf(req.body?.weekStart);
  if (!weekStart) return res.status(400).json({ message: 'Choose the week, by any day in it.' });
  if (!weekInMonth(weekStart, monthKey(plan.month))) {
    return res.status(400).json({ message: 'That week has no day in this month.' });
  }
  const objectives = await objectivesOf(pool, plan.id);
  const read = readLines(req.body, objectives);
  if (read.message) return res.status(400).json({ message: read.message });
  const notes = optionalText(req.body?.notes, 4000);
  const total = totalOf(read.lines);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const month = await lockMonth(client, plan.id);
    const existing = await client.query('SELECT 1 FROM weekly_plans WHERE plan_id = $1 AND week_start = $2::date', [plan.id, weekStart]);
    if (existing.rowCount) {
      return await refuse(client, res, 409, { message: 'This week is already planned. Open it to change it.' });
    }
    const overFit = await weekFitRefusal(client, month, read.lines, null);
    if (overFit) return await refuse(client, res, 400, overFit);

    const inserted = await client.query(
      `INSERT INTO weekly_plans (plan_id, week_start, notes, status, requested_by, requested_by_name)
       VALUES ($1, $2::date, $3, 'Pending', $4, $5) RETURNING id`,
      [plan.id, weekStart, notes, req.user.id, req.user.name]
    );
    await writeLines(client, inserted.rows[0].id, read.lines);
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Week planned', field: 'week', oldValue: null, newValue: weekStart, note: formatUsd(total)
    }]);
    await notifyDirectors(client, {
      kind: 'week_requested',
      params: weekParams(plan, weekStart, total, { managerName: req.user.name }),
      link: `#/monthly/${plan.id}`, planId: plan.id, actor: req.user
    });
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.status(201).json(await planDetail(plan.id, req.user));
}));

// ---- the manager revises a week (asks again) --------------------------------
//
// Any week may be revised -- one waiting, one refused, or one already approved
// that needs more (or less) money. Revising sends it back to the Director as
// Pending; money already approved stays the week's limit until the Director
// approves a different figure, so the manager is never left with less to spend
// than was agreed while they wait.
router.put('/:weekId', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = managerRefusal(req.user, plan);
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const weekId = parseId(req.params.weekId);
  if (!weekId) return res.status(404).json({ message: 'That week was not found.' });

  const objectives = await objectivesOf(pool, plan.id);
  const read = readLines(req.body, objectives);
  if (read.message) return res.status(400).json({ message: read.message });
  const notes = optionalText(req.body?.notes, 4000);
  const total = totalOf(read.lines);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const month = await lockMonth(client, plan.id);
    const found = await client.query(
      "SELECT status, to_char(week_start, 'YYYY-MM-DD') AS day FROM weekly_plans WHERE id = $1 AND plan_id = $2 FOR UPDATE",
      [weekId, plan.id]
    );
    if (!found.rowCount) return await refuse(client, res, 404, { message: 'That week was not found.' });
    const week = found.rows[0];
    const overFit = await weekFitRefusal(client, month, read.lines, weekId);
    if (overFit) return await refuse(client, res, 400, overFit);

    await client.query(
      `UPDATE weekly_plans
          SET notes = $2, status = 'Pending', requested_by = $3, requested_by_name = $4,
              requested_at = NOW(), updated_at = NOW()
        WHERE id = $1`,
      [weekId, notes, req.user.id, req.user.name]
    );
    await writeLines(client, weekId, read.lines);
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Week revised', field: 'week', oldValue: week.status, newValue: 'Pending', note: `${week.day} · ${formatUsd(total)}`
    }]);
    await notifyDirectors(client, {
      kind: 'week_requested',
      params: weekParams(plan, week.day, total, { managerName: req.user.name }),
      link: `#/monthly/${plan.id}`, planId: plan.id, actor: req.user
    });
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.json(await planDetail(plan.id, req.user));
}));

// ---- the manager withdraws a week that was never approved -------------------
//
// Once money has been approved for a week it is part of the month's record, and
// the costs recorded under it point at it; it is revised, never removed.
router.delete('/:weekId', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = managerRefusal(req.user, plan);
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const weekId = parseId(req.params.weekId);
  if (!weekId) return res.status(404).json({ message: 'That week was not found.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await lockMonth(client, plan.id);
    const found = await client.query(
      "SELECT id, approved_amount, to_char(week_start, 'YYYY-MM-DD') AS day FROM weekly_plans WHERE id = $1 AND plan_id = $2 FOR UPDATE",
      [weekId, plan.id]
    );
    if (!found.rowCount) return await refuse(client, res, 404, { message: 'That week was not found.' });
    if (found.rows[0].approved_amount !== null) {
      return await refuse(client, res, 409, { message: 'Money has been approved for this week, so it can be changed but not removed.' });
    }
    await client.query('DELETE FROM weekly_plans WHERE id = $1', [weekId]);
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Week removed', field: 'week', oldValue: found.rows[0].day, newValue: null
    }]);
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.json(await planDetail(plan.id, req.user));
}));

// ---- the Director decides the week's money ----------------------------------
//
// { approve: true, amount? } approves the request -- at what it asks, or at a
// lower figure the Director types. { approve: false, note } refuses it, with
// the reason the manager will read. Only a week waiting for a decision can be
// decided; refusing a top-up leaves the money approved before in force.
router.post('/:weekId/decision', asyncRoute(async (req, res) => {
  if (!isAdmin(req.user)) {
    return res.status(403).json({ message: 'Only the Director can approve or refuse the money for a week.' });
  }
  const plan = await loadPlan(req.params.id, req.user);
  if (plan.status === 'Closed') {
    return res.status(400).json({ code: 'PLAN_CLOSED', message: 'This month has been closed. Ask the Director to reopen it.' });
  }
  const weekId = parseId(req.params.weekId);
  if (!weekId) return res.status(404).json({ message: 'That week was not found.' });
  const approve = req.body?.approve === true;
  const note = optionalText(req.body?.note, 2000);
  if (!approve && note.length < MIN_REFUSAL_NOTE) {
    return res.status(400).json({ message: `Say why the money is refused, in at least ${MIN_REFUSAL_NOTE} characters, so the manager knows what to change.` });
  }

  const client = await pool.connect();
  let manager = null;
  try {
    await client.query('BEGIN');
    const month = await lockMonth(client, plan.id);
    const found = await client.query(
      `SELECT w.*, to_char(w.week_start, 'YYYY-MM-DD') AS day,
              COALESCE((SELECT SUM(i.amount) FROM weekly_plan_items i WHERE i.weekly_plan_id = w.id), 0) AS requested
         FROM weekly_plans w WHERE w.id = $1 AND w.plan_id = $2 FOR UPDATE`,
      [weekId, plan.id]
    );
    if (!found.rowCount) return await refuse(client, res, 404, { message: 'That week was not found.' });
    const week = found.rows[0];
    manager = week.requested_by;
    if (week.status !== 'Pending') {
      return await refuse(client, res, 409, { message: 'This week is not waiting for a decision.' });
    }
    const requested = round2(Number(week.requested || 0));

    if (!approve) {
      await client.query(
        `UPDATE weekly_plans SET status = 'Refused', decision_note = $2, decided_by = $3, decided_by_name = $4,
                decided_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [weekId, note, req.user.id, req.user.name]
      );
      await logPlanHistory(client, plan.id, req.user, [{
        action: 'Week money refused', field: 'week', oldValue: week.day, newValue: formatUsd(requested), note
      }]);
      await notify(client, {
        userId: manager, kind: 'week_decided',
        params: weekParams(plan, week.day, requested, { outcome: 'refused', reason: note }),
        link: `#/monthly/${plan.id}`, planId: plan.id, actor: req.user
      });
      await client.query('COMMIT');
      return res.json(await planDetail(plan.id, req.user));
    }

    // Approved at what was asked unless the Director typed a figure.
    const given = req.body?.amount;
    let amount = requested;
    if (given !== undefined && given !== null && given !== '') {
      if (!validNumber(given) || Number(given) < 0) {
        return await refuse(client, res, 400, { message: 'The amount approved must be a number of US dollars, zero or more.' });
      }
      amount = round2(given);
    }
    if (cents(amount) > cents(requested)) {
      return await refuse(client, res, 400, { message: `The week asks for ${formatUsd(requested)}. Approve that or less, or ask the manager to revise the week.` });
    }
    const spent = await weekSpent(client, plan.id, week.day);
    if (cents(amount) < cents(spent)) {
      return await refuse(client, res, 400, { message: `${formatUsd(spent)} has already been recorded as spent this week. Approve at least that.` });
    }
    const budget = round2(Number(month.approved_budget || 0));
    if (cents(budget) > 0) {
      const others = await client.query(
        'SELECT COALESCE(SUM(approved_amount), 0) AS approved FROM weekly_plans WHERE plan_id = $1 AND id <> $2',
        [plan.id, weekId]
      );
      const free = fromCents(cents(budget) - cents(others.rows[0].approved));
      if (cents(amount) > cents(free)) {
        return await refuse(client, res, 400, {
          code: 'WEEKS_OVER_MONTH',
          message: `The weeks would ask for more than the month's approved budget. ${formatUsd(Math.max(0, free))} is left for this week.`,
          remaining: Math.max(0, free)
        });
      }
    }

    await client.query(
      `UPDATE weekly_plans SET status = 'Approved', approved_amount = $2, decision_note = $3, decided_by = $4,
              decided_by_name = $5, decided_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [weekId, amount, note, req.user.id, req.user.name]
    );
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Week money approved', field: 'week',
      oldValue: week.approved_amount === null ? null : formatUsd(week.approved_amount),
      newValue: formatUsd(amount), note: [week.day, note].filter(Boolean).join(' · ')
    }]);
    await notify(client, {
      userId: manager, kind: 'week_decided',
      params: weekParams(plan, week.day, amount, { outcome: 'approved', reason: note }),
      link: `#/monthly/${plan.id}`, planId: plan.id, actor: req.user
    });
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.json(await planDetail(plan.id, req.user));
}));

// Read-only list, for a screen that wants only the weeks.
router.get('/', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  if (!canReadPlan(req.user, plan)) {
    return res.status(403).json({ message: 'This plan belongs to another project.' });
  }
  res.json(await loadWeeks(pool, plan.id));
}));

router.use((error, req, res, next) => {
  if (error instanceof PlanError) return res.status(error.status).json({ message: error.message });
  next(error);
});

export default router;

// Weekly plans, and the project archive.
//
//   1. only the month's project manager plans its weeks -- not the Director,
//      not another manager of the same operation;
//   2. a week asks for money objective by objective, and the weeks together
//      cannot plan past an objective's target or ask past the month's budget;
//   3. once a month has a weekly plan, a day's cost must fit inside the money
//      approved for its week (WEEK_OVER_BUDGET), to the cent; work without a
//      cost is never refused; a month with no weekly plan works as before;
//   4. only the Director decides: a refusal needs a reason, an approval may be
//      for less than asked but never more, and never less than already spent;
//      a revised week waits again while the money approved before stays in force;
//   5. a week with money approved is revised, never removed;
//   6. the manager and the Director are told (week_requested / week_decided);
//   7. everything about a project downloads as one ZIP, for the Director only.
//
// Drives the live API against a real database and removes what it creates.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { pool } from '../server/db/database.js';
import { directorSession } from './director.mjs';
import { createProject, removeProject } from './fixtures.mjs';
import { weeksOfMonth } from '../shared/weeks.js';

const API = process.env.API || 'http://localhost:5000';
const MONTH = '2093-06';
const OPERATION = 'agriculture';
const SECOND_PROJECT = 'ZZ-PRJ-WEEK-SECOND';

let passed = 0;
let failed = 0;
const created = { plans: [] };

const check = (label, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`  PASS  ${label}`); }
  else { failed += 1; console.log(`  FAIL  ${label}${detail ? ` -- ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 240)}` : ''}`); }
};
const section = (title) => console.log(`\n=== ${title} ===`);

async function api(token, path, options = {}) {
  const response = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    }
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}
const post = (token, path, body) => api(token, path, { method: 'POST', body: JSON.stringify(body || {}) });
const put = (token, path, body) => api(token, path, { method: 'PUT', body: JSON.stringify(body || {}) });
const del = (token, path) => api(token, path, { method: 'DELETE' });

async function manager(username, name) {
  const row = await pool.query(
    `INSERT INTO users (username, password_hash, name, role, sector)
     VALUES ($1, $2, $3, 'manager', $4) RETURNING id`,
    [username, bcrypt.hashSync('test-pass-123', 10), name, OPERATION]
  );
  const login = await api(null, '/api/auth/login', {
    method: 'POST', body: JSON.stringify({ username, password: 'test-pass-123' })
  });
  if (login.status !== 200) throw new Error(`login ${username}: ${login.status} ${login.body.message}`);
  return { id: row.rows[0].id, token: login.body.token };
}

// Any other account, written straight to the table with a session minted the
// way the API mints one (authMiddleware still re-reads the row on every call).
async function person(username, role, sector) {
  const row = await pool.query(
    `INSERT INTO users (username, password_hash, name, role, sector, access_level, must_change_password)
     VALUES ($1, $2, $3, $4, $5, $6, FALSE) RETURNING id`,
    [username, bcrypt.hashSync('test-pass-123', 4), `ZZTEST ${username}`, role, sector, role === 'partner' ? 'view-only' : 'internal']
  );
  const id = row.rows[0].id;
  if (role === 'manager' && sector) {
    await pool.query('INSERT INTO manager_operations (manager_id, sector) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, sector]);
  }
  if (role === 'partner') {
    await pool.query('INSERT INTO partner_operations (partner_id, sector) VALUES ($1, $2) ON CONFLICT DO NOTHING', [id, sector]);
  }
  return { id, token: jwt.sign({ id }, process.env.JWT_SECRET, { algorithm: 'HS256', expiresIn: '1h' }) };
}

try {
  section('setup');
  await pool.query("DELETE FROM users WHERE username LIKE 'zz-week-%'");
  const director = await directorSession();
  const admin = director.token;
  const managerA = await manager('zz-week-a', 'ZZ Agriculture Manager A');
  const managerB = await manager('zz-week-b', 'ZZ Agriculture Manager B');
  const projectId = await createProject(OPERATION, { managerId: managerA.id });
  await pool.query('DELETE FROM monthly_plans WHERE sector = $1 AND month = $2::date', [OPERATION, `${MONTH}-01`]);
  const plan = await post(admin, '/api/monthly-plans', {
    operation: OPERATION, month: MONTH, managerId: managerA.id, projectId, approvedBudget: 1000,
    objectives: [
      { title: 'ZZTEST plant maize', targetQuantity: 10, targetUnit: 'hectares' },
      { title: 'ZZTEST buy seed' }
    ]
  });
  check('a month of two objectives with a $1,000 budget, run by Manager A', plan.status === 201, plan.body);
  const planId = plan.body.id;
  created.plans.push(planId);
  const detail = await api(managerA.token, `/api/monthly-plans/${planId}`);
  const [maize, seed] = detail.body.objectives;
  const weeks = weeksOfMonth(MONTH);
  const [w1, w2, w3, w4] = weeks;
  const base = `/api/monthly-plans/${planId}`;
  const day = (payload) => post(managerA.token, `${base}/reports`, { objectiveId: maize.id, ...payload });

  section('3a. A month with no weekly plan works as before');
  check('the month has no weeks yet', Array.isArray(detail.body.weeks) && detail.body.weeks.length === 0, detail.body.weeks);
  const before = await day({ date: w1.from, quantityDone: 1, cost: 50 });
  check('a cost is recorded with only the monthly ceiling to fit', before.status === 201, before.body);

  section('1. Only the project manager plans a week');
  const lines = (maizeQty, maizeAmount, seedAmount) => [
    { objectiveId: maize.id, targetQuantity: maizeQty, amount: maizeAmount, notes: 'plant the lower field' },
    { objectiveId: seed.id, amount: seedAmount }
  ];
  const byDirector = await post(admin, `${base}/weeks`, { weekStart: w3.start, items: lines(4, 300, 100) });
  check('the Director is refused: they approve, they do not plan', byDirector.status === 403, byDirector.body);
  const byOther = await post(managerB.token, `${base}/weeks`, { weekStart: w3.start, items: lines(4, 300, 100) });
  check('another manager of the operation is refused', byOther.status === 403 && byOther.body.code === 'NOT_YOUR_PLAN', byOther.body);
  const planned = await post(managerA.token, `${base}/weeks`, { weekStart: w3.from, notes: 'ZZTEST week', items: lines(4, 300, 100) });
  check('Manager A plans week 3 by any day in it', planned.status === 201, planned.body);
  const week3 = planned.body.weeks?.find((week) => week.weekStart === w3.start);
  check('  it waits for the Director, asking $400 from its two lines', week3?.status === 'Pending' && week3.requestedAmount === 400 && week3.items.length === 2, week3);
  check('  nothing is approved yet', week3?.approvedAmount === null && week3.remaining === 0, week3);
  const again = await post(managerA.token, `${base}/weeks`, { weekStart: w3.start, items: lines(1, 1, 1) });
  check('the same week cannot be planned twice', again.status === 409, again.body);
  const outside = await post(managerA.token, `${base}/weeks`, { weekStart: '2093-08-10', items: lines(1, 1, 1) });
  check('a week with no day in the month is refused', outside.status === 400, outside.body);
  const stranger = await post(managerA.token, `${base}/weeks`, { weekStart: w4.start, items: [{ objectiveId: 999999999, amount: 5 }] });
  check('a line that is not one of the month\'s objectives is refused', stranger.status === 400, stranger.body);
  const told = await pool.query(
    "SELECT 1 FROM notifications WHERE user_id = $1 AND kind = 'week_requested' AND plan_id = $2", [director.id, planId]
  );
  check('the Director is told a week asks for money', told.rowCount >= 1);

  section('1b. Every role, and the project the month is filed under');
  const gm = await person('zz-week-gm', 'general-manager', null);
  const staff = await person('zz-week-staff', 'staff', OPERATION);
  const partner = await person('zz-week-partner', 'partner', OPERATION);
  await pool.query('INSERT INTO partner_projects (partner_id, project_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [partner.id, projectId]);
  // A manager covering every operation carries no single operation (the
  // users_covers_all_is_manager constraint).
  const everywhere = await person('zz-week-all', 'manager', null);
  await pool.query('UPDATE users SET covers_all_sectors = TRUE WHERE id = $1', [everywhere.id]);
  for (const [label, who] of [['the General Manager', gm], ['a team member', staff], ['a partner', partner], ['a manager covering every operation', everywhere]]) {
    const tried = await post(who.token, `${base}/weeks`, { weekStart: w2.start, items: lines(1, 10, 0) });
    check(`${label} cannot plan a week or ask for its money`, [403, 404].includes(tried.status), `${tried.status} ${JSON.stringify(tried.body)}`);
    const dayTried = await post(who.token, `${base}/reports`, { date: w2.from, objectiveId: maize.id, quantityDone: 1, cost: 1 });
    check(`  nor record a day on it`, [403, 404].includes(dayTried.status), `${dayTried.status} ${JSON.stringify(dayTried.body)}`);
  }
  const gmReads = await api(gm.token, `${base}/weeks`);
  check('the General Manager reads the weeks', gmReads.status === 200 && Array.isArray(gmReads.body.weeks || gmReads.body), gmReads.status);
  const gmDecides = await post(gm.token, `${base}/weeks/${week3?.id}/decision`, { approve: true });
  check('  but cannot decide them: that is the Director\'s', gmDecides.status === 403, gmDecides.body);
  const managerDecides = await post(managerA.token, `${base}/weeks/${week3?.id}/decision`, { approve: true });
  check('the Project Manager cannot approve their own week', managerDecides.status === 403, managerDecides.body);

  // A second project in the same operation, run by Manager B, and a month filed
  // under it that names nobody: its Project Manager is B, the project's manager.
  await pool.query(
    `INSERT INTO projects (id, name, sector, manager_id, location, owner, status, progress, budget, spent, category)
     VALUES ($1, 'ZZTEST second agriculture project', $2, $3, 'ZZTEST site', 'ZZTEST owner', 'On Track', 0, 100000, 0, 'ZZTEST')
     ON CONFLICT (id) DO UPDATE SET sector = EXCLUDED.sector, manager_id = EXCLUDED.manager_id`,
    [SECOND_PROJECT, OPERATION, managerB.id]
  );
  const planB = await post(admin, '/api/monthly-plans', {
    operation: OPERATION, month: MONTH, projectId: SECOND_PROJECT, approvedBudget: 500,
    objectives: [{ title: 'ZZTEST weed the second field' }]
  });
  check('a month filed under B\'s project, naming nobody', planB.status === 201 && planB.body.projectId === SECOND_PROJECT && planB.body.projectManagerId === managerB.id, planB.body);
  created.plans.push(planB.body.id);
  const baseB = `/api/monthly-plans/${planB.body.id}`;
  const weedId = (await api(admin, baseB)).body.objectives?.[0]?.id;
  const aOnB = await post(managerA.token, `${baseB}/weeks`, { weekStart: w2.start, items: [{ objectiveId: weedId, amount: 50 }] });
  check('Manager A, of the other project, cannot plan its weeks', aOnB.status === 403 && aOnB.body.code === 'NOT_YOUR_PLAN', aOnB.body);
  const aDayOnB = await post(managerA.token, `${baseB}/reports`, { date: w2.from, objectiveId: weedId, quantityDone: 1, cost: 5 });
  check('  nor record its days', aDayOnB.status === 403, aDayOnB.body);
  const bOnB = await post(managerB.token, `${baseB}/weeks`, { weekStart: w2.start, items: [{ objectiveId: weedId, amount: 50 }] });
  check('Manager B, the project\'s manager, plans its week', bOnB.status === 201, bOnB.body);
  const bDay = await post(managerB.token, `${baseB}/reports`, { date: w1.from, objectiveId: weedId, quantityDone: 1, cost: 0 });
  check('  and records its days', bDay.status === 201, bDay.body);

  // With two projects in the operation the server cannot guess, so a month sent
  // without one is filed under none -- and has no Project Manager until the
  // Director chooses.
  const loose = await post(admin, '/api/monthly-plans', {
    operation: OPERATION, month: MONTH, managerId: managerA.id, approvedBudget: 200,
    objectives: [{ title: 'ZZTEST unfiled work' }]
  });
  created.plans.push(loose.body.id);
  check('a month sent without a project, in an operation of two, has none', loose.status === 201 && loose.body.projectId === null, loose.body);
  const baseLoose = `/api/monthly-plans/${loose.body.id}`;
  const looseObjective = (await api(admin, baseLoose)).body.objectives?.[0]?.id;
  const looseWeek = await post(managerA.token, `${baseLoose}/weeks`, { weekStart: w2.start, items: [{ objectiveId: looseObjective, amount: 20 }] });
  check('  even its named manager cannot plan a week: PLAN_WITHOUT_PROJECT', looseWeek.status === 409 && looseWeek.body.code === 'PLAN_WITHOUT_PROJECT', looseWeek.body);
  const looseDay = await post(managerA.token, `${baseLoose}/reports`, { date: w1.from, objectiveId: looseObjective, quantityDone: 1 });
  check('  nor record a day', looseDay.status === 403, looseDay.body);
  const filed = await api(admin, baseLoose, { method: 'PATCH', body: JSON.stringify({ projectId }) });
  check('the Director files it under Manager A\'s project', filed.status === 200, filed.body);
  const nowWeek = await post(managerA.token, `${baseLoose}/weeks`, { weekStart: w2.start, items: [{ objectiveId: looseObjective, amount: 20 }] });
  check('  and Manager A can plan its week', nowWeek.status === 201, nowWeek.body);
  const wrongProject = await api(admin, baseLoose, { method: 'PATCH', body: JSON.stringify({ projectId: 'ZZ-PRJ-MINING-NOT-HERE' }) });
  check('a month cannot be filed under a project of another operation', wrongProject.status === 400, wrongProject.body);

  section('2. The weeks stay inside the month');
  const pastTarget = await post(managerA.token, `${base}/weeks`, { weekStart: w4.start, items: lines(7, 10, 0) });
  check('planning 7 more hectares when 6 are left is WEEK_OVER_TARGET', pastTarget.status === 400 && pastTarget.body.code === 'WEEK_OVER_TARGET' && pastTarget.body.remaining === 6, pastTarget.body);
  const pastMonth = await post(managerA.token, `${base}/weeks`, { weekStart: w4.start, items: lines(1, 601, 0) });
  check('asking $601 when $600 is left of the month is WEEKS_OVER_MONTH', pastMonth.status === 400 && pastMonth.body.code === 'WEEKS_OVER_MONTH' && pastMonth.body.remaining === 600, pastMonth.body);

  section('3b. A cost must fit the money approved for its week');
  const unapproved = await day({ date: w3.from, quantityDone: 1, cost: 10 });
  check('a cost in a week still waiting for its money is WEEK_OVER_BUDGET', unapproved.status === 400 && unapproved.body.code === 'WEEK_OVER_BUDGET' && unapproved.body.remaining === 0, unapproved.body);
  const unplanned = await day({ date: w2.from, quantityDone: 1, cost: 10 });
  check('so is a cost in a week nobody planned', unplanned.status === 400 && unplanned.body.code === 'WEEK_OVER_BUDGET', unplanned.body);
  const workOnly = await day({ date: w3.from, quantityDone: 1, notes: 'ZZTEST work without money' });
  check('work with no cost is always recorded', workOnly.status === 201, workOnly.body);

  section('4. The Director decides');
  const decide = (token, week, body) => post(token, `${base}/weeks/${week.id}/decision`, body);
  const byManager = await decide(managerA.token, week3, { approve: true });
  check('the manager cannot approve their own money', byManager.status === 403, byManager.body);
  const curt = await decide(admin, week3, { approve: false, note: 'no' });
  check('a refusal without a reason is refused', curt.status === 400, curt.body);
  const refused = await decide(admin, week3, { approve: false, note: 'Seed is bought centrally this month.' });
  const refusedWeek = refused.body.weeks?.find((week) => week.id === week3.id);
  check('the Director refuses, with the reason', refused.status === 200 && refusedWeek?.status === 'Refused' && /centrally/.test(refusedWeek.decisionNote), refused.body);
  const toldManager = await pool.query(
    "SELECT params FROM notifications WHERE user_id = $1 AND kind = 'week_decided' AND plan_id = $2", [managerA.id, planId]
  );
  check('  and the manager is told, with the outcome', toldManager.rows.some((row) => row.params.outcome === 'refused'), toldManager.rows);
  const twice = await decide(admin, week3, { approve: true });
  check('a week not waiting cannot be decided again', twice.status === 409, twice.body);

  const revised = await put(managerA.token, `${base}/weeks/${week3.id}`, { notes: 'ZZTEST revised', items: lines(4, 300, 50) });
  check('the manager revises the week; it waits again, asking $350', revised.status === 200
    && revised.body.weeks.find((week) => week.id === week3.id)?.status === 'Pending'
    && revised.body.weeks.find((week) => week.id === week3.id)?.requestedAmount === 350, revised.body.weeks);
  const tooMuch = await decide(admin, week3, { approve: true, amount: 400 });
  check('the Director cannot approve more than the week asks', tooMuch.status === 400, tooMuch.body);
  const approved = await decide(admin, week3, { approve: true, amount: 300 });
  const approvedWeek = approved.body.weeks?.find((week) => week.id === week3.id);
  check('the Director approves $300 of the $350', approved.status === 200 && approvedWeek?.status === 'Approved' && approvedWeek.approvedAmount === 300, approved.body);

  const spendA = await day({ date: w3.from, quantityDone: 1, cost: 200 });
  check('a $200 cost in the week fits', spendA.status === 201, spendA.body);
  const spendB = await day({ date: w3.to, quantityDone: 0.5, cost: 150 });
  check('a further $150 is WEEK_OVER_BUDGET, with $100 left', spendB.status === 400 && spendB.body.code === 'WEEK_OVER_BUDGET' && spendB.body.remaining === 100, spendB.body);
  const spendC = await day({ date: w3.to, quantityDone: 0.5, cost: 100 });
  check('exactly the $100 left is allowed', spendC.status === 201, spendC.body);
  const weekNow = spendC.body.weeks?.find((week) => week.id === week3.id);
  check('  the week reads $300 spent, $0 left, 2.5 hectares done of 4', weekNow?.spent === 300 && weekNow.remaining === 0
    && weekNow.items.find((item) => item.objectiveId === maize.id)?.done === 2.5, weekNow);
  const fix = await put(managerA.token, `${base}/reports/${spendC.body.day.id}`, { quantityDone: 0.5, cost: 101 });
  check('correcting that day to $101 is WEEK_OVER_BUDGET', fix.status === 400 && fix.body.code === 'WEEK_OVER_BUDGET', fix.body);

  const topUp = await put(managerA.token, `${base}/weeks/${week3.id}`, { items: lines(4, 400, 100) });
  const pendingTopUp = topUp.body.weeks?.find((week) => week.id === week3.id);
  check('asking again for more: Pending, with the $300 still in force', topUp.status === 200 && pendingTopUp?.status === 'Pending' && pendingTopUp.approvedAmount === 300, pendingTopUp);
  const belowSpent = await decide(admin, week3, { approve: true, amount: 250 });
  check('the Director cannot approve less than was already spent', belowSpent.status === 400, belowSpent.body);
  const raised = await decide(admin, week3, { approve: true });
  check('approved as asked: $500', raised.status === 200 && raised.body.weeks.find((week) => week.id === week3.id)?.approvedAmount === 500, raised.body.weeks);

  section('5. Removing a week');
  const approvedRemove = await del(managerA.token, `${base}/weeks/${week3.id}`);
  check('a week with money approved cannot be removed', approvedRemove.status === 409, approvedRemove.body);
  const draftWeek = await post(managerA.token, `${base}/weeks`, { weekStart: w4.start, items: lines(1, 20, 0) });
  const week4 = draftWeek.body.weeks?.find((week) => week.weekStart === w4.start);
  const removed = await del(managerA.token, `${base}/weeks/${week4?.id}`);
  check('a week never approved is withdrawn', draftWeek.status === 201 && removed.status === 200
    && !removed.body.weeks.some((week) => week.weekStart === w4.start), removed.body);
  const history = await pool.query(
    "SELECT action FROM monthly_plan_history WHERE plan_id = $1 AND action LIKE 'Week%'", [planId]
  );
  const actions = new Set(history.rows.map((row) => row.action));
  check('every step is in the month\'s history', ['Week planned', 'Week revised', 'Week money refused', 'Week money approved', 'Week removed'].every((action) => actions.has(action)), [...actions]);

  section('7. Everything about the project, as one ZIP');
  const archivePath = `/api/reports/projects/${encodeURIComponent(projectId)}/archive?language=fr`;
  const managerZip = await api(managerA.token, archivePath);
  check('a manager cannot download it', managerZip.status === 403 && managerZip.body.code === 'EXPORT_DIRECTOR_ONLY', managerZip.body);
  const response = await fetch(`${API}${archivePath}`, { headers: { Authorization: `Bearer ${admin}` } });
  const bytes = Buffer.from(await response.arrayBuffer());
  check('the Director gets a ZIP', response.status === 200 && response.headers.get('content-type') === 'application/zip'
    && bytes.subarray(0, 2).toString() === 'PK', `${response.status} ${response.headers.get('content-type')} ${bytes.length}`);
  // The entries' names sit uncompressed in the ZIP's directory.
  const listing = bytes.toString('latin1');
  check('  holding the report as PDF and Excel, the days and the weekly plans, in French',
    ['rapport.pdf', 'rapport.xlsx', 'jours-enregistres.csv', 'plans-hebdomadaires.csv', 'discussion.txt'].every((name) => listing.includes(name)));
  const missing = await api(admin, '/api/reports/projects/ZZ-NO-SUCH-PROJECT/archive');
  check('an unknown project is 404', missing.status === 404, missing.body);
} catch (error) {
  failed += 1;
  console.log(`  FAIL  the suite stopped: ${error.stack || error.message}`);
} finally {
  for (const id of created.plans) await pool.query('DELETE FROM monthly_plans WHERE id = $1', [id]);
  await removeProject(OPERATION);
  await pool.query('UPDATE activities SET project_id = NULL WHERE project_id = $1', [SECOND_PROJECT]);
  await pool.query('DELETE FROM projects WHERE id = $1', [SECOND_PROJECT]);
  await pool.query("DELETE FROM users WHERE username LIKE 'zz-week-%'");
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

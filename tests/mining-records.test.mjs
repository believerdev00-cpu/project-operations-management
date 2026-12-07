// Mining records: the mining form on a mining month.
//
//   1. profit = Selling − Buying − Operations − Taxes − Transportation, to the
//      cent, never stored (shared/mining.js);
//   2. the month's Project Manager adds, corrects and removes their records;
//   3. the General Manager, staff, a partner and another manager of the
//      operation are refused; the Director does not add a record but may
//      correct or remove one;
//   4. only a mining month keeps them; the date must fall in the month; an
//      amount is never negative;
//   5. every change is in the month's history;
//   6. the Excel copy is the Director's only, with the form's header row and
//      profit as a formula.
//
// Drives the live API against a real database and removes what it creates.

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import ExcelJS from 'exceljs';
import { pool } from '../server/db/database.js';
import { directorSession } from './director.mjs';
import { createProject, removeProject } from './fixtures.mjs';
import { miningProfit, miningTotals } from '../shared/mining.js';

const API = process.env.API || 'http://localhost:5000';
const MONTH = '2094-03';
const OPERATION = 'mining';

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

section('1. Profit is worked out, to the cent');
check('1000 − 600 − 100 − 50 − 30 = 220', miningProfit({ sellingCost: 1000, buyingCost: 600, operationsCost: 100, taxes: 50, transportation: 30 }) === 220);
check('a loss is negative', miningProfit({ sellingCost: 100, buyingCost: 150, operationsCost: 0, taxes: 0, transportation: 0 }) === -50);
check('cents do not drift (0.1 + 0.2)', miningProfit({ sellingCost: 0.3, buyingCost: 0.1, operationsCost: 0.2, taxes: 0, transportation: 0 }) === 0);
check('blank amounts count as nothing', miningProfit({ sellingCost: '500', buyingCost: '' }) === 500);
const sums = miningTotals([
  { buyingCost: 10.01, sellingCost: 20, operationsCost: 1, taxes: 1, transportation: 1 },
  { buyingCost: 0.02, sellingCost: 5, operationsCost: 0, taxes: 0, transportation: 0.5 }
]);
check('totals add each column and the profit', sums.buyingCost === 10.03 && sums.sellingCost === 25 && sums.profit === 11.47 && sums.count === 2, sums);

try {
  section('setup');
  await pool.query("DELETE FROM users WHERE username LIKE 'zz-mine-%'");
  const director = await directorSession();
  const admin = director.token;
  const pm = await person('zz-mine-pm', 'manager', OPERATION);
  const otherManager = await person('zz-mine-other', 'manager', OPERATION);
  const gm = await person('zz-mine-gm', 'general-manager', null);
  const staff = await person('zz-mine-staff', 'staff', OPERATION);
  const partner = await person('zz-mine-partner', 'partner', OPERATION);
  const projectId = await createProject(OPERATION, { managerId: pm.id });
  await pool.query('DELETE FROM monthly_plans WHERE sector = $1 AND month = $2::date', [OPERATION, `${MONTH}-01`]);
  const plan = await post(admin, '/api/monthly-plans', {
    operation: OPERATION, month: MONTH, managerId: pm.id, projectId, approvedBudget: 5000,
    objectives: [{ title: 'ZZTEST extract ore', targetQuantity: 10, targetUnit: 'tonnes' }]
  });
  check('a mining month run by the Project Manager', plan.status === 201, plan.body);
  const planId = plan.body.id;
  created.plans.push(planId);
  const base = `/api/monthly-plans/${planId}/mining-records`;
  const form = { date: `${MONTH}-05`, buyingCost: 600, sellingCost: 1000, operationsCost: 100, taxes: 50, transportation: 30, remarks: 'ZZTEST first load' };

  section('2. The Project Manager keeps the records');
  const added = await post(pm.token, base, form);
  const first = added.body.records?.[0];
  check('the PM adds a record', added.status === 201 && added.body.records?.length === 1, added.body);
  check('  profit is worked out as 220', first?.profit === 220 && added.body.totals?.profit === 220, first);
  const column = await pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'mining_records' AND column_name = 'profit'");
  check('  profit is not a stored column', column.rowCount === 0);
  const edited = await put(pm.token, `${base}/${first?.id}`, { sellingCost: 500, remarks: 'ZZTEST sold cheaper' });
  const after = edited.body.records?.[0];
  check('the PM corrects it; profit follows (a loss of 280)', edited.status === 200 && after?.profit === -280 && after.buyingCost === 600 && after.remarks === 'ZZTEST sold cheaper', edited.body);
  const second = await post(pm.token, base, { ...form, date: `${MONTH}-20`, remarks: 'ZZTEST second' });
  check('a second record', second.status === 201 && second.body.records.length === 2 && second.body.totals.profit === -60, second.body.totals);
  const secondId = second.body.records.find((record) => record.remarks === 'ZZTEST second')?.id;
  const removedByPm = await del(pm.token, `${base}/${secondId}`);
  check('the PM removes their record', removedByPm.status === 200 && removedByPm.body.records.length === 1, removedByPm.body);

  section('3. Nobody else writes them');
  const byOther = await post(otherManager.token, base, form);
  check('another manager of mining is refused', byOther.status === 403 && byOther.body.code === 'NOT_YOUR_PLAN', byOther.body);
  const otherEdit = await put(otherManager.token, `${base}/${first?.id}`, { taxes: 1 });
  check('  and cannot correct one', otherEdit.status === 403, otherEdit.body);
  const otherDelete = await del(otherManager.token, `${base}/${first?.id}`);
  check('  or remove one', otherDelete.status === 403, otherDelete.body);
  const otherRead = await api(otherManager.token, base);
  check('  but reads them, like the rest of the month', otherRead.status === 200 && otherRead.body.records.length === 1, otherRead.body);
  const byGm = await post(gm.token, base, form);
  check('the General Manager is refused', byGm.status === 403, byGm.body);
  const gmEdit = await put(gm.token, `${base}/${first?.id}`, { taxes: 1 });
  check('  and cannot correct one', gmEdit.status === 403, gmEdit.body);
  const byStaff = await post(staff.token, base, form);
  check('staff are refused', [403, 404].includes(byStaff.status), `${byStaff.status} ${JSON.stringify(byStaff.body)}`);
  const byPartner = await post(partner.token, base, form);
  check('a partner is refused', byPartner.status === 403, `${byPartner.status} ${JSON.stringify(byPartner.body)}`);
  const byDirector = await post(admin, base, form);
  check('the Director does not add one: the manager records', byDirector.status === 403 && byDirector.body.code === 'MANAGER_RECORDS', byDirector.body);
  const directorEdit = await put(admin, `${base}/${first?.id}`, { taxes: 10 });
  check('the Director corrects one', directorEdit.status === 200 && directorEdit.body.records[0].taxes === 10 && directorEdit.body.records[0].profit === -240, directorEdit.body);

  section('4. Mining months only, inside the month, never negative');
  const outside = await post(pm.token, base, { ...form, date: '2094-04-01' });
  check('a date outside the month is refused', outside.status === 400 && outside.body.code === 'DAY_OUTSIDE_MONTH', outside.body);
  const noDate = await post(pm.token, base, { ...form, date: '' });
  check('a record without a date is refused', noDate.status === 400 && noDate.body.code === 'DAY_REQUIRED', noDate.body);
  const negative = await post(pm.token, base, { ...form, taxes: -5 });
  check('a negative amount is refused', negative.status === 400 && negative.body.code === 'BAD_COST', negative.body);
  const notNumber = await post(pm.token, base, { ...form, transportation: 'lots' });
  check('an amount that is not a number is refused', notNumber.status === 400 && notNumber.body.code === 'BAD_COST', notNumber.body);
  const negativeEdit = await put(pm.token, `${base}/${first?.id}`, { buyingCost: -1 });
  check('  also on a correction', negativeEdit.status === 400 && negativeEdit.body.code === 'BAD_COST', negativeEdit.body);
  await pool.query('DELETE FROM monthly_plans WHERE sector = $1 AND month = $2::date', ['agriculture', `${MONTH}-01`]);
  const farmPlan = await post(admin, '/api/monthly-plans', {
    operation: 'agriculture', month: MONTH, approvedBudget: 100, objectives: [{ title: 'ZZTEST plant' }]
  });
  created.plans.push(farmPlan.body.id);
  const notMining = await api(admin, `/api/monthly-plans/${farmPlan.body.id}/mining-records`);
  check('a month that is not mining has no mining records (409)', farmPlan.status === 201 && notMining.status === 409 && notMining.body.code === 'NOT_MINING_PLAN', notMining.body);

  section('5. The month\'s history');
  const history = await pool.query("SELECT action FROM monthly_plan_history WHERE plan_id = $1 AND action LIKE 'Mining record%'", [planId]);
  const actions = new Set(history.rows.map((row) => row.action));
  check('added, changed and removed are all written down', ['Mining record added', 'Mining record changed', 'Mining record removed'].every((action) => actions.has(action)), [...actions]);

  section('6. The Excel copy');
  const exportPath = `/api/reports/mining-records/export?projectId=${encodeURIComponent(projectId)}&from=${MONTH}&to=${MONTH}&language=en`;
  const pmFile = await api(pm.token, exportPath);
  check('the Project Manager cannot download it', pmFile.status === 403 && pmFile.body.code === 'EXPORT_DIRECTOR_ONLY', pmFile.body);
  const gmFile = await api(gm.token, exportPath);
  check('nor can the General Manager', gmFile.status === 403, gmFile.body);
  const badRange = await api(admin, '/api/reports/mining-records/export?from=March');
  check('a month that is not YYYY-MM is refused', badRange.status === 400, badRange.body);
  const response = await fetch(`${API}${exportPath}`, { headers: { Authorization: `Bearer ${admin}` } });
  const bytes = Buffer.from(await response.arrayBuffer());
  check('the Director gets a spreadsheet', response.status === 200
    && response.headers.get('content-type')?.includes('spreadsheetml') && bytes.subarray(0, 2).toString() === 'PK', `${response.status} ${response.headers.get('content-type')}`);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes);
  const sheet = workbook.worksheets[0];
  const header = [1, 2, 3, 4, 5, 6, 7, 8].map((column) => sheet.getRow(4).getCell(column).value);
  check('  its header row is the form, in order', JSON.stringify(header) === JSON.stringify(
    ['Date', 'Buying cost', 'Selling cost', 'Operations cost', 'Taxes', 'Transportation', 'Profit', 'Remarks']), header);
  const profitCell = sheet.getRow(5).getCell(7).value;
  check('  profit is an Excel formula', profitCell?.formula === 'C5-B5-D5-E5-F5' && profitCell.result === -240, profitCell);
  const totalRow = sheet.getRow(6);
  check('  with a totals row', totalRow.getCell(1).value === 'Total' && totalRow.getCell(2).value?.formula === 'SUM(B5:B5)', totalRow.getCell(2).value);

  section('2b. The Director removes one');
  const directorDelete = await del(admin, `${base}/${first?.id}`);
  check('the Director removes a record', directorDelete.status === 200 && directorDelete.body.records.length === 0, directorDelete.body);
} catch (error) {
  failed += 1;
  console.log(`  FAIL  the suite stopped: ${error.stack || error.message}`);
} finally {
  for (const id of created.plans) if (id) await pool.query('DELETE FROM monthly_plans WHERE id = $1', [id]);
  await removeProject(OPERATION);
  await pool.query("DELETE FROM users WHERE username LIKE 'zz-mine-%'");
  await pool.end();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

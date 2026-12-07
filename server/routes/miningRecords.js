// Mining records: the mining form, kept on a mining month. Mounted at
// /api/monthly-plans/:id/mining-records, so every route starts from a month
// the caller may read (loadPlan scopes it in SQL, as the month's own routes do).
//
//   GET    /                  the month's records, with their totals
//   POST   /                  the Project Manager adds a record
//   PUT    /:recordId         the Project Manager, or the Director, corrects it
//   DELETE /:recordId         the Project Manager, or the Director, removes it
//
// And, mounted at /api/reports/mining-records, the Director's Excel copy:
//
//   GET    /export            ?projectId=&from=YYYY-MM&to=YYYY-MM
//
// The form, in the order the business asked for it: Date, Buying cost, Selling
// cost, Operations cost, Taxes, Transportation, Profit, Remarks. Profit is never
// stored (shared/mining.js works it out). Amounts are USD, like a month's money.

import express from 'express';
import ExcelJS from 'exceljs';
import { pool, safeRollback } from '../db/database.js';
import { asyncRoute, isAdmin, isValidDate, parseId, validNumber } from '../lib/http.js';
import { canReadPlan, canWorkPlan, formatUsd, isPlanOpen, monthKey, toDateOnly } from '../lib/monthly.js';
import { round2 } from '../lib/rates.js';
import { PlanError, loadPlan, logPlanHistory } from './monthlyPlans.js';
import { MINING_AMOUNT_FIELDS, miningProfit, miningTotals } from '../../shared/mining.js';
import { knownLanguage, translate } from '../../shared/strings.js';

const router = express.Router({ mergeParams: true });
export const miningExportRouter = express.Router();

const COLUMN_OF = {
  buyingCost: 'buying_cost', sellingCost: 'selling_cost', operationsCost: 'operations_cost',
  taxes: 'taxes', transportation: 'transportation'
};

function mapRecord(row) {
  const record = {
    id: row.id,
    planId: row.plan_id,
    projectId: row.project_id,
    date: toDateOnly(row.record_date),
    buyingCost: Number(row.buying_cost),
    sellingCost: Number(row.selling_cost),
    operationsCost: Number(row.operations_cost),
    taxes: Number(row.taxes),
    transportation: Number(row.transportation),
    remarks: row.remarks || '',
    createdBy: row.created_by,
    createdByName: row.created_by_name || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
  return { ...record, profit: miningProfit(record) };
}

async function loadRecords(db, planId) {
  const result = await db.query(
    'SELECT * FROM mining_records WHERE plan_id = $1 ORDER BY record_date, id', [planId]
  );
  const records = result.rows.map(mapRecord);
  return { records, totals: miningTotals(records) };
}

// The month must be a mining month the caller may read. Returns the refusal, or null.
function readRefusal(user, plan) {
  if (!canReadPlan(user, plan)) return { status: 403, body: { message: 'This plan belongs to another project.' } };
  if (plan.sector !== 'mining') {
    return { status: 409, body: { code: 'NOT_MINING_PLAN', message: 'Mining records are kept only on a mining month.' } };
  }
  return null;
}

// Who may write, and when. `directorToo` lets the Director correct or remove a
// record; only the month's Project Manager adds one (the same person who
// records its days -- canWorkPlan, shared/planRoles.js).
function writeRefusal(user, plan, { directorToo }) {
  const unreadable = readRefusal(user, plan);
  if (unreadable) return unreadable;
  if (isAdmin(user)) {
    if (!directorToo) {
      return { status: 403, body: { code: 'MANAGER_RECORDS', message: 'The manager of this project records what happened. The Director reads it.' } };
    }
  } else {
    if (user.role === 'manager' && !plan.project_id) {
      return { status: 409, body: { code: 'PLAN_WITHOUT_PROJECT', message: 'This month is not filed under a project yet. Ask the Director to choose its project.' } };
    }
    if (!canWorkPlan(user, plan)) {
      return { status: 403, body: { code: 'NOT_YOUR_PLAN', message: 'Only the manager of this project can record its mining figures.' } };
    }
  }
  if (plan.status === 'Draft') {
    return { status: 409, body: { code: 'PLAN_NOT_CONFIRMED', message: 'The Director has not confirmed this month yet.' } };
  }
  if (!isPlanOpen(plan)) {
    return { status: 400, body: { code: 'PLAN_CLOSED', message: 'This month has been closed. Ask the Director to reopen it.' } };
  }
  return null;
}

// The form as sent. `partial` (a correction) keeps what is not sent.
function readForm(payload, plan, { partial }) {
  const values = {};
  if (!partial || payload.date !== undefined) {
    const date = payload.date ? String(payload.date).slice(0, 10) : '';
    if (!date || !isValidDate(date)) {
      return { error: { status: 400, body: { code: 'DAY_REQUIRED', message: 'Give the date of this record.' } } };
    }
    if (monthKey(date) !== monthKey(plan.month)) {
      return { error: { status: 400, body: { code: 'DAY_OUTSIDE_MONTH', month: monthKey(plan.month), message: `That day is outside this month. Choose a day in ${monthKey(plan.month)}.` } } };
    }
    values.record_date = date;
  }
  for (const field of MINING_AMOUNT_FIELDS) {
    if (partial && payload[field] === undefined) continue;
    const raw = payload[field] === '' || payload[field] === null || payload[field] === undefined ? 0 : payload[field];
    if (!validNumber(raw)) {
      return { error: { status: 400, body: { code: 'BAD_COST', message: 'Each amount must be a number that is not negative.' } } };
    }
    values[COLUMN_OF[field]] = round2(raw);
  }
  if (!partial || payload.remarks !== undefined) {
    values.remarks = typeof payload.remarks === 'string' ? payload.remarks.trim().slice(0, 4000) : '';
  }
  return { values };
}

function historyNote(record) {
  return `${record.date} · ${formatUsd(record.buyingCost)} → ${formatUsd(record.sellingCost)} · ${formatUsd(record.profit)}`;
}

router.get('/', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = readRefusal(req.user, plan);
  if (refusal) return res.status(refusal.status).json(refusal.body);
  res.json(await loadRecords(pool, plan.id));
}));

router.post('/', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = writeRefusal(req.user, plan, { directorToo: false });
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const form = readForm(req.body || {}, plan, { partial: false });
  if (form.error) return res.status(form.error.status).json(form.error.body);
  const v = form.values;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO mining_records (plan_id, project_id, record_date, buying_cost, selling_cost, operations_cost,
                                   taxes, transportation, remarks, created_by, created_by_name, updated_by)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $10) RETURNING *`,
      [plan.id, plan.project_id || null, v.record_date, v.buying_cost, v.selling_cost, v.operations_cost,
        v.taxes, v.transportation, v.remarks, req.user.id, req.user.name]
    );
    const record = mapRecord(inserted.rows[0]);
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Mining record added', field: 'miningRecord', oldValue: null, newValue: record.id, note: historyNote(record)
    }]);
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.status(201).json(await loadRecords(pool, plan.id));
}));

router.put('/:recordId', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = writeRefusal(req.user, plan, { directorToo: true });
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const recordId = parseId(req.params.recordId);
  if (!recordId) return res.status(404).json({ message: 'That mining record was not found.' });
  const form = readForm(req.body || {}, plan, { partial: true });
  if (form.error) return res.status(form.error.status).json(form.error.body);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query(
      'SELECT * FROM mining_records WHERE id = $1 AND plan_id = $2 FOR UPDATE', [recordId, plan.id]
    );
    if (!found.rowCount) {
      await safeRollback(client);
      return res.status(404).json({ message: 'That mining record was not found.' });
    }
    const before = mapRecord(found.rows[0]);
    const columns = Object.keys(form.values);
    if (columns.length) {
      const sets = columns.map((column, index) => `${column} = $${index + 3}${column === 'record_date' ? '::date' : ''}`);
      await client.query(
        `UPDATE mining_records SET ${sets.join(', ')}, updated_by = $2, updated_at = NOW() WHERE id = $1`,
        [recordId, req.user.id, ...columns.map((column) => form.values[column])]
      );
    }
    const after = mapRecord((await client.query('SELECT * FROM mining_records WHERE id = $1', [recordId])).rows[0]);
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Mining record changed', field: 'miningRecord',
      oldValue: historyNote(before), newValue: historyNote(after), note: after.date
    }]);
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.json(await loadRecords(pool, plan.id));
}));

router.delete('/:recordId', asyncRoute(async (req, res) => {
  const plan = await loadPlan(req.params.id, req.user);
  const refusal = writeRefusal(req.user, plan, { directorToo: true });
  if (refusal) return res.status(refusal.status).json(refusal.body);
  const recordId = parseId(req.params.recordId);
  if (!recordId) return res.status(404).json({ message: 'That mining record was not found.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const removed = await client.query(
      'DELETE FROM mining_records WHERE id = $1 AND plan_id = $2 RETURNING *', [recordId, plan.id]
    );
    if (!removed.rowCount) {
      await safeRollback(client);
      return res.status(404).json({ message: 'That mining record was not found.' });
    }
    const gone = mapRecord(removed.rows[0]);
    await logPlanHistory(client, plan.id, req.user, [{
      action: 'Mining record removed', field: 'miningRecord', oldValue: historyNote(gone), newValue: null, note: gone.date
    }]);
    await client.query('COMMIT');
  } catch (error) {
    await safeRollback(client);
    throw error;
  } finally {
    client.release();
  }
  res.json(await loadRecords(pool, plan.id));
}));

router.use((error, req, res, next) => {
  if (error instanceof PlanError) return res.status(error.status).json({ message: error.message });
  next(error);
});

// ---- the Director's Excel copy ----------------------------------------------
//
// Director only, like every other export (reports.js): the file is the copy
// that leaves the building. One project or every mining project, over a range
// of months. Profit is an Excel formula on each row, so a figure corrected in
// the file corrects its profit too.

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

miningExportRouter.get('/export', asyncRoute(async (req, res) => {
  if (!isAdmin(req.user)) {
    return res.status(403).json({ message: 'Only the Director can export a report.', code: 'EXPORT_DIRECTOR_ONLY' });
  }
  const from = req.query.from ? String(req.query.from) : null;
  const to = req.query.to ? String(req.query.to) : null;
  if ((from && !MONTH.test(from)) || (to && !MONTH.test(to))) {
    return res.status(400).json({ code: 'BAD_DATE', message: 'Give the months as YYYY-MM.' });
  }
  const values = [];
  const where = ["p.sector = 'mining'"];
  if (req.query.projectId) { values.push(String(req.query.projectId)); where.push(`m.project_id = $${values.length}`); }
  if (from) { values.push(`${from}-01`); where.push(`m.record_date >= $${values.length}::date`); }
  if (to) { values.push(`${to}-01`); where.push(`m.record_date < ($${values.length}::date + INTERVAL '1 month')`); }
  const result = await pool.query(
    `SELECT m.*, pr.name AS project_name FROM mining_records m
       JOIN monthly_plans p ON p.id = m.plan_id
       LEFT JOIN projects pr ON pr.id = m.project_id
      WHERE ${where.join(' AND ')}
      ORDER BY m.record_date, m.id`,
    values
  );
  const language = knownLanguage(req.query.language || req.get('accept-language'));
  const t = (key) => translate(language, key);
  const workbook = buildMiningWorkbook(result.rows.map((row) => ({ ...mapRecord(row), projectName: row.project_name })), t,
    { projectName: req.query.projectId ? result.rows[0]?.project_name || '' : '', from, to });

  const slug = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
  const subject = req.query.projectId && result.rows[0]?.project_name ? slug(result.rows[0].project_name) : 'mining';
  const stem = `mining-records-${subject}${from ? `-${from}` : ''}${to ? `-to-${to}` : ''}`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${stem}.xlsx"`);
  await workbook.xlsx.write(res);
  res.end();
}));

export const MINING_HEADER_KEYS = ['mining.date', 'mining.buyingCost', 'mining.sellingCost', 'mining.operationsCost',
  'mining.taxes', 'mining.transportation', 'mining.profit', 'mining.remarks'];

export function buildMiningWorkbook(records, t, { projectName = '', from = null, to = null } = {}) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'PMS';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet(t('mining.title').slice(0, 31));
  const money = '#,##0.00;[Red]-#,##0.00';

  sheet.mergeCells('A1:H1');
  sheet.getCell('A1').value = [t('mining.title'), projectName].filter(Boolean).join(' — ');
  sheet.getCell('A1').font = { bold: true, size: 14 };
  sheet.mergeCells('A2:H2');
  sheet.getCell('A2').value = [from || to ? `${from || '…'} → ${to || '…'}` : '', t('mining.usdNote')].filter(Boolean).join(' · ');
  sheet.getCell('A2').font = { italic: true, color: { argb: 'FF555555' } };

  sheet.columns = [{ width: 12 }, { width: 15 }, { width: 15 }, { width: 16 }, { width: 12 }, { width: 15 }, { width: 15 }, { width: 50 }];
  const header = sheet.getRow(4);
  MINING_HEADER_KEYS.forEach((key, index) => {
    const cell = header.getCell(index + 1);
    cell.value = t(key);
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } };
    cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  });
  header.height = 30;

  let rowNumber = 5;
  for (const record of records) {
    const row = sheet.getRow(rowNumber);
    const [y, m, d] = record.date.split('-').map(Number);
    row.getCell(1).value = new Date(Date.UTC(y, m - 1, d));
    row.getCell(1).numFmt = 'dd/mm/yyyy';
    row.getCell(2).value = record.buyingCost;
    row.getCell(3).value = record.sellingCost;
    row.getCell(4).value = record.operationsCost;
    row.getCell(5).value = record.taxes;
    row.getCell(6).value = record.transportation;
    row.getCell(7).value = { formula: `C${rowNumber}-B${rowNumber}-D${rowNumber}-E${rowNumber}-F${rowNumber}`, result: record.profit };
    row.getCell(8).value = record.remarks;
    for (let column = 2; column <= 7; column += 1) row.getCell(column).numFmt = money;
    rowNumber += 1;
  }
  const last = rowNumber - 1;
  const totals = miningTotals(records);
  const total = sheet.getRow(rowNumber);
  total.getCell(1).value = t('mining.total');
  const sums = [['B', totals.buyingCost], ['C', totals.sellingCost], ['D', totals.operationsCost], ['E', totals.taxes], ['F', totals.transportation]];
  sums.forEach(([letter, result], index) => {
    total.getCell(index + 2).value = records.length ? { formula: `SUM(${letter}5:${letter}${last})`, result } : 0;
    total.getCell(index + 2).numFmt = money;
  });
  total.getCell(7).value = { formula: `C${rowNumber}-B${rowNumber}-D${rowNumber}-E${rowNumber}-F${rowNumber}`, result: totals.profit };
  total.getCell(7).numFmt = money;
  total.font = { bold: true };
  total.eachCell((cell) => { cell.border = { top: { style: 'thin' }, bottom: { style: 'double' } }; });
  sheet.views = [{ state: 'frozen', ySplit: 4 }];
  return workbook;
}

export default router;

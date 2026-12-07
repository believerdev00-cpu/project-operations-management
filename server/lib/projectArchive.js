// Everything about one project, in one ZIP file, for the Director.
//
// What is in it:
//
//   report.pdf / report.xlsx   the project's full report -- buildReport over
//                              every day the project has a record on, so it is
//                              the same report the Reports page prints, only
//                              for the project's whole life
//   days.csv                   every day recorded on the project's monthly
//                              plans, in the columns of the day form
//   weekly-plans.csv           every weekly plan: what each week aimed at, the
//                              money asked, approved and spent
//   discussion.txt             the project's discussion with its partners
//   files/days/...             the photos and papers attached to recorded days
//   files/activities/...       the receipts and proof on its activities
//   files/trips/...            the evidence on its trips
//   missing-files.txt          only when a record points at a file the store no
//                              longer has, so a gap is said rather than hidden
//
// Every word in the files comes from shared/strings.js in the language the
// Director is reading in, as the report exports do. Money stays as formatUsd
// writes it on screen. Files are read through server/lib/storage.js, so the
// archive works the same on disk and on Vercel Blob, and are added one at a
// time: a project with hundreds of photos never holds them all open at once.

import archiver from 'archiver';
import { PassThrough } from 'node:stream';
import { pool } from '../db/database.js';
import { readFile } from './storage.js';
import { toDateOnly } from './monthly.js';
import { translate } from '../../shared/strings.js';
import { DAY_COLUMNS } from '../../shared/dailyReport.js';
import { addDays } from '../../shared/weeks.js';
import { buildReport, buildWorkbook, resolveFilters, resolvePeriod, writePdf } from '../routes/reports.js';

// A name safe to put inside a ZIP on every system: no path separators, nothing
// Windows refuses, nothing that climbs out of its folder.
export function safeName(text, fallback = 'file') {
  const cleaned = String(text || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s-]+/, '')
    .slice(0, 90);
  return cleaned || fallback;
}

// The same name twice in one folder would overwrite in most unzip tools.
function uniqueNamer() {
  const used = new Set();
  return (folder, name) => {
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : '';
    let candidate = `${folder}/${name}`;
    for (let n = 2; used.has(candidate.toLowerCase()); n += 1) candidate = `${folder}/${stem} (${n})${extension}`;
    used.add(candidate.toLowerCase());
    return candidate;
  };
}

// A CSV cell, quoted when it must be. A leading = + - @ is prefixed with an
// apostrophe so a spreadsheet opening the file never runs it as a formula.
function cell(value) {
  let text = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function csv(rows) {
  // The byte-order mark is what makes Excel read the file as UTF-8, so the
  // Kinyarwanda, French and Swahili words arrive intact.
  return `﻿${rows.map((row) => row.map(cell).join(',')).join('\r\n')}\r\n`;
}

// The first and last day the project has anything on, so the report covers its
// whole life. A project with nothing yet covers this month.
async function projectSpan(projectId) {
  const found = await pool.query(
    `SELECT LEAST(
              (SELECT MIN(month) FROM monthly_plans WHERE project_id = $1),
              (SELECT MIN(created_at)::date FROM activities WHERE project_id = $1),
              (SELECT MIN(created_at)::date FROM movements WHERE project_id = $1)
            )::text AS first,
            GREATEST(
              (SELECT (MAX(month) + INTERVAL '1 month' - INTERVAL '1 day')::date FROM monthly_plans WHERE project_id = $1),
              (SELECT MAX(created_at)::date FROM activities WHERE project_id = $1),
              (SELECT MAX(created_at)::date FROM movements WHERE project_id = $1),
              CURRENT_DATE
            )::text AS last`,
    [projectId]
  );
  const today = toDateOnly(new Date());
  return {
    start: found.rows[0]?.first ? found.rows[0].first.slice(0, 10) : `${today.slice(0, 7)}-01`,
    end: found.rows[0]?.last ? found.rows[0].last.slice(0, 10) : today
  };
}

async function daysCsv(projectId, language) {
  const t = (key) => translate(language, key);
  const rows = (await pool.query(
    `SELECT to_char(p.month, 'YYYY-MM') AS month, r.report_date::text AS day, o.title, o.target_unit,
            r.notes, r.quantity_done, r.cost, r.work_status, r.remarks,
            (SELECT COUNT(*) FROM plan_report_evidence e WHERE e.report_id = r.id)::int AS photos
       FROM plan_daily_reports r
       JOIN monthly_plans p ON p.id = r.plan_id
       LEFT JOIN plan_objectives o ON o.id = r.objective_id
      WHERE p.project_id = $1
      ORDER BY r.report_date, r.id`,
    [projectId]
  )).rows;
  const header = [t('archive.month'), ...DAY_COLUMNS.map((column) => t(`day.${column}`)), t('archive.unit')];
  const byColumn = (row) => ({
    date: row.day.slice(0, 10),
    activity: row.title || '',
    description: row.notes || '',
    quantity: Number(row.quantity_done),
    cost: Number(row.cost).toFixed(2),
    status: row.work_status || '',
    remarks: row.remarks || '',
    photos: row.photos
  });
  return csv([header, ...rows.map((row) => {
    const values = byColumn(row);
    return [row.month, ...DAY_COLUMNS.map((column) => values[column]), row.target_unit || ''];
  })]);
}

async function weeksCsv(projectId, language) {
  const t = (key) => translate(language, key);
  const rows = (await pool.query(
    `SELECT to_char(p.month, 'YYYY-MM') AS month, to_char(w.week_start, 'YYYY-MM-DD') AS week_start,
            w.status, w.approved_amount, w.decision_note, w.notes AS week_notes,
            o.title, o.target_unit, i.target_quantity, i.amount, i.notes,
            (SELECT COALESCE(SUM(d.cost), 0) FROM plan_daily_reports d
              WHERE d.plan_id = p.id AND d.report_date BETWEEN w.week_start AND w.week_start + 6) AS week_spent
       FROM weekly_plans w
       JOIN monthly_plans p ON p.id = w.plan_id
       LEFT JOIN weekly_plan_items i ON i.weekly_plan_id = w.id
       LEFT JOIN plan_objectives o ON o.id = i.objective_id
      WHERE p.project_id = $1
      ORDER BY p.month, w.week_start, i.sort_order, i.id`,
    [projectId]
  )).rows;
  const header = [
    t('archive.month'), t('week.weekOf'), t('archive.weekEnd'), t('table.status'), t('day.activity'),
    t('week.quantity'), t('archive.unit'), t('week.amount'), t('field.notes'),
    t('week.approvedForWeek'), t('week.spentThisWeek'), t('week.decisionNote')
  ];
  return csv([header, ...rows.map((row) => [
    row.month, row.week_start, addDays(row.week_start, 6), t(`week.status.${row.status}`), row.title || '',
    row.target_quantity === null ? '' : Number(row.target_quantity), row.target_unit || '',
    row.amount === null ? '' : Number(row.amount).toFixed(2), [row.week_notes, row.notes].filter(Boolean).join(' · '),
    row.approved_amount === null ? '' : Number(row.approved_amount).toFixed(2), Number(row.week_spent).toFixed(2),
    row.decision_note || ''
  ])]);
}

async function discussionText(projectId, language) {
  const rows = (await pool.query(
    `SELECT id, parent_id, subject_type, subject_id, author_name, author_role, body, created_at
       FROM partner_comments WHERE project_id = $1
      ORDER BY COALESCE(parent_id, id), created_at, id`,
    [projectId]
  )).rows;
  if (!rows.length) return `${translate(language, 'archive.noDiscussion')}\r\n`;
  return rows.map((row) => {
    const when = new Date(row.created_at).toISOString().slice(0, 16).replace('T', ' ');
    const indent = row.parent_id ? '    ' : '';
    return `${indent}[${when}] ${row.author_name}: ${String(row.body).replace(/\r?\n/g, `\r\n${indent}  `)}`;
  }).join('\r\n\r\n') + '\r\n';
}

// The files behind the project, each with the folder it goes in and the name
// it is given there: the record's date and title first, so they sort by when.
const FILE_SOURCES = [
  {
    folder: 'plan-reports',
    zipFolder: 'files/days',
    sql: `SELECT e.stored_name, e.original_name, r.report_date::text AS day, o.title
            FROM plan_report_evidence e
            JOIN plan_daily_reports r ON r.id = e.report_id
            JOIN monthly_plans p ON p.id = r.plan_id
            LEFT JOIN plan_objectives o ON o.id = r.objective_id
           WHERE p.project_id = $1 ORDER BY r.report_date, e.id`
  },
  {
    folder: 'activities',
    zipFolder: 'files/activities',
    sql: `SELECT e.stored_name, e.original_name, a.created_at::date::text AS day, a.activity AS title
            FROM activity_evidence e JOIN activities a ON a.id = e.activity_id
           WHERE a.project_id = $1 ORDER BY a.created_at, e.id`
  },
  {
    folder: 'movements',
    zipFolder: 'files/trips',
    sql: `SELECT e.stored_name, e.original_name, m.created_at::date::text AS day, m.id AS title
            FROM movement_evidence e JOIN movements m ON m.id = e.movement_id
           WHERE m.project_id = $1 ORDER BY m.created_at, e.id`
  }
];

// Adds one entry and waits until the archive has written it, so the next file
// is not opened before this one is finished.
function appendAndWait(archive, source, name) {
  return new Promise((resolve, reject) => {
    const done = () => { archive.off('error', failed); resolve(); };
    const failed = (error) => { archive.off('entry', done); reject(error); };
    archive.once('entry', done);
    archive.once('error', failed);
    archive.append(source, { name });
  });
}

// The Director's project, written to `res` as a ZIP. `project` is the projects
// row, already authorised by the caller.
export async function sendProjectArchive(req, res, project, language) {
  const t = (key) => translate(language, key);
  const span = await projectSpan(project.id);
  const period = resolvePeriod({ period: 'custom', start: span.start, end: span.end });
  const choice = await resolveFilters(req.user, { project: project.id });
  const report = await buildReport(req.user, period, choice);
  const [days, weeks, discussion, workbook] = await Promise.all([
    daysCsv(project.id, language),
    weeksCsv(project.id, language),
    discussionText(project.id, language),
    buildWorkbook(report, language).then((book) => book.xlsx.writeBuffer())
  ]);

  const slug = safeName(project.name, project.id).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="project-${slug}-${span.end}.zip"`);
  res.setHeader('Cache-Control', 'private, no-store');

  const archive = archiver('zip', { zlib: { level: 6 } });
  archive.on('warning', (warning) => console.warn('[project-archive]', warning.message));
  archive.pipe(res);
  const name = uniqueNamer();
  const root = safeName(`${project.name}`, project.id);

  try {
    const pdf = new PassThrough();
    writePdf(report, pdf, language);
    await appendAndWait(archive, pdf, `${root}/${t('archive.reportFile')}.pdf`);
    await appendAndWait(archive, Buffer.from(workbook), `${root}/${t('archive.reportFile')}.xlsx`);
    await appendAndWait(archive, Buffer.from(days, 'utf8'), `${root}/${t('archive.daysFile')}.csv`);
    await appendAndWait(archive, Buffer.from(weeks, 'utf8'), `${root}/${t('archive.weeksFile')}.csv`);
    await appendAndWait(archive, Buffer.from(discussion, 'utf8'), `${root}/${t('archive.discussionFile')}.txt`);

    const missing = [];
    for (const source of FILE_SOURCES) {
      const rows = (await pool.query(source.sql, [project.id])).rows;
      for (const row of rows) {
        const label = safeName(`${String(row.day || '').slice(0, 10)} ${row.title || ''} - ${row.original_name}`, row.stored_name);
        const file = await readFile(source.folder, row.stored_name);
        if (!file) {
          missing.push(`${source.zipFolder}/${label}`);
          continue;
        }
        await appendAndWait(archive, file, name(`${root}/${source.zipFolder}`, label));
      }
    }
    if (missing.length) {
      await appendAndWait(archive, Buffer.from(`${t('archive.missingIntro')}\r\n\r\n${missing.join('\r\n')}\r\n`, 'utf8'),
        `${root}/${t('archive.missingFile')}.txt`);
    }
    await archive.finalize();
  } catch (error) {
    // The headers are gone already; all that is left is to stop, so the
    // browser reports a failed download rather than a quietly broken file.
    console.error('[project-archive] failed:', error?.message || error);
    archive.abort();
    res.destroy(error);
  }
}

// GET /api/reports/projects/:id/archive -- everything about one project as a
// ZIP (server/lib/projectArchive.js has what is in it).
//
// The Director's alone, like every exported report: the file is the copy that
// leaves the building, and the Director decided only they hand one out
// (EXPORT_DIRECTOR_ONLY in routes/reports.js). Checked before anything is read.

import express from 'express';
import { pool } from '../db/database.js';
import { asyncRoute, isAdmin } from '../lib/http.js';
import { knownLanguage } from '../../shared/strings.js';
import { sendProjectArchive } from '../lib/projectArchive.js';
import { ReportError } from './reports.js';

const router = express.Router({ mergeParams: true });

router.get('/', asyncRoute(async (req, res) => {
  if (!isAdmin(req.user)) {
    return res.status(403).json({ message: 'Only the Director can export a report.', code: 'EXPORT_DIRECTOR_ONLY' });
  }
  const id = String(req.params.id || '').slice(0, 50);
  const found = await pool.query('SELECT id, name, sector FROM projects WHERE id = $1', [id]);
  if (!found.rowCount) return res.status(404).json({ message: 'Project not found.' });
  const language = knownLanguage(req.query.language || req.get('accept-language'));
  return sendProjectArchive(req, res, found.rows[0], language);
}));

router.use((error, req, res, next) => {
  if (error instanceof ReportError) return res.status(error.status).json({ message: error.message });
  return next(error);
});

export default router;

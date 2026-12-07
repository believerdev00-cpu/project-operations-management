// Weekly plans: the project manager's month, broken into calendar weeks, each
// with the money asked for it.
//
// The shape:
//
//   monthly_plans          the Director's month (objectives + approved budget)
//     └── weekly_plans     one per calendar week (Monday-Sunday) that touches
//           │              the month: what the manager will do that week and
//           │              how much money it needs. The Director approves or
//           │              refuses the money.
//           └── weekly_plan_items   one per objective worked on that week: the
//                                   quantity aimed for and the money for it
//
// WHO DOES WHAT. The project manager -- the one who works the month -- writes
// the weeks and asks for the money. Only the Director decides it. The General
// Manager has no part in it (reads it like the rest of the month).
//
// THE MONEY RULE. Once a month has any weekly plan, the money approved for a
// week is a hard limit on the costs recorded on days in that week: a day in a
// week with nothing approved can record its work but no cost. A month with no
// weekly plan works exactly as before -- only the monthly ceiling applies --
// so every month already in the database keeps working the way it did.
//
// As everywhere else: no money moves through the platform. "Approved" records
// that the Director agreed to hand over that sum for that week, outside it.

export const WEEK_STATUSES = ['Pending', 'Approved', 'Refused'];

const statements = [
  `CREATE TABLE IF NOT EXISTS weekly_plans (
     id SERIAL PRIMARY KEY,
     plan_id INTEGER NOT NULL REFERENCES monthly_plans(id) ON DELETE CASCADE,
     -- The Monday the week starts on. A week that begins in the previous month
     -- still belongs to this one when some of its days fall in it.
     week_start DATE NOT NULL,
     notes TEXT NOT NULL DEFAULT '',
     -- What the latest request is waiting on, or what happened to it.
     status VARCHAR(20) NOT NULL DEFAULT 'Pending',
     -- The money the Director agreed for the week: the limit in force. NULL until
     -- the first approval. It is NOT cleared when the manager asks again or the
     -- Director refuses a top-up: money already agreed stays agreed until the
     -- Director agrees a different figure.
     approved_amount NUMERIC(18,2),
     decision_note TEXT NOT NULL DEFAULT '',
     requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
     requested_by_name VARCHAR(150) NOT NULL DEFAULT '',
     requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
     decided_by_name VARCHAR(150) NOT NULL DEFAULT '',
     decided_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `ALTER TABLE weekly_plans DROP CONSTRAINT IF EXISTS weekly_plans_status_check`,
  `ALTER TABLE weekly_plans ADD CONSTRAINT weekly_plans_status_check
     CHECK (status IN (${WEEK_STATUSES.map((status) => `'${status}'`).join(', ')}))`,
  `ALTER TABLE weekly_plans DROP CONSTRAINT IF EXISTS weekly_plans_amount_check`,
  `ALTER TABLE weekly_plans ADD CONSTRAINT weekly_plans_amount_check
     CHECK (approved_amount IS NULL OR approved_amount >= 0)`,
  // A week is always written from its Monday (ISODOW 1), so one week can never
  // be stored twice under two of its days.
  `ALTER TABLE weekly_plans DROP CONSTRAINT IF EXISTS weekly_plans_monday_check`,
  `ALTER TABLE weekly_plans ADD CONSTRAINT weekly_plans_monday_check
     CHECK (EXTRACT(ISODOW FROM week_start) = 1)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS weekly_plans_plan_week_idx ON weekly_plans(plan_id, week_start)`,
  `CREATE INDEX IF NOT EXISTS weekly_plans_pending_idx ON weekly_plans(status) WHERE status = 'Pending'`,

  // What the week aims at, objective by objective. The money asked for the
  // week is the sum of these rows' amounts -- derived, never stored, so it can
  // never disagree with the lines it is made of.
  `CREATE TABLE IF NOT EXISTS weekly_plan_items (
     id SERIAL PRIMARY KEY,
     weekly_plan_id INTEGER NOT NULL REFERENCES weekly_plans(id) ON DELETE CASCADE,
     objective_id INTEGER NOT NULL REFERENCES plan_objectives(id) ON DELETE CASCADE,
     -- How much of the objective the week aims to do. NULL for an objective with
     -- no countable target, or when the week works on it without a number.
     target_quantity NUMERIC(14,2),
     amount NUMERIC(18,2) NOT NULL DEFAULT 0,
     notes TEXT NOT NULL DEFAULT '',
     sort_order INTEGER NOT NULL DEFAULT 0
   )`,
  `ALTER TABLE weekly_plan_items DROP CONSTRAINT IF EXISTS weekly_plan_items_figures_check`,
  `ALTER TABLE weekly_plan_items ADD CONSTRAINT weekly_plan_items_figures_check
     CHECK ((target_quantity IS NULL OR target_quantity > 0) AND amount >= 0)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS weekly_plan_items_objective_idx ON weekly_plan_items(weekly_plan_id, objective_id)`,
  `CREATE INDEX IF NOT EXISTS weekly_plan_items_by_objective_idx ON weekly_plan_items(objective_id)`,

  // Months filed under no project, in an operation that runs exactly one: they
  // can only be that project's. The create-plan screen never asked for a
  // project, so every month typed in there was filed under none -- and a month
  // under no project has no Project Manager (shared/planRoles.js), so nobody
  // could plan its weeks or record its days, and a report for the project left
  // it out. Each link is written to the plan's history like any other project
  // change. An operation with several projects is left alone: which one a month
  // belongs to is the Director's call, made on the plan's settings. Runs on
  // every start and finds nothing once done.
  `WITH sole AS (
     SELECT sector, MIN(id) AS project_id FROM projects GROUP BY sector HAVING COUNT(*) = 1
   ), linked AS (
     UPDATE monthly_plans p SET project_id = sole.project_id, updated_at = NOW()
       FROM sole
      WHERE p.project_id IS NULL AND p.sector = sole.sector
     RETURNING p.id, p.project_id
   )
   INSERT INTO monthly_plan_history (plan_id, action, field, old_value, new_value, note, actor_id, actor_name)
   SELECT id, 'Project changed', 'projectId', NULL, project_id, '', NULL, '' FROM linked`
];

export async function migrateWeeklyModule(pool) {
  for (const statement of statements) {
    await pool.query(statement);
  }
}

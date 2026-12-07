// Mining records: what a mining month bought and sold, delivery by delivery.
//
// One row per record, in the order the mining form asks for it: Date, Buying
// cost, Selling cost, Operations cost, Taxes, Transportation and Remarks.
// Every amount is in USD, like the rest of a month's money.
//
// PROFIT IS NEVER STORED. It is Selling − Buying − Operations − Taxes −
// Transportation, worked out wherever it is shown (shared/mining.js), so it can
// never disagree with the five figures it is made of.
//
// WHO WRITES THEM. The month's Project Manager (shared/planRoles.js), the same
// person who records its days. The Director may correct or remove a record.
// Everybody who may read the month may read its records.

const statements = [
  `CREATE TABLE IF NOT EXISTS mining_records (
     id SERIAL PRIMARY KEY,
     plan_id INTEGER NOT NULL REFERENCES monthly_plans(id) ON DELETE CASCADE,
     project_id VARCHAR(50) REFERENCES projects(id) ON DELETE SET NULL,
     record_date DATE NOT NULL,
     buying_cost NUMERIC(18,2) NOT NULL DEFAULT 0,
     selling_cost NUMERIC(18,2) NOT NULL DEFAULT 0,
     operations_cost NUMERIC(18,2) NOT NULL DEFAULT 0,
     taxes NUMERIC(18,2) NOT NULL DEFAULT 0,
     transportation NUMERIC(18,2) NOT NULL DEFAULT 0,
     remarks TEXT NOT NULL DEFAULT '',
     created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
     created_by_name VARCHAR(150) NOT NULL DEFAULT '',
     updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`,
  `ALTER TABLE mining_records DROP CONSTRAINT IF EXISTS mining_records_amounts_check`,
  `ALTER TABLE mining_records ADD CONSTRAINT mining_records_amounts_check
     CHECK (buying_cost >= 0 AND selling_cost >= 0 AND operations_cost >= 0 AND taxes >= 0 AND transportation >= 0)`,
  `CREATE INDEX IF NOT EXISTS mining_records_plan_idx ON mining_records(plan_id, record_date)`,
  `CREATE INDEX IF NOT EXISTS mining_records_project_idx ON mining_records(project_id, record_date)`
];

export async function migrateMiningModule(pool) {
  for (const statement of statements) {
    await pool.query(statement);
  }
}

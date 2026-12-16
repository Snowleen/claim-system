/**
 * Postgres access. Production: Supabase via DATABASE_URL (use the pooler connection string).
 * Local dev without DATABASE_URL: an embedded Postgres (PGlite) stored in ./data/pg.
 * SQL is written with `?` placeholders; they are turned into $1, $2… here.
 */
const path = require('path');
const fs = require('fs');

const toPg = (sql) => { let i = 0; return sql.replace(/\?/g, () => `$${++i}`); };

let driver; // { query(sql, params) -> rows, exec(sql), tx(fn) }

function makeDriver() {
  if (process.env.DATABASE_URL) {
    const { Pool } = require('pg');
    const url = process.env.DATABASE_URL;
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url);
    const pool = new Pool({
      connectionString: url,
      ssl: local ? false : { rejectUnauthorized: false },
      max: Number(process.env.PG_POOL_MAX || 3),
      idleTimeoutMillis: 10_000,
    });
    return {
      query: async (sql, params = []) => (await pool.query(toPg(sql), params)).rows,
      exec: async (sql) => { await pool.query(sql); },
      tx: async (fn) => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const r = await fn(async (sql, params = []) => (await client.query(toPg(sql), params)).rows);
          await client.query('COMMIT');
          return r;
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      },
    };
  }
  if (process.env.VERCEL) throw new Error('DATABASE_URL is not set. Add your Supabase connection string in Vercel.');
  // Dev fallback. The module name is held in a variable so Vercel's bundler does not pull it in.
  const mod = '@electric-sql/pglite';
  const { PGlite } = require(mod);
  const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'pg');
  fs.mkdirSync(dir, { recursive: true });
  const pg = new PGlite(dir);
  return {
    query: async (sql, params = []) => (await pg.query(toPg(sql), params)).rows,
    exec: async (sql) => { await pg.exec(sql); },
    tx: (fn) => pg.transaction((t) => fn(async (sql, params = []) => (await t.query(toPg(sql), params)).rows)),
  };
}

const d = () => (driver ||= makeDriver());
const q = (sql, params) => d().query(sql, params);
const one = async (sql, params) => (await q(sql, params))[0];
const tx = (fn) => d().tx(fn);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS companies (
  id          SERIAL PRIMARY KEY,
  name        TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_companies_name ON companies (lower(name));

CREATE TABLE IF NOT EXISTS users (
  id                SERIAL PRIMARY KEY,
  company_id        INTEGER REFERENCES companies(id) ON DELETE RESTRICT,
  username          TEXT NOT NULL,
  name              TEXT NOT NULL DEFAULT '',
  email             TEXT,
  password_hash     TEXT NOT NULL,
  role              TEXT NOT NULL CHECK (role IN ('superadmin','admin','user')),
  reminder_day      INTEGER NOT NULL DEFAULT 7,
  reminders_enabled INTEGER NOT NULL DEFAULT 1,
  active            INTEGER NOT NULL DEFAULT 1,
  token_version     INTEGER NOT NULL DEFAULT 0,
  created_at        TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_username ON users (lower(username));

CREATE TABLE IF NOT EXISTS recurring_items (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title       TEXT NOT NULL,
  category    TEXT NOT NULL DEFAULT '',
  amount      DOUBLE PRECISION,
  notes       TEXT NOT NULL DEFAULT '',
  start_month TEXT NOT NULL,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS claims (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recurring_id  INTEGER REFERENCES recurring_items(id) ON DELETE SET NULL,
  title         TEXT NOT NULL,
  category      TEXT NOT NULL DEFAULT '',
  amount        DOUBLE PRECISION,
  claim_month   TEXT NOT NULL,
  expense_date  TEXT,
  notes         TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','submitted','approved','rejected')),
  submitted_at  TEXT,
  reviewed_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at   TEXT,
  review_note   TEXT NOT NULL DEFAULT '',
  invoice_file  TEXT,
  invoice_name  TEXT,
  receipt_file  TEXT,
  receipt_name  TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_claims_recurring_month
  ON claims (recurring_id, claim_month) WHERE recurring_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_claims_user ON claims (user_id);
CREATE INDEX IF NOT EXISTS ix_claims_submitted ON claims (submitted_at);
CREATE INDEX IF NOT EXISTS ix_claims_month ON claims (claim_month);

CREATE TABLE IF NOT EXISTS recurring_skips (
  recurring_id INTEGER NOT NULL REFERENCES recurring_items(id) ON DELETE CASCADE,
  claim_month  TEXT NOT NULL,
  PRIMARY KEY (recurring_id, claim_month)
);

CREATE TABLE IF NOT EXISTS reminder_log (
  user_id  INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period   TEXT NOT NULL,
  outcome  TEXT NOT NULL,
  sent_at  TEXT NOT NULL,
  PRIMARY KEY (user_id, period)
);

-- Supabase exposes the public schema through its REST API. Row level security with
-- no policies blocks that path; this server connects as the owner and is unaffected.
ALTER TABLE companies       ENABLE ROW LEVEL SECURITY;
ALTER TABLE users           ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE claims          ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_skips ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminder_log    ENABLE ROW LEVEL SECURITY;
`;

let ready;
/** Creates tables on first use (once per server instance). */
function init(seed) {
  return (ready ||= (async () => {
    await d().exec(SCHEMA);
    if (seed) await seed();
  })().catch((e) => { ready = null; throw e; }));
}

module.exports = { q, one, tx, init };

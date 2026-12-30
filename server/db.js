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

-- Most active accounts a company may have; NULL means no limit.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS max_users INTEGER;
-- Claim cut-off: claims are due on this day (1-28) of the month before the claim month; NULL means none.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS cutoff_day INTEGER;

-- Email capture (forwarded bills and receipts)
ALTER TABLE users  ADD COLUMN IF NOT EXISTS inbound_token TEXT;
ALTER TABLE users  ADD COLUMN IF NOT EXISTS own_addresses TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_inbound ON users (inbound_token) WHERE inbound_token IS NOT NULL;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE claims ADD COLUMN IF NOT EXISTS invoice_hash TEXT;
ALTER TABLE claims ADD COLUMN IF NOT EXISTS receipt_hash TEXT;

CREATE TABLE IF NOT EXISTS email_senders (
  id            SERIAL PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pattern       TEXT NOT NULL,
  label         TEXT NOT NULL DEFAULT '',
  recurring_id  INTEGER REFERENCES recurring_items(id) ON DELETE SET NULL,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_email_senders_user ON email_senders (user_id);

CREATE TABLE IF NOT EXISTS inbound_emails (
  id                SERIAL PRIMARY KEY,
  user_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_key       TEXT NOT NULL,
  from_email        TEXT NOT NULL DEFAULT '',
  sender_email      TEXT NOT NULL DEFAULT '',
  subject           TEXT NOT NULL DEFAULT '',
  received_at       TEXT NOT NULL,
  outcome           TEXT NOT NULL DEFAULT 'processing',
  detail            TEXT NOT NULL DEFAULT '',
  claim_id          INTEGER REFERENCES claims(id) ON DELETE SET NULL,
  verification_code TEXT,
  verification_link TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_inbound_message ON inbound_emails (user_id, message_key);

CREATE TABLE IF NOT EXISTS app_settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT ''
);

-- Supabase exposes the public schema through its REST API. Row level security with
-- no policies blocks that path; this server connects as the owner and is unaffected.
ALTER TABLE companies       ENABLE ROW LEVEL SECURITY;
ALTER TABLE users           ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE claims          ENABLE ROW LEVEL SECURITY;
ALTER TABLE recurring_skips ENABLE ROW LEVEL SECURITY;
ALTER TABLE reminder_log    ENABLE ROW LEVEL SECURITY;
ALTER TABLE email_senders   ENABLE ROW LEVEL SECURITY;
ALTER TABLE inbound_emails  ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_settings    ENABLE ROW LEVEL SECURITY;
`;

let ready;
let seeded;
/** Creates tables on first use (once per server instance), then runs the seed once if given. */
async function init(seed) {
  await (ready ||= d().exec(SCHEMA).catch((e) => { ready = null; throw e; }));
  if (seed) await (seeded ||= seed().catch((e) => { seeded = null; throw e; }));
}

module.exports = { q, one, tx, init };

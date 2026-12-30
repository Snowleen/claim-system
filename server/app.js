require('dotenv').config();
// Vercel reserves TZ, so the app timezone comes from APP_TZ. Node picks up a change to process.env.TZ at runtime.
process.env.TZ = process.env.APP_TZ || 'Asia/Kuala_Lumpur';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const cookieSession = require('cookie-session');
const bcrypt = require('bcryptjs');
const multer = require('multer');

const { q, one, tx, init } = require('./db');
const storage = require('./storage');
const { ymd, ym, nowStr, isYM, isYMD, isEmail, addMonths, dueDateFor, readCutoffDay, HttpError, str, money } = require('./util');
const { ensureRecurringClaims } = require('./claims-core');
const { runReminders, sendReminder, recipientOf } = require('./reminders');
const { mailEnabled } = require('./mailer');
const inbound = require('./inbound');

const IS_PROD = process.env.NODE_ENV === 'production' || !!process.env.VERCEL;

// ---------------------------------------------------------------------------
// Superadmin seed. The username is fixed; the password comes from SUPERADMIN_PASSWORD so it
// never sits in the (public) repository. Created once; a later password change in Settings sticks.
// If the existing superadmin has a different username (the login was renamed), it is renamed
// and its password reset to SUPERADMIN_PASSWORD, once.
// ---------------------------------------------------------------------------
const SUPER_USERNAME = process.env.SUPERADMIN_USERNAME || 'Snowleen0413';
async function seed() {
  const pw = process.env.SUPERADMIN_PASSWORD;
  const cur = await one("SELECT id, username FROM users WHERE role = 'superadmin' ORDER BY id LIMIT 1");
  if (cur) {
    if (cur.username.toLowerCase() === SUPER_USERNAME.toLowerCase()) return;
    if (!pw) {
      console.warn(`Superadmin is still ${cur.username}: set SUPERADMIN_PASSWORD to rename it to ${SUPER_USERNAME}.`);
      return;
    }
    if (await one('SELECT 1 FROM users WHERE lower(username) = lower(?) AND id != ?', [SUPER_USERNAME, cur.id])) {
      console.warn(`Cannot rename superadmin: another account already uses ${SUPER_USERNAME}.`);
      return;
    }
    await q('UPDATE users SET username = ?, password_hash = ?, token_version = token_version + 1 WHERE id = ?',
      [SUPER_USERNAME, bcrypt.hashSync(pw, 10), cur.id]);
    console.log(`Superadmin account renamed from ${cur.username} to ${SUPER_USERNAME}.`);
    return;
  }
  if (!pw) {
    console.warn('No superadmin yet: set SUPERADMIN_PASSWORD to create it.');
    return;
  }
  await q('INSERT INTO users (username, name, password_hash, role, created_at) VALUES (?,?,?,?,?)',
    [SUPER_USERNAME, 'Super Admin', bcrypt.hashSync(pw, 10), 'superadmin', nowStr()]);
  console.log(`Superadmin account ${SUPER_USERNAME} created.`);
}

function sessionSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (IS_PROD) throw new Error('SESSION_SECRET must be set in production.');
  const dir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, '.session-secret');
  if (!fs.existsSync(f)) fs.writeFileSync(f, crypto.randomBytes(48).toString('hex'));
  return fs.readFileSync(f, 'utf8').trim();
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  next();
});
// Email webhook first: it needs a bigger body limit than the rest of the API.
inbound.mountWebhook(app);
app.use(express.json({ limit: '200kb' }));
app.use(cookieSession({
  name: 'claims.sid',
  keys: [sessionSecret()],
  maxAge: 7 * 24 * 3600 * 1000,
  httpOnly: true,
  sameSite: 'lax',
  secure: IS_PROD,
}));
// On Vercel, public/ is served by the CDN; this covers local runs.
app.use(express.static(path.join(__dirname, '..', 'public')));

const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

// Make sure tables exist before any API call (cheap after the first one per instance).
app.use('/api', wrap(async (req, res, next) => { await init(seed); next(); }));

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
const USER_SQL = `SELECT u.*, c.name AS company_name, c.active AS company_active, c.cutoff_day AS company_cutoff_day
                  FROM users u LEFT JOIN companies c ON c.id = u.company_id`;

app.use('/api', wrap(async (req, res, next) => {
  const s = req.session;
  if (s && s.uid) {
    const u = await one(`${USER_SQL} WHERE u.id = ?`, [s.uid]);
    if (u && u.active && u.token_version === s.v && (u.role === 'superadmin' || u.company_active)) {
      req.user = u;
      s.t = Math.floor(Date.now() / 600_000); // refresh the cookie at most every 10 minutes
    } else {
      req.session = null;
    }
  }
  next();
}));

const publicUser = (u) => ({
  id: u.id,
  username: u.username,
  name: u.name,
  email: recipientOf(u),
  role: u.role,
  company_id: u.company_id,
  company_name: u.company_name || null,
  company_cutoff_day: u.company_cutoff_day ?? null,
  reminder_day: u.reminder_day,
  reminders_enabled: !!u.reminders_enabled,
});

const requireAuth = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please log in.' }));
const requireRole = (...roles) => (req, res, next) =>
  !req.user ? res.status(401).json({ error: 'Please log in.' })
  : roles.includes(req.user.role) ? next()
  : res.status(403).json({ error: 'You do not have access to this.' });
const isReviewer = (u) => u.role === 'admin' || u.role === 'superadmin';

// Login throttle: 8 failures per username+IP locks for 10 minutes (per server instance).
const failures = new Map();

app.post('/api/auth/login', wrap(async (req, res) => {
  const username = str(req.body.username, 200);
  const password = String(req.body.password || '');
  const key = `${req.ip}|${username.toLowerCase()}`;
  const f = failures.get(key);
  if (f && f.until > Date.now()) throw new HttpError(429, 'Too many attempts. Try again in a few minutes.');

  const u = await one(`${USER_SQL} WHERE lower(u.username) = lower(?)`, [username]);
  // Only the superadmin signs in with a username; everyone else signs in with their email address.
  const allowed = u && (u.role === 'superadmin' || isEmail(username));
  if (!allowed || !bcrypt.compareSync(password, u.password_hash)) {
    const expired = f && f.until && f.until <= Date.now();
    const n = (f && !expired ? f.count : 0) + 1;
    failures.set(key, { count: n, until: n >= 8 ? Date.now() + 10 * 60 * 1000 : 0 });
    throw new HttpError(401, 'Wrong email or password.');
  }
  if (!u.active) throw new HttpError(403, 'This account is disabled.');
  if (u.role !== 'superadmin' && !u.company_active) throw new HttpError(403, 'Your company is disabled.');
  failures.delete(key);
  req.session = { uid: u.id, v: u.token_version };
  res.json({ user: publicUser(u) });
}));

app.post('/api/auth/logout', (req, res) => { req.session = null; res.json({ ok: true }); });

app.get('/api/auth/me', requireAuth, (req, res) =>
  res.json({ user: publicUser(req.user), mailEnabled: mailEnabled(), today: ymd() }));

app.post('/api/auth/change-password', requireAuth, wrap(async (req, res) => {
  const { current, next: nextPw } = req.body;
  if (!bcrypt.compareSync(String(current || ''), req.user.password_hash)) throw new HttpError(400, 'Current password is wrong.');
  if (String(nextPw || '').length < 8) throw new HttpError(400, 'New password must be at least 8 characters.');
  // Bumping token_version logs out every other device.
  const r = await one('UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ? RETURNING token_version',
    [bcrypt.hashSync(String(nextPw), 10), req.user.id]);
  req.session = { uid: req.user.id, v: r.token_version };
  res.json({ ok: true });
}));

app.put('/api/me/settings', requireAuth, wrap(async (req, res) => {
  const u = req.user;
  const name = str(req.body.name, 100);
  const day = Number(req.body.reminder_day);
  if (!Number.isInteger(day) || day < 1 || day > 28) throw new HttpError(400, 'Reminder day must be between 1 and 28.');
  let email = u.email;
  if (u.role === 'superadmin') {
    email = str(req.body.email, 200) || null;
    if (email && !isEmail(email)) throw new HttpError(400, 'Email address is not valid.');
  }
  await q('UPDATE users SET name = ?, email = ?, reminder_day = ?, reminders_enabled = ? WHERE id = ?',
    [name, email, day, req.body.reminders_enabled ? 1 : 0, u.id]);
  res.json({ user: publicUser(await one(`${USER_SQL} WHERE u.id = ?`, [u.id])) });
}));

app.post('/api/me/test-reminder', requireAuth, wrap(async (req, res) => {
  res.json(await sendReminder(req.user));
}));

// Daily reminder job. Vercel Cron calls this with "Authorization: Bearer <CRON_SECRET>".
app.get('/api/cron/reminders', wrap(async (req, res) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.get('authorization') !== `Bearer ${secret}`) throw new HttpError(401, 'Unauthorized');
  res.json(await runReminders());
}));

inbound.mountRoutes(app, { requireAuth, wrap });

// ---------------------------------------------------------------------------
// Monthly (recurring) items
// ---------------------------------------------------------------------------
function readRecurring(body) {
  const title = str(body.title, 150);
  if (!title) throw new HttpError(400, 'Title is required.');
  const start = str(body.start_month, 7) || ym();
  if (!isYM(start)) throw new HttpError(400, 'Start month is not valid.');
  return { title, category: str(body.category, 60), amount: money(body.amount), notes: str(body.notes, 1000), start_month: start };
}
async function ownRecurring(req) {
  const r = await one('SELECT * FROM recurring_items WHERE id = ? AND user_id = ?', [Number(req.params.id) || 0, req.user.id]);
  if (!r) throw new HttpError(404, 'Monthly item not found.');
  return r;
}

app.get('/api/recurring', requireAuth, wrap(async (req, res) => {
  res.json(await q(`SELECT r.*,
      (SELECT status FROM claims c WHERE c.recurring_id = r.id AND c.claim_month = ? LIMIT 1) AS this_month_status
      FROM recurring_items r WHERE r.user_id = ? ORDER BY r.active DESC, r.title`, [ym(), req.user.id]));
}));

app.post('/api/recurring', requireAuth, wrap(async (req, res) => {
  const d = readRecurring(req.body);
  const r = await one(`INSERT INTO recurring_items (user_id, title, category, amount, notes, start_month, created_at)
                       VALUES (?,?,?,?,?,?,?) RETURNING id`,
    [req.user.id, d.title, d.category, d.amount, d.notes, d.start_month, nowStr()]);
  await ensureRecurringClaims({ userId: req.user.id }, ym());
  res.json({ id: r.id });
}));

app.put('/api/recurring/:id', requireAuth, wrap(async (req, res) => {
  const cur = await ownRecurring(req);
  const d = readRecurring(req.body);
  const active = req.body.active === undefined ? cur.active : req.body.active ? 1 : 0;
  await tx(async (tq) => {
    await tq('UPDATE recurring_items SET title=?, category=?, amount=?, notes=?, start_month=?, active=? WHERE id=?',
      [d.title, d.category, d.amount, d.notes, d.start_month, active, cur.id]);
    // Keep the still-unsubmitted generated claims in step with the item.
    await tq(`UPDATE claims SET title=?, category=?, amount=?, updated_at=? WHERE recurring_id=? AND status='pending'`,
      [d.title, d.category, d.amount, nowStr(), cur.id]);
  });
  await ensureRecurringClaims({ userId: req.user.id }, ym());
  res.json({ ok: true });
}));

app.delete('/api/recurring/:id', requireAuth, wrap(async (req, res) => {
  const cur = await ownRecurring(req);
  const gone = await tx(async (tq) => {
    const pend = await tq(`DELETE FROM claims WHERE recurring_id = ? AND status = 'pending' RETURNING invoice_file, receipt_file`, [cur.id]);
    await tq('DELETE FROM recurring_items WHERE id = ?', [cur.id]);
    return pend;
  });
  await storage.remove(gone.flatMap((c) => [c.invoice_file, c.receipt_file]));
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------
const MIME_EXT = {
  'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif',
  'image/heic': '.heic', 'image/heif': '.heif', 'application/pdf': '.pdf',
};
// Vercel caps a request at 4.5 MB; the browser shrinks photos before upload.
const MAX_UPLOAD = 4 * 1024 * 1024;
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD, files: 2 },
  fileFilter: (req, file, cb) =>
    MIME_EXT[file.mimetype] ? cb(null, true) : cb(new HttpError(400, 'Attachments must be an image (JPG, PNG, WEBP, HEIC) or a PDF.')),
}).fields([{ name: 'invoice', maxCount: 1 }, { name: 'receipt', maxCount: 1 }]);

const withUpload = (req, res, next) =>
  upload(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') err = new HttpError(400, 'Each attachment must be 4 MB or smaller.');
    next(err);
  });

async function storeUpload(file) {
  if (!file) return null;
  return { key: await storage.put(file.buffer, file.mimetype, MIME_EXT[file.mimetype]), name: str(file.originalname, 200) };
}

const CLAIM_SQL = `SELECT c.*, u.name AS user_name, u.username AS user_username, u.company_id,
                   co.name AS company_name, co.cutoff_day AS company_cutoff_day,
                   rv.name AS reviewer_name, rv.username AS reviewer_username
                   FROM claims c JOIN users u ON u.id = c.user_id
                   LEFT JOIN companies co ON co.id = u.company_id
                   LEFT JOIN users rv ON rv.id = c.reviewed_by`;

const getClaim = (id) => one(`${CLAIM_SQL} WHERE c.id = ?`, [Number(id) || 0]);
const canView = (u, c) => c.user_id === u.id || u.role === 'superadmin' || (u.role === 'admin' && c.company_id === u.company_id);
const canReview = (u, c) => u.role === 'superadmin' || (u.role === 'admin' && c.company_id === u.company_id && c.user_id !== u.id);

async function viewable(req) {
  const c = await getClaim(req.params.id);
  if (!c || !canView(req.user, c)) throw new HttpError(404, 'Claim not found.');
  return c;
}
async function owned(req) {
  const c = await viewable(req);
  if (c.user_id !== req.user.id) throw new HttpError(403, 'Only the person who made this claim can change it.');
  return c;
}
const claimOut = (c, u) => {
  const { invoice_file, receipt_file, invoice_hash, receipt_hash, ...rest } = c;
  const due = dueDateFor(c.claim_month, c.company_cutoff_day);
  // Overdue: past the company's cut-off, or (no cut-off) the claim month has ended.
  const overdue = ['pending', 'rejected'].includes(c.status) && (due ? ymd() > due : c.claim_month < ym());
  return { ...rest, due_date: due, overdue, has_invoice: !!invoice_file, has_receipt: !!receipt_file, can_review: canReview(u, c), mine: c.user_id === u.id };
};

/** WHERE clause for a claim list from the query string, honouring the caller's role. */
function claimFilter(u, qs) {
  const where = [];
  const params = [];
  const scope = qs.scope === 'company' && isReviewer(u) ? 'company' : 'mine';
  if (scope === 'mine') { where.push('c.user_id = ?'); params.push(u.id); }
  else if (u.role === 'admin') { where.push('u.company_id = ?'); params.push(u.company_id); }
  else if (qs.company_id) { where.push('u.company_id = ?'); params.push(Number(qs.company_id) || 0); }
  if (scope === 'company' && qs.user_id) { where.push('c.user_id = ?'); params.push(Number(qs.user_id) || 0); }

  if (qs.status) {
    const st = String(qs.status).split(',').filter((s) => ['pending', 'submitted', 'approved', 'rejected'].includes(s));
    if (st.length) { where.push(`c.status IN (${st.map(() => '?').join(',')})`); params.push(...st); }
  }
  if (qs.month && isYM(qs.month)) { where.push('c.claim_month = ?'); params.push(qs.month); }
  if (qs.from && isYMD(qs.from)) { where.push('substr(c.submitted_at, 1, 10) >= ?'); params.push(qs.from); }
  if (qs.to && isYMD(qs.to)) { where.push('substr(c.submitted_at, 1, 10) <= ?'); params.push(qs.to); }
  if (qs.q) {
    where.push('(c.title ILIKE ? OR c.category ILIKE ? OR c.notes ILIKE ? OR u.name ILIKE ? OR u.username ILIKE ?)');
    const like = `%${String(qs.q).slice(0, 100).replace(/[\\%_]/g, '\\$&')}%`;
    params.push(like, like, like, like, like);
  }
  return { scope, where: where.length ? `WHERE ${where.join(' AND ')}` : '', params };
}

function recurringScope(u, scope, companyId) {
  if (scope === 'mine') return { userId: u.id };
  if (u.role === 'admin') return { companyId: u.company_id };
  return companyId ? { companyId: Number(companyId) || 0 } : { all: true };
}

app.get('/api/claims', requireAuth, wrap(async (req, res) => {
  const f = claimFilter(req.user, req.query);
  await ensureRecurringClaims(recurringScope(req.user, f.scope, req.query.company_id), ym());
  const order = req.query.from || req.query.to ? 'c.submitted_at DESC' : 'c.claim_month DESC, c.status, c.title';
  const rows = await q(`${CLAIM_SQL} ${f.where} ORDER BY ${order} LIMIT 2000`, f.params);
  res.json(rows.map((c) => claimOut(c, req.user)));
}));

function readClaimBody(body) {
  const title = str(body.title, 150);
  if (!title) throw new HttpError(400, 'Title is required.');
  const claim_month = str(body.claim_month, 7) || ym();
  if (!isYM(claim_month)) throw new HttpError(400, 'Claim month is not valid.');
  const expense_date = str(body.expense_date, 10) || null;
  if (expense_date && !isYMD(expense_date)) throw new HttpError(400, 'Expense date is not valid.');
  return { title, category: str(body.category, 60), amount: money(body.amount), claim_month, expense_date, notes: str(body.notes, 2000) };
}
function readSubmittedDate(v) {
  const d = str(v, 10);
  if (!d || d === ymd()) return nowStr();
  if (!isYMD(d)) throw new HttpError(400, 'Submitted date is not valid.');
  if (d > ymd()) throw new HttpError(400, 'Submitted date cannot be in the future.');
  return `${d} 12:00:00`;
}

app.post('/api/claims', requireAuth, withUpload, wrap(async (req, res) => {
  const d = readClaimBody(req.body);
  const submit = req.body.submit === 'true' || req.body.submit === true;
  const submittedAt = submit ? readSubmittedDate(req.body.submitted_date) : null;
  const inv = await storeUpload(req.files?.invoice?.[0]);
  let rec;
  try {
    rec = await storeUpload(req.files?.receipt?.[0]);
    const now = nowStr();
    const r = await one(`INSERT INTO claims (user_id, title, category, amount, claim_month, expense_date, notes, status, submitted_at,
                         invoice_file, invoice_name, receipt_file, receipt_name, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
      [req.user.id, d.title, d.category, d.amount, d.claim_month, d.expense_date, d.notes,
        submit ? 'submitted' : 'pending', submittedAt,
        inv?.key ?? null, inv?.name ?? null, rec?.key ?? null, rec?.name ?? null, now, now]);
    res.json(claimOut(await getClaim(r.id), req.user));
  } catch (e) {
    await storage.remove([inv?.key, rec?.key]);
    throw e;
  }
}));

app.put('/api/claims/:id', requireAuth, withUpload, wrap(async (req, res) => {
  const c = await owned(req);
  if (c.status === 'approved') throw new HttpError(409, 'Approved claims cannot be changed.');
  const d = readClaimBody(req.body);
  const inv = await storeUpload(req.files?.invoice?.[0]);
  let rec;
  try {
    rec = await storeUpload(req.files?.receipt?.[0]);
    let { invoice_file, invoice_name, receipt_file, receipt_name } = c;
    const drop = [];
    if (inv || req.body.remove_invoice === 'true') { drop.push(c.invoice_file); invoice_file = inv?.key ?? null; invoice_name = inv?.name ?? null; }
    if (rec || req.body.remove_receipt === 'true') { drop.push(c.receipt_file); receipt_file = rec?.key ?? null; receipt_name = rec?.name ?? null; }
    await q(`UPDATE claims SET title=?, category=?, amount=?, claim_month=?, expense_date=?, notes=?,
             invoice_file=?, invoice_name=?, receipt_file=?, receipt_name=?, updated_at=? WHERE id=?`,
      [d.title, d.category, d.amount, d.claim_month, d.expense_date, d.notes,
        invoice_file, invoice_name, receipt_file, receipt_name, nowStr(), c.id]);
    await storage.remove(drop);
    res.json(claimOut(await getClaim(c.id), req.user));
  } catch (e) {
    await storage.remove([inv?.key, rec?.key]);
    throw e;
  }
}));

app.delete('/api/claims/:id', requireAuth, wrap(async (req, res) => {
  const c = await owned(req);
  if (c.status === 'approved' || c.status === 'submitted') throw new HttpError(409, 'Submitted or approved claims cannot be deleted. Unsubmit it first.');
  await tx(async (tq) => {
    if (c.recurring_id) await tq('INSERT INTO recurring_skips (recurring_id, claim_month) VALUES (?,?) ON CONFLICT DO NOTHING', [c.recurring_id, c.claim_month]);
    await tq('DELETE FROM claims WHERE id = ?', [c.id]);
  });
  await storage.remove([c.invoice_file, c.receipt_file]);
  res.json({ ok: true });
}));

app.post('/api/claims/:id/submit', requireAuth, wrap(async (req, res) => {
  const c = await owned(req);
  if (!['pending', 'rejected'].includes(c.status)) throw new HttpError(409, 'This claim is already submitted.');
  await q(`UPDATE claims SET status='submitted', submitted_at=?, reviewed_by=NULL, reviewed_at=NULL, review_note='', updated_at=? WHERE id=?`,
    [readSubmittedDate(req.body.submitted_date), nowStr(), c.id]);
  res.json(claimOut(await getClaim(c.id), req.user));
}));

app.post('/api/claims/:id/unsubmit', requireAuth, wrap(async (req, res) => {
  const c = await owned(req);
  if (c.status !== 'submitted') throw new HttpError(409, 'Only claims waiting for approval can be unsubmitted.');
  await q(`UPDATE claims SET status='pending', submitted_at=NULL, updated_at=? WHERE id=?`, [nowStr(), c.id]);
  res.json(claimOut(await getClaim(c.id), req.user));
}));

for (const action of ['approve', 'reject']) {
  app.post(`/api/claims/:id/${action}`, requireAuth, wrap(async (req, res) => {
    const c = await viewable(req);
    if (!canReview(req.user, c)) throw new HttpError(403, 'You cannot review this claim (admins cannot approve their own claims).');
    const note = str(req.body.note, 1000);
    if (action === 'reject' && !note) throw new HttpError(400, 'Please give a reason for rejecting.');
    if (action === 'approve' && c.status !== 'submitted') throw new HttpError(409, 'Only submitted claims can be approved.');
    if (action === 'reject' && !['submitted', 'approved'].includes(c.status)) throw new HttpError(409, 'Only submitted or approved claims can be rejected.');
    const now = nowStr();
    await q('UPDATE claims SET status=?, reviewed_by=?, reviewed_at=?, review_note=?, updated_at=? WHERE id=?',
      [action === 'approve' ? 'approved' : 'rejected', req.user.id, now, note, now, c.id]);
    res.json(claimOut(await getClaim(c.id), req.user));
  }));
}

app.get('/api/claims/:id/file/:kind', requireAuth, wrap(async (req, res) => {
  const c = await viewable(req);
  const kind = req.params.kind === 'receipt' ? 'receipt' : req.params.kind === 'invoice' ? 'invoice' : null;
  const key = kind && c[`${kind}_file`];
  if (!key) throw new HttpError(404, 'No attachment.');
  const name = (c[`${kind}_name`] || `${kind}${path.extname(key)}`).replace(/["\r\n]/g, '');
  res.set('Cache-Control', 'private, no-store');
  await storage.send(res, key, name, !!req.query.download);
}));

// ---------------------------------------------------------------------------
// Dashboard + calendar
// ---------------------------------------------------------------------------
app.get('/api/dashboard', requireAuth, wrap(async (req, res) => {
  const month = isYM(req.query.month) ? req.query.month : ym();
  const base = claimFilter(req.user, { scope: req.query.scope, company_id: req.query.company_id, user_id: req.query.user_id });
  const rscope = recurringScope(req.user, base.scope, req.query.company_id);
  await ensureRecurringClaims(rscope, month);
  await ensureRecurringClaims(rscope, addMonths(month, 1));
  const and = base.where ? `${base.where} AND` : 'WHERE';
  // Claims due for submission in `month`: that claim month, or next month's when the company has a cut-off.
  const dueMonth = 'CASE WHEN co.cutoff_day IS NULL THEN ? ELSE ? END';
  const next = addMonths(month, 1);
  const list = async (cond, p, order) =>
    (await q(`${CLAIM_SQL} ${and} ${cond} ORDER BY ${order}`, [...base.params, ...p])).map((c) => claimOut(c, req.user));

  const [dueThisMonth, submittedThisMonth, outstanding] = await Promise.all([
    list(`c.claim_month = ${dueMonth}`, [month, next], 'c.title'),
    list(`substr(c.submitted_at, 1, 7) = ? AND c.status IN ('submitted','approved','rejected')`, [month], 'c.submitted_at DESC'),
    list(`c.status IN ('pending','rejected') AND c.claim_month <= ${dueMonth}`, [month, next], 'c.claim_month, c.title'),
  ]);

  const sum = (arr) => Math.round(arr.reduce((s, c) => s + (c.amount || 0), 0) * 100) / 100;
  const by = (arr, st) => arr.filter((c) => c.status === st);
  const counted = submittedThisMonth.filter((c) => c.status !== 'rejected');
  const dueMonthly = dueThisMonth.filter((c) => c.recurring_id);

  res.json({
    month,
    scope: base.scope,
    summary: {
      due: { count: dueThisMonth.length, amount: sum(dueThisMonth) },
      monthly: { count: dueMonthly.length, done: dueMonthly.filter((c) => ['submitted', 'approved'].includes(c.status)).length },
      submitted: { count: counted.length, amount: sum(counted) },
      awaiting: { count: by(submittedThisMonth, 'submitted').length, amount: sum(by(submittedThisMonth, 'submitted')) },
      approved: { count: by(submittedThisMonth, 'approved').length, amount: sum(by(submittedThisMonth, 'approved')) },
      outstanding: { count: outstanding.length, amount: sum(outstanding) },
      overdue: { count: outstanding.filter((c) => c.overdue).length },
      rejected: { count: by(outstanding, 'rejected').length },
    },
    submitted: submittedThisMonth,
    outstanding,
  });
}));

// Per-day totals of submitted claims for a whole year (calendar view).
app.get('/api/calendar', requireAuth, wrap(async (req, res) => {
  const year = /^\d{4}$/.test(req.query.year || '') ? req.query.year : String(new Date().getFullYear());
  const f = claimFilter(req.user, { scope: req.query.scope, company_id: req.query.company_id, user_id: req.query.user_id, status: req.query.status });
  const and = f.where ? `${f.where} AND` : 'WHERE';
  const days = await q(`SELECT substr(c.submitted_at, 1, 10) AS day, COUNT(*)::int AS count,
                        ROUND(SUM(COALESCE(c.amount, 0))::numeric, 2)::float8 AS amount
                        FROM claims c JOIN users u ON u.id = c.user_id
                        ${and} c.submitted_at IS NOT NULL AND substr(c.submitted_at, 1, 4) = ?
                        GROUP BY 1 ORDER BY 1`, [...f.params, year]);
  res.json({ year, days });
}));

// People a reviewer can filter by.
app.get('/api/people', requireRole('admin', 'superadmin'), wrap(async (req, res) => {
  const cid = req.user.role === 'admin' ? req.user.company_id : req.query.company_id ? Number(req.query.company_id) || 0 : null;
  res.json(cid
    ? await q('SELECT id, name, username, role FROM users WHERE company_id = ? ORDER BY name, username', [cid])
    : await q("SELECT id, name, username, role FROM users WHERE role != 'superadmin' ORDER BY name, username"));
}));

// ---------------------------------------------------------------------------
// Superadmin: companies & users
// ---------------------------------------------------------------------------
const superOnly = requireRole('superadmin');

/** User limit from a form: empty means no limit, otherwise a whole number from 1 to 100000. */
function readMaxUsers(v) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 100000) throw new HttpError(400, 'User limit must be a whole number of 1 or more, or empty for no limit.');
  return n;
}

const activeCount = async (companyId) =>
  (await one('SELECT COUNT(*)::int AS n FROM users WHERE company_id = ? AND active = 1', [companyId])).n;

/** Company admins may only add or re-enable accounts while the company is under its user limit. */
async function requireSeat(companyId) {
  const c = await one('SELECT max_users FROM companies WHERE id = ?', [companyId]);
  if (c && c.max_users != null && (await activeCount(companyId)) >= c.max_users) {
    throw new HttpError(409, `Your company has reached its limit of ${c.max_users} active users. Disable an account or ask the system administrator to raise the limit.`);
  }
}

app.get('/api/admin/companies', superOnly, wrap(async (req, res) => {
  res.json(await q(`SELECT co.*,
      (SELECT COUNT(*)::int FROM users u WHERE u.company_id = co.id) AS user_count,
      (SELECT COUNT(*)::int FROM users u WHERE u.company_id = co.id AND u.active = 1) AS active_count,
      (SELECT COUNT(*)::int FROM users u WHERE u.company_id = co.id AND u.role = 'admin') AS admin_count
      FROM companies co ORDER BY co.name`));
}));

app.post('/api/admin/companies', superOnly, wrap(async (req, res) => {
  const name = str(req.body.name, 120);
  if (!name) throw new HttpError(400, 'Company name is required.');
  const maxUsers = readMaxUsers(req.body.max_users);
  const cutoff = readCutoffDay(req.body.cutoff_day);
  if (await one('SELECT 1 FROM companies WHERE lower(name) = lower(?)', [name])) throw new HttpError(409, 'A company with this name already exists.');
  const r = await one('INSERT INTO companies (name, max_users, cutoff_day, created_at) VALUES (?, ?, ?, ?) RETURNING id', [name, maxUsers, cutoff, nowStr()]);
  res.json({ id: r.id });
}));

app.put('/api/admin/companies/:id', superOnly, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  const cur = await one('SELECT * FROM companies WHERE id = ?', [id]);
  if (!cur) throw new HttpError(404, 'Company not found.');
  const name = str(req.body.name, 120) || cur.name;
  if (await one('SELECT 1 FROM companies WHERE lower(name) = lower(?) AND id != ?', [name, id])) throw new HttpError(409, 'A company with this name already exists.');
  const active = req.body.active === undefined ? cur.active : req.body.active ? 1 : 0;
  const maxUsers = req.body.max_users === undefined ? cur.max_users : readMaxUsers(req.body.max_users);
  const cutoff = req.body.cutoff_day === undefined ? cur.cutoff_day : readCutoffDay(req.body.cutoff_day);
  await q('UPDATE companies SET name = ?, active = ?, max_users = ?, cutoff_day = ? WHERE id = ?', [name, active, maxUsers, cutoff, id]);
  res.json({ ok: true });
}));

app.delete('/api/admin/companies/:id', superOnly, wrap(async (req, res) => {
  const id = Number(req.params.id) || 0;
  if (await one('SELECT 1 FROM users WHERE company_id = ?', [id])) throw new HttpError(409, "Remove or move this company's users first, or disable the company instead.");
  await q('DELETE FROM companies WHERE id = ?', [id]);
  res.json({ ok: true });
}));

app.get('/api/admin/users', superOnly, wrap(async (req, res) => {
  const cid = req.query.company_id ? Number(req.query.company_id) || 0 : null;
  res.json(await q(`SELECT u.id, u.username, u.name, u.role, u.company_id, u.active, u.created_at, c.name AS company_name,
      (SELECT COUNT(*)::int FROM claims cl WHERE cl.user_id = u.id) AS claim_count
      FROM users u LEFT JOIN companies c ON c.id = u.company_id
      WHERE u.role != 'superadmin' ${cid ? 'AND u.company_id = ?' : ''} ORDER BY c.name, u.role, u.username`, cid ? [cid] : []));
}));

async function readUserBody(body, creating) {
  const out = { name: str(body.name, 100), role: body.role === 'admin' ? 'admin' : 'user', company_id: Number(body.company_id) || 0 };
  if (!(await one('SELECT 1 FROM companies WHERE id = ?', [out.company_id]))) throw new HttpError(400, 'Please choose a company.');
  if (creating) {
    out.username = str(body.username, 200).toLowerCase();
    if (!isEmail(out.username)) throw new HttpError(400, 'Username must be an email address.');
  }
  if (creating || body.password) {
    if (String(body.password || '').length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
    out.password_hash = bcrypt.hashSync(String(body.password), 10);
  }
  return out;
}

app.post('/api/admin/users', superOnly, wrap(async (req, res) => {
  const d = await readUserBody(req.body, true);
  if (await one('SELECT 1 FROM users WHERE lower(username) = lower(?)', [d.username])) throw new HttpError(409, 'A user with this email already exists.');
  const r = await one(`INSERT INTO users (company_id, username, name, email, password_hash, role, created_at)
                       VALUES (?,?,?,?,?,?,?) RETURNING id`,
    [d.company_id, d.username, d.name, d.username, d.password_hash, d.role, nowStr()]);
  res.json({ id: r.id });
}));

async function managedUser(req) {
  const u = await one(`SELECT * FROM users WHERE id = ? AND role != 'superadmin'`, [Number(req.params.id) || 0]);
  if (!u) throw new HttpError(404, 'User not found.');
  return u;
}

app.put('/api/admin/users/:id', superOnly, wrap(async (req, res) => {
  const u = await managedUser(req);
  const d = await readUserBody(req.body, false);
  const active = req.body.active === undefined ? u.active : req.body.active ? 1 : 0;
  // Disabling or resetting the password signs the user out everywhere.
  const bump = !active || d.password_hash ? 1 : 0;
  await q(`UPDATE users SET name=?, role=?, company_id=?, active=?, password_hash=COALESCE(?, password_hash),
           token_version = token_version + ? WHERE id=?`,
    [d.name, d.role, d.company_id, active, d.password_hash ?? null, bump, u.id]);
  res.json({ ok: true });
}));

app.delete('/api/admin/users/:id', superOnly, wrap(async (req, res) => {
  const u = await managedUser(req);
  if (await one('SELECT 1 FROM claims WHERE user_id = ?', [u.id])) throw new HttpError(409, 'This user has claims. Disable the account instead of deleting it.');
  await q('DELETE FROM users WHERE id = ?', [u.id]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Company admins: manage the users of their own company, within its user limit.
// They can add, edit, disable and delete accounts with role 'user'; admins stay with the superadmin.
// ---------------------------------------------------------------------------
const adminOnly = requireRole('admin');

app.get('/api/team', adminOnly, wrap(async (req, res) => {
  const cid = req.user.company_id;
  const company = await one('SELECT id, name, max_users, cutoff_day FROM companies WHERE id = ?', [cid]);
  const users = await q(`SELECT u.id, u.username, u.name, u.role, u.active, u.created_at,
      (SELECT COUNT(*)::int FROM claims cl WHERE cl.user_id = u.id) AS claim_count
      FROM users u WHERE u.company_id = ? ORDER BY u.role, u.name, u.username`, [cid]);
  res.json({ company: { ...company, active_count: await activeCount(cid) }, users });
}));

// The company admin sets their company's claim cut-off day.
app.put('/api/team/company', adminOnly, wrap(async (req, res) => {
  await q('UPDATE companies SET cutoff_day = ? WHERE id = ?', [readCutoffDay(req.body.cutoff_day), req.user.company_id]);
  res.json({ ok: true });
}));

async function teamMember(req) {
  const u = await one(`SELECT * FROM users WHERE id = ? AND company_id = ? AND role = 'user'`, [Number(req.params.id) || 0, req.user.company_id]);
  if (!u) throw new HttpError(404, 'User not found, or you cannot manage this account.');
  return u;
}

app.post('/api/team', adminOnly, wrap(async (req, res) => {
  const cid = req.user.company_id;
  const username = str(req.body.username, 200).toLowerCase();
  if (!isEmail(username)) throw new HttpError(400, 'Please enter a valid email address.');
  if (String(req.body.password || '').length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
  if (await one('SELECT 1 FROM users WHERE lower(username) = lower(?)', [username])) throw new HttpError(409, 'A user with this email already exists.');
  await requireSeat(cid);
  const r = await one(`INSERT INTO users (company_id, username, name, email, password_hash, role, created_at)
                       VALUES (?,?,?,?,?,?,?) RETURNING id`,
    [cid, username, str(req.body.name, 100), username, bcrypt.hashSync(String(req.body.password), 10), 'user', nowStr()]);
  res.json({ id: r.id });
}));

app.put('/api/team/:id', adminOnly, wrap(async (req, res) => {
  const u = await teamMember(req);
  const active = req.body.active === undefined ? u.active : req.body.active ? 1 : 0;
  if (active && !u.active) await requireSeat(u.company_id);
  let hash = null;
  if (req.body.password) {
    if (String(req.body.password).length < 8) throw new HttpError(400, 'Password must be at least 8 characters.');
    hash = bcrypt.hashSync(String(req.body.password), 10);
  }
  const name = req.body.name === undefined ? u.name : str(req.body.name, 100);
  // Disabling or resetting the password signs the user out everywhere.
  const bump = !active || hash ? 1 : 0;
  await q(`UPDATE users SET name = ?, active = ?, password_hash = COALESCE(?, password_hash), token_version = token_version + ? WHERE id = ?`,
    [name, active, hash, bump, u.id]);
  res.json({ ok: true });
}));

app.delete('/api/team/:id', adminOnly, wrap(async (req, res) => {
  const u = await teamMember(req);
  if (await one('SELECT 1 FROM claims WHERE user_id = ?', [u.id])) throw new HttpError(409, 'This user has claims. Disable the account instead of deleting it.');
  await q('DELETE FROM users WHERE id = ?', [u.id]);
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Something went wrong on the server.' : err.message });
});

module.exports = app;

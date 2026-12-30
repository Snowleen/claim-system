/**
 * Email capture: users forward bills/receipts to their personal claim address; Postmark posts
 * each email to /api/inbound/postmark and it is attached to the right claim.
 *
 * The superadmin sets the receiving address in System settings (stored in app_settings):
 *   inbound_domain=claims.example.com                ->  <token>@claims.example.com   (MX record to Postmark)
 *   inbound_address=abc123@inbound.postmarkapp.com   ->  abc123+<token>@inbound.postmarkapp.com
 * INBOUND_DOMAIN / INBOUND_ADDRESS / INBOUND_SECRET env vars are used as fallbacks.
 */
const crypto = require('crypto');
const express = require('express');
const { q, one, init } = require('./db');
const storage = require('./storage');
const { ym, ymd, nowStr, isEmail, HttpError, str } = require('./util');
const { ensureRecurringClaims } = require('./claims-core');

const ATTACH_EXT = {
  'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/jpg': '.jpg', 'image/png': '.png',
  'image/webp': '.webp', 'image/heic': '.heic', 'image/heif': '.heif', 'image/gif': '.gif',
};
const MAX_ATTACHMENT = 4 * 1024 * 1024;
const TOKEN_RE = /^c[0-9a-f]{12}$/;

const newToken = () => 'c' + crypto.randomBytes(6).toString('hex');

// ---------------------------------------------------------------------------
// System settings (superadmin)
// ---------------------------------------------------------------------------
async function getSettings() {
  const rows = await q("SELECT key, value FROM app_settings WHERE key LIKE 'inbound_%'");
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  let secret = s.inbound_secret || process.env.INBOUND_SECRET || '';
  if (!secret) {
    secret = crypto.randomBytes(24).toString('hex');
    await q(`INSERT INTO app_settings (key, value) VALUES ('inbound_secret', ?) ON CONFLICT (key) DO NOTHING`, [secret]);
    secret = (await one("SELECT value FROM app_settings WHERE key = 'inbound_secret'")).value;
  }
  return {
    domain: lower(s.inbound_domain ?? process.env.INBOUND_DOMAIN ?? ''),
    address: lower(s.inbound_address ?? process.env.INBOUND_ADDRESS ?? ''),
    secret,
  };
}
const setSetting = (key, value) =>
  q('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);

function addressFor(token, cfg) {
  if (!token || !cfg) return null;
  if (cfg.domain) return `${token}@${cfg.domain}`;
  if (!cfg.address.includes('@')) return null;
  const [local, host] = cfg.address.split('@');
  return `${local}+${token}@${host}`;
}
const inboundConfigured = (cfg) => !!(cfg && (cfg.domain || cfg.address.includes('@')));

async function ensureToken(user) {
  if (user.inbound_token) return user.inbound_token;
  for (let i = 0; i < 5; i++) {
    const t = newToken();
    const r = await one('UPDATE users SET inbound_token = ? WHERE id = ? AND inbound_token IS NULL RETURNING inbound_token', [t, user.id])
      .catch((e) => (e.code === '23505' ? null : Promise.reject(e)));
    if (r) return r.inbound_token;
    const cur = await one('SELECT inbound_token FROM users WHERE id = ?', [user.id]);
    if (cur && cur.inbound_token) return cur.inbound_token;
  }
  throw new Error('Could not create a claim address.');
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------
const lower = (s) => String(s || '').trim().toLowerCase();
const emailIn = (s) => { const m = String(s || '').match(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+\.[a-z]{2,}/i); return m ? m[0].toLowerCase() : ''; };

function htmlToText(html) {
  return String(html || '')
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|table)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '  ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/** Picks the bill total out of the text: "Total RM 139.00", "Amount due: MYR 1,234.50"… */
function detectAmount(text) {
  const re = /(?:RM|MYR)\s*:?\s*((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})\b/gi;
  const key = /total|amount\s*(due|payable|paid)|jumlah|you paid|charged|payable|bayaran|balance due/i;
  const skip = /sub\s*-?total|previous|last bill|tax\b|sst|discount|rounding/i;
  const keyed = [];
  const all = new Set();
  for (const line of String(text).split(/\n/)) {
    for (const m of line.matchAll(re)) {
      const v = Number(m[1].replace(/,/g, ''));
      if (!(v > 0 && v < 1e7)) continue;
      all.add(v);
      if (key.test(line) && !skip.test(line)) keyed.push(v);
    }
  }
  if (keyed.length) return keyed[0];
  return all.size === 1 ? [...all][0] : null;
}

/** For an email the user forwarded by hand, finds the original sender in the quoted header block. */
function originalSender(text) {
  const marker = /(-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message|-{2,}\s*Original Message\s*-{2,}|^_{10,}$)/im;
  const idx = text.search(marker);
  const block = idx >= 0 ? text.slice(idx, idx + 2000) : text.slice(0, 3000);
  const lines = block.split(/\n/);
  const fromRe = /^\s*\*?(?:From|Dari|Daripada)\s*:\*?/i;
  const i = lines.findIndex((l) => fromRe.test(l));
  if (i < 0) return '';
  // Plain-text forwards wrap long lines, so a long sender address can continue on the next line(s).
  let s = lines[i].replace(fromRe, '');
  for (let k = i + 1; k < Math.min(lines.length, i + 4) && !emailIn(s); k++) {
    if (/^\s*\*?(?:Date|Sent|To|Cc|Subject|Tarikh|Dihantar|Kepada|Subjek)\s*:/i.test(lines[k])) break;
    s += ' ' + lines[k].trim();
  }
  return emailIn(s);
}

function senderMatches(pattern, sender) {
  const p = lower(pattern);
  if (!p || !sender) return false;
  if (p.includes('@') && !p.startsWith('@')) return p === sender;
  const domain = p.replace(/^@/, '');
  const sd = sender.split('@')[1] || '';
  return sd === domain || sd.endsWith('.' + domain);
}

const header = (payload, name) => {
  const h = (payload.Headers || []).find((x) => lower(x.Name) === lower(name));
  return h ? String(h.Value || '') : '';
};

function recipientTokens(p) {
  const addrs = [p.OriginalRecipient, p.To, p.Cc, p.Bcc,
    ...(p.ToFull || []).map((x) => x.Email), ...(p.CcFull || []).map((x) => x.Email), ...(p.BccFull || []).map((x) => x.Email)];
  const out = new Set();
  if (p.MailboxHash) out.add(lower(p.MailboxHash));
  for (const a of addrs) {
    for (const part of String(a || '').split(',')) {
      const e = emailIn(part);
      if (!e) continue;
      const local = e.split('@')[0];
      out.add(local.includes('+') ? local.split('+').pop() : local);
    }
  }
  return [...out].filter((t) => TOKEN_RE.test(t));
}

// ---------------------------------------------------------------------------
// Processing one inbound email
// ---------------------------------------------------------------------------
async function processInbound(p) {
  const tokens = recipientTokens(p);
  if (!tokens.length) return { ignored: 'no claim address in recipients' };
  const user = await one(
    `SELECT u.* FROM users u LEFT JOIN companies c ON c.id = u.company_id
     WHERE u.inbound_token IN (${tokens.map(() => '?').join(',')}) AND u.active = 1 AND (u.role = 'superadmin' OR c.active = 1)`,
    tokens);
  if (!user) return { ignored: 'unknown claim address' };

  const fromEmail = lower(p.FromFull && p.FromFull.Email) || emailIn(p.From);
  const subject = str(p.Subject, 300);
  const messageKey = str(header(p, 'Message-ID') || p.MessageID || crypto.createHash('sha256').update(JSON.stringify([fromEmail, subject, p.Date])).digest('hex'), 300);

  const log = await one(
    `INSERT INTO inbound_emails (user_id, message_key, from_email, subject, received_at) VALUES (?,?,?,?,?)
     ON CONFLICT (user_id, message_key) DO NOTHING RETURNING id`,
    [user.id, messageKey, fromEmail, subject, nowStr()]);
  if (!log) return { duplicate: true };
  const finish = async (outcome, detail, extra = {}) => {
    await q(`UPDATE inbound_emails SET outcome = ?, detail = ?, sender_email = ?, claim_id = ?, verification_code = ?, verification_link = ? WHERE id = ?`,
      [outcome, str(detail, 500), extra.sender || '', extra.claimId || null, extra.code || null, extra.link || null, log.id]);
    return { outcome, detail };
  };

  const text = String(p.TextBody || '').trim() || htmlToText(p.HtmlBody);

  // Gmail asks the forwarding address to confirm before auto-forwarding starts.
  if (fromEmail === 'forwarding-noreply@google.com') {
    const code = (subject.match(/#\s*(\d{6,12})/) || text.match(/confirmation code:?\s*(\d{6,12})/i) || [])[1] || null;
    const link = (text.match(/https:\/\/mail(?:-settings)?\.google\.com\/mail\/[^\s<>"')\]]+/i) || [])[0] || null;
    return finish('verification', 'Gmail forwarding confirmation', { code, link, sender: fromEmail });
  }

  if (/^yes/i.test(header(p, 'X-Spam-Status'))) return finish('ignored', 'Marked as spam by the mail service', { sender: fromEmail });

  // Hand-forwarded from one of the user's own mailboxes: use the original sender in the quoted block.
  const own = new Set([lower(user.username), lower(user.email), ...String(user.own_addresses || '').split(/[\s,;]+/).map(lower)].filter(isEmail));
  let sender = fromEmail;
  if (own.has(fromEmail)) {
    sender = originalSender(text) || originalSender(htmlToText(p.HtmlBody));
    if (!sender) return finish('ignored', 'Forwarded by you, but the original sender could not be found in the email', { sender: fromEmail });
  }

  const rules = await q('SELECT * FROM email_senders WHERE user_id = ? AND active = 1 ORDER BY id', [user.id]);
  const rule = rules.find((r) => senderMatches(r.pattern, sender));
  if (!rule) return finish('ignored', `${sender || 'Unknown sender'} is not in your watched senders`, { sender });

  // Attachments: PDFs and photos only; skip tiny inline images such as logos.
  const files = [];
  for (const a of p.Attachments || []) {
    const mime = lower(a.ContentType).split(';')[0];
    if (!ATTACH_EXT[mime] || !a.Content) continue;
    const buf = Buffer.from(a.Content, 'base64');
    if (a.ContentID && mime.startsWith('image/') && buf.length < 40 * 1024) continue;
    if (buf.length > MAX_ATTACHMENT) continue;
    files.push({ buf, mime, name: str(a.Name, 200) || `attachment${ATTACH_EXT[mime]}`, hash: crypto.createHash('sha256').update(buf).digest('hex') });
  }
  const docs = files.slice(0, 2);
  if (docs.length) {
    const hashes = docs.map((f) => f.hash);
    const dup = await one(`SELECT id FROM claims WHERE user_id = ? AND (invoice_hash IN (?, ?) OR receipt_hash IN (?, ?)) LIMIT 1`,
      [user.id, hashes[0], hashes[1] || hashes[0], hashes[0], hashes[1] || hashes[0]]);
    if (dup) return finish('duplicate', 'This document is already attached to a claim', { sender, claimId: dup.id });
  } else {
    // No PDF or photo: keep the email itself (as plain text) as the evidence.
    const body = `From: ${sender}\nDate: ${p.Date || ''}\nSubject: ${subject}\n\n${text}`.slice(0, 200_000);
    docs.push({ buf: Buffer.from(body, 'utf8'), mime: 'text/plain; charset=utf-8', ext: '.txt', name: 'email.txt', hash: null, emailOnly: true });
  }

  const amount = detectAmount(`${subject}\n${text}`);
  const month = ym();
  const emailOnly = !!docs[0].emailOnly;
  const note = emailOnly ? ' (no PDF in the email: attach the bill if needed)' : '';

  // Linked to a monthly item: fill this month's claim for it.
  let target = null;
  if (rule.recurring_id) {
    const item = await one('SELECT * FROM recurring_items WHERE id = ? AND active = 1', [rule.recurring_id]);
    if (item) {
      await ensureRecurringClaims({ userId: user.id }, month);
      target = await one('SELECT * FROM claims WHERE recurring_id = ? AND claim_month = ?', [item.id, month]);
      if (target && !['pending', 'rejected'].includes(target.status)) {
        return finish('skipped', `${item.title} for ${month} is already ${target.status}`, { sender, claimId: target.id });
      }
      if (target) {
        const slots = ['invoice', 'receipt'].filter((k) => !target[`${k}_file`]);
        if (!slots.length) return finish('skipped', `${item.title} for ${month} already has an invoice and a receipt`, { sender, claimId: target.id });
        const keys = [];
        try {
          const sets = [];
          const params = [];
          for (let i = 0; i < Math.min(slots.length, docs.length); i++) {
            const d = docs[i];
            const key = await storage.put(d.buf, d.mime, d.ext || ATTACH_EXT[d.mime]);
            keys.push(key);
            sets.push(`${slots[i]}_file = ?`, `${slots[i]}_name = ?`, `${slots[i]}_hash = ?`);
            params.push(key, d.name, d.hash);
          }
          if (amount != null && target.status === 'pending') { sets.push('amount = ?'); params.push(amount); }
          sets.push("source = 'email'", 'updated_at = ?');
          params.push(nowStr(), target.id);
          await q(`UPDATE claims SET ${sets.join(', ')} WHERE id = ?`, params);
        } catch (e) {
          await storage.remove(keys);
          throw e;
        }
        return finish('attached', `Attached to ${item.title} (${month})${amount != null ? `, amount RM ${amount.toFixed(2)}` : ''}${note}`, { sender, claimId: target.id });
      }
    }
  }

  // Otherwise: a new one-time claim.
  const keys = [];
  try {
    const saved = [];
    for (const d of docs) {
      const key = await storage.put(d.buf, d.mime, d.ext || ATTACH_EXT[d.mime]);
      keys.push(key);
      saved.push({ key, name: d.name, hash: d.hash });
    }
    const [inv, rec] = saved;
    const now = nowStr();
    const dateStr = p.Date && !Number.isNaN(new Date(p.Date).getTime()) ? ymd(new Date(p.Date)) : ymd();
    const title = str(rule.label || subject || `Email from ${sender}`, 150);
    const r = await one(`INSERT INTO claims (user_id, title, category, amount, claim_month, expense_date, notes, status, source,
                         invoice_file, invoice_name, invoice_hash, receipt_file, receipt_name, receipt_hash, created_at, updated_at)
                         VALUES (?,?,?,?,?,?,?,'pending','email',?,?,?,?,?,?,?,?) RETURNING id`,
      [user.id, title, '', amount, month, dateStr, str(`From ${sender}: ${subject}`, 2000),
        inv.key, inv.name, inv.hash, rec?.key ?? null, rec?.name ?? null, rec?.hash ?? null, now, now]);
    return finish('created', `New claim "${title}"${amount != null ? `, RM ${amount.toFixed(2)}` : ''}${note}`, { sender, claimId: r.id });
  } catch (e) {
    await storage.remove(keys);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------
function webhookAuthorized(req, secret) {
  if (!secret) return false;
  const auth = req.get('authorization') || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const pass = decoded.slice(decoded.indexOf(':') + 1);
    if (pass.length === secret.length && crypto.timingSafeEqual(Buffer.from(pass), Buffer.from(secret))) return true;
  }
  const token = String(req.query.secret || '');
  return token.length === secret.length && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(secret));
}

/** Webhook route. Mounted before the app's small global JSON limit, as emails carry attachments. */
function mountWebhook(app) {
  app.post('/api/inbound/postmark', express.json({ limit: '6mb' }), async (req, res) => {
    try {
      await init();
      if (!webhookAuthorized(req, (await getSettings()).secret)) return res.status(401).json({ error: 'Unauthorized' });
      const r = await processInbound(req.body || {});
      res.json({ ok: true, ...r });
    } catch (e) {
      console.error('[inbound]', e);
      res.status(500).json({ error: 'Processing failed' }); // Postmark retries later
    }
  });
}

function mountRoutes(app, { requireAuth, wrap }) {
  const recurringOf = (userId) => q('SELECT id, title, active FROM recurring_items WHERE user_id = ? ORDER BY active DESC, title', [userId]);

  app.get('/api/email/settings', requireAuth, wrap(async (req, res) => {
    const token = await ensureToken(req.user);
    const cfg = await getSettings();
    const [senders, recurring, log, verification] = await Promise.all([
      q(`SELECT s.*, r.title AS recurring_title FROM email_senders s LEFT JOIN recurring_items r ON r.id = s.recurring_id
         WHERE s.user_id = ? ORDER BY s.id`, [req.user.id]),
      recurringOf(req.user.id),
      q(`SELECT e.*, c.title AS claim_title, c.claim_month FROM inbound_emails e LEFT JOIN claims c ON c.id = e.claim_id
         WHERE e.user_id = ? ORDER BY e.id DESC LIMIT 40`, [req.user.id]),
      one(`SELECT * FROM inbound_emails WHERE user_id = ? AND outcome = 'verification' ORDER BY id DESC LIMIT 1`, [req.user.id]),
    ]);
    res.json({
      configured: inboundConfigured(cfg),
      address: addressFor(token, cfg),
      own_addresses: req.user.own_addresses || '',
      login_email: isEmail(req.user.username) ? req.user.username : req.user.email || null,
      senders,
      recurring,
      log,
      verification,
    });
  }));

  async function readSender(req) {
    let pattern = lower(req.body.pattern);
    if (!pattern) throw new HttpError(400, 'Enter a sender email (bills@company.com) or domain (company.com).');
    if (!pattern.includes('@') && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(pattern)) pattern = '@' + pattern;
    if (!(isEmail(pattern) || /^@[a-z0-9.-]+\.[a-z]{2,}$/.test(pattern))) throw new HttpError(400, 'That does not look like an email address or domain.');
    let recurring_id = req.body.recurring_id ? Number(req.body.recurring_id) || null : null;
    if (recurring_id && !(await one('SELECT 1 FROM recurring_items WHERE id = ? AND user_id = ?', [recurring_id, req.user.id]))) recurring_id = null;
    return { pattern, label: str(req.body.label, 150), recurring_id, active: req.body.active === undefined ? 1 : req.body.active ? 1 : 0 };
  }

  app.post('/api/email/senders', requireAuth, wrap(async (req, res) => {
    const d = await readSender(req);
    if (await one('SELECT 1 FROM email_senders WHERE user_id = ? AND pattern = ?', [req.user.id, d.pattern])) throw new HttpError(409, 'You are already watching this sender.');
    const r = await one('INSERT INTO email_senders (user_id, pattern, label, recurring_id, active, created_at) VALUES (?,?,?,?,?,?) RETURNING id',
      [req.user.id, d.pattern, d.label, d.recurring_id, d.active, nowStr()]);
    res.json({ id: r.id });
  }));

  app.put('/api/email/senders/:id', requireAuth, wrap(async (req, res) => {
    const d = await readSender(req);
    const r = await q('UPDATE email_senders SET pattern = ?, label = ?, recurring_id = ?, active = ? WHERE id = ? AND user_id = ? RETURNING id',
      [d.pattern, d.label, d.recurring_id, d.active, Number(req.params.id) || 0, req.user.id]);
    if (!r.length) throw new HttpError(404, 'Sender not found.');
    res.json({ ok: true });
  }));

  app.delete('/api/email/senders/:id', requireAuth, wrap(async (req, res) => {
    await q('DELETE FROM email_senders WHERE id = ? AND user_id = ?', [Number(req.params.id) || 0, req.user.id]);
    res.json({ ok: true });
  }));

  app.put('/api/email/own-addresses', requireAuth, wrap(async (req, res) => {
    const list = String(req.body.own_addresses || '').split(/[\s,;]+/).map(lower).filter(Boolean);
    const bad = list.find((e) => !isEmail(e));
    if (bad) throw new HttpError(400, `${bad} is not a valid email address.`);
    await q('UPDATE users SET own_addresses = ? WHERE id = ?', [list.slice(0, 10).join(', '), req.user.id]);
    res.json({ ok: true });
  }));

  app.post('/api/email/regenerate', requireAuth, wrap(async (req, res) => {
    await q('UPDATE users SET inbound_token = NULL WHERE id = ?', [req.user.id]);
    const token = await ensureToken({ ...req.user, inbound_token: null });
    res.json({ address: addressFor(token, await getSettings()) });
  }));

  // ----- Superadmin: where forwarded emails are received -----
  const superOnly = (req, res, next) => (req.user && req.user.role === 'superadmin' ? next() : res.status(403).json({ error: 'You do not have access to this.' }));
  const systemOut = (req, cfg) => {
    const base = (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
    return {
      inbound_domain: cfg.domain,
      inbound_address: cfg.address,
      configured: inboundConfigured(cfg),
      example_address: addressFor('c0123456789ab', cfg),
      webhook_url: `${base}/api/inbound/postmark?secret=${cfg.secret}`,
    };
  };

  app.get('/api/admin/system', superOnly, wrap(async (req, res) => res.json(systemOut(req, await getSettings()))));

  app.put('/api/admin/system', superOnly, wrap(async (req, res) => {
    const domain = lower(req.body.inbound_domain).replace(/^@/, '');
    const address = lower(req.body.inbound_address);
    if (domain && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) throw new HttpError(400, 'Domain should look like claims.yourcompany.com');
    if (address && !isEmail(address)) throw new HttpError(400, 'Mailbox address should look like yourclaims@gmail.com or abc123@inbound.postmarkapp.com');
    await setSetting('inbound_domain', domain);
    await setSetting('inbound_address', address);
    res.json(systemOut(req, await getSettings()));
  }));

  app.post('/api/admin/system/new-secret', superOnly, wrap(async (req, res) => {
    await setSetting('inbound_secret', crypto.randomBytes(24).toString('hex'));
    res.json(systemOut(req, await getSettings()));
  }));
}

module.exports = { mountWebhook, mountRoutes, processInbound, detectAmount, originalSender, inboundConfigured };

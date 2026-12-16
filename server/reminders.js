const { q } = require('./db');
const { ym, nowStr, monthLabel, escapeHtml } = require('./util');
const { ensureRecurringClaims, outstandingFor } = require('./claims-core');
const { sendMail } = require('./mailer');

const recipientOf = (u) => u.email || (u.username.includes('@') ? u.username : null);

function buildEmail(user, items, period) {
  const appUrl = (process.env.APP_URL || 'http://localhost:3000').replace(/\/$/, '');
  const total = items.reduce((s, c) => s + (c.amount || 0), 0);
  const cell = 'padding:6px 10px;border-bottom:1px solid #eee';
  const rows = items
    .map((c) => {
      const tag = c.status === 'rejected' ? ' (rejected – please fix and resubmit)' : c.claim_month < period ? ' (overdue)' : '';
      return `<tr><td style="${cell}">${escapeHtml(c.title)}${escapeHtml(tag)}</td>
        <td style="${cell}">${escapeHtml(monthLabel(c.claim_month))}</td>
        <td style="${cell};text-align:right">${c.amount != null ? 'RM ' + c.amount.toFixed(2) : '-'}</td></tr>`;
    })
    .join('');
  const html = `<div style="font-family:Segoe UI,Arial,sans-serif;color:#1f2937">
    <p>Hi ${escapeHtml(user.name || user.username)},</p>
    <p>You have <b>${items.length}</b> claim(s) to submit for <b>${escapeHtml(monthLabel(period))}</b>:</p>
    <table style="border-collapse:collapse;min-width:420px">
      <thead><tr style="background:#f3f4f6"><th style="padding:6px 10px;text-align:left">Item</th>
        <th style="padding:6px 10px;text-align:left">Claim month</th><th style="padding:6px 10px;text-align:right">Amount</th></tr></thead>
      <tbody>${rows}</tbody>
      <tfoot><tr><td colspan="2" style="padding:6px 10px"><b>Total</b></td>
        <td style="padding:6px 10px;text-align:right"><b>RM ${total.toFixed(2)}</b></td></tr></tfoot>
    </table>
    <p><a href="${escapeHtml(appUrl)}">Open the claim system</a> to attach receipts and mark them submitted.</p></div>`;
  const text =
    `You have ${items.length} claim(s) to submit for ${monthLabel(period)}:\n` +
    items.map((c) => `- ${c.title} (${c.claim_month})${c.amount != null ? ' RM ' + c.amount.toFixed(2) : ''}`).join('\n') +
    `\n\n${appUrl}`;
  return { subject: `Claim reminder: ${items.length} item(s) to submit for ${monthLabel(period)}`, html, text };
}

async function sendReminder(user, period = ym()) {
  const to = recipientOf(user);
  if (!to) return { sent: false, reason: 'No email address on this account. Add one in Settings.' };
  await ensureRecurringClaims({ userId: user.id }, period);
  const items = await outstandingFor(user.id, period);
  if (!items.length) return { sent: false, reason: 'Nothing to claim, so no email was sent.', empty: true };
  const r = await sendMail({ to, ...buildEmail(user, items, period) });
  return { ...r, count: items.length, to };
}

/**
 * Sends this month's reminder to everyone whose reminder day has arrived and who has not had one yet.
 * Called daily by Vercel Cron (and by a timer when running locally).
 */
async function runReminders() {
  const now = new Date();
  const period = ym(now);
  const users = await q(
    `SELECT u.* FROM users u LEFT JOIN companies c ON c.id = u.company_id
     WHERE u.active = 1 AND u.reminders_enabled = 1 AND u.reminder_day <= ?
       AND (u.role = 'superadmin' OR c.active = 1)
       AND NOT EXISTS (SELECT 1 FROM reminder_log l WHERE l.user_id = u.id AND l.period = ?)`,
    [now.getDate(), period]
  );
  const results = [];
  for (const u of users) {
    try {
      const r = await sendReminder(u, period);
      // Log sent and nothing-to-send; leave failures unlogged so the next run retries.
      if (r.sent || r.empty) {
        await q(
          `INSERT INTO reminder_log (user_id, period, outcome, sent_at) VALUES (?,?,?,?)
           ON CONFLICT (user_id, period) DO UPDATE SET outcome = EXCLUDED.outcome, sent_at = EXCLUDED.sent_at`,
          [u.id, period, r.sent ? `sent ${r.count} to ${r.to}` : r.reason, nowStr()]
        );
      }
      results.push({ user: u.username, sent: !!r.sent, reason: r.reason });
    } catch (e) {
      console.error(`[reminder] failed for ${u.username}:`, e.message);
      results.push({ user: u.username, sent: false, reason: e.message });
    }
  }
  return { period, checked: users.length, results };
}

module.exports = { runReminders, sendReminder, recipientOf };

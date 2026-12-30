const { q } = require('./db');
const { ym, nowStr, addMonths } = require('./util');

/**
 * Make sure every active monthly item in scope has a claim row for `month`.
 * scope: { userId } | { companyId } | { all: true }. Never generates future months, except next
 * month for companies with a cut-off: those claims fall due this month.
 */
async function ensureRecurringClaims(scope, month) {
  const cur = ym();
  if (month > addMonths(cur, 1)) return;
  const early = month > cur
    ? ' AND r.user_id IN (SELECT u.id FROM users u JOIN companies co ON co.id = u.company_id WHERE co.cutoff_day IS NOT NULL)'
    : '';
  let cond, params;
  if (scope.userId) { cond = 'r.user_id = ?'; params = [scope.userId]; }
  else if (scope.companyId) { cond = 'r.user_id IN (SELECT id FROM users WHERE company_id = ? AND active = 1)'; params = [scope.companyId]; }
  else { cond = 'r.user_id IN (SELECT id FROM users WHERE active = 1)'; params = []; }
  const now = nowStr();
  await q(
    `INSERT INTO claims (user_id, recurring_id, title, category, amount, claim_month, notes, status, created_at, updated_at)
     SELECT r.user_id, r.id, r.title, r.category, r.amount, ?::text, r.notes, 'pending', ?::text, ?::text
     FROM recurring_items r
     WHERE r.active = 1 AND r.start_month <= ?::text AND ${cond}
       AND NOT EXISTS (SELECT 1 FROM recurring_skips s WHERE s.recurring_id = r.id AND s.claim_month = ?::text)${early}
     ON CONFLICT DO NOTHING`,
    [month, now, now, month, ...params, month]
  );
  // Companies with a cut-off submit next month's claims this month, so create those too.
  if (month === cur) await ensureRecurringClaims(scope, addMonths(cur, 1));
}

/**
 * Claims the user still has to submit by the end of `month`: claim months up to `month`, or up to
 * next month when the company has a cut-off (next month's claims are due this month).
 */
function outstandingFor(userId, month, cutoffDay = null) {
  return q(
    `SELECT * FROM claims WHERE user_id = ? AND status IN ('pending','rejected') AND claim_month <= ?
     ORDER BY claim_month, title`,
    [userId, cutoffDay ? addMonths(month, 1) : month]
  );
}

module.exports = { ensureRecurringClaims, outstandingFor };

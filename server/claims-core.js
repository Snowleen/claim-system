const { q } = require('./db');
const { ym, nowStr } = require('./util');

/**
 * Make sure every active monthly item in scope has a claim row for `month`.
 * scope: { userId } | { companyId } | { all: true }. Never generates future months.
 */
async function ensureRecurringClaims(scope, month) {
  if (month > ym()) return;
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
       AND NOT EXISTS (SELECT 1 FROM recurring_skips s WHERE s.recurring_id = r.id AND s.claim_month = ?::text)
     ON CONFLICT DO NOTHING`,
    [month, now, now, month, ...params, month]
  );
}

/** Claims the user still has to submit, up to and including `month`. */
function outstandingFor(userId, month) {
  return q(
    `SELECT * FROM claims WHERE user_id = ? AND status IN ('pending','rejected') AND claim_month <= ?
     ORDER BY claim_month, title`,
    [userId, month]
  );
}

module.exports = { ensureRecurringClaims, outstandingFor };

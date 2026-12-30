const pad = (n) => String(n).padStart(2, '0');

// All dates are local to process.env.TZ (set in index.js, default Asia/Kuala_Lumpur).
const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const ym = (d = new Date()) => ymd(d).slice(0, 7);
const nowStr = (d = new Date()) =>
  `${ymd(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

const isYM = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
const isYMD = (s) => {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00`);
  return !Number.isNaN(d.getTime()) && ymd(d) === s;
};
const isEmail = (s) => typeof s === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

const monthLabel = (m) => {
  const [y, mo] = m.split('-').map(Number);
  return new Date(y, mo - 1, 1).toLocaleString('en-MY', { month: 'long', year: 'numeric' });
};

/** "2027-02" plus n months, e.g. addMonths('2027-02', -1) === '2027-01'. */
const addMonths = (m, n) => {
  const [y, mo] = m.split('-').map(Number);
  const d = new Date(y, mo - 1 + n, 1);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
};

/**
 * Submission due date for a claim: the company's cut-off day in the month BEFORE the claim month
 * (cut-off 10: claim month 2027-02 is due 2027-01-10). Null when the company has no cut-off.
 */
const dueDateFor = (claimMonth, cutoffDay) => (cutoffDay ? `${addMonths(claimMonth, -1)}-${pad(cutoffDay)}` : null);

/** Cut-off day from a form: empty means none, otherwise 1 to 28 (so it exists in every month). */
const readCutoffDay = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 28) throw new HttpError(400, 'Cut-off day must be a whole number from 1 to 28, or empty for none.');
  return n;
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const str = (v, max = 500) => (v == null ? '' : String(v).trim().slice(0, max));
const money = (v) => {
  if (v === '' || v == null) return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || n > 1e9) throw new HttpError(400, 'Amount must be a positive number');
  return Math.round(n * 100) / 100;
};

const escapeHtml = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

module.exports = { ymd, ym, nowStr, isYM, isYMD, isEmail, monthLabel, addMonths, dueDateFor, readCutoffDay, HttpError, str, money, escapeHtml };

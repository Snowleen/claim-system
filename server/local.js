// Local runner: `npm start`. On Vercel, api/index.js is used instead and reminders run from Vercel Cron.
const app = require('./app');
const { runReminders } = require('./reminders');
const { mailEnabled } = require('./mailer');

const PORT = Number(process.env.PORT || 3000);
const REMINDER_HOUR = Number(process.env.REMINDER_HOUR ?? 9);

app.listen(PORT, () => {
  console.log(`Claim system on http://localhost:${PORT} (TZ ${process.env.TZ}, email ${mailEnabled() ? 'on' : 'off'})`);
  const tick = () => {
    if (new Date().getHours() < REMINDER_HOUR) return;
    runReminders().catch((e) => console.error('[reminder]', e.message));
  };
  setTimeout(tick, 10_000);
  setInterval(tick, 15 * 60 * 1000);
});

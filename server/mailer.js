const nodemailer = require('nodemailer');

let transport = null;
if (process.env.SMTP_HOST) {
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || Number(process.env.SMTP_PORT) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}

const mailEnabled = () => !!transport;

async function sendMail({ to, subject, html, text }) {
  if (!transport) {
    console.log(`[mail disabled] would send to ${to}: ${subject}`);
    return { sent: false, reason: 'Email is not set up on the server (SMTP_HOST is empty in .env).' };
  }
  await transport.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to,
    subject,
    html,
    text,
  });
  return { sent: true };
}

module.exports = { sendMail, mailEnabled };

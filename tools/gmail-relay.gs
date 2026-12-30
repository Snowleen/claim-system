/**
 * Gmail relay for the claim system's email capture (free alternative to Postmark).
 *
 * Runs inside the Gmail account that receives claim emails (e.g. shirleenclaim@gmail.com).
 * Every few minutes it sends each new email to the claim system's webhook, in the same
 * format Postmark uses, then marks the email as read.
 *
 * Setup (once):
 *   1. Signed in as the claim Gmail account, open https://script.google.com -> New project.
 *   2. Replace the code with this file. Paste your webhook URL below
 *      (claim system -> Companies & users -> System settings: email capture -> Copy).
 *   3. Run "setup" once (choose it in the function list, click Run) and allow access.
 *      It creates a trigger that runs "relay" every 5 minutes.
 *
 * Users' claim addresses look like shirleenclaim+c0123456789ab@gmail.com. Gmail delivers
 * them all to this inbox; the "+..." part tells the claim system whose email it is.
 * Nothing is lost if an email is sent twice: the claim system ignores repeats.
 */

const WEBHOOK_URL = 'PASTE_YOUR_WEBHOOK_URL_HERE';
const MAX_PER_RUN = 20;
const MAX_TOTAL_ATTACHMENT_BYTES = 3 * 1024 * 1024; // Vercel accepts about 4.5 MB per request

function setup() {
  ScriptApp.getProjectTriggers().forEach((t) => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('relay').timeBased().everyMinutes(5).create();
  relay();
}

function relay() {
  if (!/^https:\/\/.+\/api\/inbound\/postmark\?secret=/.test(WEBHOOK_URL)) {
    throw new Error('Paste the webhook URL from the claim system into WEBHOOK_URL first.');
  }
  const threads = GmailApp.search('is:unread in:inbox', 0, MAX_PER_RUN);
  let done = 0;
  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      if (!msg.isUnread() || done >= MAX_PER_RUN) continue;
      const status = send(msg);
      // 2xx: processed. 4xx: will never work (e.g. too large), so do not retry. 5xx/network: retry next run.
      if (status >= 200 && status < 500) msg.markRead();
      done++;
    }
  }
}

function send(msg) {
  const from = msg.getFrom();
  const fromEmail = (from.match(/[^\s<>"]+@[^\s<>"]+/) || [''])[0].toLowerCase();
  // The address the email was actually delivered to (the user's +token address).
  const deliveredTo = msg.getHeader('Delivered-To') || msg.getHeader('X-Forwarded-To') || msg.getHeader('X-Original-To') || '';

  const attachments = [];
  let total = 0;
  for (const a of msg.getAttachments({ includeInlineImages: false, includeAttachments: true })) {
    const bytes = a.getBytes();
    if (total + bytes.length > MAX_TOTAL_ATTACHMENT_BYTES) continue;
    total += bytes.length;
    attachments.push({
      Name: a.getName(),
      ContentType: a.getContentType(),
      ContentLength: bytes.length,
      Content: Utilities.base64Encode(bytes),
    });
  }

  const payload = {
    From: from,
    FromFull: { Email: fromEmail },
    To: msg.getTo(),
    Cc: msg.getCc(),
    OriginalRecipient: deliveredTo,
    Subject: msg.getSubject(),
    Date: msg.getDate().toISOString(),
    MessageID: msg.getId(),
    TextBody: msg.getPlainBody(),
    HtmlBody: msg.getBody(),
    // Spam never reaches this script: it only reads the inbox.
    Headers: [{ Name: 'Message-ID', Value: msg.getHeader('Message-ID') || msg.getId() }],
    Attachments: attachments,
  };

  try {
    const res = UrlFetchApp.fetch(WEBHOOK_URL, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(payload),
      muteHttpExceptions: true,
    });
    const code = res.getResponseCode();
    if (code >= 300) console.warn(`Claim system answered ${code} for "${msg.getSubject()}": ${res.getContentText().slice(0, 200)}`);
    return code;
  } catch (e) {
    console.warn(`Could not reach the claim system: ${e}`);
    return 0;
  }
}

# Claim system

Track monthly and one-time expense claims, attach invoices/receipts, mark them submitted,
get an email reminder each month, and let company admins approve them.

Runs on **Vercel** (app + daily reminder cron) with **Supabase** (Postgres + file storage).

## Deploy

### 1. Supabase (free plan)
1. Create a project.
2. **Project Settings → Database → Connection string**, choose **Transaction pooler** (port 6543),
   copy it and put your database password in it. This is `DATABASE_URL`.
3. **Project Settings → API**: copy the Project URL (`SUPABASE_URL`) and the `service_role` key
   (`SUPABASE_SERVICE_ROLE_KEY`). Keep the service_role key secret.

Tables and the private `claim-files` storage bucket are created automatically on first use.
Row level security is switched on for every table so Supabase's public API cannot read them.

### 2. Vercel
1. **Add New → Project**, import this GitHub repo. Framework preset: **Other**. No build command.
2. Add the environment variables from `.env.example` (at least `DATABASE_URL`, `SUPABASE_URL`,
   `SUPABASE_SERVICE_ROLE_KEY`, `SESSION_SECRET`, `SUPERADMIN_PASSWORD`, `CRON_SECRET`, `APP_URL`,
   plus the `SMTP_*` ones for email).
3. Deploy, then log in as `Snowleen0413` with the `SUPERADMIN_PASSWORD` you set.

The reminder job runs daily at 01:00 UTC (09:00 Malaysia) from `vercel.json`. Each user gets one
email per month, on or after their chosen reminder day (default the 7th).

Notes:
- Uploads are limited to 4 MB per save (Vercel request limit). Photos are shrunk in the browser first.
- Free Supabase projects pause after a week without activity; open the dashboard to resume.

### 3. Email capture (optional): forwarded bills become claims
Users forward bills and receipts from Gmail/Outlook to a personal claim address; matching emails
attach their PDF to the right claim (or create a new one) and the amount is read when the email
shows one (e.g. "Total RM 139.00").

Emails reach the claim system in one of two ways.

**Option A: a free Gmail account (no paid service)**
1. Create a Gmail account just for claims, e.g. `yourclaims@gmail.com`.
2. In the claim system, log in as superadmin → **Companies & users → System settings: email capture**,
   put that address in **Or a mailbox address**, Save, and **copy the Webhook URL**.
   Users then get addresses like `yourclaims+c0123456789ab@gmail.com`; Gmail delivers them all to this inbox.
3. Signed in as the claims Gmail account, open [script.google.com](https://script.google.com) → **New project**,
   paste in [`tools/gmail-relay.gs`](tools/gmail-relay.gs), and put the webhook URL in `WEBHOOK_URL`.
4. Choose `setup` in the function list and click **Run**, then allow access. It sends new emails to the
   claim system every 5 minutes and marks them as read. Do not read emails in that inbox by hand
   before the script picks them up, and check its Spam folder now and then ("Not spam" moves them back).
5. Continue with step 5 below.

**Option B: Postmark (paid plan for inbound)**
1. Create a [Postmark](https://postmarkapp.com) account and a server. Open its **Inbound** stream.
2. Choose how emails reach Postmark:
   - **Your own domain (recommended):** pick a subdomain such as `claims.yourcompany.com`, add it as
     the Inbound domain in Postmark, and add an **MX record** for it pointing to `inbound.postmarkapp.com`
     (priority 10) at your DNS provider.
   - **No domain:** use the inbound address Postmark shows, e.g. `abc123@inbound.postmarkapp.com`.
3. In the claim system, log in as superadmin → **Companies & users → System settings: email capture**,
   enter the domain (or the Postmark address), Save, and **copy the Webhook URL**.
4. In Postmark → Inbound stream → Settings, paste that URL as the **Webhook URL**.
5. Each user opens **Email capture**, copies their personal address, adds the senders to watch
   (optionally linking each to a monthly item), and sets up a Gmail filter / Outlook rule to forward
   those senders. Gmail's confirmation code appears at the top of the Email capture page.

Notes: emails with attachments over about 3 MB in total cannot be accepted (Vercel request limit).
Only senders on the user's list are processed; the claim address itself is a random, private token.

## Run locally

```
npm install
cp .env.example .env    # set SUPERADMIN_PASSWORD at least
npm start               # http://localhost:3000
```

Without `DATABASE_URL` / `SUPABASE_URL` it uses a built-in Postgres in `data/pg` and stores files in
`data/uploads`, so no accounts are needed to try it.

## Roles

| Role | Login | Can do |
|---|---|---|
| Super admin | `Snowleen0413` | Create companies (with an optional user limit), admins and users; see and approve every claim; own claims too |
| Admin | email | Own claims + every claim in their company; approve/reject (not their own); add and manage users (Team page) up to the company's user limit |
| User | email | Own claims only |

## How claims work

- **Monthly items**: set once (e.g. phone bill); a claim is created each month. Pause to stop.
  Deleting one month's claim does not bring it back.
- **One-time claims**: any time, any claim month.
- **Attachments**: optional invoice and receipt (image or PDF), visible only to the owner, their company's admins and the super admin.
- **Cut-off (optional, per company)**: set by the superadmin or the company admin (Team page). Claims are due on that day of the month before the claim month (cut-off 10: February claims due 10 January); they show "Submit by", turn Overdue after it, and reminders go out by 3 days before.
- **Status**: Not submitted → Awaiting approval → Approved / Rejected (with reason; can be fixed and resubmitted).
- **Calendar**: submitted claims by today, this month, this year, a specific date or a range.
- **Dashboard**: this month's totals, "Yet to submit" and "Submitted this month" tables; admins can switch to the whole company.

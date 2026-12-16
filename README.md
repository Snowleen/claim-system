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
3. Deploy, then log in as `ChiaLi0413` with the `SUPERADMIN_PASSWORD` you set.

The reminder job runs daily at 01:00 UTC (09:00 Malaysia) from `vercel.json`. Each user gets one
email per month, on or after their chosen reminder day (default the 7th).

Notes:
- Uploads are limited to 4 MB per save (Vercel request limit). Photos are shrunk in the browser first.
- Free Supabase projects pause after a week without activity; open the dashboard to resume.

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
| Super admin | `ChiaLi0413` | Create companies, admins and users; see and approve every claim; own claims too |
| Admin | email | Own claims + every claim in their company; approve/reject (not their own) |
| User | email | Own claims only |

## How claims work

- **Monthly items**: set once (e.g. phone bill); a claim is created each month. Pause to stop.
  Deleting one month's claim does not bring it back.
- **One-time claims**: any time, any claim month.
- **Attachments**: optional invoice and receipt (image or PDF), visible only to the owner, their company's admins and the super admin.
- **Status**: Not submitted → Awaiting approval → Approved / Rejected (with reason; can be fixed and resubmitted).
- **Calendar**: submitted claims by today, this month, this year, a specific date or a range.
- **Dashboard**: this month's totals, "Yet to submit" and "Submitted this month" tables; admins can switch to the whole company.

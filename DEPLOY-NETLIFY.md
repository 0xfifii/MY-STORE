# Running Palm Store on Netlify

The app is ready for Netlify: `netlify.toml` sets the build, Netlify's own Next.js adapter is used
automatically, and `netlify/functions/daily-report.mjs` sends the scheduled reports every hour.
The database stays where it is (Neon), so all data carries over.

## 1. Create the site
1. Sign up at netlify.com with your GitHub account (Free plan).
2. **Add new project → Import an existing project → GitHub →** `0xfifii/MY-STORE`, branch `main`.
3. Leave the build settings as Netlify fills them in (they come from `netlify.toml`).
4. Before pressing Deploy, open **Environment variables** and add the ones below.

## 2. Environment variables
Copy the values from Vercel (Project → Settings → Environment Variables).

| Name | Value |
| --- | --- |
| `DATABASE_URL` | Your Neon connection string (the "pooled" one, with `-pooler` in the host, is best). |
| `DATABASE_POOL_MAX` | `3` |
| `CRON_SECRET` | Same as on Vercel (any random text of 16+ characters). |
| `APP_URL` | Your Netlify address, e.g. `https://palmstore.netlify.app` (set after you pick the site name). |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `SMTP_SECURE` | Only if you set these on Vercel (email). |
| `PAYSTACK_SECRET_KEY` | Only if you use Paystack. |

`DISABLE_INTERNAL_SCHEDULER` is already set in `netlify.toml`.

## 3. After the first deploy
- **Site configuration → Change site name** to e.g. `palmstore` (address becomes `palmstore.netlify.app`),
  then set `APP_URL` to that address and redeploy once.
- Paystack (if used): change the callback/webhook address in the Paystack dashboard to the new address.
- Staff: give them the new link. On phones, remove the old home-screen app and add the new one.

## Free plan budget
The Free plan gives 300 credits a month and stops at that limit. A production deploy costs 15 credits,
so about 20 deploys a month. Everyday use (pages, reports, scheduled reports) costs very little.
To save credits, group changes into fewer deploys, or turn off automatic deploys
(**Site configuration → Build & deploy → Stop builds**) and press **Trigger deploy** when ready.

---

# Running Palm Store on Vercel (any account)

`vercel.json` already sets everything: the app runs in Frankfurt (`fra1`, next to the Neon database)
and Vercel calls the daily report once a day.

1. Sign up at vercel.com (Hobby plan) and connect the GitHub account that owns `0xfifii/MY-STORE`.
2. **Add New → Project → Import** `MY-STORE`. Framework: Next.js (detected). Don't change the build settings.
3. Environment variables: `DATABASE_URL` (Neon), `CRON_SECRET` (16+ random characters),
   `DISABLE_INTERNAL_SCHEDULER` = `true`, `APP_URL` (the new address), and the `SMTP_…` / `PAYSTACK_SECRET_KEY` ones if used.
4. Deploy, then **Settings → General → Project Name** (e.g. `palmstore` → `palmstore.vercel.app`),
   set `APP_URL` to that address and redeploy once.

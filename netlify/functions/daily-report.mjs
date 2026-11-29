// Netlify scheduled function: every hour, asks Palm Store to send any daily, weekly or
// monthly report that is due. Safe to run often: each report is only made once per period.
// Needs CRON_SECRET (at least 16 characters) set in Netlify's environment variables.
export default async () => {
  const base = (process.env.APP_URL || process.env.URL || "").replace(/\/$/, "");
  const secret = process.env.CRON_SECRET;
  if (!base || !secret) {
    console.log("Skipped: set APP_URL (or let Netlify provide URL) and CRON_SECRET.");
    return new Response("not configured", { status: 200 });
  }
  const res = await fetch(`${base}/api/cron/daily-report`, { headers: { authorization: `Bearer ${secret}` } });
  console.log("daily-report", res.status, (await res.text()).slice(0, 300));
  return new Response("ok");
};

export const config = { schedule: "5 * * * *" };

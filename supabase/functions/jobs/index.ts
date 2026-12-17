/**
 * Supabase Edge Function "jobs": runs one scheduled task (?task=live|postseason|nightly).
 * Called by pg_cron (see the stats-schedule migration) with the x-jobs-token header, or by a site
 * admin from the admin screen with their sign-in token.
 * Deployed as one bundled file by scripts/deploy-functions.ts; the code lives in src/jobs/tasks.ts.
 */
import { TASKS, type TaskName } from "../../../src/jobs/tasks";

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response>): void };

const url = Deno.env.get("SUPABASE_URL")!;
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
const jobsToken = Deno.env.get("JOBS_TOKEN");

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-jobs-token",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

async function rpc<T>(fn: string, args: Record<string, unknown>, token = serviceKey, apikey = serviceKey): Promise<T> {
  const r = await fetch(`${url}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey, Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${fn}: ${r.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

/** The cron token, or a signed-in site admin. */
async function allowed(req: Request): Promise<boolean> {
  const token = req.headers.get("x-jobs-token");
  if (jobsToken && token && token === jobsToken) return true;
  const auth = req.headers.get("authorization")?.replace(/^Bearer /, "");
  if (!auth || auth === anonKey) return false;
  return rpc<boolean>("is_site_admin", {}, auth, anonKey).catch(() => false);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  if (!(await allowed(req))) return json({ error: "not allowed" }, 401);
  const task = new URL(req.url).searchParams.get("task") as TaskName | null;
  if (!task || !(task in TASKS)) return json({ error: "task must be live, postseason or nightly" }, 400);
  const started = Date.now();
  try {
    const result = await TASKS[task]({ rpc, fetch: (u) => fetch(u, { headers: { "User-Agent": "Mozilla/5.0 (compatible; PlayoffFantasy/1.0)", Accept: "application/json, text/csv, */*" } }) });
    return json({ task, ok: true, ms: Date.now() - started, result });
  } catch (e) {
    return json({ task, ok: false, ms: Date.now() - started, error: e instanceof Error ? e.message : String(e) }, 500);
  }
});

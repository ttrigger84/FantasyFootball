/**
 * Bundle and deploy the "jobs" Edge Function to Supabase (Management API).
 *
 *   npm run deploy:functions            bundle and deploy
 *   npm run deploy:functions -- --dry   bundle only, print the size
 *
 * Needs SUPABASE_ACCESS_TOKEN (a Supabase personal access token) unless a proxy adds it.
 * SUPABASE_PROJECT_REF defaults to this app's project.
 */
import { build } from "esbuild";

const ref = process.env.SUPABASE_PROJECT_REF ?? "onziylhwegympcvoqykn";
const slug = "jobs";

const out = await build({
  entryPoints: ["supabase/functions/jobs/index.ts"], bundle: true, format: "esm", platform: "neutral",
  target: "es2022", write: false, legalComments: "none",
});
const code = out.outputFiles[0].text;
console.log(`Bundled ${slug}: ${(code.length / 1024).toFixed(0)} KB`);
if (process.argv.includes("--dry")) process.exit(0);

const form = new FormData();
form.append("metadata", new Blob([JSON.stringify({ name: slug, entrypoint_path: "index.js", verify_jwt: false })], { type: "application/json" }));
form.append("file", new Blob([code], { type: "application/javascript" }), "index.js");
const headers: Record<string, string> = {};
if (process.env.SUPABASE_ACCESS_TOKEN) headers.Authorization = `Bearer ${process.env.SUPABASE_ACCESS_TOKEN}`;
const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/functions/deploy?slug=${slug}`, { method: "POST", headers, body: form });
const body = await res.text();
if (!res.ok) {
  console.error(`Deploy failed: HTTP ${res.status} ${body.slice(0, 500)}`);
  process.exit(1);
}
console.log(`Deployed: ${body.slice(0, 300)}`);

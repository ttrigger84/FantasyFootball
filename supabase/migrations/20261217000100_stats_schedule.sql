-- Step 6: the schedule. pg_cron calls the "jobs" Edge Function through pg_net.
--
-- Two Vault secrets must exist (created once per project, never committed):
--   project_url  e.g. https://<ref>.supabase.co
--   jobs_token   a random string; the same value is the Edge Function secret JOBS_TOKEN
-- See the README ("Stats jobs") for how to create them.
--
-- Skipped where pg_cron is not available (the local test database).

-- Ask the Edge Function to run one task. Returns pg_net's request id (the call is asynchronous).
create function public.call_jobs(p_task text) returns bigint
language plpgsql security definer set search_path = public as $$
declare
  v_url text := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url');
  v_token text := (select decrypted_secret from vault.decrypted_secrets where name = 'jobs_token');
begin
  if v_url is null or v_token is null then
    raise exception 'Vault secrets project_url and jobs_token are not set';
  end if;
  return net.http_post(
    url := v_url || '/functions/v1/jobs?task=' || p_task,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-jobs-token', v_token),
    body := '{}'::jsonb,
    timeout_milliseconds := 150000);
end $$;
revoke all on function public.call_jobs(text) from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    raise notice 'pg_cron is not available here: schedule not created';
    return;
  end if;
  create extension if not exists pg_cron;
  create extension if not exists pg_net;
  -- Live scores: every 2 minutes, but only calls out while a game is on (or just finished).
  perform cron.schedule('stats-live', '*/2 * * * *',
    $job$ select public.call_jobs('live') where exists (select 1 from public.live_games_due()) $job$);
  -- Playoff schedule and field: hourly in January and February.
  perform cron.schedule('stats-postseason', '7 * * 1,2 *', $job$ select public.call_jobs('postseason') $job$);
  -- Official stats: 10:20 and 14:20 UTC (5:20 and 9:20 a.m. Eastern), August to February.
  perform cron.schedule('stats-nightly', '20 10,14 * 1,2,8-12 *', $job$ select public.call_jobs('nightly') $job$);
end $$;

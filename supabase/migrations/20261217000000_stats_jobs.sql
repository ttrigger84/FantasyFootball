-- Step 6: stats jobs (nflverse nightly, ESPN live), loaders as database functions, feed status,
-- and the commissioner's entry list. The schedule itself is in the next migration.

-- ───────────────────────── Who may run the loaders ─────────────────────────

-- True for scheduled jobs (the service role) and direct admin connections (SQL editor,
-- Management API). Reads the caller's role setting, which security definer does not change,
-- so it works inside security definer functions too (current_user would be the owner there).
create function public.is_job_session() returns boolean
language sql stable as $$
  select current_setting('role') = 'service_role'
      or (current_setting('role') = 'none' and session_user in ('postgres', 'supabase_admin'))
$$;

create or replace function public.set_playoff_field(p_season int, p_field jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not (public.is_job_session() or public.is_site_admin()) then
    raise exception 'site admin only' using errcode = '42501';
  end if;
  delete from playoff_field where season = p_season;
  insert into playoff_field (season, team, conference, seed)
    select p_season, f.team, f.conference, f.seed from jsonb_to_recordset(p_field) as f(team text, conference text, seed int);
  delete from contest_teams ct using contests c
    where c.id = ct.contest_id and c.format = 'full_playoffs' and c.season = p_season
      and not public.contest_is_locked(c.id)
      and ct.team not in (select team from playoff_field where season = p_season);
  perform public.sync_full_playoff_contests(p_season);
end $$;

-- ───────────────────────── Reference data loader ─────────────────────────

-- When ESPN reported the game final (the live job keeps polling for a while after, for corrections).
alter table public.games add column espn_final_at timestamptz;

-- Upsert teams, players, games and season points; then attach new playoff games and field teams
-- to the season's contests. Built by src/data/reference.ts (referenceSql / referencePayload).
-- p: {season, teams: [...], players?: [...], games?: [...], season_stats?: [...], retire_missing?: bool}
-- A game row gives either kickoff (UTC timestamp) or kickoff_et ('YYYY-MM-DD HH:MM', US Eastern).
create function public.load_reference(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_season int := (p ->> 'season')::int;
  v_players int := 0;
  v_games int := 0;
  v_stats int := 0;
begin
  if not public.is_job_session() then raise exception 'jobs only' using errcode = '42501'; end if;

  insert into teams (abbr, name, espn_id)
  select abbr, name, espn_id from jsonb_to_recordset(p -> 'teams') as t(abbr text, name text, espn_id text)
  on conflict (abbr) do update set name = excluded.name, espn_id = excluded.espn_id
  where (teams.name, teams.espn_id) is distinct from (excluded.name, excluded.espn_id);

  if p ? 'players' then
    -- An ESPN id can move to a new nflverse row (rare); free it first so the unique key holds.
    update players pl set espn_id = null
      from jsonb_to_recordset(p -> 'players') as x(id text, espn_id text)
      where x.espn_id = pl.espn_id and x.id <> pl.id;
    insert into players (id, display_name, position, team, espn_id, status)
    select id, display_name, position, team, espn_id, status
    from jsonb_to_recordset(p -> 'players') as x(id text, display_name text, position text, team text, espn_id text, status text)
    on conflict (id) do update set display_name = excluded.display_name, position = excluded.position, team = excluded.team,
      espn_id = excluded.espn_id, status = excluded.status, updated_at = now()
    where (players.display_name, players.position, players.team, players.espn_id, players.status)
      is distinct from (excluded.display_name, excluded.position, excluded.team, excluded.espn_id, excluded.status);
    get diagnostics v_players = row_count;
    -- A skill player no longer on any roster keeps his row (old stat lines point at it) but
    -- loses his team, so he drops out of every player pool.
    if coalesce((p ->> 'retire_missing')::boolean, true) then
      update players set team = null, status = 'CUT', updated_at = now()
      where position <> 'DST' and team is not null
        and id not in (select x.id from jsonb_to_recordset(p -> 'players') as x(id text));
    end if;
  end if;

  if p ? 'games' then
    with g as (
      select id, season, season_type, week, game_type,
        coalesce(kickoff, kickoff_et::timestamp at time zone 'America/New_York') as kickoff,
        home_team, away_team, home_score, away_score, espn_event_id
      from jsonb_to_recordset(p -> 'games') as x(id text, season int, season_type text, week int, game_type text,
        kickoff timestamptz, kickoff_et text, home_team text, away_team text, home_score int, away_score int, espn_event_id text)
    )
    insert into games (id, season, season_type, week, game_type, kickoff, home_team, away_team, home_score, away_score, status, espn_event_id)
    select id, season, season_type, week, game_type, kickoff, home_team, away_team, home_score, away_score,
      case when home_score is not null and away_score is not null then 'final' else 'scheduled' end, espn_event_id
    from g
    on conflict (id) do update set season = excluded.season, season_type = excluded.season_type, week = excluded.week,
      game_type = excluded.game_type, kickoff = excluded.kickoff, home_team = excluded.home_team, away_team = excluded.away_team,
      home_score = coalesce(excluded.home_score, games.home_score), away_score = coalesce(excluded.away_score, games.away_score),
      -- 'final' once a source has the score; otherwise leave it (the live job sets 'in_progress').
      status = case when excluded.home_score is not null and excluded.away_score is not null then 'final' else games.status end,
      espn_event_id = coalesce(excluded.espn_event_id, games.espn_event_id), updated_at = now()
    where (games.week, games.game_type, games.kickoff, games.home_team, games.away_team, games.home_score, games.away_score, games.espn_event_id)
      is distinct from (excluded.week, excluded.game_type, excluded.kickoff, excluded.home_team, excluded.away_team,
        coalesce(excluded.home_score, games.home_score), coalesce(excluded.away_score, games.away_score), coalesce(excluded.espn_event_id, games.espn_event_id));
    get diagnostics v_games = row_count;
  end if;

  if p ? 'season_stats' then
    delete from player_season_stats where season = v_season;
    insert into player_season_stats (season, player_id, preset_id, games, points)
    select s.season, s.player_id, s.preset_id, s.games, s.points
    from jsonb_to_recordset(p -> 'season_stats') as s(season int, player_id text, preset_id text, games int, points numeric)
    where exists (select 1 from players pl where pl.id = s.player_id);
    get diagnostics v_stats = row_count;
  end if;

  perform public.sync_full_playoff_contests(v_season);
  return jsonb_build_object('players_changed', v_players, 'games_changed', v_games, 'season_stats', v_stats);
end $$;

-- ───────────────────────── Stat lines loader ─────────────────────────

-- Replace every stat line of one source for the games in the payload. A line names its player by
-- player_id (nflverse gsis id, or DST_<team>) or by espn_id; lines for unknown players are skipped
-- and counted. Manual lines are never touched.
-- p_lines: [{"player_id"?: "...", "espn_id"?: "...", "game_id": "...", "team": "BUF", "stats": {...}}, ...]
create function public.load_stat_lines(p_source text, p_lines jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_in int;
  v_skipped int;
begin
  if not public.is_job_session() then raise exception 'jobs only' using errcode = '42501'; end if;
  if p_source not in ('espn', 'nflverse') then raise exception 'unknown source %', p_source; end if;
  create temp table _lines on commit drop as
    select coalesce(x.player_id, pl.id) as player_id, x.game_id, x.team, x.stats
    from jsonb_to_recordset(p_lines) as x(player_id text, espn_id text, game_id text, team text, stats jsonb)
    left join players pl on x.player_id is null and pl.espn_id = x.espn_id;
  delete from stat_lines where source = p_source and game_id in (select distinct game_id from _lines);
  insert into stat_lines (player_id, game_id, source, team, stats)
    select distinct on (l.player_id, l.game_id) l.player_id, l.game_id, p_source, l.team, l.stats
    from _lines l
    where l.player_id is not null
      and exists (select 1 from players pl where pl.id = l.player_id)
      and exists (select 1 from games g where g.id = l.game_id);
  get diagnostics v_in = row_count;
  select count(*) into v_skipped from _lines;
  drop table _lines;
  return jsonb_build_object('lines', v_in, 'skipped', v_skipped - v_in);
end $$;

-- Live game state from ESPN: status and score, matched by ESPN event id.
-- p: [{"espn_event_id": "401772982", "status": "in_progress", "home_score": 7, "away_score": 3}, ...]
create function public.update_games_live(p jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare
  v int;
begin
  if not public.is_job_session() then raise exception 'jobs only' using errcode = '42501'; end if;
  update games g set status = x.status, home_score = x.home_score, away_score = x.away_score,
    espn_final_at = case when x.status = 'final' then coalesce(g.espn_final_at, now()) end, updated_at = now()
  from jsonb_to_recordset(p) as x(espn_event_id text, status text, home_score int, away_score int)
  where g.espn_event_id = x.espn_event_id
    and (g.status, g.home_score, g.away_score) is distinct from (x.status, x.home_score, x.away_score);
  get diagnostics v = row_count;
  return v;
end $$;

-- Games the live job should poll now: from shortly before kickoff until 30 minutes after ESPN
-- calls them final (stat corrections), within 8 hours of kickoff.
create function public.live_games_due() returns table (id text, espn_event_id text, season int, season_type text)
language sql stable security definer set search_path = public as $$
  select id, espn_event_id, season, season_type from games
  where espn_event_id is not null
    and kickoff <= now() + interval '10 minutes' and kickoff >= now() - interval '8 hours'
    and (status <> 'final' or espn_final_at is null or espn_final_at > now() - interval '30 minutes')
$$;

-- Where a season stands, for the jobs: regular-season games not yet final, and whether the
-- playoff field is set.
create function public.job_season_status(p_season int) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'reg_games', (select count(*) from games where season = p_season and season_type = 'REG'),
    'reg_unfinished', (select count(*) from games where season = p_season and season_type = 'REG' and status <> 'final'),
    'field_teams', (select count(*) from playoff_field where season = p_season))
$$;

-- ───────────────────────── Feed status ─────────────────────────

create function public.record_feed(p_feed text, p_ok boolean, p_error text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_job_session() then raise exception 'jobs only' using errcode = '42501'; end if;
  insert into feed_status (feed, last_attempt_at, last_success_at, last_error)
  values (p_feed, now(), case when p_ok then now() end, case when p_ok then null else left(p_error, 500) end)
  on conflict (feed) do update set last_attempt_at = now(),
    last_success_at = case when p_ok then now() else feed_status.last_success_at end,
    last_error = case when p_ok then null else left(p_error, 500) end;
end $$;

-- Results screens also say how fresh the stats are.
create or replace function public.contest_header(p_contest uuid) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  c record;
begin
  select ct.*, l.name as league_name, l.commissioner_id into c
  from contests ct join leagues l on l.id = ct.league_id where ct.id = p_contest;
  if c.id is null then
    raise exception 'contest not found' using errcode = 'P0002';
  end if;
  return jsonb_build_object(
    'server_now', now(),
    'lock_at', public.contest_lock_at(c.id),
    'locked', public.contest_is_locked(c.id),
    'entry_count', public.contest_entry_count(c.id),
    'is_commissioner', c.commissioner_id = auth.uid(),
    'contest', jsonb_build_object(
      'id', c.id, 'name', c.name, 'season', c.season, 'league_id', c.league_id, 'league_name', c.league_name,
      'scoring_preset_id', c.scoring_preset_id, 'max_entries_per_user', c.max_entries_per_user),
    'rounds', (
      select coalesce(jsonb_agg(jsonb_build_object('week', r.week, 'game_type', r.game_type, 'round_number', r.round_number,
        'first_kickoff', r.first_kickoff, 'complete', r.complete) order by r.week), '[]')
      from contest_rounds r where r.contest_id = c.id),
    'games_in_progress', (
      select count(*) from contest_games cg join games g on g.id = cg.game_id
      where cg.contest_id = c.id and g.status = 'in_progress'),
    'feeds', (select coalesce(jsonb_object_agg(feed, jsonb_build_object(
      'last_success_at', last_success_at, 'last_attempt_at', last_attempt_at, 'failing', last_error is not null)), '{}') from feed_status));
end $$;

-- ───────────────────────── Commissioner's entry list ─────────────────────────

-- Every entry in the contest with its owner, how many slots are filled (not which players: rosters
-- stay private until the lock) and the paid flag. Commissioner only.
create function public.commissioner_entries(p_contest uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_commissioner(public.contest_league(p_contest)) then
    raise exception 'commissioner only' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'name', e.name, 'owner', pr.display_name, 'user_id', e.user_id, 'created_at', e.created_at,
      'picked', (select count(*) from picks p where p.entry_id = e.id),
      'paid', coalesce(ep.paid, false)) order by lower(e.name)), '[]')
    from entries e
    left join profiles pr on pr.id = e.user_id
    left join entry_payments ep on ep.entry_id = e.id
    where e.contest_id = p_contest);
end $$;

-- Who last ticked paid.
create function public.stamp_payment() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  new.updated_by := auth.uid();
  return new;
end $$;
create trigger entry_payments_stamp before insert or update on public.entry_payments
  for each row execute function public.stamp_payment();

revoke all on function public.is_job_session(), public.load_reference(jsonb), public.load_stat_lines(text, jsonb),
  public.update_games_live(jsonb), public.live_games_due(), public.record_feed(text, boolean, text),
  public.job_season_status(int), public.commissioner_entries(uuid) from public, anon, authenticated;
grant execute on function public.load_reference(jsonb), public.load_stat_lines(text, jsonb), public.update_games_live(jsonb),
  public.live_games_due(), public.record_feed(text, boolean, text), public.job_season_status(int),
  public.set_playoff_field(int, jsonb) to service_role;
grant execute on function public.is_job_session() to authenticated, service_role;
grant execute on function public.commissioner_entries(uuid) to authenticated, service_role;

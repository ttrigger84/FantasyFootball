-- Step 6: site admin screen (feeds, playoff field, stat corrections) and commissioner screen
-- (settings, paid, remove entry). Each screen loads with one call.

-- ───────────────────────── Site admin ─────────────────────────

create function public.require_site_admin() returns void
language plpgsql stable set search_path = public as $$
begin
  if not public.is_site_admin() then raise exception 'site admin only' using errcode = '42501'; end if;
end $$;

-- Feeds, the season's playoff field, its games (newest first) and every manual stat line.
create function public.admin_screen(p_season int) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.require_site_admin();
  return jsonb_build_object(
    'server_now', now(),
    'feeds', (select coalesce(jsonb_agg(to_jsonb(f) order by f.feed), '[]') from feed_status f),
    'teams', (select coalesce(jsonb_agg(jsonb_build_object('abbr', abbr, 'name', name) order by name), '[]') from teams),
    'field', (select coalesce(jsonb_agg(jsonb_build_object('team', team, 'conference', conference, 'seed', seed) order by conference, seed), '[]')
              from playoff_field where season = p_season),
    'games', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'week', week, 'game_type', game_type, 'kickoff', kickoff,
                'home', home_team, 'away', away_team, 'home_score', home_score, 'away_score', away_score, 'status', status) order by kickoff desc), '[]')
              from games where season = p_season),
    'overrides', (select coalesce(jsonb_agg(jsonb_build_object('player_id', s.player_id, 'name', pl.display_name, 'game_id', s.game_id,
                'stats', s.stats, 'note', s.note, 'updated_at', s.updated_at, 'by', pr.display_name) order by s.updated_at desc), '[]')
              from stat_lines s join players pl on pl.id = s.player_id left join profiles pr on pr.id = s.updated_by
              where s.source = 'manual'));
end $$;

-- One game's players (both teams' skill players and defenses, plus anyone with a line in it), each
-- with the line currently in use, its source, and the manual override if there is one.
create function public.admin_game_lines(p_game text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  g games%rowtype;
begin
  perform public.require_site_admin();
  select * into g from games where id = p_game;
  if g.id is null then raise exception 'game not found' using errcode = 'P0002'; end if;
  return jsonb_build_object('game', to_jsonb(g), 'players', (
    select coalesce(jsonb_agg(jsonb_build_object('id', pl.id, 'name', pl.display_name, 'pos', pl.position, 'team', pl.team,
      'source', e.source, 'stats', e.stats, 'manual', m.stats, 'note', m.note)
      order by (e.source is null), pl.position = 'DST' desc, pl.team, pl.position, pl.display_name), '[]')
    from players pl
    left join effective_stat_lines e on e.player_id = pl.id and e.game_id = p_game
    left join stat_lines m on m.player_id = pl.id and m.game_id = p_game and m.source = 'manual'
    where pl.team in (g.home_team, g.away_team)
       or exists (select 1 from stat_lines s where s.player_id = pl.id and s.game_id = p_game)));
end $$;

-- Save or remove a manual stat line (it outranks both feeds). Counts must be numbers.
create function public.admin_save_stat_line(p_player text, p_game text, p_stats jsonb, p_note text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.require_site_admin();
  if jsonb_typeof(p_stats) <> 'object' or exists (select 1 from jsonb_each(p_stats) where jsonb_typeof(value) <> 'number') then
    raise exception 'stats must be numbers' using errcode = '22023';
  end if;
  insert into stat_lines (player_id, game_id, source, team, stats, note, updated_by)
  values (p_player, p_game, 'manual', (select team from players where id = p_player), p_stats, nullif(trim(p_note), ''), auth.uid())
  on conflict (player_id, game_id, source) do update set stats = excluded.stats, note = excluded.note, updated_by = auth.uid();
end $$;

create function public.admin_delete_stat_line(p_player text, p_game text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform public.require_site_admin();
  delete from stat_lines where player_id = p_player and game_id = p_game and source = 'manual';
end $$;

-- ───────────────────────── Commissioner ─────────────────────────

-- League, its contest's settings and entries (with paid), for the commissioner.
create function public.commissioner_screen(p_league uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  c contests%rowtype;
begin
  if not public.is_commissioner(p_league) then raise exception 'commissioner only' using errcode = '42501'; end if;
  select * into c from contests where league_id = p_league order by created_at limit 1;
  return jsonb_build_object(
    'league', (select jsonb_build_object('id', id, 'name', name, 'invite_code', invite_code) from leagues where id = p_league),
    'contest', jsonb_build_object('id', c.id, 'season', c.season, 'scoring_preset_id', c.scoring_preset_id,
      'max_entries_per_user', c.max_entries_per_user, 'lock_at', public.contest_lock_at(c.id), 'locked', public.contest_is_locked(c.id),
      'frozen', exists (select 1 from entries where contest_id = c.id),
      'slots', (select coalesce(jsonb_object_agg(slot, slot_count), '{}') from contest_slots where contest_id = c.id)),
    'members', (select count(*) from league_members where league_id = p_league),
    'entries', public.commissioner_entries(c.id));
end $$;

-- Save league name and contest settings. Runs as the caller, so the freeze rules apply: scoring
-- and roster slots cannot change once an entry exists; the entry limit can only go up then.
create function public.save_league_settings(p_league uuid, p_name text, p_preset text, p_slots jsonb, p_max_entries int) returns void
language plpgsql set search_path = public as $$
declare
  v_contest uuid := (select id from contests where league_id = p_league order by created_at limit 1);
begin
  if not public.is_commissioner(p_league) then raise exception 'commissioner only' using errcode = '42501'; end if;
  update leagues set name = trim(p_name) where id = p_league and name is distinct from trim(p_name);
  update contests set scoring_preset_id = p_preset where id = v_contest and scoring_preset_id is distinct from p_preset;
  update contests set max_entries_per_user = p_max_entries where id = v_contest and max_entries_per_user is distinct from p_max_entries;
  update contest_slots s set slot_count = (p_slots ->> s.slot)::int
    where s.contest_id = v_contest and p_slots ? s.slot and s.slot_count is distinct from (p_slots ->> s.slot)::int;
end $$;

-- Tick or untick paid (commissioner only, enforced by row-level security on entry_payments).
create function public.set_entry_paid(p_entry uuid, p_paid boolean) returns void
language plpgsql set search_path = public as $$
begin
  insert into entry_payments (entry_id, paid) values (p_entry, p_paid)
  on conflict (entry_id) do update set paid = excluded.paid;
end $$;

-- Remove any entry in the league (commissioner, any time; row-level security checks it).
create function public.remove_entry(p_entry uuid) returns void
language plpgsql set search_path = public as $$
begin
  delete from entries where id = p_entry and public.is_commissioner(public.contest_league(contest_id));
  if not found then raise exception 'entry not found' using errcode = 'P0002'; end if;
end $$;

revoke all on function public.require_site_admin(), public.admin_screen(int), public.admin_game_lines(text),
  public.admin_save_stat_line(text, text, jsonb, text), public.admin_delete_stat_line(text, text),
  public.commissioner_screen(uuid), public.save_league_settings(uuid, text, text, jsonb, int),
  public.set_entry_paid(uuid, boolean), public.remove_entry(uuid) from public, anon;
grant execute on function public.require_site_admin(), public.admin_screen(int), public.admin_game_lines(text),
  public.admin_save_stat_line(text, text, jsonb, text), public.admin_delete_stat_line(text, text),
  public.commissioner_screen(uuid), public.save_league_settings(uuid, text, text, jsonb, int),
  public.set_entry_paid(uuid, boolean), public.remove_entry(uuid) to authenticated, service_role;

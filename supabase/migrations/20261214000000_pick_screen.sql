-- Step 4: reference data extras, playoff field, and the pick screen.

-- ───────────────────────── Reference data extras ─────────────────────────

-- nflverse roster status: ACT active, RES reserve/injured, DEV practice squad, PUP, SUS, CUT ...
alter table public.players add column status text;

-- Regular-season fantasy points per player under each preset. Sorts the pick list; later the
-- source for formula salaries. Written by the loader (scripts/load-reference.ts).
create table public.player_season_stats (
  season int not null,
  player_id text not null references public.players (id) on delete cascade,
  preset_id text not null references public.scoring_presets (id) on delete cascade,
  games int not null,
  points numeric not null,
  primary key (season, player_id, preset_id)
);
alter table public.player_season_stats enable row level security;
create policy "read" on public.player_season_stats for select to authenticated using (true);
revoke all on public.player_season_stats from anon, authenticated;
grant select on public.player_season_stats to authenticated;
grant all on public.player_season_stats to service_role;

-- ───────────────────────── Playoff field ─────────────────────────

-- Replace a season's playoff field and update the player pool of every full-playoffs contest of
-- that season that has not locked yet. Site admin or server jobs only.
-- p_field: [{"team": "BUF", "conference": "AFC", "seed": 2}, ...]
create function public.set_playoff_field(p_season int, p_field jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  -- current_user is this function's owner here (security definer), so look at the caller's role
  -- setting instead: 'service_role' for jobs; 'none' for a direct admin connection (SQL editor).
  v_role text := current_setting('role');
  v_jobs boolean := v_role = 'service_role' or (v_role = 'none' and session_user in ('postgres', 'supabase_admin'));
begin
  if not (v_jobs or public.is_site_admin()) then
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

-- ───────────────────────── Pick screen ─────────────────────────

-- Everything the pick screen needs for one contest, in one call: the contest and its league,
-- the lock, slots, the contest's games, the caller's own entries with picks, and the player pool
-- (players on the contest's teams who fit one of its slots, best season first).
-- Runs as the caller, so row-level security decides what comes back.
create function public.pick_screen(p_contest uuid) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  c record;
  v jsonb;
begin
  select ct.*, l.name as league_name into c
  from contests ct join leagues l on l.id = ct.league_id where ct.id = p_contest;
  if c.id is null then
    raise exception 'contest not found' using errcode = 'P0002';
  end if;
  select jsonb_build_object(
    'server_now', now(),
    'lock_at', public.contest_lock_at(c.id),
    'locked', public.contest_is_locked(c.id),
    'contest', jsonb_build_object(
      'id', c.id, 'name', c.name, 'season', c.season, 'league_id', c.league_id, 'league_name', c.league_name,
      'scoring_preset_id', c.scoring_preset_id, 'max_entries_per_user', c.max_entries_per_user),
    'my_name', (select display_name from profiles where id = auth.uid()),
    'slots', (
      select coalesce(jsonb_agg(jsonb_build_object('slot', s.slot, 'count', s.slot_count, 'eligible', st.eligible_positions) order by st.sort), '[]')
      from contest_slots s join slot_types st on st.slot = s.slot
      where s.contest_id = c.id and s.slot_count > 0),
    'teams', (
      select coalesce(jsonb_agg(jsonb_build_object('abbr', t.abbr, 'name', t.name,
        'seed', f.seed, 'conference', f.conference) order by t.abbr), '[]')
      from contest_teams ct join teams t on t.abbr = ct.team
      left join playoff_field f on f.season = c.season and f.team = t.abbr
      where ct.contest_id = c.id),
    'games', (
      select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'week', g.week, 'game_type', g.game_type, 'kickoff', g.kickoff,
        'home', g.home_team, 'away', g.away_team, 'status', g.status) order by g.kickoff), '[]')
      from contest_games cg join games g on g.id = cg.game_id where cg.contest_id = c.id),
    'entries', (
      select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'updated_at', e.updated_at, 'picks', (
          select coalesce(jsonb_agg(jsonb_build_object('slot', p.slot, 'slot_index', p.slot_index, 'player_id', p.player_id)), '[]')
          from picks p where p.entry_id = e.id)) order by e.created_at), '[]')
      from entries e where e.contest_id = c.id and e.user_id = auth.uid()),
    'pool', (
      select coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'name', p.display_name, 'pos', p.position, 'team', p.team,
        'status', p.status, 'games', s.games, 'pts', s.points)
        order by s.points desc nulls last, p.display_name), '[]')
      from players p
      join contest_teams ct on ct.contest_id = c.id and ct.team = p.team
      left join player_season_stats s on s.player_id = p.id and s.season = c.season and s.preset_id = c.scoring_preset_id
      where p.position in (
        select unnest(st.eligible_positions) from contest_slots cs join slot_types st on st.slot = cs.slot
        where cs.contest_id = c.id and cs.slot_count > 0)),
    -- Players already picked whose team has left the pool (e.g. the field was corrected).
    'picked_players', (
      select coalesce(jsonb_agg(distinct jsonb_build_object('id', pl.id, 'name', pl.display_name, 'pos', pl.position, 'team', pl.team)), '[]')
      from entries e join picks p on p.entry_id = e.id join players pl on pl.id = p.player_id
      where e.contest_id = c.id and e.user_id = auth.uid())
  ) into v;
  return v;
end $$;

-- Save a whole roster in one go (create the entry first if p_entry is null). Replacing every pick
-- at once lets a player move between slots without tripping the one-player-once rule midway.
-- Runs as the caller: row-level security and the triggers (lock, slot, position, pool, entry
-- limit) all apply. p_picks: [{"slot": "QB", "slot_index": 0, "player_id": "00-0034857"}, ...]
-- Returns the entry id.
create function public.save_entry(p_contest uuid, p_entry uuid, p_name text, p_picks jsonb) returns uuid
language plpgsql set search_path = public as $$
declare
  v_entry uuid := p_entry;
  v_name text := nullif(trim(coalesce(p_name, '')), '');
  v_dupe text;
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  if public.contest_is_locked(p_contest) then
    raise exception 'contest is locked' using errcode = 'P0001';
  end if;
  if v_entry is null then
    insert into entries (contest_id, user_id, name)
      values (p_contest, auth.uid(), coalesce(v_name, 'My entry')) returning id into v_entry;
  else
    if not exists (select 1 from entries where id = v_entry and contest_id = p_contest and user_id = auth.uid()) then
      raise exception 'entry not found' using errcode = 'P0002';
    end if;
    if v_name is not null then
      update entries set name = v_name where id = v_entry and name is distinct from v_name;
    end if;
  end if;
  if p_picks is not null then
    select pl.display_name into v_dupe
    from jsonb_to_recordset(p_picks) as x(player_id text) join players pl on pl.id = x.player_id
    group by pl.id, pl.display_name having count(*) > 1 limit 1;
    if v_dupe is not null then
      raise exception '% is already on this entry', v_dupe using errcode = 'P0001';
    end if;
    delete from picks where entry_id = v_entry;
    insert into picks (entry_id, slot, slot_index, player_id)
      select v_entry, x.slot, x.slot_index, x.player_id
      from jsonb_to_recordset(p_picks) as x(slot text, slot_index int, player_id text);
  end if;
  return v_entry;
end $$;

-- Delete one of your own entries (before the lock; the lock trigger refuses it after).
create function public.delete_entry(p_entry uuid) returns void
language plpgsql set search_path = public as $$
begin
  delete from entries where id = p_entry and user_id = auth.uid();
  if not found then raise exception 'entry not found' using errcode = 'P0002'; end if;
end $$;

-- Friendlier messages from the pick trigger: name the player.
create or replace function public.check_pick() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_contest uuid := public.entry_contest(new.entry_id);
  v_count int;
  v_pos text;
  v_team text;
  v_name text;
begin
  select slot_count into v_count from contest_slots where contest_id = v_contest and slot = new.slot;
  if coalesce(v_count, 0) <= new.slot_index then
    raise exception 'slot % #% does not exist in this contest', new.slot, new.slot_index + 1 using errcode = 'P0001';
  end if;
  select position, team, display_name into v_pos, v_team, v_name from players where id = new.player_id;
  if not exists (select 1 from slot_types where slot = new.slot and v_pos = any (eligible_positions)) then
    raise exception 'a % cannot fill a % slot', v_pos, new.slot using errcode = 'P0001';
  end if;
  if not exists (select 1 from contest_teams where contest_id = v_contest and team = v_team) then
    raise exception '% is not in this contest''s player pool', coalesce(v_name, 'player') using errcode = 'P0001';
  end if;
  return new;
end $$;

revoke all on function public.set_playoff_field(int, jsonb), public.pick_screen(uuid),
  public.save_entry(uuid, uuid, text, jsonb), public.delete_entry(uuid) from public, anon;
grant execute on function public.set_playoff_field(int, jsonb), public.pick_screen(uuid),
  public.save_entry(uuid, uuid, text, jsonb), public.delete_entry(uuid) to authenticated, service_role;

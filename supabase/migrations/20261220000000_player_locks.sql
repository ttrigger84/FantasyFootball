-- Player-by-player locking (Taylor, December 2026), and handing a managed entry over to its person.
--
-- Before: everything locked at the contest's first kickoff.
-- Now:
--   - Each player locks when his team's first game in the contest kicks off (or at the
--     commissioner's earlier lock_at, if set). Bye teams lock at their first (Divisional) game.
--   - Unlocked players can still be added, swapped or removed; locked ones stay where they are.
--   - New entries can be made until every team has locked ("closed"); they can only use
--     unlocked players.
--   - Once the contest has started (first kickoff), league members see every entry and each
--     lineup's locked players; players still to play stay hidden from everyone but the owner.
--   - An owner can't delete an entry once any of its players are locked (the commissioner can).
-- contest_lock_at()/contest_is_locked() keep their meaning: the first lock, i.e. "started".

-- ───────────────────────── Lock times ─────────────────────────

-- When each contest team's players lock. Null while the team has no game scheduled (still open).
create function public.contest_team_locks(p_contest uuid) returns table (team text, lock_at timestamptz)
language sql stable security definer set search_path = public as $$
  select ct.team, least(c.lock_at, (
    select min(g.kickoff) from contest_games cg join games g on g.id = cg.game_id
    where cg.contest_id = c.id and ct.team in (g.home_team, g.away_team)))
  from contest_teams ct join contests c on c.id = ct.contest_id
  where ct.contest_id = p_contest
$$;

-- True once a player can no longer be added to or removed from a lineup in this contest.
-- A player whose team is not (or no longer) in the contest counts as locked once it has started.
create function public.player_is_locked(p_contest uuid, p_player text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
  v_team text := (select team from players where id = p_player);
  v_lock timestamptz;
begin
  if v_team is null or not exists (select 1 from contest_teams where contest_id = p_contest and team = v_team) then
    return public.contest_is_locked(p_contest);
  end if;
  select l.lock_at into v_lock from public.contest_team_locks(p_contest) l where l.team = v_team;
  return coalesce(v_lock <= now(), false);
end $$;

-- True once no player in the contest can be picked any more: started, and every team locked.
create function public.contest_is_closed(p_contest uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.contest_is_locked(p_contest)
     and not exists (select 1 from public.contest_team_locks(p_contest) l where l.lock_at is null or l.lock_at > now())
$$;

-- ───────────────────────── Server-side rules ─────────────────────────

create or replace function public.enforce_lock() returns trigger
language plpgsql set search_path = public as $$
declare
  v_contest uuid;
  v_name text;
begin
  if public.is_service_session() then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'entries' then
    v_contest := coalesce(new.contest_id, old.contest_id);
    if tg_op = 'DELETE' then
      -- The commissioner may remove an entry at any time; an owner only while none of it is locked.
      if public.is_commissioner(public.contest_league(v_contest)) then return old; end if;
      if exists (select 1 from picks p where p.entry_id = old.id and public.player_is_locked(v_contest, p.player_id)) then
        raise exception 'entry has started: players in it have played' using errcode = 'P0001';
      end if;
      return old;
    end if;
    if public.contest_is_closed(v_contest) then
      raise exception 'contest is locked' using errcode = 'P0001';
    end if;
    return new;
  end if;
  v_contest := public.entry_contest(coalesce(new.entry_id, old.entry_id));
  if tg_op in ('UPDATE', 'DELETE') and public.player_is_locked(v_contest, old.player_id) then
    select display_name into v_name from players where id = old.player_id;
    raise exception '% is locked: that game has started', coalesce(v_name, 'That player') using errcode = 'P0001';
  end if;
  if tg_op in ('INSERT', 'UPDATE') and public.player_is_locked(v_contest, new.player_id) then
    select display_name into v_name from players where id = new.player_id;
    raise exception '% can''t be picked: that game has started', coalesce(v_name, 'That player') using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

-- Save a whole lineup. Locked picks must come back unchanged; everything else is replaced.
create or replace function public.save_entry(p_contest uuid, p_entry uuid, p_name text, p_picks jsonb) returns uuid
language plpgsql set search_path = public as $$
declare
  v_entry uuid := p_entry;
  v_name text := nullif(trim(coalesce(p_name, '')), '');
  v_bad text;
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  if public.contest_is_closed(p_contest) then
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
    select pl.display_name into v_bad
    from jsonb_to_recordset(p_picks) as x(player_id text) join players pl on pl.id = x.player_id
    group by pl.id, pl.display_name having count(*) > 1 limit 1;
    if v_bad is not null then
      raise exception '% is already on this entry', v_bad using errcode = 'P0001';
    end if;
    -- A locked pick can't be removed or moved.
    select pl.display_name into v_bad
    from picks p join players pl on pl.id = p.player_id
    where p.entry_id = v_entry and public.player_is_locked(p_contest, p.player_id)
      and not exists (select 1 from jsonb_to_recordset(p_picks) as x(slot text, slot_index int, player_id text)
                      where x.slot = p.slot and x.slot_index = p.slot_index and x.player_id = p.player_id)
    limit 1;
    if v_bad is not null then
      raise exception '% is locked: that game has started', v_bad using errcode = 'P0001';
    end if;
    delete from picks p where p.entry_id = v_entry
      and not exists (select 1 from jsonb_to_recordset(p_picks) as x(slot text, slot_index int, player_id text)
                      where x.slot = p.slot and x.slot_index = p.slot_index and x.player_id = p.player_id);
    insert into picks (entry_id, slot, slot_index, player_id)
      select v_entry, x.slot, x.slot_index, x.player_id
      from jsonb_to_recordset(p_picks) as x(slot text, slot_index int, player_id text)
      where not exists (select 1 from picks p where p.entry_id = v_entry
                        and p.slot = x.slot and p.slot_index = x.slot_index and p.player_id = x.player_id);
  end if;
  return v_entry;
end $$;

-- ───────────────────────── Who sees which picks ─────────────────────────

-- Picks of other people's entries the caller may see: in started contests of their leagues,
-- the picks whose players are locked.
create function public.visible_locked_picks() returns table (entry_id uuid, player_id text)
language sql stable security definer set search_path = public as $$
  with started as (
    select c.id as contest from league_members m join contests c on c.league_id = m.league_id
    where m.user_id = auth.uid() and public.contest_is_locked(c.id)),
  locks as (select s.contest, l.team, l.lock_at from started s cross join lateral public.contest_team_locks(s.contest) l)
  select p.entry_id, p.player_id
  from started s
  join entries e on e.contest_id = s.contest
  join picks p on p.entry_id = e.id
  join players pl on pl.id = p.player_id
  left join locks k on k.contest = s.contest and k.team = pl.team
  where k.team is null or k.lock_at <= now()
$$;

create function public.my_entry_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select id from entries where user_id = auth.uid()
$$;

drop policy "read" on public.picks;
create policy "read" on public.picks for select to authenticated using (
  entry_id in (select public.my_entry_ids())
  or (entry_id, player_id) in (select v.entry_id, v.player_id from public.visible_locked_picks() v)
);

-- How many picks each entry of a contest has (members only). Counts hidden picks too, so the
-- leaderboard can say "9 of 10 alive" without saying who.
create function public.contest_pick_counts(p_contest uuid) returns table (entry_id uuid, picks int)
language sql stable security definer set search_path = public as $$
  select e.id, count(p.*)::int from entries e left join picks p on p.entry_id = e.id
  where e.contest_id = p_contest and public.is_league_member(public.contest_league(p_contest))
  group by e.id
$$;

-- Leaderboard: as before, but players picked/alive include picks the caller can't see yet
-- (a player whose game hasn't started is alive).
create or replace function public.contest_leaderboard(p_contest uuid)
returns table (
  rank bigint, entry_id uuid, entry_name text, user_id uuid, total numeric,
  round_points jsonb, provisional boolean, players_alive int, players_picked int
)
language sql stable set search_path = public as $$
  with pts as (select * from contest_player_points(p_contest)),
  eliminated as (select distinct team from contest_eliminated_teams where contest_id = p_contest),
  per_round as (
    select p.entry_id, pts.week, round(sum(pts.points), 2) as points, bool_or(pts.provisional) as provisional
    from picks p join entries e on e.id = p.entry_id join pts on pts.player_id = p.player_id
    where e.contest_id = p_contest
    group by p.entry_id, pts.week
  ),
  roster as (
    select p.entry_id, count(*)::int as seen,
           count(*) filter (where pl.team is null or pl.team not in (select team from eliminated))::int as alive
    from picks p join entries e on e.id = p.entry_id join players pl on pl.id = p.player_id
    where e.contest_id = p_contest
    group by p.entry_id
  ),
  counts as (select * from public.contest_pick_counts(p_contest)),
  entry_totals as (
    select entry_id, round(sum(points), 2) as total,
           jsonb_object_agg(week, points order by week) as rp, bool_or(provisional) as prov
    from per_round group by entry_id
  ),
  totals as (
    select e.id, e.name, e.user_id,
           coalesce(t.total, 0) as total, coalesce(t.rp, '{}') as rp, coalesce(t.prov, false) as prov,
           coalesce(ro.alive, 0) + greatest(coalesce(c.picks, 0) - coalesce(ro.seen, 0), 0) as alive,
           greatest(coalesce(c.picks, 0), coalesce(ro.seen, 0)) as picked
    from entries e
    left join entry_totals t on t.entry_id = e.id
    left join roster ro on ro.entry_id = e.id
    left join counts c on c.entry_id = e.id
    where e.contest_id = p_contest
  )
  select rank() over (order by total desc), id, name, user_id, total, rp, prov, alive, picked
  from totals
$$;

-- Slots of an entry that are filled but hidden from the caller (players still to play).
create function public.entry_hidden_slots(p_entry uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('slot', p.slot, 'slot_index', p.slot_index)), '[]')
  from picks p join entries e on e.id = p.entry_id
  where p.entry_id = p_entry
    and public.is_league_member(public.contest_league(e.contest_id))
    and e.user_id is distinct from auth.uid()
    and not public.player_is_locked(e.contest_id, p.player_id)
$$;

-- ───────────────────────── Handing a managed entry over ─────────────────────────

-- Allow exactly one ownership change: a managed entry moving to a league member (and losing its
-- managed name). Everything else about the old rules stays.
create or replace function public.check_entry_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_max int;
  v_count int;
  v_handover boolean := tg_op = 'UPDATE' and old.managed_for is not null and new.managed_for is null
    and new.user_id is distinct from old.user_id and new.contest_id = old.contest_id;
begin
  if not v_handover and (
       new.contest_id is distinct from coalesce(old.contest_id, new.contest_id)
       or new.user_id is distinct from coalesce(old.user_id, new.user_id)
       or (tg_op = 'UPDATE' and new.managed_for is distinct from old.managed_for)) then
    raise exception 'an entry cannot move between contests or users';
  end if;
  if tg_op = 'INSERT' or v_handover then
    if not exists (select 1 from league_members m join contests c on c.league_id = m.league_id
                   where c.id = new.contest_id and m.user_id = new.user_id) then
      raise exception 'entry owner is not a member of this league';
    end if;
    if new.managed_for is not null and not exists (
         select 1 from contests c join leagues l on l.id = c.league_id where c.id = new.contest_id and l.commissioner_id = new.user_id) then
      raise exception 'commissioner only' using errcode = '42501';
    end if;
    select max_entries_per_user into v_max from contests where id = new.contest_id;
    select count(*) into v_count from entries where contest_id = new.contest_id and user_id = new.user_id
      and lower(coalesce(managed_for, '')) = lower(coalesce(new.managed_for, '')) and id <> new.id;
    if v_count >= v_max then
      raise exception 'entry limit reached (% per person)', v_max using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- Commissioner: give a managed entry to the league member it was for. Any time; picks unchanged.
create function public.hand_over_entry(p_entry uuid, p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
  e entries%rowtype;
begin
  select * into e from entries where id = p_entry;
  if e.id is null or not public.is_commissioner(public.contest_league(e.contest_id)) then
    raise exception 'entry not found' using errcode = 'P0002';
  end if;
  if e.managed_for is null then
    raise exception 'only entries you run for someone can be handed over' using errcode = 'P0001';
  end if;
  update entries set user_id = p_user, managed_for = null where id = p_entry;
end $$;

-- ───────────────────────── Screens ─────────────────────────

create or replace function public.pick_screen(p_contest uuid) returns jsonb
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
    'closed', public.contest_is_closed(c.id),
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
        'seed', f.seed, 'conference', f.conference, 'lock_at', lk.lock_at) order by t.abbr), '[]')
      from contest_teams ct join teams t on t.abbr = ct.team
      left join playoff_field f on f.season = c.season and f.team = t.abbr
      left join public.contest_team_locks(c.id) lk on lk.team = t.abbr
      where ct.contest_id = c.id),
    'games', (
      select coalesce(jsonb_agg(jsonb_build_object('id', g.id, 'week', g.week, 'game_type', g.game_type, 'kickoff', g.kickoff,
        'home', g.home_team, 'away', g.away_team, 'status', g.status) order by g.kickoff), '[]')
      from contest_games cg join games g on g.id = cg.game_id where cg.contest_id = c.id),
    'entries', (
      select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'managed_for', e.managed_for, 'updated_at', e.updated_at, 'picks', (
          select coalesce(jsonb_agg(jsonb_build_object('slot', p.slot, 'slot_index', p.slot_index, 'player_id', p.player_id,
            'locked', public.player_is_locked(c.id, p.player_id))), '[]')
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
    'picked_players', (
      select coalesce(jsonb_agg(distinct jsonb_build_object('id', pl.id, 'name', pl.display_name, 'pos', pl.position, 'team', pl.team)), '[]')
      from entries e join picks p on p.entry_id = e.id join players pl on pl.id = p.player_id
      where e.contest_id = c.id and e.user_id = auth.uid())
  ) into v;
  return v;
end $$;

create or replace function public.entry_screen(p_entry uuid) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  e record;
  v jsonb;
begin
  select en.*, coalesce(en.managed_for, pr.display_name) as owner into e
  from entries en left join profiles pr on pr.id = en.user_id where en.id = p_entry;
  if e.id is null then
    raise exception 'entry not found' using errcode = 'P0002';
  end if;
  with pts as (select * from public.contest_player_points(e.contest_id)),
  out_teams as (select distinct team from contest_eliminated_teams where contest_id = e.contest_id),
  lb as (select * from public.contest_leaderboard(e.contest_id) where entry_id = e.id)
  select public.contest_header(e.contest_id) || jsonb_build_object(
    'entry', jsonb_build_object('id', e.id, 'name', e.name, 'owner', e.owner, 'mine', e.user_id = auth.uid() and e.managed_for is null,
      'managed_for', e.managed_for, 'can_edit', e.user_id = auth.uid(),
      'rank', (select rank from lb), 'total', coalesce((select total from lb), 0),
      'provisional', coalesce((select provisional from lb), false),
      'alive', (select players_alive from lb), 'picked', (select players_picked from lb)),
    'slots', (
      select coalesce(jsonb_agg(jsonb_build_object('slot', s.slot, 'count', s.slot_count) order by st.sort), '[]')
      from contest_slots s join slot_types st on st.slot = s.slot where s.contest_id = e.contest_id and s.slot_count > 0),
    'hidden', public.entry_hidden_slots(e.id),
    'picks', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'slot', p.slot, 'slot_index', p.slot_index, 'player_id', pl.id, 'name', pl.display_name, 'pos', pl.position, 'team', pl.team,
        'out', pl.team in (select team from out_teams),
        'locked', public.player_is_locked(e.contest_id, pl.id),
        'rounds', (select coalesce(jsonb_object_agg(x.week, x.points), '{}') from (
            select week, round(sum(points), 2) as points from pts where pts.player_id = pl.id group by week) x),
        'total', (select coalesce(round(sum(points), 2), 0) from pts where pts.player_id = pl.id),
        'provisional', (select coalesce(bool_or(provisional), false) from pts where pts.player_id = pl.id))
        order by p.slot, p.slot_index), '[]')
      from picks p join players pl on pl.id = p.player_id where p.entry_id = e.id)
  ) into v;
  return v;
end $$;

-- Player pool: picks people can see (locked players, plus their own).
create or replace function public.pool_screen(p_contest uuid) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  v_header jsonb := public.contest_header(p_contest);
  v jsonb;
begin
  if not (v_header ->> 'locked')::boolean then
    return v_header || jsonb_build_object('players', '[]'::jsonb);
  end if;
  with n as (select count(*) as entries from entries where contest_id = p_contest),
  owned as (
    select p.player_id, count(*) as picks from picks p join entries e on e.id = p.entry_id
    where e.contest_id = p_contest and public.player_is_locked(p_contest, p.player_id) group by p.player_id),
  pts as (select * from public.contest_player_points(p_contest)),
  out_teams as (select distinct team from contest_eliminated_teams where contest_id = p_contest)
  select coalesce(jsonb_agg(jsonb_build_object(
      'id', pl.id, 'name', pl.display_name, 'pos', pl.position, 'team', pl.team,
      'picks', o.picks, 'pct', round(100.0 * o.picks / greatest(n.entries, 1), 1),
      'out', pl.team in (select team from out_teams),
      'rounds', (select coalesce(jsonb_object_agg(x.week, x.points), '{}') from (
          select week, round(sum(points), 2) as points from pts where pts.player_id = pl.id group by week) x),
      'total', (select coalesce(round(sum(points), 2), 0) from pts where pts.player_id = pl.id))
      order by o.picks desc, pl.display_name), '[]')
  into v
  from owned o join players pl on pl.id = o.player_id cross join n;
  return v_header || jsonb_build_object('players', v, 'closed', public.contest_is_closed(p_contest));
end $$;

-- Commissioner screen: also the league's members, for handing over managed entries.
create or replace function public.commissioner_screen(p_league uuid) returns jsonb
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
      'closed', public.contest_is_closed(c.id),
      'frozen', exists (select 1 from entries where contest_id = c.id),
      'slots', (select coalesce(jsonb_object_agg(slot, slot_count), '{}') from contest_slots where contest_id = c.id)),
    'members', (select count(*) from league_members where league_id = p_league),
    'member_list', (select coalesce(jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', coalesce(nullif(pr.display_name, ''), 'Unnamed player'))
                      order by lower(pr.display_name)), '[]')
                    from league_members m left join profiles pr on pr.id = m.user_id where m.league_id = p_league),
    'entries', public.commissioner_entries(c.id));
end $$;

revoke all on function public.contest_team_locks(uuid), public.player_is_locked(uuid, text), public.contest_is_closed(uuid),
  public.visible_locked_picks(), public.my_entry_ids(), public.contest_pick_counts(uuid), public.entry_hidden_slots(uuid),
  public.hand_over_entry(uuid, uuid) from public, anon;
grant execute on function public.contest_team_locks(uuid), public.player_is_locked(uuid, text), public.contest_is_closed(uuid),
  public.visible_locked_picks(), public.my_entry_ids(), public.contest_pick_counts(uuid), public.entry_hidden_slots(uuid),
  public.hand_over_entry(uuid, uuid) to authenticated, service_role;

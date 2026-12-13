-- Step 5: leaderboard, entry view and player pool. Each screen loads with one call.
-- All three run as the caller, so row-level security decides what comes back: before the lock a
-- person sees only their own entries and picks; after it, the whole league's.

-- How many entries a contest has (members only). Counts every entry, including ones the caller
-- cannot see yet, so the pages can say "12 entries so far" before the lock.
create function public.contest_entry_count(p_contest uuid) returns int
language sql stable security definer set search_path = public as $$
  select case when public.is_league_member(public.contest_league(p_contest))
    then (select count(*)::int from entries where contest_id = p_contest) end
$$;

-- The parts every results screen shares: contest, lock state, rounds, entry count.
create function public.contest_header(p_contest uuid) returns jsonb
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
      from contest_rounds r where r.contest_id = c.id));
end $$;

-- Leaderboard: header plus one row per visible entry, best first (ties share a rank).
create function public.leaderboard_screen(p_contest uuid) returns jsonb
language sql stable set search_path = public as $$
  select public.contest_header(p_contest) || jsonb_build_object('rows', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'rank', lb.rank, 'entry_id', lb.entry_id, 'name', lb.entry_name, 'owner', pr.display_name,
      'mine', lb.user_id = auth.uid(), 'total', lb.total, 'rounds', lb.round_points, 'provisional', lb.provisional,
      'alive', lb.players_alive, 'picked', lb.players_picked) order by lb.rank, lb.entry_name), '[]')
    from public.contest_leaderboard(p_contest) lb left join public.profiles pr on pr.id = lb.user_id))
$$;

-- One entry: header, owner, rank and total, the contest's slots, and each pick with the player's
-- points per round (week -> points) and whether the player's team is out.
create function public.entry_screen(p_entry uuid) returns jsonb
language plpgsql stable set search_path = public as $$
declare
  e record;
  v jsonb;
begin
  select en.*, pr.display_name as owner into e
  from entries en left join profiles pr on pr.id = en.user_id where en.id = p_entry;
  if e.id is null then
    raise exception 'entry not found' using errcode = 'P0002';
  end if;
  with pts as (select * from public.contest_player_points(e.contest_id)),
  out_teams as (select distinct team from contest_eliminated_teams where contest_id = e.contest_id),
  lb as (select * from public.contest_leaderboard(e.contest_id) where entry_id = e.id)
  select public.contest_header(e.contest_id) || jsonb_build_object(
    'entry', jsonb_build_object('id', e.id, 'name', e.name, 'owner', e.owner, 'mine', e.user_id = auth.uid(),
      'rank', (select rank from lb), 'total', coalesce((select total from lb), 0),
      'provisional', coalesce((select provisional from lb), false)),
    'slots', (
      select coalesce(jsonb_agg(jsonb_build_object('slot', s.slot, 'count', s.slot_count) order by st.sort), '[]')
      from contest_slots s join slot_types st on st.slot = s.slot where s.contest_id = e.contest_id and s.slot_count > 0),
    'picks', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'slot', p.slot, 'slot_index', p.slot_index, 'player_id', pl.id, 'name', pl.display_name, 'pos', pl.position, 'team', pl.team,
        'out', pl.team in (select team from out_teams),
        'rounds', (select coalesce(jsonb_object_agg(x.week, x.points), '{}') from (
            select week, round(sum(points), 2) as points from pts where pts.player_id = pl.id group by week) x),
        'total', (select coalesce(round(sum(points), 2), 0) from pts where pts.player_id = pl.id),
        'provisional', (select coalesce(bool_or(provisional), false) from pts where pts.player_id = pl.id))
        order by p.slot, p.slot_index), '[]')
      from picks p join players pl on pl.id = p.player_id where p.entry_id = e.id)
  ) into v;
  return v;
end $$;

-- Player pool: every picked player, how many entries picked them (and what share), points per
-- round and in total. Empty before the lock, when rosters are still private.
create function public.pool_screen(p_contest uuid) returns jsonb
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
    where e.contest_id = p_contest group by p.player_id),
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
  return v_header || jsonb_build_object('players', v);
end $$;

revoke all on function public.contest_entry_count(uuid), public.contest_header(uuid), public.leaderboard_screen(uuid),
  public.entry_screen(uuid), public.pool_screen(uuid) from public, anon;
grant execute on function public.contest_entry_count(uuid), public.contest_header(uuid), public.leaderboard_screen(uuid),
  public.entry_screen(uuid), public.pool_screen(uuid) to authenticated, service_role;

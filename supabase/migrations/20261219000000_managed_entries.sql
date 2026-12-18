-- Entries the commissioner runs for people without a Google account ("managed" entries).
-- Such an entry belongs to the commissioner (so they make its picks, under all the usual rules:
-- lock, slots, pool, privacy before the lock), and carries the person's name in managed_for,
-- which the leaderboard, entry view and entry list show as the owner. It does not use up the
-- commissioner's own entry allowance: the per-person limit applies to each managed person.

alter table public.entries add column managed_for text check (managed_for is null or char_length(trim(managed_for)) between 1 and 60);
grant insert (managed_for) on public.entries to authenticated;

create or replace function public.check_entry_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_max int;
  v_count int;
begin
  if new.contest_id is distinct from coalesce(old.contest_id, new.contest_id)
     or new.user_id is distinct from coalesce(old.user_id, new.user_id)
     or (tg_op = 'UPDATE' and new.managed_for is distinct from old.managed_for) then
    raise exception 'an entry cannot move between contests or users';
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from league_members m join contests c on c.league_id = m.league_id
                   where c.id = new.contest_id and m.user_id = new.user_id) then
      raise exception 'entry owner is not a member of this league';
    end if;
    -- An entry run by the commissioner for someone without an account (managed_for) belongs to the
    -- commissioner, and only the league's commissioner can make one.
    if new.managed_for is not null and not exists (
         select 1 from contests c join leagues l on l.id = c.league_id where c.id = new.contest_id and l.commissioner_id = new.user_id) then
      raise exception 'commissioner only' using errcode = '42501';
    end if;
    select max_entries_per_user into v_max from contests where id = new.contest_id;
    -- The limit is per person: the commissioner's own entries, and each managed person's, count separately.
    select count(*) into v_count from entries where contest_id = new.contest_id and user_id = new.user_id
      and lower(coalesce(managed_for, '')) = lower(coalesce(new.managed_for, ''));
    if v_count >= v_max then
      raise exception 'entry limit reached (% per person)', v_max using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

-- Commissioner only: add an entry for someone without an account. Returns the entry id.
create function public.create_managed_entry(p_contest uuid, p_person text, p_name text default null) returns uuid
language plpgsql set search_path = public as $$
declare
  v_id uuid;
  v_person text := nullif(trim(p_person), '');
begin
  if v_person is null then raise exception 'name the person this entry is for' using errcode = '22023'; end if;
  if not public.is_commissioner(public.contest_league(p_contest)) then
    raise exception 'commissioner only' using errcode = '42501';
  end if;
  insert into entries (contest_id, user_id, name, managed_for)
    values (p_contest, auth.uid(), coalesce(nullif(trim(p_name), ''), v_person), v_person) returning id into v_id;
  return v_id;
end $$;
revoke all on function public.create_managed_entry(uuid, text, text) from public, anon;
grant execute on function public.create_managed_entry(uuid, text, text) to authenticated;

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
      select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'managed_for', e.managed_for, 'updated_at', e.updated_at, 'picks', (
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

create or replace function public.leaderboard_screen(p_contest uuid) returns jsonb
language sql stable set search_path = public as $$
  select public.contest_header(p_contest) || jsonb_build_object('rows', (
    select coalesce(jsonb_agg(jsonb_build_object(
      'rank', lb.rank, 'entry_id', lb.entry_id, 'name', lb.entry_name, 'owner', coalesce(en.managed_for, pr.display_name),
      'mine', lb.user_id = auth.uid() and en.managed_for is null, 'total', lb.total, 'rounds', lb.round_points, 'provisional', lb.provisional,
      'alive', lb.players_alive, 'picked', lb.players_picked) order by lb.rank, lb.entry_name), '[]')
    from public.contest_leaderboard(p_contest) lb left join public.profiles pr on pr.id = lb.user_id
    left join public.entries en on en.id = lb.entry_id))
$$;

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

create or replace function public.commissioner_entries(p_contest uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_commissioner(public.contest_league(p_contest)) then
    raise exception 'commissioner only' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', e.id, 'name', e.name, 'owner', coalesce(e.managed_for, pr.display_name), 'managed', e.managed_for is not null,
      'user_id', e.user_id, 'created_at', e.created_at,
      'picked', (select count(*) from picks p where p.entry_id = e.id),
      'paid', coalesce(ep.paid, false)) order by lower(e.name)), '[]')
    from entries e
    left join profiles pr on pr.id = e.user_id
    left join entry_payments ep on ep.entry_id = e.id
    where e.contest_id = p_contest);
end $$;

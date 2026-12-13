-- Playoff fantasy: initial schema, row-level security and server-side rules.
--
-- Shape:
--   leagues ─┬─ league_members
--            └─ contests ─┬─ contest_slots      (roster slot counts)
--                         ├─ contest_games      (which NFL games count)
--                         ├─ contest_teams      (the player pool's teams: the playoff field)
--                         ├─ contest_players    (optional per-contest salary, for later)
--                         └─ entries ─┬─ picks
--                                     └─ entry_payments  (commissioner only)
--   Global, shared by every league: teams, players, games, playoff_field,
--   stat_lines (raw stats, one per player/game/source), scoring presets as rule rows.
--
-- Rounds are never hard-coded: they come from the contest's games (game_type, week).

-- ───────────────────────── Profiles & site admin ─────────────────────────

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  display_name text not null default '' check (char_length(display_name) <= 60),
  is_site_admin boolean not null default false,
  created_at timestamptz not null default now()
);

create function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, display_name)
  values (new.id, coalesce(new.raw_user_meta_data ->> 'full_name', split_part(coalesce(new.email, ''), '@', 1), ''));
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

create function public.is_site_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_site_admin from public.profiles where id = auth.uid()), false)
$$;

-- ───────────────────────── NFL reference data (global) ─────────────────────────

create table public.teams (
  abbr text primary key,               -- nflverse abbreviation, e.g. 'LA', 'BUF'
  name text not null,
  espn_id text unique
);

create table public.players (
  id text primary key,                 -- nflverse gsis_id, or 'DST_<abbr>' for a team defense
  display_name text not null,
  position text not null check (position in ('QB', 'RB', 'WR', 'TE', 'DST')),
  team text references public.teams (abbr),
  espn_id text unique,
  updated_at timestamptz not null default now()
);
create index on public.players (team, position);

create table public.games (
  id text primary key,                 -- nflverse game_id, e.g. '2025_19_LA_CAR'
  season int not null,                 -- NFL season year (Jan/Feb playoff games belong to the previous year)
  season_type text not null check (season_type in ('REG', 'POST')),
  week int not null,
  game_type text not null,             -- REG, WC, DIV, CON, SB
  kickoff timestamptz not null,
  home_team text not null references public.teams (abbr),
  away_team text not null references public.teams (abbr),
  home_score int,
  away_score int,
  status text not null default 'scheduled' check (status in ('scheduled', 'in_progress', 'final')),
  espn_event_id text unique,
  updated_at timestamptz not null default now()
);
create index on public.games (season, season_type, week);

-- The playoff field (all seeded teams, including those on a bye, which play no Wild Card game).
create table public.playoff_field (
  season int not null,
  team text not null references public.teams (abbr),
  conference text not null check (conference in ('AFC', 'NFC')),
  seed int not null check (seed between 1 and 7),
  primary key (season, team),
  unique (season, conference, seed)
);

-- ───────────────────────── Scoring presets as data ─────────────────────────

create table public.scoring_presets (
  id text primary key,
  name text not null
);

create table public.scoring_rules (
  id bigint generated always as identity primary key,
  preset_id text not null references public.scoring_presets (id) on delete cascade,
  sort int not null,
  kind text not null check (kind in ('per_unit', 'bonus', 'range')),
  stat text not null,                  -- a stat_lines.stats key, or a derived stat name
  points numeric not null,
  threshold numeric,                   -- bonus
  min_value numeric,                   -- range
  max_value numeric,                   -- range; null = no upper bound
  check (kind <> 'bonus' or threshold is not null),
  check (kind <> 'range' or min_value is not null)
);
create index on public.scoring_rules (preset_id);

create table public.scoring_derived (
  preset_id text not null references public.scoring_presets (id) on delete cascade,
  name text not null,
  present_if text[] not null,          -- computed only if one of these stats is on the line
  primary key (preset_id, name)
);

create table public.scoring_derived_terms (
  preset_id text not null,
  derived_name text not null,
  stat text not null,
  weight numeric not null,
  primary key (preset_id, derived_name, stat),
  foreign key (preset_id, derived_name) references public.scoring_derived (preset_id, name) on delete cascade
);

-- ───────────────────────── Stat lines (global, raw) ─────────────────────────

create table public.stat_lines (
  player_id text not null references public.players (id),
  game_id text not null references public.games (id),
  source text not null check (source in ('espn', 'nflverse', 'manual')),
  team text references public.teams (abbr),
  stats jsonb not null,                -- keys as in src/scoring/types.ts StatLine
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id),
  note text,                           -- reason for a manual override
  primary key (player_id, game_id, source)
);
create index on public.stat_lines (game_id);

-- Highest-authority line per player per game: manual > nflverse > espn.
create view public.effective_stat_lines with (security_invoker = true) as
select distinct on (player_id, game_id)
  player_id, game_id, source, team, stats, updated_at,
  (source = 'espn') as provisional
from public.stat_lines
order by player_id, game_id, case source when 'manual' then 0 when 'nflverse' then 1 else 2 end;

create table public.feed_status (
  feed text primary key check (feed in ('espn', 'nflverse')),
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  last_error text
);

-- ───────────────────────── Leagues, contests, entries ─────────────────────────

-- 12 hex characters from a random UUID (built in; avoids depending on pgcrypto's schema on Supabase).
create function public.new_invite_code() returns text language sql volatile as $$
  select substr(replace(gen_random_uuid()::text, '-', ''), 1, 12)
$$;

create table public.leagues (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 80),
  commissioner_id uuid not null references auth.users (id),
  invite_code text not null unique default public.new_invite_code(),
  created_at timestamptz not null default now()
);

create table public.league_members (
  league_id uuid not null references public.leagues (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (league_id, user_id)
);
create index on public.league_members (user_id);

create table public.contests (
  id uuid primary key default gen_random_uuid(),
  league_id uuid not null references public.leagues (id) on delete cascade,
  name text not null default 'Playoffs',
  format text not null default 'full_playoffs' check (format in ('full_playoffs')), -- 'weekly_salary_cap' later
  season int not null,
  scoring_preset_id text not null references public.scoring_presets (id),
  lock_at timestamptz,                 -- optional earlier lock; the real lock is contest_lock_at()
  max_entries_per_user int not null default 1 check (max_entries_per_user between 1 and 50),
  salary_cap int,                      -- reserved for salary-cap contests; unused by full_playoffs
  created_at timestamptz not null default now()
);
create index on public.contests (league_id);

-- Which positions each slot type accepts. Data, so a SUPERFLEX etc. can be added later.
create table public.slot_types (
  slot text primary key,
  eligible_positions text[] not null,
  sort int not null
);
insert into public.slot_types (slot, eligible_positions, sort) values
  ('QB', '{QB}', 1), ('RB', '{RB}', 2), ('WR', '{WR}', 3), ('TE', '{TE}', 4),
  ('FLEX', '{RB,WR,TE}', 5), ('DST', '{DST}', 6);

create table public.contest_slots (
  contest_id uuid not null references public.contests (id) on delete cascade,
  slot text not null references public.slot_types (slot),
  slot_count int not null check (slot_count between 0 and 10),
  primary key (contest_id, slot)
);

create table public.contest_games (
  contest_id uuid not null references public.contests (id) on delete cascade,
  game_id text not null references public.games (id),
  primary key (contest_id, game_id)
);
create index on public.contest_games (game_id);

create table public.contest_teams (
  contest_id uuid not null references public.contests (id) on delete cascade,
  team text not null references public.teams (abbr),
  primary key (contest_id, team)
);

-- Reserved for salary-cap contests: per-contest salary with its source.
create table public.contest_players (
  contest_id uuid not null references public.contests (id) on delete cascade,
  player_id text not null references public.players (id),
  salary int check (salary >= 0),
  salary_source text check (salary_source in ('formula', 'upload', 'manual')),
  primary key (contest_id, player_id)
);

create table public.entries (
  id uuid primary key default gen_random_uuid(),
  contest_id uuid not null references public.contests (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index on public.entries (contest_id);
create index on public.entries (user_id);

create table public.picks (
  entry_id uuid not null references public.entries (id) on delete cascade,
  slot text not null references public.slot_types (slot),
  slot_index int not null check (slot_index >= 0),
  player_id text not null references public.players (id),
  primary key (entry_id, slot, slot_index),
  unique (entry_id, player_id)         -- a player once per entry
);
create index on public.picks (player_id);

-- Kept apart from entries so that only the commissioner can see it.
create table public.entry_payments (
  entry_id uuid primary key references public.entries (id) on delete cascade,
  paid boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id)
);

-- ───────────────────────── Helper functions ─────────────────────────
-- security definer so RLS policies can use them without recursive policy checks.

create function public.is_league_member(p_league uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from league_members where league_id = p_league and user_id = auth.uid())
$$;

create function public.is_commissioner(p_league uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from leagues where id = p_league and commissioner_id = auth.uid())
$$;

create function public.contest_league(p_contest uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select league_id from contests where id = p_contest
$$;

-- The effective lock: the earlier of the optional lock_at and the first scheduled kickoff
-- of the contest's games. Null while neither is known (entries stay open).
create function public.contest_lock_at(p_contest uuid) returns timestamptz
language sql stable security definer set search_path = public as $$
  select least(
    (select lock_at from contests where id = p_contest),
    (select min(g.kickoff) from contest_games cg join games g on g.id = cg.game_id where cg.contest_id = p_contest)
  )
$$;

create function public.contest_is_locked(p_contest uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.contest_lock_at(p_contest) <= now(), false)
$$;

create function public.entry_contest(p_entry uuid) returns uuid
language sql stable security definer set search_path = public as $$
  select contest_id from entries where id = p_entry
$$;

create function public.owns_entry(p_entry uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from entries where id = p_entry and user_id = auth.uid())
$$;

-- Entry ids whose rosters (picks) the caller may see: their own, plus every entry in a
-- locked contest of a league they belong to. Used in RLS as `entry_id in (select ...)` so it
-- runs once per query rather than once per row (keeps a 500-entry leaderboard fast).
create function public.visible_roster_entry_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select e.id from entries e where e.user_id = auth.uid()
  union
  select e.id
  from league_members m
  join contests c on c.league_id = m.league_id
  join entries e on e.contest_id = c.id
  where m.user_id = auth.uid() and public.contest_is_locked(c.id)
$$;

-- Entry ids whose entry row (name, owner) the caller may see: the above, plus every entry
-- in leagues they run as commissioner (to manage paid flags and removals before the lock).
create function public.visible_entry_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select public.visible_roster_entry_ids()
  union
  select e.id from leagues l join contests c on c.league_id = l.id join entries e on e.contest_id = c.id
  where l.commissioner_id = auth.uid()
$$;

-- True for the server's own roles (scheduled jobs, migrations), which may bypass the lock check
-- when loading historical test data. Client sessions are always 'authenticated' or 'anon'.
create function public.is_service_session() returns boolean
language sql stable as $$
  select current_user in ('service_role', 'postgres', 'supabase_admin')
$$;

-- ───────────────────────── Server-side rules (triggers) ─────────────────────────

-- Lock: no entry or pick changes once the contest has locked.
-- Runs as the caller (not security definer) so is_service_session() sees the real role.
create function public.enforce_lock() returns trigger
language plpgsql set search_path = public as $$
declare
  v_contest uuid;
begin
  if public.is_service_session() then
    return coalesce(new, old);
  end if;
  if tg_table_name = 'entries' then
    v_contest := coalesce(new.contest_id, old.contest_id);
    -- The commissioner may remove an entry at any time.
    if tg_op = 'DELETE' and public.is_commissioner(public.contest_league(v_contest)) then
      return old;
    end if;
  else
    v_contest := public.entry_contest(coalesce(new.entry_id, old.entry_id));
  end if;
  if public.contest_is_locked(v_contest) then
    raise exception 'contest is locked' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

create trigger entries_lock before insert or update or delete on public.entries
  for each row execute function public.enforce_lock();
create trigger picks_lock before insert or update or delete on public.picks
  for each row execute function public.enforce_lock();

-- Entry limits: must be a league member; at most max_entries_per_user per contest.
create function public.check_entry_insert() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_max int;
  v_count int;
begin
  if new.contest_id is distinct from coalesce(old.contest_id, new.contest_id)
     or new.user_id is distinct from coalesce(old.user_id, new.user_id) then
    raise exception 'an entry cannot move between contests or users';
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from league_members m join contests c on c.league_id = m.league_id
                   where c.id = new.contest_id and m.user_id = new.user_id) then
      raise exception 'entry owner is not a member of this league';
    end if;
    select max_entries_per_user into v_max from contests where id = new.contest_id;
    select count(*) into v_count from entries where contest_id = new.contest_id and user_id = new.user_id;
    if v_count >= v_max then
      raise exception 'entry limit reached (% per person)', v_max using errcode = 'P0001';
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;

create trigger entries_check before insert or update on public.entries
  for each row execute function public.check_entry_insert();

-- Picks: slot exists in the contest with enough count, player in the pool and eligible for the slot.
create function public.check_pick() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  v_contest uuid := public.entry_contest(new.entry_id);
  v_count int;
  v_pos text;
  v_team text;
begin
  select slot_count into v_count from contest_slots where contest_id = v_contest and slot = new.slot;
  if coalesce(v_count, 0) <= new.slot_index then
    raise exception 'slot % #% does not exist in this contest', new.slot, new.slot_index + 1 using errcode = 'P0001';
  end if;
  select position, team into v_pos, v_team from players where id = new.player_id;
  if not exists (select 1 from slot_types where slot = new.slot and v_pos = any (eligible_positions)) then
    raise exception 'a % cannot fill a % slot', v_pos, new.slot using errcode = 'P0001';
  end if;
  if not exists (select 1 from contest_teams where contest_id = v_contest and team = v_team) then
    raise exception 'player is not in this contest''s player pool' using errcode = 'P0001';
  end if;
  return new;
end $$;

create trigger picks_check before insert or update on public.picks
  for each row execute function public.check_pick();

-- Settings freeze once the first entry exists.
create function public.freeze_contest_settings() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from entries where contest_id = old.id) and (
       new.scoring_preset_id is distinct from old.scoring_preset_id
       or new.salary_cap is distinct from old.salary_cap
       or new.format is distinct from old.format
       or new.season is distinct from old.season
       or new.max_entries_per_user < old.max_entries_per_user) then
    raise exception 'roster and scoring settings are frozen once an entry exists' using errcode = 'P0001';
  end if;
  return new;
end $$;

create function public.freeze_contest_slots() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from entries where contest_id in (new.contest_id, old.contest_id)) then
    raise exception 'roster and scoring settings are frozen once an entry exists' using errcode = 'P0001';
  end if;
  return coalesce(new, old);
end $$;

create trigger contests_freeze before update on public.contests
  for each row execute function public.freeze_contest_settings();
create trigger contest_slots_freeze before insert or update or delete on public.contest_slots
  for each row execute function public.freeze_contest_slots();

-- Manual stat lines record who made them.
create function public.stamp_stat_line() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  if new.source = 'manual' then new.updated_by := auth.uid(); end if;
  return new;
end $$;
create trigger stat_lines_stamp before insert or update on public.stat_lines
  for each row execute function public.stamp_stat_line();

-- ───────────────────────── Scoring in SQL (mirrors src/scoring/engine.ts) ─────────────────────────

create function public.score_stat_line(p_preset text, p_stats jsonb) returns numeric
language plpgsql stable security definer set search_path = public as $$
declare
  v_values jsonb := p_stats;
  d record;
  r record;
  v numeric;
  v_total numeric := 0;
begin
  for d in select name, present_if from scoring_derived where preset_id = p_preset loop
    if p_stats ?| d.present_if then
      select coalesce(sum(coalesce((p_stats ->> t.stat)::numeric, 0) * t.weight), 0) into v
      from scoring_derived_terms t where t.preset_id = p_preset and t.derived_name = d.name;
      v_values := v_values || jsonb_build_object(d.name, v);
    end if;
  end loop;
  for r in select * from scoring_rules where preset_id = p_preset order by sort loop
    if r.kind = 'range' and not v_values ? r.stat then
      continue;
    end if;
    v := coalesce((v_values ->> r.stat)::numeric, 0);
    v_total := v_total + case r.kind
      when 'per_unit' then v * r.points
      when 'bonus' then case when v >= r.threshold then r.points else 0 end
      when 'range' then case when v >= r.min_value and (r.max_value is null or v <= r.max_value) then r.points else 0 end
    end;
  end loop;
  return round(v_total, 2);
end $$;

-- Points per picked player per contest game, scored once per (player, game).
-- security invoker: the caller only sees players on picks that RLS lets them see
-- (their own before the lock, the whole league's after).
create function public.contest_player_points(p_contest uuid)
returns table (player_id text, game_id text, week int, points numeric, provisional boolean, source text)
language sql stable set search_path = public as $$
  with picked as (
    select distinct p.player_id from picks p join entries e on e.id = p.entry_id where e.contest_id = p_contest
  )
  select s.player_id, g.id, g.week, score_stat_line(c.scoring_preset_id, s.stats), s.provisional, s.source
  from contests c
  join contest_games cg on cg.contest_id = c.id
  join games g on g.id = cg.game_id
  join effective_stat_lines s on s.game_id = g.id
  join picked on picked.player_id = s.player_id
  where c.id = p_contest
$$;

-- A team is eliminated once it has lost a final game among the contest's games.
create view public.contest_eliminated_teams with (security_invoker = true) as
select cg.contest_id,
       case when g.home_score < g.away_score then g.home_team else g.away_team end as team,
       g.id as game_id
from public.contest_games cg
join public.games g on g.id = cg.game_id
where g.status = 'final' and g.home_score is not null and g.home_score <> g.away_score;

-- Rounds of a contest, derived from its games.
create view public.contest_rounds with (security_invoker = true) as
select cg.contest_id, g.week, min(g.game_type) as game_type,
       rank() over (partition by cg.contest_id order by g.week) as round_number,
       min(g.kickoff) as first_kickoff, bool_and(g.status = 'final') as complete
from public.contest_games cg join public.games g on g.id = cg.game_id
group by cg.contest_id, g.week;

-- Leaderboard for one contest: rank (ties share), total, points per round (week -> points),
-- players still alive. One row per entry the caller may see.
create function public.contest_leaderboard(p_contest uuid)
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
    select p.entry_id, count(*)::int as picked,
           count(*) filter (where pl.team not in (select team from eliminated))::int as alive
    from picks p join entries e on e.id = p.entry_id join players pl on pl.id = p.player_id
    where e.contest_id = p_contest
    group by p.entry_id
  ),
  entry_totals as (
    select entry_id, round(sum(points), 2) as total,
           jsonb_object_agg(week, points order by week) as rp, bool_or(provisional) as prov
    from per_round group by entry_id
  ),
  totals as (
    select e.id, e.name, e.user_id,
           coalesce(t.total, 0) as total, coalesce(t.rp, '{}') as rp, coalesce(t.prov, false) as prov,
           coalesce(ro.alive, 0) as alive, coalesce(ro.picked, 0) as picked
    from entries e
    left join entry_totals t on t.entry_id = e.id
    left join roster ro on ro.entry_id = e.id
    where e.contest_id = p_contest
  )
  select rank() over (order by total desc), id, name, user_id, total, rp, prov, alive, picked
  from totals
$$;

-- ───────────────────────── RPCs ─────────────────────────

-- Create a league, make the caller commissioner and member, and create its full-playoffs contest.
create function public.create_league(
  p_name text,
  p_scoring_preset text default 'fanduel',
  p_season int default null,
  p_slots jsonb default '{"QB":2,"RB":2,"WR":2,"TE":1,"FLEX":2,"DST":0}',
  p_max_entries_per_user int default 1
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_user uuid := auth.uid();
  v_league uuid;
  v_contest uuid;
  v_season int := coalesce(p_season,
    -- Before September the coming playoffs belong to the previous calendar year's season.
    extract(year from now())::int - case when extract(month from now()) < 9 then 1 else 0 end);
begin
  if v_user is null then raise exception 'sign in first'; end if;
  insert into leagues (name, commissioner_id) values (p_name, v_user) returning id into v_league;
  insert into league_members (league_id, user_id) values (v_league, v_user);
  insert into contests (league_id, season, scoring_preset_id, max_entries_per_user)
    values (v_league, v_season, p_scoring_preset, p_max_entries_per_user) returning id into v_contest;
  insert into contest_slots (contest_id, slot, slot_count)
    select v_contest, s.slot, coalesce((p_slots ->> s.slot)::int, 0) from slot_types s;
  perform public.sync_full_playoff_contests(v_season);
  return v_league;
end $$;

-- Join with an invite code. Returns the league id.
create function public.join_league(p_code text) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_league uuid;
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  select id into v_league from leagues where invite_code = lower(trim(p_code));
  if v_league is null then raise exception 'invite code not found' using errcode = 'P0002'; end if;
  insert into league_members (league_id, user_id) values (v_league, auth.uid()) on conflict do nothing;
  return v_league;
end $$;

create function public.regenerate_invite_code(p_league uuid) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_code text := public.new_invite_code();
begin
  if not public.is_commissioner(p_league) then raise exception 'commissioner only'; end if;
  update leagues set invite_code = v_code where id = p_league;
  return v_code;
end $$;

-- Attach every postseason game and every playoff-field team of a season to its full-playoffs contests.
-- Called by the schedule job and when a league is created. Idempotent.
create function public.sync_full_playoff_contests(p_season int) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into contest_games (contest_id, game_id)
    select c.id, g.id from contests c join games g on g.season = c.season and g.season_type = 'POST'
    where c.format = 'full_playoffs' and c.season = p_season
    on conflict do nothing;
  insert into contest_teams (contest_id, team)
    select c.id, f.team from contests c join playoff_field f on f.season = c.season
    where c.format = 'full_playoffs' and c.season = p_season
    on conflict do nothing;
end $$;

-- ───────────────────────── Row-level security ─────────────────────────

alter table public.profiles enable row level security;
alter table public.teams enable row level security;
alter table public.players enable row level security;
alter table public.games enable row level security;
alter table public.playoff_field enable row level security;
alter table public.scoring_presets enable row level security;
alter table public.scoring_rules enable row level security;
alter table public.scoring_derived enable row level security;
alter table public.scoring_derived_terms enable row level security;
alter table public.stat_lines enable row level security;
alter table public.feed_status enable row level security;
alter table public.leagues enable row level security;
alter table public.league_members enable row level security;
alter table public.contests enable row level security;
alter table public.slot_types enable row level security;
alter table public.contest_slots enable row level security;
alter table public.contest_games enable row level security;
alter table public.contest_teams enable row level security;
alter table public.contest_players enable row level security;
alter table public.entries enable row level security;
alter table public.picks enable row level security;
alter table public.entry_payments enable row level security;

-- Global reference data: readable by any signed-in user; written only by jobs (service role).
create policy "read" on public.teams for select to authenticated using (true);
create policy "read" on public.players for select to authenticated using (true);
create policy "read" on public.games for select to authenticated using (true);
create policy "read" on public.playoff_field for select to authenticated using (true);
create policy "read" on public.scoring_presets for select to authenticated using (true);
create policy "read" on public.scoring_rules for select to authenticated using (true);
create policy "read" on public.scoring_derived for select to authenticated using (true);
create policy "read" on public.scoring_derived_terms for select to authenticated using (true);
create policy "read" on public.slot_types for select to authenticated using (true);
create policy "read" on public.stat_lines for select to authenticated using (true);
create policy "read" on public.feed_status for select to authenticated using (true);

-- Site admin: manual stat-line overrides only.
create policy "admin writes manual lines" on public.stat_lines for insert to authenticated
  with check (public.is_site_admin() and source = 'manual');
create policy "admin edits manual lines" on public.stat_lines for update to authenticated
  using (public.is_site_admin() and source = 'manual') with check (public.is_site_admin() and source = 'manual');
create policy "admin deletes manual lines" on public.stat_lines for delete to authenticated
  using (public.is_site_admin() and source = 'manual');

-- Profiles: your own, plus people you share a league with.
create policy "read own and league-mates" on public.profiles for select to authenticated using (
  id = auth.uid() or exists (
    select 1 from public.league_members a join public.league_members b on a.league_id = b.league_id
    where a.user_id = auth.uid() and b.user_id = profiles.id)
);
create policy "update own" on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- Leagues: members read; created only through create_league(); commissioner renames.
create policy "members read" on public.leagues for select to authenticated using (public.is_league_member(id));
create policy "commissioner updates" on public.leagues for update to authenticated
  using (commissioner_id = auth.uid()) with check (commissioner_id = auth.uid());
create policy "commissioner deletes" on public.leagues for delete to authenticated using (commissioner_id = auth.uid());

-- Members: league-mates read; joining is through join_league(); you can leave; commissioner can remove.
create policy "members read" on public.league_members for select to authenticated using (public.is_league_member(league_id));
create policy "leave or remove" on public.league_members for delete to authenticated
  using (user_id = auth.uid() or public.is_commissioner(league_id));

-- Contests and their settings: members read; commissioner edits (triggers freeze them once entries exist).
create policy "members read" on public.contests for select to authenticated using (public.is_league_member(league_id));
create policy "commissioner updates" on public.contests for update to authenticated
  using (public.is_commissioner(league_id)) with check (public.is_commissioner(league_id));
create policy "members read" on public.contest_slots for select to authenticated using (public.is_league_member(public.contest_league(contest_id)));
create policy "commissioner edits" on public.contest_slots for all to authenticated
  using (public.is_commissioner(public.contest_league(contest_id))) with check (public.is_commissioner(public.contest_league(contest_id)));
create policy "members read" on public.contest_games for select to authenticated using (public.is_league_member(public.contest_league(contest_id)));
create policy "members read" on public.contest_teams for select to authenticated using (public.is_league_member(public.contest_league(contest_id)));
create policy "members read" on public.contest_players for select to authenticated using (public.is_league_member(public.contest_league(contest_id)));

-- Entries: your own always; everyone's in your league after the lock. Commissioner sees all (to manage them).
create policy "read" on public.entries for select to authenticated using (user_id = auth.uid() or id in (select public.visible_entry_ids()));
create policy "create own" on public.entries for insert to authenticated with check (user_id = auth.uid());
create policy "rename own" on public.entries for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "delete own or commissioner" on public.entries for delete to authenticated
  using (user_id = auth.uid() or public.is_commissioner(public.contest_league(contest_id)));

-- Picks: your own always; everyone's in your league after the lock. The commissioner does NOT see rosters before the lock.
create policy "read" on public.picks for select to authenticated using (entry_id in (select public.visible_roster_entry_ids()));
create policy "write own" on public.picks for insert to authenticated with check (public.owns_entry(entry_id));
create policy "update own" on public.picks for update to authenticated using (public.owns_entry(entry_id)) with check (public.owns_entry(entry_id));
create policy "delete own" on public.picks for delete to authenticated using (public.owns_entry(entry_id));

-- Paid flag: commissioner only.
create policy "commissioner only" on public.entry_payments for all to authenticated
  using (public.is_commissioner(public.contest_league(public.entry_contest(entry_id))))
  with check (public.is_commissioner(public.contest_league(public.entry_contest(entry_id))));

-- ───────────────────────── Grants ─────────────────────────
-- RLS decides rows; grants decide which operations a role may attempt at all.

revoke all on all tables in schema public from anon, authenticated;
revoke all on all functions in schema public from public, anon, authenticated;
grant select on all tables in schema public to authenticated;
grant update (display_name) on public.profiles to authenticated;   -- not is_site_admin
grant update (name) on public.leagues to authenticated;
grant delete on public.leagues, public.league_members to authenticated;
grant update (name, lock_at, max_entries_per_user, scoring_preset_id) on public.contests to authenticated;
grant insert, update, delete on public.contest_slots to authenticated;
grant insert (contest_id, user_id, name), update (name), delete on public.entries to authenticated;
grant insert, update, delete on public.picks to authenticated;
grant insert, update on public.entry_payments to authenticated;
grant insert, update, delete on public.stat_lines to authenticated;
grant all on all tables in schema public to service_role;

grant execute on function
  public.create_league(text, text, int, jsonb, int),
  public.join_league(text),
  public.regenerate_invite_code(uuid),
  public.contest_lock_at(uuid),
  public.contest_is_locked(uuid),
  public.is_league_member(uuid),
  public.is_commissioner(uuid),
  public.contest_league(uuid),
  public.entry_contest(uuid),
  public.owns_entry(uuid),
  public.is_site_admin(),
  public.is_service_session(),
  public.score_stat_line(text, jsonb),
  public.contest_player_points(uuid),
  public.visible_roster_entry_ids(),
  public.visible_entry_ids(),
  public.contest_leaderboard(uuid)
to authenticated;
grant execute on all functions in schema public to service_role;

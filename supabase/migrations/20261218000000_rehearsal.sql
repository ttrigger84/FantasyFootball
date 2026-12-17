-- Step 7: dress-rehearsal contests. A rehearsal contest covers regular-season games of one week
-- (from a given time on) and its player pool is the teams playing in them, so the whole pipeline
-- (picks, lock, live scores, official stats, leaderboard) can be tried before the playoffs.
-- Site admin only. Rehearsal leagues are test data: delete them when the rehearsal is over.

alter table public.contests drop constraint contests_format_check;
alter table public.contests add constraint contests_format_check check (format in ('full_playoffs', 'rehearsal'));

create function public.create_rehearsal_league(
  p_name text, p_season int, p_week int, p_from timestamptz default now(),
  p_scoring_preset text default 'fanduel',
  p_slots jsonb default '{"QB":2,"RB":2,"WR":2,"TE":1,"FLEX":2,"DST":0}',
  p_max_entries_per_user int default 1
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_user uuid := auth.uid();
  v_league uuid;
  v_contest uuid;
begin
  perform public.require_site_admin();
  if not exists (select 1 from games where season = p_season and season_type = 'REG' and week = p_week and kickoff >= p_from) then
    raise exception 'no week % games from that time on', p_week using errcode = 'P0002';
  end if;
  insert into leagues (name, commissioner_id) values (p_name, v_user) returning id into v_league;
  insert into league_members (league_id, user_id) values (v_league, v_user);
  insert into contests (league_id, name, format, season, scoring_preset_id, max_entries_per_user)
    values (v_league, format('Week %s dress rehearsal', p_week), 'rehearsal', p_season, p_scoring_preset, p_max_entries_per_user)
    returning id into v_contest;
  insert into contest_slots (contest_id, slot, slot_count)
    select v_contest, s.slot, coalesce((p_slots ->> s.slot)::int, 0) from slot_types s;
  insert into contest_games (contest_id, game_id)
    select v_contest, id from games where season = p_season and season_type = 'REG' and week = p_week and kickoff >= p_from;
  insert into contest_teams (contest_id, team)
    select distinct v_contest, t from contest_games cg join games g on g.id = cg.game_id,
      lateral (values (g.home_team), (g.away_team)) as x(t)
    where cg.contest_id = v_contest;
  return v_league;
end $$;

revoke all on function public.create_rehearsal_league(text, int, int, timestamptz, text, jsonb, int) from public, anon;
grant execute on function public.create_rehearsal_league(text, int, int, timestamptz, text, jsonb, int) to authenticated;

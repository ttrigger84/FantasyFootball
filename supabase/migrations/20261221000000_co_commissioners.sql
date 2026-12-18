-- Co-commissioners. The league's commissioner (leagues.commissioner_id, the "head") can make any
-- member a co-commissioner. A co-commissioner can do everything the commissioner can (settings,
-- paid flags, removing entries, the invite link, entries run for people without an account,
-- handing those over), except: adding or removing co-commissioners, and deleting the league.
-- Nobody can remove the head from the league.

alter table public.league_members add column role text not null default 'member'
  check (role in ('member', 'co_commissioner'));

-- Commissioner or co-commissioner of the league (for any user; is_commissioner() is for the caller).
create function public.is_league_admin(p_league uuid, p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from leagues where id = p_league and commissioner_id = p_user)
      or exists (select 1 from league_members where league_id = p_league and user_id = p_user and role = 'co_commissioner')
$$;

create or replace function public.is_commissioner(p_league uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_league_admin(p_league, auth.uid())
$$;

-- Entry names the caller may see: also every entry in leagues they run (head or co).
create or replace function public.visible_entry_ids() returns setof uuid
language sql stable security definer set search_path = public as $$
  select public.visible_roster_entry_ids()
  union
  select e.id from contests c join entries e on e.contest_id = c.id
  where public.is_commissioner(c.league_id)
$$;

-- Co-commissioners can rename the league (save_league_settings); only the head deletes it.
drop policy "commissioner updates" on public.leagues;
create policy "commissioner updates" on public.leagues for update to authenticated
  using (public.is_commissioner(id)) with check (public.is_commissioner(id));

-- Leaving and removing members: the head can't leave or be removed; only the head removes a co-commissioner.
drop policy "leave or remove" on public.league_members;
create policy "leave or remove" on public.league_members for delete to authenticated using (
  user_id <> (select commissioner_id from public.leagues l where l.id = league_id)
  and (user_id = auth.uid()
       or (public.is_commissioner(league_id)
           and (role = 'member' or auth.uid() = (select commissioner_id from public.leagues l where l.id = league_id))))
);

-- Head only: make a member a co-commissioner, or back to a member.
create function public.set_co_commissioner(p_league uuid, p_user uuid, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from leagues where id = p_league and commissioner_id = auth.uid()) then
    raise exception 'only the league''s commissioner can do that' using errcode = '42501';
  end if;
  update league_members set role = case when p_on then 'co_commissioner' else 'member' end
  where league_id = p_league and user_id = p_user and user_id <> auth.uid();
  if not found then raise exception 'not a member of this league' using errcode = 'P0002'; end if;
end $$;

-- The caller's role in each of their leagues (for the home and league pages).
create function public.my_league_roles() returns table (league_id uuid, role text)
language sql stable security definer set search_path = public as $$
  select m.league_id, case when l.commissioner_id = auth.uid() then 'commissioner' else m.role end
  from league_members m join leagues l on l.id = m.league_id where m.user_id = auth.uid()
$$;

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
         select 1 from contests c where c.id = new.contest_id and public.is_league_admin(c.league_id, new.user_id)) then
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
    'is_commissioner', public.is_commissioner(c.league_id),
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
    'is_head', (select commissioner_id = auth.uid() from leagues where id = p_league),
    'member_list', (select coalesce(jsonb_agg(jsonb_build_object('user_id', m.user_id, 'name', coalesce(nullif(pr.display_name, ''), 'Unnamed player'),
                      'role', case when m.user_id = (select commissioner_id from leagues where id = p_league) then 'commissioner' else m.role end)
                      order by lower(pr.display_name)), '[]')
                    from league_members m left join profiles pr on pr.id = m.user_id where m.league_id = p_league),
    'entries', public.commissioner_entries(c.id));
end $$;

revoke all on function public.is_league_admin(uuid, uuid), public.set_co_commissioner(uuid, uuid, boolean), public.my_league_roles() from public, anon;
grant execute on function public.is_league_admin(uuid, uuid), public.set_co_commissioner(uuid, uuid, boolean), public.my_league_roles() to authenticated, service_role;

"""One-off generator for the notes/weekly-goal/pause migration.

Copies the current RPC bodies from the first migration and patches in the new
commands, so the new migration is a reviewable `create or replace` of the
complete functions. Run: python3 scripts/build-migration.py
"""
import re
import pathlib

root = pathlib.Path(__file__).resolve().parent.parent
base = (root / 'supabase/migrations/20260927081924_database_first_tracker.sql').read_text()
out = root / 'supabase/migrations/20261220190000_notes_weekly_goal_pause.sql'


def extract(start):
    i = base.index(start)
    j = base.index('end $$;', i) + len('end $$;')
    return base[i:j]


def sub(text, old, new):
    assert text.count(old) == 1, old
    return text.replace(old, new)


settings = extract('create function sammelbuch_private.checked_settings')
settings = settings.replace('create function', 'create or replace function', 1)
settings = sub(settings, "k not in ('goal','accent','buddy_name','onboarded')",
               "k not in ('goal','accent','buddy_name','onboarded','weekly_goal')")
settings = sub(settings, "  if value ? 'goal' then",
               "  if value ? 'weekly_goal' then perform sammelbuch_private.checked_integer(value->'weekly_goal', 0, 7); end if;\n  if value ? 'goal' then")

snapshot = extract('create function public.sammelbuch_snapshot')
snapshot = snapshot.replace('create function', 'create or replace function', 1)
snapshot = sub(snapshot, "'onboarded', s.onboarded)",
               "'onboarded', s.onboarded, 'weekly_goal', s.weekly_goal)")
snapshot = sub(snapshot, """      from public.activity_logs a where a.user_id = owner_id), '[]'::jsonb)
  ) into result;""", """      from public.activity_logs a where a.user_id = owner_id), '[]'::jsonb),
    'notes', coalesce((select jsonb_agg(jsonb_build_object('date', n.date, 'note', n.note) order by n.date)
      from public.day_notes n where n.user_id = owner_id), '[]'::jsonb),
    'pauseWeeks', coalesce((select jsonb_agg(p.week_key order by p.week_key) from public.pause_weeks p where p.user_id = owner_id), '[]'::jsonb)
  ) into result;""")

mutate = extract('create function public.sammelbuch_mutate')
mutate = mutate.replace('create function', 'create or replace function', 1)
mutate = sub(mutate, "normalized_label text; field text;", "normalized_label text; field text; note_text text;")
mutate = sub(mutate, "  if mode in ('checkin','level','route','activity') then",
             "  if mode in ('checkin','level','route','activity','note') then")
mutate = sub(mutate, "  if mode in ('checkin','buddy','activity') then",
             "  if mode in ('checkin','buddy','activity','pause') then")
mutate = sub(mutate, "      onboarded = case when patch ? 'onboarded' then (patch->>'onboarded')::boolean else onboarded end,\n      updated_at",
             "      onboarded = case when patch ? 'onboarded' then (patch->>'onboarded')::boolean else onboarded end,\n"
             "      weekly_goal = case when patch ? 'weekly_goal' then (patch->>'weekly_goal')::numeric::smallint else weekly_goal end,\n      updated_at")
mutate = sub(mutate, "  when 'reset_year' then", """  when 'note' then
    note_text := sammelbuch_private.checked_note(command->'note');
    if note_text = '' then delete from public.day_notes where user_id = owner_id and date = day;
    else
      insert into public.day_notes(user_id,date,note) values(owner_id,day,note_text)
      on conflict (user_id,date) do update set note = excluded.note, updated_at = now();
    end if;
  when 'pause' then
    week := sammelbuch_private.checked_week(command->'week');
    if enabled then
      insert into public.pause_weeks(user_id,week_key) values(owner_id,week) on conflict (user_id,week_key) do nothing;
    else delete from public.pause_weeks where user_id = owner_id and week_key = week; end if;
  when 'reset_year' then""")
mutate = sub(mutate, "    delete from public.activity_logs where user_id = owner_id and date >= make_date(yr,1,1) and date <= make_date(yr,12,31);\n",
             "    delete from public.activity_logs where user_id = owner_id and date >= make_date(yr,1,1) and date <= make_date(yr,12,31);\n"
             "    delete from public.day_notes where user_id = owner_id and date >= make_date(yr,1,1) and date <= make_date(yr,12,31);\n"
             "    delete from public.pause_weeks where user_id = owner_id and week_key like yr::text || '-W%';\n")
mutate = sub(mutate, "array['checkins','routes','buddyWeeks','activityTypes','activities']",
             "array['checkins','routes','buddyWeeks','activityTypes','activities','notes','pauseWeeks']")
mutate = sub(mutate, """    for item in select value from jsonb_array_elements(coalesce(data->'activityTypes','[]'::jsonb)) loop""",
             """    for item in select value from jsonb_array_elements(coalesce(data->'pauseWeeks','[]'::jsonb)) loop
      week := sammelbuch_private.checked_week(item);
      insert into public.pause_weeks(user_id,week_key) values(owner_id,week) on conflict (user_id,week_key) do nothing;
    end loop;
    for item in select value from jsonb_array_elements(coalesce(data->'notes','[]'::jsonb)) loop
      if jsonb_typeof(item) is distinct from 'object' then raise exception 'Ungültige Notiz' using errcode = '22023'; end if;
      day := sammelbuch_private.checked_date(item->'date'); note_text := sammelbuch_private.checked_note(item->'note');
      if note_text != '' then
        insert into public.day_notes(user_id,date,note) values(owner_id,day,note_text) on conflict (user_id,date) do nothing;
      end if;
    end loop;
    for item in select value from jsonb_array_elements(coalesce(data->'activityTypes','[]'::jsonb)) loop""")
mutate = sub(mutate, """      insert into public.user_settings(user_id,goal,accent,buddy_name,onboarded)
      values(owner_id,coalesce((patch->>'goal')::numeric::smallint,40),coalesce(patch->>'accent','#6b6862'),coalesce(patch->>'buddy_name',''),coalesce((patch->>'onboarded')::boolean,false))""",
             """      insert into public.user_settings(user_id,goal,accent,buddy_name,onboarded,weekly_goal)
      values(owner_id,coalesce((patch->>'goal')::numeric::smallint,40),coalesce(patch->>'accent','#6b6862'),coalesce(patch->>'buddy_name',''),coalesce((patch->>'onboarded')::boolean,false),
        coalesce((patch->>'weekly_goal')::numeric::smallint,0))""")

header = """-- Notizen pro Tag (#12), Wochenziel (#11) und Pausen-Wochen (#14).
-- Additiv: neue Tabellen/Spalte, die drei RPCs werden vollständig ersetzt (Signaturen und Grants bleiben).
-- Generiert von scripts/build-migration.py aus der ersten Migration.

alter table public.user_settings add column if not exists weekly_goal smallint not null default 0
  check (weekly_goal between 0 and 7);

create table if not exists public.day_notes (
  user_id uuid not null references auth.users(id) on delete cascade,
  date date not null check (date between date '1900-01-01' and date '9999-12-31'),
  note text not null check (char_length(note) between 1 and 500),
  updated_at timestamptz not null default now(),
  primary key (user_id, date)
);
create table if not exists public.pause_weeks (
  user_id uuid not null references auth.users(id) on delete cascade,
  week_key text not null check (week_key ~ '^[0-9]{4}-W[0-9]{2}$'),
  created_at timestamptz not null default now(),
  primary key (user_id, week_key)
);

alter table public.day_notes enable row level security;
alter table public.pause_weeks enable row level security;
drop policy if exists "own day_notes" on public.day_notes;
create policy "own day_notes" on public.day_notes for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
drop policy if exists "own pause_weeks" on public.pause_weeks;
create policy "own pause_weeks" on public.pause_weeks for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
revoke all on public.day_notes, public.pause_weeks from anon, public;
grant select, insert, update, delete on public.day_notes, public.pause_weeks to authenticated;

create or replace function sammelbuch_private.checked_note(value jsonb) returns text
language plpgsql immutable security invoker set search_path = '' as $$
declare result text;
begin
  if jsonb_typeof(value) is distinct from 'string' then raise exception 'Notiz muss Text sein' using errcode = '22023'; end if;
  result := btrim(value #>> '{}');
  if char_length(result) > 500 then raise exception 'Notiz ist zu lang (max. 500 Zeichen)' using errcode = '22023'; end if;
  if result ~ '[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f]' then raise exception 'Notiz enthält ungültige Zeichen' using errcode = '22023'; end if;
  return result;
end $$;
revoke all on function sammelbuch_private.checked_note(jsonb) from public, anon;
grant execute on function sammelbuch_private.checked_note(jsonb) to authenticated;

"""
out.write_text(header + settings + '\n\n' + snapshot + '\n\n' + mutate + '\n')
print('wrote', out)

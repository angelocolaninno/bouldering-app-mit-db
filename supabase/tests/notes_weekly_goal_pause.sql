-- Run after all migrations, as postgres with ON_ERROR_STOP=1. Everything is rolled back.
begin;
insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000011'),
  ('00000000-0000-4000-8000-000000000012');

create function pg_temp.mutate(value jsonb) returns jsonb language sql security invoker as $$
  select public.sammelbuch_mutate(value || jsonb_build_object('expectedUserId',auth.uid()));
$$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000011',true);

do $$
declare s jsonb; failed boolean;
begin
  if has_table_privilege('anon','public.day_notes','select') or has_table_privilege('anon','public.pause_weeks','select') then
    raise exception 'Anon table grants leaked';
  end if;

  -- Notizen: anlegen, ändern, trimmen, leeren löscht, auch ohne Boulder-Tag
  s := pg_temp.mutate('{"kind":"note","date":"2026-03-04","note":"  Finger etwas gereizt  "}');
  if s->'notes'->0->>'note' != 'Finger etwas gereizt' then raise exception 'Note insert/trim failed'; end if;
  s := pg_temp.mutate('{"kind":"note","date":"2026-03-04","note":"Neues Projekt"}');
  if jsonb_array_length(s->'notes') != 1 or s->'notes'->0->>'note' != 'Neues Projekt' then raise exception 'Note update failed'; end if;
  s := pg_temp.mutate('{"kind":"note","date":"2026-03-04","note":"   "}');
  if jsonb_array_length(s->'notes') != 0 then raise exception 'Empty note did not delete'; end if;
  failed := false;
  begin perform pg_temp.mutate(jsonb_build_object('kind','note','date','2026-03-05','note',repeat('x',501))); exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Overlong note accepted'; end if;
  failed := false;
  begin perform pg_temp.mutate('{"kind":"note","date":"2026-03-05","note":42}'); exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Non-text note accepted'; end if;

  -- Wochenziel
  s := pg_temp.mutate('{"kind":"settings","patch":{"weekly_goal":2}}');
  if s->'settings'->>'weekly_goal' != '2' or s->'settings'->>'goal' != '40' then raise exception 'Weekly goal patch failed'; end if;
  failed := false;
  begin perform pg_temp.mutate('{"kind":"settings","patch":{"weekly_goal":8}}'); exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Weekly goal 8 accepted'; end if;

  -- Pausen
  s := pg_temp.mutate('{"kind":"pause","week":"2026-W10","on":true}');
  s := pg_temp.mutate('{"kind":"pause","week":"2026-W10","on":true}');
  if s->'pauseWeeks' != '["2026-W10"]'::jsonb then raise exception 'Pause on/idempotent failed'; end if;
  s := pg_temp.mutate('{"kind":"pause","week":"2026-W10","on":false}');
  if jsonb_array_length(s->'pauseWeeks') != 0 then raise exception 'Pause off failed'; end if;
  failed := false;
  begin perform pg_temp.mutate('{"kind":"pause","week":"2026-W54","on":true}'); exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Invalid pause week accepted'; end if;

  -- Import ergänzt, überschreibt bestehende Notiz nicht
  perform pg_temp.mutate('{"kind":"note","date":"2026-04-01","note":"bestehend"}');
  s := pg_temp.mutate('{"kind":"import","data":{"notes":[{"date":"2026-04-01","note":"aus Backup"},{"date":"2026-04-02","note":"neu"},{"date":"2026-04-03","note":""}],"pauseWeeks":["2026-W20","2026-W21"],"settings":{"weekly_goal":3}}}');
  if jsonb_array_length(s->'notes') != 2 or s->'notes'->0->>'note' != 'bestehend' then raise exception 'Note import merge failed'; end if;
  if s->'pauseWeeks' != '["2026-W20","2026-W21"]'::jsonb then raise exception 'Pause import failed'; end if;
  if s->'settings'->>'weekly_goal' != '2' then raise exception 'Import overwrote existing settings'; end if;

  -- Jahr zurücksetzen entfernt Notizen und Pausen des Jahres
  perform pg_temp.mutate('{"kind":"note","date":"2025-04-01","note":"altes Jahr"}');
  perform pg_temp.mutate('{"kind":"pause","week":"2025-W20","on":true}');
  s := pg_temp.mutate('{"kind":"reset_year","year":2026}');
  if s->'notes' != '[{"date":"2025-04-01","note":"altes Jahr"}]'::jsonb or s->'pauseWeeks' != '["2025-W20"]'::jsonb then
    raise exception 'Reset year notes/pauses wrong: %', s;
  end if;
end $$;

-- Zweites Konto sieht nichts und kann nichts ändern
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000012',true);
do $$
declare s jsonb;
begin
  s := public.sammelbuch_snapshot();
  if jsonb_array_length(s->'notes') != 0 or jsonb_array_length(s->'pauseWeeks') != 0 then raise exception 'RLS leak'; end if;
  delete from public.day_notes; delete from public.pause_weeks;
end $$;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000011',true);
do $$
begin
  if not exists(select 1 from public.day_notes) or not exists(select 1 from public.pause_weeks) then raise exception 'Other user deleted data'; end if;
end $$;

-- Neues Konto: Import legt Einstellungen inkl. Wochenziel an
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000012',true);
do $$
declare s jsonb;
begin
  s := pg_temp.mutate('{"kind":"import","data":{"settings":{"goal":45,"weekly_goal":2}}}');
  if s->'settings'->>'weekly_goal' != '2' or s->'settings'->>'goal' != '45' then raise exception 'New settings import failed'; end if;
end $$;
reset role;
select 'Notes/weekly goal/pause SQL assertions passed.' as result;
rollback;

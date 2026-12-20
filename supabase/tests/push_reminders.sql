-- Run after all migrations, as postgres with ON_ERROR_STOP=1. Everything is rolled back.
begin;
insert into auth.users(id) values
  ('00000000-0000-4000-8000-000000000021'),
  ('00000000-0000-4000-8000-000000000022');
insert into public.check_ins(user_id, date, year) values ('00000000-0000-4000-8000-000000000022', '2026-12-21', 2026);

do $$
begin
  if has_table_privilege('anon','public.push_subscriptions','select')
     or has_table_privilege('authenticated','public.push_subscriptions','select')
     or has_table_privilege('authenticated','public.push_vapid_keys','select') then
    raise exception 'Push tables readable by clients';
  end if;
  if has_function_privilege('authenticated','public.sammelbuch_push_claim_due(timestamptz)','execute')
     or has_function_privilege('anon','public.sammelbuch_push_save(text,text,text,smallint[],text,text)','execute') then
    raise exception 'Push RPC grants leaked';
  end if;
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000021',true);

do $$
declare r jsonb; failed boolean;
begin
  if public.sammelbuch_push_public_key() is not null then raise exception 'Unexpected key'; end if;
  r := public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{3,1,1}', '18:00', 'Europe/Zurich');
  if r->>'time' != '18:00' or r->'days' != '[1,3]'::jsonb then raise exception 'Save result wrong: %', r; end if;
  failed := false;
  begin perform public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{}', '18:00', 'Europe/Zurich');
  exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Empty days accepted'; end if;
  failed := false;
  begin perform public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{8}', '18:00', 'Europe/Zurich');
  exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Day 8 accepted'; end if;
  failed := false;
  begin perform public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{1}', '25:00', 'Europe/Zurich');
  exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Bad time accepted'; end if;
  failed := false;
  begin perform public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{1}', '18:00', 'Mars/Olympus');
  exception when invalid_parameter_value then failed := true; end;
  if not failed then raise exception 'Bad time zone accepted'; end if;
  failed := false;
  begin perform public.sammelbuch_push_save('http://push.example/b', repeat('B',87), repeat('a',22), '{1}', '18:00', 'Europe/Zurich');
  exception when check_violation then failed := true; end;
  if not failed then raise exception 'Non-https endpoint accepted'; end if;
end $$;

-- Zweites Konto: eigenes Gerät, und ist an Mo 21.12. schon gestempelt.
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000022',true);
select from public.sammelbuch_push_save('https://push.example/b', repeat('C',87), repeat('c',22), '{1,2,3,4,5,6,7}', '07:30', 'Europe/Zurich');

reset role;
set local role service_role;
do $$
declare n int; d date;
begin
  -- Gerät B am Mo 21.12. um 07:45: schon gestempelt, also nichts
  select count(*) into n from public.sammelbuch_push_claim_due('2026-12-21 06:45:00+00');
  if n != 0 then raise exception 'Reminder despite check-in'; end if;
  -- Mo 21.12.2026, 17:59 in Zürich (16:59 UTC): noch nicht fällig
  select count(*) into n from public.sammelbuch_push_claim_due('2026-12-21 16:59:00+00');
  if n != 0 then raise exception 'Sent too early (%)', n; end if;
  -- 18:05 Zürich: Gerät A fällig, Gerät B nicht (schon gestempelt)
  select count(*), max(local_date) into n, d from public.sammelbuch_push_claim_due('2026-12-21 17:05:00+00');
  if n != 1 or d != date '2026-12-21' then raise exception 'Due claim wrong (% %)', n, d; end if;
  -- Kein zweites Mal am selben Tag
  select count(*) into n from public.sammelbuch_push_claim_due('2026-12-21 17:20:00+00');
  if n != 0 then raise exception 'Sent twice'; end if;
  -- Di 22.12. ist nicht gewählt (Mo + Mi)
  select count(*) into n from public.sammelbuch_push_claim_due('2026-12-22 17:05:00+00');
  if n != 0 then raise exception 'Wrong weekday sent'; end if;
  -- Mi 23.12., aber erst 21:30 Zürich: mehr als 3 h zu spät, nicht mehr schicken
  select count(*) into n from public.sammelbuch_push_claim_due('2026-12-23 20:30:00+00');
  if n != 0 then raise exception 'Sent too late'; end if;
  -- Gerät B am Di 22.12. um 07:45: fällig
  select count(*) into n from public.sammelbuch_push_claim_due('2026-12-22 06:45:00+00');
  if n != 1 then raise exception 'Device B not due'; end if;
  -- Test-Push: einmal, dann 30 s gesperrt
  select count(*) into n from public.sammelbuch_push_claim_test('https://push.example/a');
  if n != 1 then raise exception 'Test claim failed'; end if;
  select count(*) into n from public.sammelbuch_push_claim_test('https://push.example/a');
  if n != 0 then raise exception 'Test not rate limited'; end if;
end $$;

reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000021',true);
-- Uhrzeit ändern setzt "heute geschickt" zurück; gleiche Uhrzeit nicht.
select from public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{1,3}', '18:00', 'Europe/Zurich');
reset role;
do $$ begin
  if (select last_sent_on from public.push_subscriptions where endpoint = 'https://push.example/a') is null then
    raise exception 'Same time reset last_sent_on'; end if;
end $$;
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-8000-000000000021',true);
select from public.sammelbuch_push_save('https://push.example/a', repeat('B',87), repeat('a',22), '{1,3}', '19:00', 'Europe/Zurich');
select from public.sammelbuch_push_delete('https://push.example/b');
reset role;
do $$ begin
  if (select last_sent_on from public.push_subscriptions where endpoint = 'https://push.example/a') is not null then
    raise exception 'New time kept last_sent_on'; end if;
  if exists (select 1 from public.push_subscriptions where endpoint = 'https://push.example/b') then
    raise exception 'Delete failed'; end if;
end $$;
select 'Push reminder SQL assertions passed.' as result;
rollback;

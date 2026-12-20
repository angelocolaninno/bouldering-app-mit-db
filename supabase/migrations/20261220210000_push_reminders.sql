-- Push-Erinnerung (#10): ein Web-Push-Abo pro Gerät, mit Wochentagen, Uhrzeit und Zeitzone.
-- Der Versand läuft in der Edge Function `send-reminders` (alle 15 Minuten per pg_cron).
-- Clients lesen/schreiben nur über die RPCs unten; die Tabellen sind für anon/authenticated gesperrt.

create table if not exists public.push_subscriptions (
  endpoint text primary key check (endpoint ~ '^https://' and length(endpoint) <= 1000),
  user_id uuid not null references auth.users(id) on delete cascade,
  p256dh text not null check (p256dh ~ '^[A-Za-z0-9_-]{20,200}$'),
  auth_secret text not null check (auth_secret ~ '^[A-Za-z0-9_-]{8,100}$'),
  days smallint[] not null check (cardinality(days) between 1 and 7 and days <@ array[1,2,3,4,5,6,7]::smallint[]),
  remind_at time not null check (extract(second from remind_at) = 0),
  time_zone text not null check (length(time_zone) between 1 and 64),
  last_sent_on date,
  last_test_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);

-- Ein einziges VAPID-Schlüsselpaar. Die Edge Function erzeugt es beim ersten Lauf;
-- der private Schlüssel verlässt die Datenbank nur Richtung Edge Function (service_role).
create table if not exists public.push_vapid_keys (
  id smallint primary key default 1 check (id = 1),
  public_key text not null check (public_key ~ '^[A-Za-z0-9_-]{80,100}$'),
  private_jwk jsonb not null,
  created_at timestamptz not null default now()
);

alter table public.push_subscriptions enable row level security;
alter table public.push_vapid_keys enable row level security;
revoke all on public.push_subscriptions, public.push_vapid_keys from public, anon, authenticated;
grant select, insert, update, delete on public.push_subscriptions, public.push_vapid_keys to service_role;

-- Öffentlicher VAPID-Schlüssel für pushManager.subscribe (null, solange die Edge Function noch nie lief).
create or replace function public.sammelbuch_push_public_key()
returns text language sql stable security definer set search_path = '' as $$
  select public_key from public.push_vapid_keys where id = 1
$$;

-- Abo dieses Geräts speichern oder ändern. Ein Endpoint gehört immer dem zuletzt angemeldeten Konto.
create or replace function public.sammelbuch_push_save(
  p_endpoint text, p_p256dh text, p_auth text, p_days smallint[], p_remind_at text, p_time_zone text
) returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  owner_id uuid := auth.uid();
  at_time time;
  clean_days smallint[];
begin
  if owner_id is null then
    raise exception 'Nicht angemeldet' using errcode = '42501';
  end if;
  if p_remind_at is null or p_remind_at !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'Ungültige Uhrzeit' using errcode = '22023';
  end if;
  at_time := p_remind_at::time;
  select coalesce(array_agg(distinct d order by d), '{}') into clean_days from unnest(p_days) d;
  if cardinality(clean_days) = 0 or not clean_days <@ array[1,2,3,4,5,6,7]::smallint[] then
    raise exception 'Bitte mindestens einen Wochentag wählen' using errcode = '22023';
  end if;
  if p_time_zone is null or not exists (select 1 from pg_catalog.pg_timezone_names where name = p_time_zone) then
    raise exception 'Unbekannte Zeitzone' using errcode = '22023';
  end if;
  insert into public.push_subscriptions(endpoint, user_id, p256dh, auth_secret, days, remind_at, time_zone)
  values (p_endpoint, owner_id, p_p256dh, p_auth, clean_days, at_time, p_time_zone)
  on conflict (endpoint) do update set
    user_id = excluded.user_id, p256dh = excluded.p256dh, auth_secret = excluded.auth_secret,
    days = excluded.days, remind_at = excluded.remind_at, time_zone = excluded.time_zone,
    -- Neue Uhrzeit am selben Tag soll noch greifen dürfen.
    last_sent_on = case when push_subscriptions.remind_at = excluded.remind_at
                         and push_subscriptions.time_zone = excluded.time_zone
                         and push_subscriptions.user_id = excluded.user_id
                        then push_subscriptions.last_sent_on end,
    updated_at = now();
  return jsonb_build_object('days', to_jsonb(clean_days), 'time', to_char(at_time, 'HH24:MI'), 'timeZone', p_time_zone);
end
$$;

-- Abo eines Geräts entfernen. Wer den Endpoint kennt, ist das Gerät selbst.
create or replace function public.sammelbuch_push_delete(p_endpoint text)
returns void language sql volatile security definer set search_path = '' as $$
  delete from public.push_subscriptions where endpoint = p_endpoint
$$;

-- Für die Edge Function: fällige Erinnerungen atomar beanspruchen.
-- Fällig: heutiger Wochentag gewählt, Uhrzeit erreicht (bis 3 h danach), heute noch nichts
-- geschickt und heute noch nicht gestempelt (alles in der Zeitzone des Geräts).
create or replace function public.sammelbuch_push_claim_due(p_now timestamptz default now())
returns table(endpoint text, p256dh text, auth_secret text, local_date date)
language sql volatile security definer set search_path = '' as $$
  with due as (
    select s.endpoint, (p_now at time zone s.time_zone)::date as today
    from public.push_subscriptions s
    where extract(isodow from (p_now at time zone s.time_zone))::smallint = any(s.days)
      and (p_now at time zone s.time_zone) - ((p_now at time zone s.time_zone)::date + s.remind_at)
          between interval '0' and interval '3 hours'
      and (s.last_sent_on is null or s.last_sent_on < (p_now at time zone s.time_zone)::date)
      and not exists (select 1 from public.check_ins c
                      where c.user_id = s.user_id and c.date = (p_now at time zone s.time_zone)::date)
    for update of s skip locked
  )
  update public.push_subscriptions s set last_sent_on = due.today
  from due where s.endpoint = due.endpoint
  returning s.endpoint, s.p256dh, s.auth_secret, due.today
$$;

-- Für die Edge Function: Test-Erinnerung an ein einzelnes Gerät, höchstens alle 30 Sekunden.
create or replace function public.sammelbuch_push_claim_test(p_endpoint text)
returns table(endpoint text, p256dh text, auth_secret text)
language sql volatile security definer set search_path = '' as $$
  update public.push_subscriptions s set last_test_at = now()
  where s.endpoint = p_endpoint and (s.last_test_at is null or s.last_test_at < now() - interval '30 seconds')
  returning s.endpoint, s.p256dh, s.auth_secret
$$;

revoke all on function public.sammelbuch_push_public_key() from public;
revoke all on function public.sammelbuch_push_save(text, text, text, smallint[], text, text) from public, anon;
revoke all on function public.sammelbuch_push_delete(text) from public, anon;
revoke all on function public.sammelbuch_push_claim_due(timestamptz) from public, anon, authenticated;
revoke all on function public.sammelbuch_push_claim_test(text) from public, anon, authenticated;
grant execute on function public.sammelbuch_push_public_key() to anon, authenticated;
grant execute on function public.sammelbuch_push_save(text, text, text, smallint[], text, text) to authenticated;
grant execute on function public.sammelbuch_push_delete(text) to authenticated;
grant execute on function public.sammelbuch_push_claim_due(timestamptz) to service_role;
grant execute on function public.sammelbuch_push_claim_test(text) to service_role;

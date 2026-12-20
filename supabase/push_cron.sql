-- Zeitplan für die Push-Erinnerung (einmal im Supabase SQL-Editor ausführen, nachdem
-- die Edge Function `send-reminders` deployt ist). Ruft sie alle 15 Minuten auf.
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.unschedule(jobid) from cron.job where jobname = 'sammelbuch-push-reminders';
select cron.schedule(
  'sammelbuch-push-reminders',
  '*/15 * * * *',
  $$ select net.http_post(
       url := 'https://spjjxmoutbqubakvshpm.supabase.co/functions/v1/send-reminders',
       headers := '{"Content-Type": "application/json"}'::jsonb,
       body := '{}'::jsonb,
       timeout_milliseconds := 30000
     ) $$
);

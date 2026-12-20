# Datenbank und geräteübergreifende Speicherung

**Status: umgesetzt.** Das Projekt `spjjxmoutbqubakvshpm` verwendet Supabase in `eu-west-2`. Die produktive Datenbank-Erweiterung für Aktivitäten und die App-RPCs ist am 27. September 2026 eingespielt. Die Änderungen an der App müssen noch in `main` übernommen werden, bevor GitHub Pages sie auf den Geräten ausliefert.

## Architektur

Supabase ist die einzige schreibbare Quelle für Boulder-Tage, Routen, Buddy-Wochen, Kontoeinstellungen sowie Trainingsarten und Trainingstage. Nach dem Magic-Link-Login lädt die App einen privaten Snapshot über alle Jahre. Eine Änderung gilt erst dann als gespeichert, wenn die Datenbank sie bestätigt hat. Bei fehlender Verbindung bleibt der letzte bestätigte Snapshot nur lesbar.

`localStorage` wird ausschliesslich als kontogetrennter Cache und als Quelle für eine bewusst ausgelöste einmalige Datenübernahme verwendet. Lokale JSON-Backups enthalten nur geprüfte App-Daten, keine Supabase-Sitzungen. Die Übernahme ergänzt fehlende Einträge; vorhandene Datenbankeinträge und Einstellungen behalten Vorrang.

## Tabellen und Zugriff

- `check_ins`: Boulder-Datum und Intensität.
- `routes`: Routen-Zählungen pro Boulder-Datum.
- `buddy_weeks`: bestätigte Wochen.
- `user_settings`: Jahresziel, Akzentfarbe, Buddy-Name und Einrichtungsstatus.
- `activity_types`: private Aktivitätsnamen und Farben.
- `activity_logs`: private Trainingsdaten je Aktivitätsart und Datum.
- `day_notes`: optionale Notiz pro Tag (max. 500 Zeichen).
- `pause_weeks`: als Pause markierte ISO-Wochen; sie unterbrechen den Streak nicht.
- `user_settings.weekly_goal`: Wochenziel 0–7 (0 = aus).

Alle Tabellen nutzen Row-Level Security und beschränken Zugriff auf `auth.uid()`. Die App lädt und schreibt Daten über `sammelbuch_snapshot` und `sammelbuch_mutate`. Beide Funktionen verlangen ein angemeldetes Konto; Schreibaufträge prüfen zusätzlich die erwartete Benutzer-ID.

Das Schema liegt in `supabase/migrations/20260927081924_database_first_tracker.sql` und `20261220190000_notes_weekly_goal_pause.sql` und `20261220210000_push_reminders.sql` (additiv; zuerst in der Datenbank einspielen, dann die App ausliefern). Lokal testen: beide Migrationen und `supabase/tests/*.sql` gegen eine Postgres-Testdatenbank mit Stub-`auth`-Schema. Der Versionsname stimmt mit dem Eintrag in der produktiven Supabase-Migrationsliste überein.

## Push-Erinnerung

- `push_subscriptions`: ein Web-Push-Abo pro Gerät (Endpoint, Schlüssel, Wochentage, Uhrzeit, Zeitzone, zuletzt geschickt). Für Clients gesperrt; die App nutzt nur `sammelbuch_push_save`, `sammelbuch_push_delete` und `sammelbuch_push_public_key`.
- `push_vapid_keys`: das VAPID-Schlüsselpaar. Die Edge Function `send-reminders` erzeugt es beim ersten Lauf selbst; nur `service_role` kann es lesen. Kein manuelles Secret nötig.
- Edge Function `supabase/functions/send-reminders/index.ts` (ohne JWT-Prüfung deployt, eine Datei, nur Web Crypto): beansprucht über `sammelbuch_push_claim_due` die fälligen Abos (Wochentag gewählt, Uhrzeit erreicht bis 3 h danach, heute noch nicht geschickt, heute noch nicht gestempelt, alles in der Gerätezeitzone) und schickt sie verschlüsselt (aes128gcm). 404/410 löscht das Abo. `{"test_endpoint": …}` schickt eine Test-Erinnerung (höchstens alle 30 s pro Gerät).
- Zeitplan: `pg_cron` ruft die Funktion alle 15 Minuten per `pg_net` auf (siehe `supabase/push_cron.sql`).
- Tests: `supabase/tests/push_reminders.sql` (SQL) und `deno run -A --no-check --node-modules-dir=none supabase/tests/send_reminders_e2e.ts` (Funktion mit nachgebautem Supabase und Push-Dienst).
- iPhone: Push geht nur in der App vom Home-Bildschirm (iOS ab 16.4).

## Lokale Entwicklung

```bash
npm install
npm run dev
npm run check
npm test
```

Beim Deploy müssen `APP_VERSION` in `Sammelbuch.html` und `CACHE_NAME` in `sw.js` gemeinsam erhöht werden. Der Service Worker darf keine Supabase-/Auth-Anfragen zwischenspeichern.

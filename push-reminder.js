// Push-Erinnerung (#10): Web-Push-Abo dieses Geräts verwalten.
// Der Plan (Wochentage + Uhrzeit) liegt pro Gerät in Supabase (push_subscriptions) und
// lokal als Anzeige-Präferenz. Versand: Edge Function "send-reminders".
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SammelbuchPush = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const PREF_KEY = 'sammelbuch-push-v1';
  const DAY_LABELS = ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']; // ISO 1..7
  const DEFAULT_PLAN = { on: false, days: [1, 3], time: '18:00' };

  function normalizePlan(value) {
    const plan = value && typeof value === 'object' ? value : {};
    const days = Array.isArray(plan.days)
      ? [...new Set(plan.days.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b)
      : DEFAULT_PLAN.days.slice();
    const time = typeof plan.time === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(plan.time) ? plan.time : DEFAULT_PLAN.time;
    return { on: plan.on === true, days, time };
  }
  function readPlan(storage) {
    try { return normalizePlan(JSON.parse(storage.getItem(PREF_KEY) || 'null')); } catch { return normalizePlan(null); }
  }
  function writePlan(storage, plan) {
    const clean = normalizePlan(plan);
    try { storage.setItem(PREF_KEY, JSON.stringify(clean)); } catch {}
    return clean;
  }

  function base64UrlToBytes(text) {
    const b64 = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  function environment(win) {
    const w = win || (typeof window !== 'undefined' ? window : {});
    const nav = w.navigator || {};
    const ua = nav.userAgent || '';
    const ios = /iPhone|iPad|iPod/.test(ua) || (ua.includes('Macintosh') && nav.maxTouchPoints > 1);
    const standalone = nav.standalone === true || !!(w.matchMedia && w.matchMedia('(display-mode: standalone)').matches);
    const supported = !!(nav.serviceWorker && w.PushManager && w.Notification);
    let hint = '';
    if (!supported && ios && !standalone) hint = 'Auf dem iPhone geht das nur in der App vom Home-Bildschirm (Teilen › Zum Home-Bildschirm, ab iOS 16.4).';
    else if (!supported) hint = 'Dieser Browser unterstützt keine Push-Mitteilungen.';
    else if (w.Notification.permission === 'denied') hint = 'Mitteilungen sind für diese App blockiert. Du kannst sie in den Einstellungen deines Geräts wieder erlauben.';
    return { supported, ios, standalone, hint, permission: supported ? w.Notification.permission : 'unsupported' };
  }

  function timeZone() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Zurich'; } catch { return 'Europe/Zurich'; }
  }

  function errorText(error) {
    return error && error.message ? error.message : 'unbekannter Fehler';
  }

  async function currentSubscription(nav) {
    const reg = await nav.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }

  // Abo anlegen (falls nötig) und Plan in der Datenbank speichern. Muss aus einem Tap heraus starten,
  // weil Safari die Berechtigungsabfrage nur nach einer Nutzeraktion zeigt.
  async function enable({ client, plan, win }) {
    const w = win || window;
    const clean = normalizePlan(plan);
    if (!clean.days.length) throw new Error('Bitte mindestens einen Wochentag wählen.');
    const env = environment(w);
    if (!env.supported) throw new Error(env.hint);
    const permission = w.Notification.permission === 'granted' ? 'granted' : await w.Notification.requestPermission();
    if (permission !== 'granted') throw new Error('Mitteilungen wurden nicht erlaubt.');
    const keyResult = await client.rpc('sammelbuch_push_public_key');
    if (keyResult.error) throw new Error(errorText(keyResult.error));
    if (!keyResult.data) throw new Error('Die Erinnerung ist auf dem Server noch nicht eingerichtet.');
    const reg = await w.navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    const wanted = base64UrlToBytes(keyResult.data);
    if (sub && sub.options && sub.options.applicationServerKey) {
      const have = new Uint8Array(sub.options.applicationServerKey);
      if (have.length !== wanted.length || have.some((b, i) => b !== wanted[i])) { await sub.unsubscribe(); sub = null; }
    }
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
    const json = sub.toJSON();
    const saved = await client.rpc('sammelbuch_push_save', {
      p_endpoint: json.endpoint, p_p256dh: json.keys.p256dh, p_auth: json.keys.auth,
      p_days: clean.days, p_remind_at: clean.time, p_time_zone: timeZone(),
    });
    if (saved.error) throw new Error(errorText(saved.error));
    return { ...clean, on: true, endpoint: json.endpoint };
  }

  async function disable({ client, win }) {
    const w = win || window;
    if (!environment(w).supported) return;
    const sub = await currentSubscription(w.navigator);
    if (!sub) return;
    const removed = await client.rpc('sammelbuch_push_delete', { p_endpoint: sub.endpoint });
    if (removed.error) throw new Error(errorText(removed.error));
    await sub.unsubscribe();
  }

  async function sendTest({ client, win }) {
    const w = win || window;
    const sub = await currentSubscription(w.navigator);
    if (!sub) throw new Error('Auf diesem Gerät ist keine Erinnerung aktiv.');
    const result = await client.functions.invoke('send-reminders', { body: { test_endpoint: sub.endpoint } });
    if (result.error) throw new Error(errorText(result.error));
    if (result.data && result.data.test === 'skipped') throw new Error('Bitte einen Moment warten und dann nochmals testen.');
    if (!result.data || result.data.test !== 'sent') throw new Error('Test-Erinnerung konnte nicht geschickt werden.');
  }

  function describe(plan) {
    const clean = normalizePlan(plan);
    if (!clean.days.length) return '';
    const days = clean.days.length === 7 ? 'Jeden Tag' : clean.days.map((d) => DAY_LABELS[d - 1]).join(', ');
    return `${days}, ${clean.time} Uhr`;
  }

  return { PREF_KEY, DAY_LABELS, DEFAULT_PLAN, normalizePlan, readPlan, writePlan, environment, enable, disable, sendTest, describe, base64UrlToBytes };
});

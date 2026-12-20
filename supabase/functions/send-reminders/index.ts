// Supabase Edge Function "send-reminders" (Push-Erinnerung, Issue #10).
//
// - POST {}                      → schickt alle fälligen Erinnerungen (pg_cron alle 15 Minuten).
// - POST {"test_endpoint": "…"}  → schickt eine Test-Erinnerung an genau dieses Gerät (max. alle 30 s).
//
// Beim ersten Aufruf erzeugt die Funktion das VAPID-Schlüsselpaar und legt es in
// public.push_vapid_keys ab (nur service_role darf lesen). Es braucht kein manuelles Secret.
// Deploy ohne JWT-Prüfung: jeder Aufruf schickt nur, was ohnehin fällig ist.
import { createClient } from 'npm:@supabase/supabase-js@2.117.2';

// ─── Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID), nur Web Crypto ───
type Subscription = { endpoint: string; p256dh: string; auth: string };
type PrivateJwk = { kty: 'EC'; crv: 'P-256'; x: string; y: string; d: string };

const enc = (s: string) => new TextEncoder().encode(s);

function b64url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(text: string): Uint8Array {
  const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8));
}

/** New VAPID key pair: private JWK for the server, public key (uncompressed point, base64url) for the browser. */
async function generateVapidKeys(): Promise<{ publicKey: string; privateJwk: PrivateJwk }> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey);
  const raw = concat(new Uint8Array([4]), fromB64url(jwk.x!), fromB64url(jwk.y!));
  return { publicKey: b64url(raw), privateJwk: { kty: 'EC', crv: 'P-256', x: jwk.x!, y: jwk.y!, d: jwk.d! } };
}

/** RFC 8291 / RFC 8188 aes128gcm body with a single record. */
async function encryptPayload(sub: Subscription, plaintext: Uint8Array): Promise<Uint8Array> {
  const uaPublic = fromB64url(sub.p256dh);
  const authSecret = fromB64url(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('Invalid p256dh');
  if (authSecret.length !== 16) throw new Error('Invalid auth secret');
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, concat(enc('WebPush: info\0'), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  const padded = concat(plaintext, new Uint8Array([2])); // last record delimiter, no padding
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, padded));
  const recordSize = 4096;
  if (cipher.length + 86 > recordSize) throw new Error('Payload too large');
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, recordSize);
  header[20] = asPublic.length;
  return concat(header, asPublic, cipher);
}

/** VAPID Authorization header value for the endpoint's origin. */
async function vapidAuthorization(endpoint: string, publicKey: string, privateJwk: PrivateJwk, subject: string): Promise<string> {
  const header = b64url(enc(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url(enc(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', { ...privateJwk, ext: true }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc(`${header}.${claims}`)));
  return `vapid t=${header}.${claims}.${b64url(signature)}, k=${publicKey}`;
}

/** Sends one push message. Returns the push service's HTTP status. */
async function sendPush(
  sub: Subscription,
  payload: unknown,
  vapid: { publicKey: string; privateJwk: PrivateJwk; subject: string },
  options: { ttl: number; urgency?: 'very-low' | 'low' | 'normal' | 'high'; topic?: string },
): Promise<Response> {
  if (!/^https:\/\//.test(sub.endpoint)) throw new Error('Invalid endpoint');
  const body = await encryptPayload(sub, enc(JSON.stringify(payload)));
  const headers: Record<string, string> = {
    'Authorization': await vapidAuthorization(sub.endpoint, vapid.publicKey, vapid.privateJwk, vapid.subject),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    'TTL': String(options.ttl),
  };
  if (options.urgency) headers['Urgency'] = options.urgency;
  if (options.topic) headers['Topic'] = options.topic;
  return await fetch(sub.endpoint, { method: 'POST', headers, body });
}

// ─── Versand ───
const APP_URL = 'https://angelocolaninno.github.io/bouldering-app-mit-db/Sammelbuch.html';
const CONTACT = 'https://github.com/angelocolaninno/bouldering-app-mit-db';
const ALLOWED_ORIGINS = ['https://angelocolaninno.github.io', 'http://localhost:4178'];

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const MESSAGES = [
  { title: 'Heute Boulder-Tag?', body: 'Dein Sammelbuch wartet auf einen Stempel.' },
  { title: 'Ab an die Wand?', body: 'Ein Besuch heute, und die Woche sieht gleich besser aus.' },
  { title: 'Chalk bereit?', body: 'Heute wäre ein guter Tag für einen neuen Stempel.' },
  { title: 'Boulder-Zeit', body: 'Kurz in die Halle? Dein Sammelbuch freut sich.' },
];

type Keys = { public_key: string; private_jwk: PrivateJwk };

async function vapidKeys(): Promise<Keys> {
  const found = await db.from('push_vapid_keys').select('public_key, private_jwk').eq('id', 1).maybeSingle();
  if (found.error) throw found.error;
  if (found.data) return found.data as Keys;
  const { publicKey, privateJwk } = await generateVapidKeys();
  // Bei zwei gleichzeitigen ersten Läufen gewinnt einer; danach lesen beide denselben Schlüssel.
  const inserted = await db.from('push_vapid_keys')
    .upsert({ id: 1, public_key: publicKey, private_jwk: privateJwk }, { onConflict: 'id', ignoreDuplicates: true });
  if (inserted.error) throw inserted.error;
  const again = await db.from('push_vapid_keys').select('public_key, private_jwk').eq('id', 1).single();
  if (again.error) throw again.error;
  return again.data as Keys;
}

type Target = { endpoint: string; p256dh: string; auth_secret: string; local_date?: string };

async function send(keys: Keys, target: Target, payload: Record<string, string>): Promise<'sent' | 'gone' | 'failed'> {
  try {
    const response = await sendPush(
      { endpoint: target.endpoint, p256dh: target.p256dh, auth: target.auth_secret },
      payload,
      { publicKey: keys.public_key, privateJwk: keys.private_jwk, subject: CONTACT },
      { ttl: 3 * 60 * 60, urgency: 'normal', topic: 'boulder-reminder' },
    );
    if (response.status === 404 || response.status === 410) {
      await db.from('push_subscriptions').delete().eq('endpoint', target.endpoint);
      return 'gone';
    }
    if (!response.ok) {
      console.error('push failed', response.status, (await response.text()).slice(0, 300));
      return 'failed';
    }
    return 'sent';
  } catch (error) {
    console.error('push error', error instanceof Error ? error.message : error);
    return 'failed';
  }
}

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Vary': 'Origin',
  };
}

Deno.serve(async (req) => {
  const headers = { ...cors(req), 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'POST only' }), { status: 405, headers });
  try {
    const body = await req.json().catch(() => ({}));
    const keys = await vapidKeys();
    if (typeof body?.test_endpoint === 'string') {
      const claimed = await db.rpc('sammelbuch_push_claim_test', { p_endpoint: body.test_endpoint });
      if (claimed.error) throw claimed.error;
      if (!claimed.data?.length) return new Response(JSON.stringify({ test: 'skipped' }), { status: 200, headers });
      const result = await send(keys, claimed.data[0], {
        title: 'Test: Heute Boulder-Tag?', body: 'So sieht deine Erinnerung aus.', url: APP_URL, tag: 'boulder-reminder-test',
      });
      return new Response(JSON.stringify({ test: result }), { status: 200, headers });
    }
    const due = await db.rpc('sammelbuch_push_claim_due');
    if (due.error) throw due.error;
    const counts = { sent: 0, gone: 0, failed: 0 };
    for (const target of (due.data || []) as Target[]) {
      const day = Number((target.local_date || '').slice(8, 10)) || 0;
      const message = MESSAGES[day % MESSAGES.length];
      counts[await send(keys, target, { ...message, url: APP_URL, tag: 'boulder-reminder' })]++;
    }
    return new Response(JSON.stringify(counts), { status: 200, headers });
  } catch (error) {
    console.error(error);
    return new Response(JSON.stringify({ error: 'internal' }), { status: 500, headers });
  }
});

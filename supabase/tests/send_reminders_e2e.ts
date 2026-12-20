// Local end-to-end check of the send-reminders Edge Function (needs Deno):
//   deno run -A --no-check --node-modules-dir=none supabase/tests/send_reminders_e2e.ts
// Fake Supabase REST + fake push service; decrypts the pushed payload (RFC 8291).
const SUPA = 'https://fake.supabase.co';
Deno.env.set('SUPABASE_URL', SUPA);
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'service-key');

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64 = (t: string) => Uint8Array.from(atob(t.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - t.length % 4) % 4)), c => c.charCodeAt(0));

// Subscription keys (what the browser would hold)
const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const uaPub = new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));
const ENDPOINT = 'https://push.example.net/send/abc';
const target = { endpoint: ENDPOINT, p256dh: b64(uaPub), auth_secret: b64(authSecret), local_date: '2026-12-21' };

let vapidRow: any = null;
const pushes: { headers: Headers; body: Uint8Array }[] = [];
let goneStatus = 201;
const deleted: string[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (input: any, init?: any) => {
  const req = new Request(input, init);
  const url = new URL(req.url);
  if (url.origin === SUPA) {
    if (req.headers.get('apikey') !== 'service-key') throw new Error('no service key');
    const p = url.pathname;
    if (p === '/rest/v1/push_vapid_keys' && req.method === 'GET') {
      const obj = (req.headers.get('Accept') || '').includes('object');
      if (obj) return Response.json(vapidRow);
      return Response.json(vapidRow ? [vapidRow] : []);
    }
    if (p === '/rest/v1/push_vapid_keys' && req.method === 'POST') {
      const row = await req.json();
      if (!vapidRow) vapidRow = { public_key: row.public_key, private_jwk: row.private_jwk };
      return new Response(null, { status: 201 });
    }
    if (p === '/rest/v1/rpc/sammelbuch_push_claim_due') return Response.json([target]);
    if (p === '/rest/v1/rpc/sammelbuch_push_claim_test') return Response.json([target]);
    if (p === '/rest/v1/push_subscriptions' && req.method === 'DELETE') { deleted.push(url.searchParams.get('endpoint')!.replace(/^eq\./,'')); return new Response(null, { status: 204 }); }
    throw new Error('unexpected ' + req.method + ' ' + p);
  }
  if (req.url === ENDPOINT) {
    pushes.push({ headers: req.headers, body: new Uint8Array(await req.arrayBuffer()) });
    return new Response(null, { status: goneStatus });
  }
  return realFetch(input, init);
};

let handler: (r: Request) => Promise<Response> = null as any;
(Deno as any).serve = (h: any) => { handler = h; return {} as any; };
await import('../functions/send-reminders/index.ts');

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, len * 8));
}
const enc = (s: string) => new TextEncoder().encode(s);
async function decrypt(body: Uint8Array) {
  const salt = body.slice(0, 16), idlen = body[20], asPub = body.slice(21, 21 + idlen), ct = body.slice(21 + idlen);
  const asKey = await crypto.subtle.importKey('raw', asPub, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.privateKey, 256));
  const ikm = await hkdf(authSecret, shared, new Uint8Array([...enc('WebPush: info\0'), ...uaPub, ...asPub]), 32);
  const cek = await hkdf(salt, ikm, enc('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc('Content-Encoding: nonce\0'), 12);
  const k = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']);
  let pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, k, ct));
  let end = pt.length - 1; while (pt[end] === 0) end--; if (pt[end] !== 2) throw new Error('bad padding');
  return JSON.parse(new TextDecoder().decode(pt.slice(0, end)));
}
const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };

// 1) CORS preflight
let r = await handler(new Request('https://x/f', { method: 'OPTIONS', headers: { Origin: 'https://angelocolaninno.github.io' } }));
assert(r.status === 204 && r.headers.get('Access-Control-Allow-Origin') === 'https://angelocolaninno.github.io', 'cors');

// 2) Due run: generates keys, sends one encrypted push
r = await handler(new Request('https://x/f', { method: 'POST', body: '{}' }));
const counts = await r.json();
assert(r.status === 200 && counts.sent === 1, 'sent ' + JSON.stringify(counts));
assert(vapidRow && /^[A-Za-z0-9_-]{87}$/.test(vapidRow.public_key), 'public key format');
const p = pushes[0];
const auth = p.headers.get('Authorization')!;
assert(auth.startsWith('vapid t=') && auth.includes('k=' + vapidRow.public_key), 'vapid header uses stored key: ' + auth.slice(0, 40));
// JWT signature verifies with the stored public key
const jwt = auth.match(/t=([^,]+)/)![1];
const [h, pl, sig] = jwt.split('.');
const pub = await crypto.subtle.importKey('raw', unb64(vapidRow.public_key), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
assert(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, unb64(sig), enc(h + '.' + pl)), 'jwt signature');
const claims = JSON.parse(new TextDecoder().decode(unb64(pl)));
assert(claims.aud === 'https://push.example.net' && claims.sub.startsWith('https://'), 'claims ' + JSON.stringify(claims));
assert(p.headers.get('Content-Encoding') === 'aes128gcm' && p.headers.get('TTL') === '10800', 'headers');
const msg = await decrypt(p.body);
assert(msg.title && msg.body && msg.url.endsWith('/Sammelbuch.html') && msg.tag === 'boulder-reminder', 'payload ' + JSON.stringify(msg));

// 3) Second run reuses the same key
const firstKey = vapidRow.public_key;
r = await handler(new Request('https://x/f', { method: 'POST', body: '{}' }));
assert(vapidRow.public_key === firstKey && pushes[1].headers.get('Authorization')!.includes(firstKey), 'key reused');

// 4) Test push
r = await handler(new Request('https://x/f', { method: 'POST', body: JSON.stringify({ test_endpoint: ENDPOINT }) }));
assert((await r.json()).test === 'sent', 'test');
assert((await decrypt(pushes[2].body)).title.startsWith('Test'), 'test payload');

// 5) Expired subscription is removed
goneStatus = 410;
r = await handler(new Request('https://x/f', { method: 'POST', body: '{}' }));
assert((await r.json()).gone === 1 && deleted[0] === ENDPOINT, 'gone');
console.log('send-reminders e2e passed:', JSON.stringify(msg));

const test=require('node:test');
const assert=require('node:assert/strict');
const P=require('../push-reminder.js');

function memoryStorage(){const m=new Map();return {getItem:k=>m.has(k)?m.get(k):null,setItem:(k,v)=>m.set(k,String(v)),removeItem:k=>m.delete(k)};}

test('plan is normalized and stored per device',()=>{
  assert.deepEqual(P.normalizePlan(null),{on:false,days:[1,3],time:'18:00'});
  assert.deepEqual(P.normalizePlan({on:true,days:[5,1,1,9,'3'],time:'07:30'}),{on:true,days:[1,3,5],time:'07:30'});
  assert.equal(P.normalizePlan({time:'24:00'}).time,'18:00');
  const s=memoryStorage();
  P.writePlan(s,{on:true,days:[2],time:'19:15'});
  assert.deepEqual(P.readPlan(s),{on:true,days:[2],time:'19:15'});
  s.setItem(P.PREF_KEY,'{kaputt');
  assert.equal(P.readPlan(s).on,false);
  assert.equal(P.describe({days:[1,3],time:'18:00'}),'Mo, Mi, 18:00 Uhr');
  assert.equal(P.describe({days:[1,2,3,4,5,6,7],time:'08:00'}),'Jeden Tag, 08:00 Uhr');
});

test('environment explains iPhone without home-screen app',()=>{
  const env=P.environment({navigator:{userAgent:'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'},matchMedia:()=>({matches:false})});
  assert.equal(env.supported,false);
  assert.match(env.hint,/Home-Bildschirm/);
  const ok=P.environment({navigator:{userAgent:'x',serviceWorker:{}},PushManager:function(){},Notification:{permission:'default'},matchMedia:()=>({matches:true})});
  assert.equal(ok.supported,true);assert.equal(ok.hint,'');
});

function fakeWindow({permission='default',existing=null}={}){
  const calls=[];
  let sub=existing;
  const makeSub=(key)=>({endpoint:'https://push.example/x',options:{applicationServerKey:key.buffer},
    toJSON(){return {endpoint:this.endpoint,keys:{p256dh:'P'.repeat(87),auth:'a'.repeat(22)}};},
    async unsubscribe(){calls.push('unsubscribe');sub=null;return true;}});
  const pushManager={async getSubscription(){return sub;},async subscribe(opts){calls.push(['subscribe',opts.userVisibleOnly,opts.applicationServerKey.length]);sub=makeSub(opts.applicationServerKey);return sub;}};
  const win={navigator:{userAgent:'x',serviceWorker:{ready:Promise.resolve({pushManager})}},PushManager:function(){},matchMedia:()=>({matches:true}),
    Notification:{permission,async requestPermission(){calls.push('permission');return 'granted';}}};
  return {win,calls,makeSub};
}
const KEY='B'+'A'.repeat(86); // 65 Bytes base64url
function fakeClient(calls,{key=KEY}={}){
  return {async rpc(name,args){calls.push([name,args]);return {data:name==='sammelbuch_push_public_key'?key:{},error:null};},
    functions:{async invoke(name,opts){calls.push(['invoke',name,opts.body]);return {data:{test:'sent'},error:null};}}};
}

test('enable asks permission, subscribes with the server key and saves the plan',async()=>{
  const {win,calls}=fakeWindow();
  const result=await P.enable({client:fakeClient(calls),plan:{days:[3,1],time:'18:30'},win});
  assert.equal(result.on,true);
  assert.equal(calls[0],'permission');
  assert.deepEqual(calls[2],['subscribe',true,65]);
  const save=calls.find(c=>c[0]==='sammelbuch_push_save');
  assert.deepEqual(save[1].p_days,[1,3]);
  assert.equal(save[1].p_remind_at,'18:30');
  assert.equal(save[1].p_endpoint,'https://push.example/x');
  assert.ok(save[1].p_time_zone);
});

test('enable refuses without days, without server key, and re-subscribes on a new key',async()=>{
  const a=fakeWindow({permission:'granted'});
  await assert.rejects(P.enable({client:fakeClient(a.calls),plan:{days:[],time:'18:00'},win:a.win}),/Wochentag/);
  await assert.rejects(P.enable({client:fakeClient(a.calls,{key:null}),plan:{days:[1]},win:a.win}),/noch nicht eingerichtet/);
  const b=fakeWindow({permission:'granted'});
  const old=b.makeSub(new Uint8Array(65).fill(7));
  const c=fakeWindow({permission:'granted',existing:old});
  await P.enable({client:fakeClient(c.calls),plan:{days:[1]},win:c.win});
  assert.ok(b.calls.includes('unsubscribe')); // old subscription came from b's factory
  assert.ok(c.calls.some(x=>Array.isArray(x)&&x[0]==='subscribe'));
});

test('disable deletes the row and unsubscribes; test push goes to this device',async()=>{
  const {win,calls,makeSub}=fakeWindow({permission:'granted'});
  await P.enable({client:fakeClient(calls),plan:{days:[1]},win});
  await P.sendTest({client:fakeClient(calls),win});
  assert.deepEqual(calls.find(c=>c[0]==='invoke'),['invoke','send-reminders',{test_endpoint:'https://push.example/x'}]);
  await P.disable({client:fakeClient(calls),win});
  assert.deepEqual(calls.find(c=>c[0]==='sammelbuch_push_delete'),['sammelbuch_push_delete',{p_endpoint:'https://push.example/x'}]);
  assert.ok(calls.includes('unsubscribe'));
});

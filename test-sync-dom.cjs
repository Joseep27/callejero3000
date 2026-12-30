// Integration smoke test of the actual index.html classic script, storage.js,
// image-notes.js and sync.js in jsdom, with synthetic IndexedDB and Supabase.
// Install jsdom and fake-indexeddb as optional test dependencies.
const fs=require('node:fs');
const assert=require('node:assert/strict');
const {JSDOM,VirtualConsole}=require('jsdom');
const {IDBFactory}=require('fake-indexeddb');
const PREFIX='quiz_valencia_2500_v1_', imageKey=PREFIX+'IMAGES_Josep';
const image=JSON.stringify({fixture:{src:'data:image/png;base64,'+'A'.repeat(3_000_000),updatedAt:123}});
const state=new Map([['A',{payload:{version:1,values:{[imageKey]:image}},revision:1,updated_at:'2026-12-30T00:00:00.001Z'}]]);
const traffic=[];let injectConflict=false, rpcFailure=false;
const copy=structuredClone;
function mockClient(w, auth){
 let current=auth.user, cb;
 const getSession=()=>current?{user:{id:current,email:current+'@fixture.invalid'}}:null;
 return {
  auth:{getSession:async()=>({data:{session:getSession()}}),onAuthStateChange(fn){cb=fn},
   signOut:async()=>{current=auth.user=null;cb?.('SIGNED_OUT',null);return{}},
   signInWithPassword:async({email})=>{current=auth.user=email.startsWith('B')?'B':'A';cb?.('SIGNED_IN',getSession());return{data:{session:getSession()}}}},
  from(){return{select(columns){return{eq(_,id){return{async maybeSingle(){
    const row=state.get(current);
    const data=id!==current?null:row?(columns==='revision,updated_at'?{revision:row.revision,updated_at:row.updated_at}:copy(row)):null;
    const event={kind:'read',columns,user:current,responseBytes:Buffer.byteLength(JSON.stringify({data}))};traffic.push(event);
    return w.navigator.onLine?{data}:{error:{code:'57014',message:'Fixture offline'}};
  }}}}}}},
  async rpc(name,params){
    const row=state.get(current);
    const event={kind:'write',name,params:copy(params),user:current,bytes:Buffer.byteLength(JSON.stringify(params))};traffic.push(event);
    if(!w.navigator.onLine||rpcFailure){rpcFailure=false;return{error:{code:'57014',message:'Fixture offline/failure'}}}
    const expected=params.expected_revision;
    if(injectConflict){
      injectConflict=false;
      row.payload.values[PREFIX+'QA_REMOTE_NOTE']=JSON.stringify({fixture:'concurrent edit'});
      row.revision++;row.updated_at=new Date(1_800_000_000_000+row.revision).toISOString();
      return{error:{code:'40001',message:'fixture conflict'}};
    }
    if(expected!==(row?.revision||0))return{error:{code:'40001',message:'fixture conflict'}};
    const delta=name==='save_callejero3000_sync_delta';
    const payload=delta?{version:1,values:{...row.payload.values,...params.changed_values}}:copy(params.new_payload);
    if(delta)for(const k of params.removed_keys)delete payload.values[k];
    const revision=expected+1,updated_at=new Date(1_800_000_000_000+revision).toISOString();
    state.set(current,{payload,revision,updated_at});
    return{data:[{revision,updated_at}]};
  }
 }
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function waitFor(fn,timeout=14000){
 const deadline=Date.now()+timeout;
 while(Date.now()<deadline){if(await fn())return;await sleep(50)}
 throw Error('Timed out waiting for fixture state.');
}
const key=profile=>PREFIX+'PROGRESS_'+profile;
function total(row,profile){const map=JSON.parse(row?.payload.values[key(profile)]||'{}');return Object.values(map).reduce((n,r)=>n+(r.ok||0)+(r.fail||0),0)}
const html=fs.readFileSync('index.html','utf8'), storage=fs.readFileSync('storage.js','utf8'), imageNotes=fs.readFileSync('image-notes.js','utf8');
const errors=[],all=[];
(async()=>{
 const core=await import('./sync-core.mjs'), transport=await import('./sync-transport.mjs');
 let sync=fs.readFileSync('sync.js','utf8')
  .replace("import { isAppKey, reconcile, sameSnapshot } from './sync-core.mjs';","const { isAppKey, reconcile, sameSnapshot } = window.fixtureCore;")
  .replace("import { createTransport, readTechnicalRecord, makeTechnicalRecord, stamp, validSnapshot } from './sync-transport.mjs';","const { createTransport, readTechnicalRecord, makeTechnicalRecord, stamp, validSnapshot } = window.fixtureTransport;")
  .replace("await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm')","({createClient:window.fixtureClient})");
 async function device(db=new IDBFactory(),auth={user:'A'}){
  const virtualConsole=new VirtualConsole();virtualConsole.on('jsdomError',e=>errors.push(String(e)));
  const dom=new JSDOM(html,{url:'http://fixture.invalid/',runScripts:'dangerously',pretendToBeVisual:true,virtualConsole});all.push(dom);
  const w=dom.window;
  w.fixtureCore=core;w.fixtureTransport=transport;w.fixtureClient=()=>mockClient(w,auth);
  w.indexedDB=db;
  let online=true;Object.defineProperty(w.navigator,'onLine',{get:()=>online});
  w.setFixtureOnline=v=>{online=v;if(v)w.dispatchEvent(new w.Event('online'));};
  const old=w.setInterval;w.setInterval=function(cb,delay,...args){if(delay===60000){w.__syncPoll=cb;return 31337}return old(cb,delay,...args)};
  w.HTMLElement.prototype.scrollIntoView=()=>{};
  w.L={divIcon:()=>({})};
  w.eval(imageNotes);w.eval(storage);
  await w.quizReady;
  await w.eval('(async()=>{'+sync+'})()');
  assert.match(w.document.getElementById('profile-sync-button').textContent,/Sincronizado/,w.document.getElementById('sync-message').textContent);
  return{dom,w,db,auth};
 }
 function select(w,profile){
  w.document.querySelector('.user-btn[data-user="'+profile+'"]').click();
  assert.equal(w.document.getElementById('quiz-card').style.display,'block');
 }
 function answer(w){
  w.eval('document.getElementById("sel-primero").value=queue[qIndex].salidas[0][0];document.getElementById("sel-apoyo").value=queue[qIndex].salidas[0][1]');
  w.document.getElementById('btn-check').click();
  assert.match(w.document.getElementById('feedback-text').textContent,/Correcto/);
 }
 async function checkIdle(w){
  const from=traffic.length;
  for(let i=0;i<5;i++){w.__syncPoll();await waitFor(()=>traffic.length>from+i);await sleep(80)}
  const records=traffic.slice(from);
  assert.equal(records.length,5);assert(records.every(c=>c.kind==='read'&&c.columns==='revision,updated_at'));
  assert(records.every(c=>c.responseBytes<200));
  return records.reduce((n,r)=>n+r.responseBytes,0);
 }
 try{
  let a=await device(),w=a.w;
  select(w,'Josep');await waitFor(()=>state.get('A').payload.values[key('Josep')]);await sleep(3500);
  const count=total(state.get('A'),'Josep');
  const idleBytes=await checkIdle(w), firstAnswer=traffic.length;
  answer(w);
  assert.equal(w.document.getElementById('btn-check').textContent,'Siguiente →');
  assert.equal(traffic.length,firstAnswer);
  assert(Object.values(JSON.parse(w.appStorage.getItem(key('Josep')))).some(r=>r.ok>0));
  await waitFor(()=>total(state.get('A'),'Josep')===count+1);
  const writes=traffic.slice(firstAnswer).filter(e=>e.kind==='write');
  assert.equal(writes.length,1);assert.equal(writes[0].name,'save_callejero3000_sync_delta');
  assert(!Object.hasOwn(writes[0].params.changed_values,imageKey));
  assert.equal(state.get('A').payload.values[imageKey],image);assert(writes[0].bytes<image.length);
  assert.equal(w.document.getElementById('btn-check').textContent,'Siguiente →');
  console.log('5 visible idle polls:',idleBytes,'response bytes; real quiz answer delta:',writes[0].bytes,'bytes (image unchanged',image.length,'bytes)');
  // Simulate reload preserving IndexedDB/auth.
  await w.appStorage.flush();await sleep(50);
  a.dom.window.close();const reloadedFrom=traffic.length;
  a=await device(a.db,a.auth);w=a.w;
  assert(traffic.slice(reloadedFrom).some(c=>c.columns==='revision,updated_at'));
  assert(!traffic.slice(reloadedFrom).some(c=>c.columns==='payload,revision,updated_at'));
  select(w,'Josep');await sleep(3500);
  const b=await device(),v=b.w;select(v,'Tudón');await sleep(3500);
  const bCount=total(state.get('A'),'Tudón');
  v.setFixtureOnline(false);answer(v);await sleep(3500);
  assert.equal(total(state.get('A'),'Tudón'),bCount);
  assert(Object.values(JSON.parse(v.appStorage.getItem(key('Tudón')))).some(r=>r.ok>0));
  v.setFixtureOnline(true);await waitFor(()=>total(state.get('A'),'Tudón')===bCount+1);
  // Add an unobserved remote revision DURING the next save, exercising CAS retry.
  injectConflict=true;const concurrentBefore=total(state.get('A'),'Josep');
  answer(w);
  await waitFor(()=>total(state.get('A'),'Josep')===concurrentBefore+1 && state.get('A').payload.values[PREFIX+'QA_REMOTE_NOTE']);
  assert.equal(total(state.get('A'),'Tudón'),bCount+1);
  assert.equal(state.get('A').payload.values[imageKey],image);
  assert.equal(w.document.getElementById('btn-check').textContent,'Siguiente →');
  v.document.getElementById('sync-now').click();
  await waitFor(()=>v.appStorage.getItem(PREFIX+'QA_REMOTE_NOTE'));
  // Relogin reloads the same user's verified cache; no local data is cleared.
  w.document.getElementById('sync-sign-out').click();
  await waitFor(()=>!w.document.getElementById('sync-signed-out').hidden);
  w.document.getElementById('sync-email').value='A@fixture.invalid';w.document.getElementById('sync-password').value='fixture';w.document.getElementById('sync-sign-in').click();
  await waitFor(()=>w.document.getElementById('header-sync-button').textContent.includes('Sincronizado'));
  assert.equal(state.get('A').payload.values[imageKey],image);
  assert.equal(errors.length,0,errors.join('\n'));
  console.log('DOM integration passed: real quiz, both local profiles, persisted reload, offline retry, two devices, CAS conflict, sign-out/in, large image retention, feedback retained; synthetic backend only.');
 }finally{for(const dom of all)dom.window.close()}
})().catch(err=>{console.error(err);process.exitCode=1;for(const dom of all)dom.window.close()});

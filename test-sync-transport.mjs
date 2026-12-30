import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransport, snapshotDelta, makeTechnicalRecord, readTechnicalRecord, stamp, validSnapshot } from './sync-transport.mjs';
import { PREFIX } from './sync-core.mjs';

const imageKey = PREFIX+'IMAGES_Josep', progressKey = PREFIX+'PROGRESS_Josep';
const image = JSON.stringify({fixture:{src:'data:image/png;base64,'+'A'.repeat(3_000_000),updatedAt:123}});
const snapshot = {version:1,values:{[imageKey]:image,[progressKey]:'{}'}};
const row = {payload:snapshot,revision:7,updated_at:'2026-12-30T14:00:00Z'};
const cache = {userId:'A',snapshot,meta:stamp(row)};
function mock(state = row) {
  const calls = [];
  let readCount=0, rpcError=null;
  return { calls, set error(e){rpcError=e},
    set row(r){state=r}, get row(){return state},
    from(table) { return { select(columns){return {eq(_,userId){return {async maybeSingle() {
      calls.push({type:'read',columns,userId}); readCount++;
      return {data:state && (columns==='revision,updated_at' ? stamp(state):state)};
    }}}}}} },
    async rpc(name,params) { calls.push({type:'rpc',name,params}); return rpcError ? {error:rpcError}:{data:[stamp(row)]}; }
  };
}
test('unchanged cloud metadata returns the exact cached payload without downloading it', async()=>{
  const m=mock(), transport=createTransport(m,'table');
  for(let i=0;i<20;i++) assert.equal((await transport.read('A',cache)).payload,snapshot);
  assert.equal(m.calls.length,20);
  assert(m.calls.every(c=>c.columns==='revision,updated_at'));
  const oldBytes=20*Buffer.byteLength(JSON.stringify(row));
  const newBytes=20*Buffer.byteLength(JSON.stringify(stamp(row)));
  assert(newBytes / oldBytes < 0.0001);
  console.log('20 checks: old payload bytes',oldBytes,'new metadata bytes',newBytes);
});
test('changed stamp, missing cache, legacy and different-account records force a full read',async()=>{
  for (const [cached,newRow,expected] of [
    [cache,{...row,revision:8},['revision,updated_at','payload,revision,updated_at']],
    [cache,{...row,updated_at:'different'},['revision,updated_at','payload,revision,updated_at']],
    [null,row,['payload,revision,updated_at']],
    [{...cache,userId:'B'},row,['payload,revision,updated_at']],
  ]) {
    const m=mock(newRow), got=await createTransport(m,'table').read('A',cached);
    assert.deepEqual(got,newRow); assert.deepEqual(m.calls.map(c=>c.columns),expected);
  }
  assert.equal(readTechnicalRecord(snapshot,'A').cached,null);
  assert.equal(readTechnicalRecord(makeTechnicalRecord(snapshot,stamp(row),'A'),'B').cached,null);
  assert.deepEqual(readTechnicalRecord(makeTechnicalRecord(snapshot,stamp(row),'A'),'A').cached,cache);
});
test('deleted cloud row is not resurrected from cached remote data',async()=>{
  const m=mock(null), got=await createTransport(m,'table').read('A',cache);
  assert.equal(got,null); assert.equal(m.calls.length,1);
});
test('normal answer sends changed app keys only, no unchanged image; supports removal',async()=>{
  const m=mock(), merged={version:1,values:{...snapshot.values,[progressKey]:'{"street":{"ok":1}}'}};
  const transport=createTransport(m,'table');
  await transport.save(row,merged);
  assert.deepEqual(m.calls[0],{type:'rpc',name:'save_callejero3000_sync_delta',params:{expected_revision:7,changed_values:{[progressKey]:merged.values[progressKey]},removed_keys:[]}});
  const oldBytes=Buffer.byteLength(JSON.stringify({expected_revision:7,new_payload:merged}));
  const newBytes=Buffer.byteLength(JSON.stringify(m.calls[0].params));
  console.log('One answer, old upload bytes',oldBytes,'delta bytes',newBytes);
  assert(newBytes/oldBytes < .001);
  assert.deepEqual(snapshotDelta(snapshot,{version:1,values:{[progressKey]:'{}'}}),{changed_values:{},removed_keys:[imageKey]});
});
test('only explicit missing RPC falls back; conflicts and network errors do not',async()=>{
  for(const code of ['40001','42501','PGRST202','42883','57014']){
    const m=mock(); m.error={code,message:'synthetic'};
    const transport=createTransport(m,'table');
    await transport.save(row,snapshot);
    assert.equal(m.calls.length,['PGRST202','42883'].includes(code)?2:1,code);
    if(m.calls.length===2)assert.equal(m.calls[1].name,'save_callejero3000_sync');
  }
});
test('initial row or incompatible payload shape use existing CAS full upload',async()=>{
  for(const remote of [null,{...row,payload:{version:2,values:{}}},{...row,payload:{version:1,values:{unexpected:'{}'}}}]){
    const m=mock(remote); await createTransport(m,'table').save(remote,snapshot);
    assert.equal(m.calls[0].name,'save_callejero3000_sync');
  }
  assert(!validSnapshot({version:1,values:{[progressKey]:1}}));
});
test('interrupted account session does not issue full fallback/read',async()=>{
  const m=mock({...row,revision:8});const transport=createTransport(m,'table');
  assert.equal(await transport.read('A',cache,()=>false),null);assert.equal(m.calls.length,1);
  m.calls.length=0; m.error={code:'PGRST202'};await transport.save(row,snapshot,()=>false);
  assert.equal(m.calls.length,1);
});

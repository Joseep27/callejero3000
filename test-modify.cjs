const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const { test } = require('node:test');

const html = fs.readFileSync(process.env.QUIZ_TEST_HTML || 'index.html', 'utf8');
function extract(name) {
  const start = html.indexOf('function ' + name + '(');
  assert(start >= 0, name);
  const line = html.slice(start, html.indexOf('\n', start));
  return line.endsWith('}') ? line : html.slice(start, html.indexOf('\n}', start) + 2);
}
function environment(saved = new Map()) {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, { value:'', style:{}, classList:{remove(){}}, textContent:'' });
    return nodes.get(id);
  };
  const s = {
    console, CURRENT_USER:'Josep', currentZone:'todas', activeRound:null,
    activePlanReviewGroup:null, onlyFailed:false, queue:[], qIndex:0,
    store:{}, answered:false, getGrupoSel:()=> 'todas',
    appStorage:{getItem:key=>saved.get(key)||null, setItem:(key,value)=>saved.set(key,value)},
    document:{getElementById:node}, alert:message=>{throw Error(message)},
    collectModifiedAnswers:()=>[['Norte','Campanar']],
    updateGrupoFilterUI(){},renderMastery(){},renderAllHistLists(){},
    renderQuestion(){s.shown=s.queue[s.qIndex]},
    roundStreetId:e=>e.origCalle||e.calle, capZone:z=>z[0].toUpperCase()+z.slice(1),
    isFailedRec:r=>!!r?.pendingFail
  };
  vm.createContext(s);
  vm.runInContext(html.slice(html.indexOf('const SOURCE_ROWS'), html.indexOf('// MAPA DE ZONAS')), s);
  for (const name of ['getFilteredEntries','recordStreetKey','saveModify','revertModify','revertFromHistorial',
    'roundScopeKey','reconcileRound','saveRound','shuffle']) vm.runInContext(extract(name), s);
  const entries = vm.runInContext('uniqueStreetEntries(studyEntries())', s);
  const edited = entries.find(e=>e.zone==='Norte' && !e.modified);
  const other = entries.find(e=>e.origCalle!==edited.origCalle);
  node('mod-calle').value = edited.calle + ' QA';
  node('mod-grupo').value = edited.grupo;
  return { s, node, edited, other, saved };
}

test('a failed street keeps its edited name and exits on every retry and after reload', () => {
  const {s,edited,other,saved} = environment();
  s.queue = [edited, other, edited];
  s.store[edited.origCalle] = {ok:2,fail:1,nota:'Conservar nota',pendingFail:true};
  const progress = JSON.stringify(s.store);
  s.saveModify();
  assert.equal(s.queue.length,2);
  assert.equal(s.queue[0].origCalle,other.origCalle);
  assert.equal(s.queue[1].calle,edited.calle+' QA');
  assert.equal(JSON.stringify(s.queue[1].salidas),JSON.stringify([['Norte','Campanar']]));
  assert.equal(s.queue[1].modified,true);
  assert.equal(JSON.stringify(s.store),progress,'editing must not change learning or notes');
  const restored=environment(saved);
  const fresh=restored.s.getFilteredEntries('todas').find(e=>e.origCalle===edited.origCalle);
  assert.equal(fresh.calle,edited.calle+' QA');
  assert.equal(JSON.stringify(fresh.salidas),JSON.stringify(s.queue[1].salidas));
});

test('moving a street to another park removes every retry from the old park', () => {
  const {s,edited,other}=environment();
  s.currentZone='norte';
  s.queue=[edited,other,edited];
  s.collectModifiedAnswers=()=>[['Oeste','Central']];
  s.saveModify();
  assert(!s.queue.some(e=>e.origCalle===edited.origCalle));
  assert(s.getFilteredEntries('oeste').some(e=>e.origCalle===edited.origCalle));
});

test('changing a theme removes retries from the old theme without marking answers', () => {
  const {s,node,edited}=environment();
  s.getGrupoSel=()=>edited.grupo;
  s.queue=[edited,edited];
  node('mod-grupo').value=edited.grupo==='Ríos'?'Puentes':'Ríos';
  s.saveModify();
  assert.equal(s.queue.length,0);
  assert.equal(s.shown,undefined);
});

test('revert updates all queued retries and does not jump backwards at the end', () => {
  const {s,edited,other}=environment();
  s.queue=[edited,other,edited];s.saveModify();
  s.qIndex=1;s.revertModify();
  assert.equal(s.queue[1].calle,edited.calle);
  assert.equal(s.queue[1].modified,false);
  assert.equal(JSON.stringify(s.queue[1].salidas),JSON.stringify(edited.salidas));
  s.queue=[other,s.queue[1]];s.qIndex=1;s.saveModify();
  assert.equal(s.qIndex,s.queue.length);
  assert.equal(s.shown,undefined);
});

test('editing a retry preserves the answered count and pending retry of the persistent round', () => {
  const {s,edited,other}=environment();
  s.queue=[edited,other,edited];
  s.activeRound=s.reconcileRound(s.getFilteredEntries('todas'),s.roundScopeKey());
  s.activeRound.seen=[edited.origCalle];
  s.activeRound.retry=[edited.origCalle];
  s.saveRound(s.activeRound);
  s.saveModify();
  assert.equal(JSON.stringify(s.activeRound.seen),JSON.stringify([edited.origCalle]));
  assert.equal(JSON.stringify(s.activeRound.retry),JSON.stringify([edited.origCalle]));
  assert.equal(s.activeRound.cycle,1);
});

test('reverting from history also refreshes earlier and later copies', () => {
  const {s,edited,other}=environment();
  s.queue=[edited,other,edited];s.saveModify();
  const fresh=s.getFilteredEntries('todas').find(e=>e.origCalle===edited.origCalle);
  s.queue=[{...fresh},other,{...fresh}];s.qIndex=1;
  s.revertFromHistorial(s.ovKey(s.queue[2]));
  assert.equal(s.queue[0].calle,edited.calle);
  assert.equal(s.queue[2].calle,edited.calle);
});

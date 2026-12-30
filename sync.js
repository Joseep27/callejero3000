import { isAppKey, reconcile, sameSnapshot } from './sync-core.mjs';
import { createTransport, readTechnicalRecord, makeTechnicalRecord, stamp, validSnapshot } from './sync-transport.mjs';
// Quiz and legacy migration must be ready before capture or save hooks run.
await window.quizReady;
const appStorage = window.appStorage;
const TABLE = 'callejero3000_sync_state';
const USER_KEY = 'callejero3000_cloud_user_v1';
const DIRTY_KEY = 'callejero3000_cloud_dirty_v1';
let client, transport, session, baseline, cached, baselineLoaded = false;
let running, requested = false, timer, dirtySince = 0, generation = 0, applying = false;
const SAVE_DELAY = 3000, MAX_WAIT = 12000, POLL_INTERVAL = 60000;
const el = id => document.getElementById(id);
const capture = () => ({ version:1, values:Object.fromEntries(appStorage.keys()
  .filter(isAppKey).map(key => [key, appStorage.getItem(key)])) });
function status(text, error = false) {
  for (const id of ['profile-sync-button', 'header-sync-button']) {
    el(id).textContent = text;
    el(id).className = 'sync-status-btn' + (error ? ' error' : '');
  }
}
function message(text) { el('sync-message').textContent = text; }
function markDirty() { try { appStorage.setItem(DIRTY_KEY, '1'); } catch {} }
async function technicalStore(key, value) {
  // Technical baselines use their own IndexedDB, never large localStorage copies.
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open('callejero3000_cloud_sync_v1', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('baselines');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('baselines', value === undefined ? 'readonly' : 'readwrite');
      const store = tx.objectStore('baselines');
      const request = value === undefined ? store.get(key) : store.put(value, key);
      let result;
      request.onsuccess = () => { result = request.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
function apply(snapshot) {
  const changed = [];
  applying = true;
  try {
    try {
      for (const [key, raw] of Object.entries(snapshot.values || {})) {
        if (!isAppKey(key) || typeof raw !== 'string' || appStorage.getItem(key) === raw) continue;
        changed.push([key, appStorage.getItem(key)]);
        appStorage.setItem(key, raw);
      }
    } catch (error) {
      for (const [key, old] of changed.reverse()) {
        try { if (old === null) appStorage.removeItem(key); else appStorage.setItem(key, old); } catch {}
      }
      throw error;
    }
    if (changed.length) window.refreshCloudState();
  } finally { applying = false; }
}
window.restoreAppBackup = snapshot => { apply(reconcile(snapshot, capture(), null)); schedule(); };
function authUI() {
  const loggedIn = !!session?.user;
  el('sync-signed-out').hidden = loggedIn;
  el('sync-signed-in').hidden = !loggedIn;
  el('sync-user-email').textContent = loggedIn ? session.user.email || 'Cuenta conectada' : '';
  if (!loggedIn) status('☁ Sin conectar');
}
function setSession(next) {
  if (next?.user?.id !== session?.user?.id) {
    generation++;
    baseline = cached = null;
    baselineLoaded = false;
    requested = false;
    dirtySince = 0;
    clearTimeout(timer);
  }
  session = next;
  authUI();
}
function armSave() {
  if (!session?.user || navigator.onLine === false) return;
  if (!dirtySince) dirtySince = Date.now();
  clearTimeout(timer);
  timer = setTimeout(sync, Math.max(0, Math.min(SAVE_DELAY, MAX_WAIT - (Date.now() - dirtySince))));
}
function schedule() {
  if (applying) return;
  markDirty();
  if (session?.user) status(navigator.onLine === false ? '☁ Pendiente' : '☁ Guardando cambios…', navigator.onLine === false);
  armSave();
}
async function runSync(userId, epoch) {
  const current = () => session?.user?.id === userId && generation === epoch;
  try {
    // A real local edit should reach durable local storage even if the request fails.
    await appStorage.flush();
    if (!current()) return;
    if (appStorage.getItem(USER_KEY) !== userId) {
      baseline = cached = null;
      baselineLoaded = true;
      try { await technicalStore('pre-sync:' + userId, capture()); } catch {}
    } else if (!baselineLoaded) {
      let record;
      try { record = await technicalStore(userId); } catch {}
      if (!current()) return;
      ({baseline,cached} = readTechnicalRecord(record,userId));
      baselineLoaded = true;
    }
    if (!current()) return;
    let settled = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      const row = await transport.read(userId,cached,current);
      if (!current()) return;
      const localAtMerge = capture();
      const merged = reconcile(row?.payload, localAtMerge, baseline);
      const differs = !row || !sameSnapshot(merged, row.payload);
      let meta = stamp(row);
      if (differs) {
        status('☁ Sincronizando…');
        const saved = await transport.save(row,merged,current);
        if (!current()) return;
        if (saved.error?.code === '40001') { cached = null; continue; }
        if (saved.error) throw saved.error;
        meta = stamp(Array.isArray(saved.data) ? saved.data[0] : saved.data);
      }
      // Include edits made while the network request was in flight.
      const newest = reconcile(merged, capture(), localAtMerge);
      apply(newest);
      await appStorage.flush();
      if (!current()) return;
      baseline = merged;
      const cacheUnchanged = !differs && row?.fromCache && sameSnapshot(cached?.snapshot,merged);
      cached = meta && validSnapshot(merged) ? {userId,snapshot:merged,meta} : null;
      // Idle checks do not rewrite the multi-megabyte technical copy either.
      if (!cacheUnchanged) {
        try { await technicalStore(userId, makeTechnicalRecord(merged,meta,userId)); } catch {}
      }
      if (!current()) return;
      appStorage.setItem(USER_KEY, userId);
      const pending = !sameSnapshot(capture(), merged);
      if (pending) { markDirty(); requested = true; }
      else appStorage.removeItem(DIRTY_KEY);
      await appStorage.flush();
      if (!current()) return;
      status(pending ? '☁ Guardando cambios…' : '☁ Sincronizado');
      message('Datos de Callejero 3000 sincronizados. Tu copia local se conserva.');
      settled = true;
      break;
    }
    if (!settled) throw new Error('Hay cambios simultáneos en otro dispositivo. Pulsa Sincronizar de nuevo.');
  } catch (error) {
    if (!current()) return;
    // Keep the last confirmed baseline, but do not assume a failed write was not committed.
    cached = null;
    markDirty();
    status('☁ Pendiente', true);
    const missing = ['42P01', 'PGRST205', 'PGRST202'].includes(error.code);
    message(missing ? 'Falta activar la tabla de Callejero 3000 en Supabase. Los datos locales siguen intactos.'
      : `No se pudo sincronizar. Los datos siguen en este dispositivo. ${error.message || ''}`);
  }
}
function sync() {
  if (!session?.user || !transport || navigator.onLine === false) return Promise.resolve();
  if (running) { requested = true; return running; }
  const userId = session.user.id, epoch = generation;
  clearTimeout(timer);
  dirtySince = 0;
  if (appStorage.getItem(DIRTY_KEY) || !cached) status('☁ Sincronizando…');
  running = runSync(userId,epoch).finally(() => {
    running = null;
    if (requested) {
      requested = false;
      if (session?.user) armSave();
    }
  });
  return running;
}
// Actual writes, including quiz rounds and notes, are enough. Unchanged saves
// and rendering no longer trigger network requests; storage remains immediate.
window.addEventListener('app-local-change', schedule);
for (const id of ['profile-sync-button', 'header-sync-button']) el(id).addEventListener('click', () => {
  el('sync-modal').classList.add('open'); authUI();
});
el('sync-close').addEventListener('click', () => el('sync-modal').classList.remove('open'));
el('sync-modal').addEventListener('click', e => { if (e.target === el('sync-modal')) el('sync-modal').classList.remove('open'); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') el('sync-modal').classList.remove('open'); });
el('sync-sign-in').addEventListener('click', async () => {
  if (!client) { message('Sin conexión al servicio. Puedes seguir estudiando en este dispositivo.'); return; }
  const email = el('sync-email').value.trim(), password = el('sync-password').value;
  if (!email.includes('@') || !password) { message('Introduce tu correo y contraseña existentes.'); return; }
  message('Entrando…');
  const result = await client.auth.signInWithPassword({ email, password });
  el('sync-password').value = '';
  if (result.error) { message(result.error.message); return; }
  setSession(result.data.session); await sync();
});
el('sync-now').addEventListener('click', sync);
el('sync-sign-out').addEventListener('click', async () => {
  if (!client) return;
  if (running) await running;
  if (appStorage.getItem(DIRTY_KEY) && session?.user) await sync();
  const result = await client.auth.signOut({ scope:'local' });
  if (result.error) { message(result.error.message); return; }
  setSession(null);
  message('Sesión cerrada. Los datos locales se conservan.');
});
window.addEventListener('online', sync);
window.addEventListener('storage', event => { if (event.key && isAppKey(event.key)) schedule(); });
window.addEventListener('app-storage-change', schedule);
document.addEventListener('visibilitychange', async () => {
  try { if (document.visibilityState === 'visible') await appStorage.reload(); } catch { return; }
  if (document.visibilityState === 'visible' || appStorage.getItem(DIRTY_KEY)) sync();
});
// A visible tab polls a tiny revision once a minute; actual edits still sync
// after the short local-save batch, and showing the app checks immediately.
setInterval(() => { if (document.visibilityState === 'visible' && !running && !dirtySince) sync(); }, POLL_INTERVAL);
try {
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
  client = createClient('https://mbmxfyslftdeobecbske.supabase.co',
    'sb_publishable_wMp1B0NTMZJQ89sr6-Xkhg_CBvkeX7j',
    { auth:{storage:appStorage.auth,persistSession:true,autoRefreshToken:true,detectSessionInUrl:true} });
  transport = createTransport(client,TABLE);
  const result = await client.auth.getSession();
  if (result.error) throw result.error;
  setSession(result.data.session);
  client.auth.onAuthStateChange((event, next) => {
    const changed = next?.user?.id !== session?.user?.id;
    setSession(next);
    if (changed && session?.user) setTimeout(sync, 0);
  });
  if (session?.user) await sync();
} catch { status('☁ Sin conexión', true); message('No hay conexión al servicio. El quiz y tus datos locales siguen disponibles.'); }

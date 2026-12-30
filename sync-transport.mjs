// The cloud revision and timestamp describe this exact authoritative snapshot.
// Do not use a local dirty capture or an unversioned legacy backup as a cache.
import { isAppKey } from './sync-core.mjs';

export function validSnapshot(snapshot) {
  return snapshot?.version === 1 && snapshot.values && typeof snapshot.values === 'object'
    && !Array.isArray(snapshot.values) && Object.keys(snapshot).every(k => k === 'version' || k === 'values')
    && Object.entries(snapshot.values).every(([k, v]) => isAppKey(k) && typeof v === 'string');
}
export function stamp(row) {
  if (!row || !/^\d+$/.test(String(row.revision)) || String(row.revision) === '0'
      || typeof row.updated_at !== 'string' || !row.updated_at) return null;
  return { revision: row.revision, updated_at: row.updated_at };
}
export function sameStamp(a, b) {
  return !!a && !!b && String(a.revision) === String(b.revision) && a.updated_at === b.updated_at;
}
export function readTechnicalRecord(record, userId) {
  // Retain the old record format's .values so an already-open old tab can still use it.
  const snapshot = record?.values ? {version:record.version, values:record.values} : null;
  const remote = record?._remote;
  const meta = remote?.userId === userId ? stamp(remote) : null;
  return { baseline:snapshot,
    cached:meta && validSnapshot(snapshot) ? {userId, snapshot, meta} : null };
}
export function makeTechnicalRecord(snapshot, meta, userId) {
  return { ...snapshot, ...(meta && validSnapshot(snapshot) ? {_remote:{...meta,userId}} : {}) };
}
export function snapshotDelta(remote, merged) {
  if (!validSnapshot(remote) || !validSnapshot(merged)) return null;
  const changed_values = Object.fromEntries(Object.entries(merged.values)
    .filter(([k, v]) => remote.values[k] !== v));
  const removed_keys = Object.keys(remote.values).filter(k => !Object.hasOwn(merged.values,k));
  return {changed_values, removed_keys};
}
export function createTransport(client, table) {
  let retryDeltaAfter = 0;
  async function select(userId, columns) {
    const response = await client.from(table).select(columns).eq('user_id', userId).maybeSingle();
    if (response.error) throw response.error;
    return response.data;
  }
  return {
    async read(userId, cached, isCurrent = () => true) {
      // Only a cache for this session, with both revision and timestamp, is safe.
      if (cached?.userId === userId && cached.meta && validSnapshot(cached.snapshot)) {
        const metadata = await select(userId,'revision,updated_at');
        if (!isCurrent()) return null;
        if (!metadata) return null;
        if (sameStamp(cached.meta,stamp(metadata)))
          return {...metadata,payload:cached.snapshot,fromCache:true};
      }
      return select(userId,'payload,revision,updated_at');
    },
    async save(row, merged, isCurrent = () => true) {
      const expected_revision = row?.revision || 0;
      const delta = stamp(row) && snapshotDelta(row.payload,merged);
      if (delta && Date.now() >= retryDeltaAfter) {
        const result = await client.rpc('save_callejero3000_sync_delta',{expected_revision,...delta});
        if (!result.error) return result;
        if (!['PGRST202','42883'].includes(result.error.code)) return result;
        // A rolling deployment or older backend can still save with the old CAS RPC.
        // Never retry with a full upload on conflicts, permission errors or uncertain failures.
        retryDeltaAfter = Date.now() + 5 * 60 * 1000;
      }
      if (!isCurrent()) return {error:{message:'La sesión ha cambiado.'}};
      return client.rpc('save_callejero3000_sync',{expected_revision,new_payload:merged});
    }
  };
}

// Almacenamiento local offline-first usando IndexedDB (cero dependencias)

const DB_NAME = 'libro_diario_db';
const DB_VERSION = 1;
const STORE_ASIENTOS = 'asientos';
const STORE_CONFIG = 'config';

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;

  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_ASIENTOS)) {
        const store = db.createObjectStore(STORE_ASIENTOS, { keyPath: 'id' });
        store.createIndex('fecha', 'fecha', { unique: false });
        store.createIndex('dirty', 'dirty', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CONFIG)) {
        db.createObjectStore(STORE_CONFIG, { keyPath: 'key' });
      }
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  return dbPromise;
}

function runTx(storeName, mode, work) {
  return openDB().then(
    (db) =>
      new Promise((resolve, reject) => {
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        let result;
        try {
          result = work(store, tx);
        } catch (err) {
          reject(err);
          return;
        }
        tx.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error('Transacción abortada'));
      })
  );
}

export function generateUUID() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export async function getConfig(key, fallback = null) {
  const row = await runTx(STORE_CONFIG, 'readonly', (store) => store.get(key));
  return row ? row.value : fallback;
}

export async function setConfig(key, value) {
  await runTx(STORE_CONFIG, 'readwrite', (store) => store.put({ key, value }));
}

export async function setConfigBulk(entries) {
  await runTx(STORE_CONFIG, 'readwrite', (store) => {
    for (const [key, value] of Object.entries(entries)) {
      store.put({ key, value });
    }
  });
}

export async function getAllConfig() {
  const rows = await runTx(STORE_CONFIG, 'readonly', (store) => store.getAll());
  const out = {};
  for (const r of rows || []) {
    out[r.key] = r.value;
  }
  if (!out.device_id) {
    out.device_id = generateUUID();
    await setConfig('device_id', out.device_id);
  }
  if (typeof out.last_server_seq !== 'number') {
    out.last_server_seq = 0;
  }
  if (!Array.isArray(out.friends)) out.friends = [];
  if (!Array.isArray(out.incoming_requests)) out.incoming_requests = [];
  if (!Array.isArray(out.outgoing_requests)) out.outgoing_requests = [];
  if (!Array.isArray(out.available_users)) out.available_users = [];
  return out;
}

export async function clearSessionAndData(keepServerUrl = true) {
  let savedUrl = '';
  let savedDeviceId = generateUUID();
  try {
    const cfg = await getAllConfig();
    savedUrl = keepServerUrl ? cfg.server_url || '' : '';
    savedDeviceId = cfg.device_id || savedDeviceId;
  } catch {
    // continuar con limpieza
  }

  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_ASIENTOS, STORE_CONFIG], 'readwrite');
    tx.objectStore(STORE_ASIENTOS).clear();
    const cfgStore = tx.objectStore(STORE_CONFIG);
    cfgStore.clear();
    cfgStore.put({ key: 'device_id', value: savedDeviceId });
    cfgStore.put({ key: 'last_server_seq', value: 0 });
    if (savedUrl) {
      cfgStore.put({ key: 'server_url', value: savedUrl });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('Clear aborted'));
  });
}

export async function getAllAsientos() {
  const rows = await runTx(STORE_ASIENTOS, 'readonly', (store) => store.getAll());
  return (rows || []).sort((a, b) => {
    if (a.fecha !== b.fecha) return a.fecha < b.fecha ? 1 : -1;
    return (a.creado_at || '') < (b.creado_at || '') ? 1 : -1;
  });
}

export async function getDirtyAsientos() {
  const all = await getAllAsientos();
  return all.filter((a) => a.dirty === 1 || a.dirty === true);
}

export async function saveLocalAsiento(asiento) {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const record = {
    ...asiento,
    anulado: Boolean(asiento.anulado),
    completado: Boolean(asiento.completado),
    completado_at: asiento.completado_at || null,
    estado_updated_at: asiento.estado_updated_at || nowIso,
    dirty: 1,
  };
  await runTx(STORE_ASIENTOS, 'readwrite', (store) => store.put(record));
  return record;
}

export async function toggleCompletadoLocal(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASIENTOS, 'readwrite');
    const store = tx.objectStore(STORE_ASIENTOS);
    const getReq = store.get(id);

    getReq.onsuccess = () => {
      const current = getReq.result;
      if (!current || current.anulado) {
        resolve(current || null);
        return;
      }
      const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
      const nextCompleted = !Boolean(current.completado);
      const updated = {
        ...current,
        completado: nextCompleted,
        completado_at: nextCompleted ? nowIso : null,
        estado_updated_at: nowIso,
        dirty: 1,
      };
      store.put(updated);
      tx.oncomplete = () => resolve(updated);
    };

    getReq.onerror = () => reject(getReq.error);
    tx.onerror = () => reject(tx.error);
  });
}

export async function purgeExpiredCompletedLocal() {
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASIENTOS, 'readwrite');
    const store = tx.objectStore(STORE_ASIENTOS);
    let removed = 0;

    const allReq = store.getAll();
    allReq.onsuccess = () => {
      for (const item of allReq.result || []) {
        if (item.completado && item.completado_at) {
          const ts = Date.parse(item.completado_at);
          if (!Number.isNaN(ts) && ts <= cutoffMs) {
            store.delete(item.id);
            removed += 1;
          }
        }
      }
    };

    allReq.onerror = () => reject(allReq.error);
    tx.oncomplete = () => resolve(removed);
    tx.onerror = () => reject(tx.error);
  });
}

export async function anularLocalAsiento(id, anuladoPor) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASIENTOS, 'readwrite');
    const store = tx.objectStore(STORE_ASIENTOS);
    const getReq = store.get(id);

    getReq.onsuccess = () => {
      const current = getReq.result;
      if (!current) {
        resolve(null);
        return;
      }
      if (current.anulado) {
        resolve(current);
        return;
      }
      const updated = {
        ...current,
        anulado: true,
        anulado_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
        anulado_por: anuladoPor || current.creado_por,
        dirty: 1,
      };
      store.put(updated);
      tx.oncomplete = () => resolve(updated);
    };

    getReq.onerror = () => reject(getReq.error);
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveFriendState(friendData) {
  if (!friendData) return;
  const patch = {};
  if (Array.isArray(friendData.friends)) patch.friends = friendData.friends;
  if (Array.isArray(friendData.incoming_requests)) patch.incoming_requests = friendData.incoming_requests;
  if (Array.isArray(friendData.outgoing_requests)) patch.outgoing_requests = friendData.outgoing_requests;
  if (Array.isArray(friendData.available_users)) patch.available_users = friendData.available_users;
  if (Object.keys(patch).length > 0) {
    await setConfigBulk(patch);
  }
}

/**
 * Aplica los resultados de una sincronización en una sola transacción IndexedDB.
 * Respeta la regla monotónica: si un asiento ya fue anulado localmente, no vuelve a activo.
 */
export async function applySyncResult({
  aceptados = [],
  cambios = [],
  server_seq,
  server_time,
  friends,
  incoming_requests,
  outgoing_requests,
  available_users,
}) {
  const db = await openDB();

  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_ASIENTOS, STORE_CONFIG], 'readwrite');
    const store = tx.objectStore(STORE_ASIENTOS);
    const cfgStore = tx.objectStore(STORE_CONFIG);
    const aceptadosSet = new Set(aceptados);
    const cambiosById = new Map(cambios.map((c) => [c.id, c]));

    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const existingById = new Map((allReq.result || []).map((r) => [r.id, r]));

      for (const id of aceptadosSet) {
        const local = existingById.get(id);
        if (local && !cambiosById.has(id)) {
          store.put({ ...local, dirty: 0 });
        }
      }

      for (const remote of cambios) {
        const local = existingById.get(remote.id);
        const localAnulado = Boolean(local && local.anulado);
        const remoteAnulado = Boolean(remote.anulado);
        const localUpd = (local && local.estado_updated_at) || '';
        const remoteUpd = remote.estado_updated_at || '';
        const keepLocalComp = Boolean(local && local.dirty && localUpd > remoteUpd);

        const merged = {
          ...remote,
          anulado: localAnulado || remoteAnulado,
          anulado_at: localAnulado && !remoteAnulado ? local.anulado_at : remote.anulado_at,
          anulado_por: localAnulado && !remoteAnulado ? local.anulado_por : remote.anulado_por,
          completado: keepLocalComp ? Boolean(local.completado) : Boolean(remote.completado),
          completado_at: keepLocalComp ? local.completado_at : remote.completado_at || null,
          estado_updated_at: keepLocalComp ? local.estado_updated_at : remote.estado_updated_at || null,
          dirty: (localAnulado && !remoteAnulado) || keepLocalComp ? 1 : 0,
        };
        store.put(merged);
      }

      if (typeof server_seq === 'number') {
        cfgStore.put({ key: 'last_server_seq', value: server_seq });
      }
      cfgStore.put({
        key: 'last_sync_at',
        value: server_time || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      });
      if (Array.isArray(friends)) cfgStore.put({ key: 'friends', value: friends });
      if (Array.isArray(incoming_requests)) cfgStore.put({ key: 'incoming_requests', value: incoming_requests });
      if (Array.isArray(outgoing_requests)) cfgStore.put({ key: 'outgoing_requests', value: outgoing_requests });
      if (Array.isArray(available_users)) cfgStore.put({ key: 'available_users', value: available_users });
    };

    allReq.onerror = () => reject(allReq.error);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function importAsientosBulk(list) {
  const db = await openDB();
  let imported = 0;

  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_ASIENTOS, 'readwrite');
    const store = tx.objectStore(STORE_ASIENTOS);

    const allReq = store.getAll();
    allReq.onsuccess = () => {
      const existing = new Map((allReq.result || []).map((r) => [r.id, r]));
      for (const item of list) {
        if (!item || !item.id || !item.acreedor || !item.deudor || !item.monto_centavos) continue;
        const prev = existing.get(item.id);
        if (!prev) {
          store.put({ ...item, anulado: Boolean(item.anulado), dirty: 1 });
          imported += 1;
        } else if (!prev.anulado && item.anulado) {
          store.put({
            ...prev,
            anulado: true,
            anulado_at: item.anulado_at || new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            anulado_por: item.anulado_por || item.creado_por,
            dirty: 1,
          });
          imported += 1;
        }
      }
    };

    allReq.onerror = () => reject(allReq.error);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  return imported;
}

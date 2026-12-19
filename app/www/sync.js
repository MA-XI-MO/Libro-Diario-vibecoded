// Motor de sincronización por eventos (CERO polling, timeout corto para cuidar batería)

import { applySyncResult, getAllConfig, getDirtyAsientos } from './db.js';

const SYNC_TIMEOUT_MS = 3200;
const MIN_AUTO_GAP_MS = 8000;

let inFlight = null;
let lastAutoAttemptAt = 0;
const listeners = new Set();

let currentState = {
  status: 'idle', // idle | syncing | synced | offline | error | unconfigured
  message: 'Sin configurar',
  pendingCount: 0,
  lastSyncAt: null,
};

function emit(patch) {
  currentState = { ...currentState, ...patch };
  for (const fn of listeners) {
    try {
      fn(currentState);
    } catch {
      // ignore listener errors
    }
  }
}

export function onSyncState(fn) {
  listeners.add(fn);
  fn(currentState);
  return () => listeners.delete(fn);
}

export function getSyncState() {
  return currentState;
}

export function cleanServerUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = SYNC_TIMEOUT_MS) {
  const controller = new AbortController();
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const err = new Error('Timeout');
      err.name = 'AbortError';
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([
      fetch(url, { ...options, signal: controller.signal }),
      timeoutPromise,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function refreshPendingCount() {
  const [dirty, cfg] = await Promise.all([getDirtyAsientos(), getAllConfig()]);
  const url = cleanServerUrl(cfg.server_url);
  let status = currentState.status;
  let message = currentState.message;

  if (!url) {
    status = 'unconfigured';
    message = dirty.length > 0 ? `${dirty.length} local(es) · sin servidor` : 'Modo local';
  } else if (status === 'idle' || status === 'unconfigured') {
    status = dirty.length > 0 ? 'offline' : 'synced';
    message = dirty.length > 0 ? `${dirty.length} pendiente(s)` : 'Al día';
  }

  emit({
    status,
    message,
    pendingCount: dirty.length,
    lastSyncAt: cfg.last_sync_at || null,
  });
  return dirty.length;
}

export async function testServerConnection(serverUrl) {
  const base = cleanServerUrl(serverUrl);
  if (!base) {
    return { ok: false, message: 'Ingresá una URL del servidor.' };
  }
  try {
    const res = await fetchWithTimeout(`${base}/api/health`, { method: 'GET' }, SYNC_TIMEOUT_MS);
    if (!res.ok) {
      return { ok: false, message: `El servidor respondió HTTP ${res.status}.` };
    }
    const data = await res.json();
    return {
      ok: true,
      message: `Conectado (${data.asientos_activos ?? data.asientos_total ?? 0} asientos activos).`,
      data,
    };
  } catch (err) {
    const isTimeout = err && err.name === 'AbortError';
    return {
      ok: false,
      message: isTimeout
        ? 'Tiempo agotado (¿la PC Linux está apagada o sin Tailscale?).'
        : 'No se pudo conectar al servidor.',
    };
  }
}

/**
 * Ejecuta UN único intento de sincronización con el servidor Linux.
 * reason: 'startup' | 'resume' | 'mutation' | 'online' | 'manual'
 */
export async function syncNow({ reason = 'manual', force = false } = {}) {
  if (inFlight) return inFlight;

  const isAuto = reason !== 'manual' && !force;
  const now = Date.now();
  if (isAuto && reason === 'resume' && now - lastAutoAttemptAt < MIN_AUTO_GAP_MS) {
    return { ok: false, skipped: true };
  }

  const run = (async () => {
    const cfg = await getAllConfig();
    const base = cleanServerUrl(cfg.server_url);
    const dirty = await getDirtyAsientos();

    if (!base) {
      emit({
        status: 'unconfigured',
        message: dirty.length > 0 ? `${dirty.length} local(es)` : 'Modo local',
        pendingCount: dirty.length,
        lastSyncAt: cfg.last_sync_at || null,
      });
      return { ok: false, unconfigured: true };
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      emit({
        status: 'offline',
        message: dirty.length > 0 ? `Sin red · ${dirty.length} pend.` : 'Sin red',
        pendingCount: dirty.length,
        lastSyncAt: cfg.last_sync_at || null,
      });
      return { ok: false, offline: true };
    }

    if (isAuto) {
      lastAutoAttemptAt = Date.now();
    }

    emit({
      status: 'syncing',
      message: 'Sincronizando...',
      pendingCount: dirty.length,
      lastSyncAt: cfg.last_sync_at || null,
    });

    const headers = { 'Content-Type': 'application/json' };
    if (cfg.sync_token) {
      headers['X-Sync-Token'] = cfg.sync_token;
    }

    const payload = {
      device_id: cfg.device_id,
      last_server_seq: cfg.last_server_seq || 0,
      asientos: dirty.map((a) => ({
        id: a.id,
        fecha: a.fecha,
        acreedor: a.acreedor,
        deudor: a.deudor,
        monto_centavos: a.monto_centavos,
        tipo: a.tipo,
        concepto: a.concepto || '',
        creado_por: a.creado_por,
        creado_at: a.creado_at,
        anulado: Boolean(a.anulado),
        anulado_at: a.anulado_at || null,
        anulado_por: a.anulado_por || null,
      })),
    };

    try {
      const res = await fetchWithTimeout(
        `${base}/api/sync`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
        },
        SYNC_TIMEOUT_MS
      );

      if (res.status === 401) {
        emit({
          status: 'error',
          message: 'Clave de grupo inválida',
          pendingCount: dirty.length,
        });
        return { ok: false, authError: true };
      }

      if (!res.ok) {
        emit({
          status: 'error',
          message: `Error servidor (${res.status})`,
          pendingCount: dirty.length,
        });
        return { ok: false, status: res.status };
      }

      const data = await res.json();
      await applySyncResult(data);
      const remaining = (await getDirtyAsientos()).length;

      emit({
        status: remaining > 0 ? 'offline' : 'synced',
        message: remaining > 0 ? `${remaining} pendiente(s)` : 'Al día',
        pendingCount: remaining,
        lastSyncAt: data.server_time || new Date().toISOString(),
      });

      return {
        ok: true,
        received: (data.cambios || []).length,
        sent: (data.aceptados || []).length,
      };
    } catch {
      // Servidor Linux apagado o fuera de alcance: falla silenciosamente sin reintentos
      emit({
        status: 'offline',
        message: dirty.length > 0 ? `PC apagada · ${dirty.length} pend.` : 'PC apagada',
        pendingCount: dirty.length,
      });
      return { ok: false, unreachable: true };
    }
  })();

  inFlight = run;
  try {
    return await run;
  } finally {
    inFlight = null;
  }
}

/**
 * Conecta los eventos pasivos del ciclo de vida (sin timers ni polling en segundo plano).
 */
export function attachEventSyncListeners(onDataUpdated) {
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState === 'visible') {
      const res = await syncNow({ reason: 'resume' });
      if (res && res.ok && onDataUpdated) onDataUpdated();
    }
  });

  window.addEventListener('online', async () => {
    const dirty = await getDirtyAsientos();
    if (dirty.length > 0) {
      const res = await syncNow({ reason: 'online' });
      if (res && res.ok && onDataUpdated) onDataUpdated();
    }
  });
}

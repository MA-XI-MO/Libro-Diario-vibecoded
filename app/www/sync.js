// Motor de sincronización por eventos (CERO polling, cliente nativo Android + timeout corto)

import { applySyncResult, getAllConfig, getDirtyAsientos } from './db.js';

const AUTO_SYNC_TIMEOUT_MS = 4500;
const MANUAL_SYNC_TIMEOUT_MS = 8500;
const MIN_AUTO_GAP_MS = 8000;

let inFlight = null;
let lastAutoAttemptAt = 0;
const listeners = new Set();

let currentState = {
  status: 'idle', // idle | syncing | synced | offline | error | unconfigured
  message: 'Sin configurar',
  pendingCount: 0,
  lastSyncAt: null,
  lastError: null,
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
  // tailscale serve escucha únicamente en HTTPS (puerto 443)
  if (/\.ts\.net(\/|$)/i.test(trimmed)) return `https://${trimmed}`;
  return `http://${trimmed}`;
}

function getNativeHttpPlugin() {
  if (typeof window === 'undefined') return null;
  const cap = window.Capacitor;
  if (
    cap &&
    typeof cap.isNativePlatform === 'function' &&
    cap.isNativePlatform() &&
    cap.Plugins &&
    cap.Plugins.CapacitorHttp &&
    typeof cap.Plugins.CapacitorHttp.request === 'function'
  ) {
    return cap.Plugins.CapacitorHttp;
  }
  return null;
}

function describeNetworkError(err, timeoutMs) {
  const raw = String((err && (err.message || err.errorMessage)) || err || '').trim();
  const lower = raw.toLowerCase();

  if ((err && err.name === 'AbortError') || lower.includes('timeout') || lower.includes('timed out')) {
    return `Tiempo agotado (${(timeoutMs / 1000).toFixed(1)}s). ¿PC apagada o Tailscale desconectado?`;
  }
  if (lower.includes('unknownhost') || lower.includes('unable to resolve host') || lower.includes('dns')) {
    return 'No se resolvió el dominio. Revisá que Tailscale esté encendido en este celular.';
  }
  if (lower.includes('ssl') || lower.includes('cert') || lower.includes('handshake')) {
    return `Error TLS/HTTPS: ${raw}`;
  }
  if (lower.includes('connect') || lower.includes('refused') || lower.includes('unreachable')) {
    return 'Conexión rechazada o sin ruta hacia la PC (¿PC apagada o Tailscale apagado?).';
  }
  return raw ? `Error de red: ${raw}` : 'No se pudo conectar al servidor.';
}

async function requestJsonWithTimeout(url, { method = 'GET', headers = {}, bodyObj = null } = {}, timeoutMs = AUTO_SYNC_TIMEOUT_MS) {
  const nativeHttp = getNativeHttpPlugin();

  if (nativeHttp) {
    let timer;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('Timeout');
        err.name = 'AbortError';
        reject(err);
      }, timeoutMs + 500);
    });

    const reqOpts = {
      url,
      method,
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs,
    };
    if (bodyObj !== null) {
      reqOpts.data = bodyObj;
    }

    try {
      const res = await Promise.race([nativeHttp.request(reqOpts), timeoutPromise]);
      const status = Number(res && res.status) || 0;
      let data = res ? res.data : null;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          // mantener string si no es JSON
        }
      }
      return {
        ok: status >= 200 && status < 300,
        status,
        data,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  // Navegador web estándar (PC o Chrome móvil)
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

  const fetchOpts = { method, headers, signal: controller.signal };
  if (bodyObj !== null) {
    fetchOpts.body = JSON.stringify(bodyObj);
  }

  try {
    const res = await Promise.race([fetch(url, fetchOpts), timeoutPromise]);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return {
      ok: res.ok,
      status: res.status,
      data,
    };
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

export async function testServerConnection(serverUrl, syncToken = '') {
  const base = cleanServerUrl(serverUrl);
  if (!base) {
    return { ok: false, message: 'Ingresá una URL del servidor.' };
  }
  const headers = {};
  if (syncToken && syncToken.trim()) {
    headers['X-Sync-Token'] = syncToken.trim();
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/health`,
      { method: 'GET', headers },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, message: 'Clave de grupo inválida.' };
    }
    if (!res.ok) {
      return { ok: false, message: `El servidor respondió HTTP ${res.status}.` };
    }
    const data = res.data || {};
    return {
      ok: true,
      message: `Conectado (${data.asientos_activos ?? data.asientos_total ?? 0} asientos activos).`,
      data,
    };
  } catch (err) {
    return {
      ok: false,
      message: describeNetworkError(err, MANUAL_SYNC_TIMEOUT_MS),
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
  const timeoutMs = isAuto ? AUTO_SYNC_TIMEOUT_MS : MANUAL_SYNC_TIMEOUT_MS;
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
        lastError: null,
      });
      return { ok: false, unconfigured: true };
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      emit({
        status: 'offline',
        message: dirty.length > 0 ? `Sin red · ${dirty.length} pend.` : 'Sin red',
        pendingCount: dirty.length,
        lastSyncAt: cfg.last_sync_at || null,
        lastError: 'El celular reporta que no tiene conexión a internet.',
      });
      return { ok: false, offline: true, errorDetail: 'Sin conexión a internet en el celular.' };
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
      const res = await requestJsonWithTimeout(
        `${base}/api/sync`,
        {
          method: 'POST',
          headers,
          bodyObj: payload,
        },
        timeoutMs
      );

      if (res.status === 401) {
        const detail = 'Clave de grupo inválida (HTTP 401).';
        emit({
          status: 'error',
          message: 'Clave de grupo inválida',
          pendingCount: dirty.length,
          lastError: detail,
        });
        return { ok: false, authError: true, errorDetail: detail };
      }

      if (!res.ok) {
        const detail = `El servidor respondió HTTP ${res.status}.`;
        emit({
          status: 'error',
          message: `Error servidor (${res.status})`,
          pendingCount: dirty.length,
          lastError: detail,
        });
        return { ok: false, status: res.status, errorDetail: detail };
      }

      const data = res.data || {};
      await applySyncResult(data);
      const remaining = (await getDirtyAsientos()).length;

      emit({
        status: remaining > 0 ? 'offline' : 'synced',
        message: remaining > 0 ? `${remaining} pendiente(s)` : 'Al día',
        pendingCount: remaining,
        lastSyncAt: data.server_time || new Date().toISOString(),
        lastError: null,
      });

      return {
        ok: true,
        received: (data.cambios || []).length,
        sent: (data.aceptados || []).length,
      };
    } catch (err) {
      const detail = describeNetworkError(err, timeoutMs);
      emit({
        status: 'offline',
        message: dirty.length > 0 ? `Sin conexión · ${dirty.length} pend.` : 'Sin conexión',
        pendingCount: dirty.length,
        lastError: detail,
      });
      return { ok: false, unreachable: true, errorDetail: detail };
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

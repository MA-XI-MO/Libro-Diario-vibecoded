// Motor de autenticación, amigos y sincronización por eventos (CERO polling, timeout corto)

import { applySyncResult, getAllConfig, getDirtyAsientos, saveFriendState } from './db.js';

const AUTO_SYNC_TIMEOUT_MS = 4500;
const MANUAL_SYNC_TIMEOUT_MS = 8500;
const MIN_AUTO_GAP_MS = 8000;

let inFlight = null;
let lastAutoAttemptAt = 0;
const listeners = new Set();

let currentState = {
  status: 'idle', // idle | syncing | synced | offline | error | unconfigured
  message: 'Sin sesión',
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
    return `Tiempo agotado (${(timeoutMs / 1000).toFixed(1)}s). ¿La PC Linux está apagada?`;
  }
  if (lower.includes('unknownhost') || lower.includes('unable to resolve host') || lower.includes('dns')) {
    return 'No se resolvió el dominio del servidor.';
  }
  if (lower.includes('ssl') || lower.includes('cert') || lower.includes('handshake')) {
    return `Error TLS/HTTPS: ${raw}`;
  }
  if (lower.includes('connect') || lower.includes('refused') || lower.includes('unreachable') || lower.includes('failed to fetch')) {
    return 'No se pudo conectar al servidor (¿PC Linux apagada?).';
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
      return { ok: status >= 200 && status < 300, status, data };
    } finally {
      clearTimeout(timer);
    }
  }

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
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

function authHeaders(token, extra = {}) {
  const headers = { ...extra };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

// --- Auth & Friends API ---

export async function loginWithServer(serverUrl, username, password) {
  const base = cleanServerUrl(serverUrl);
  if (!base) {
    return { ok: false, message: 'Ingresá la URL del servidor Linux.' };
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/auth/login`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        bodyObj: { username, password },
      },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, message: (res.data && res.data.detail) || 'Usuario o contraseña incorrectos.' };
    }
    if (!res.ok) {
      return { ok: false, message: (res.data && res.data.detail) || `Error del servidor (HTTP ${res.status}).` };
    }
    return { ok: true, data: res.data, serverUrl: base };
  } catch (err) {
    return { ok: false, message: describeNetworkError(err, MANUAL_SYNC_TIMEOUT_MS) };
  }
}

export async function logoutFromServer(serverUrlOverride = '', tokenOverride = '') {
  const cfg = await getAllConfig();
  const base = cleanServerUrl(serverUrlOverride || cfg.server_url);
  const token = tokenOverride || cfg.auth_token;
  if (!base || !token) return;
  try {
    await requestJsonWithTimeout(
      `${base}/api/auth/logout`,
      { method: 'POST', headers: authHeaders(token) },
      2500
    );
  } catch {
    // Si la PC está apagada, igual cerramos sesión localmente
  }
}

export async function fetchFriendsFromServer() {
  const cfg = await getAllConfig();
  const base = cleanServerUrl(cfg.server_url);
  if (!base || !cfg.auth_token) {
    return { ok: false, message: 'Iniciá sesión primero.' };
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/friends`,
      { method: 'GET', headers: authHeaders(cfg.auth_token) },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, authError: true, message: 'Sesión vencida. Volvé a iniciar sesión.' };
    }
    if (!res.ok) {
      return { ok: false, message: `Error del servidor (HTTP ${res.status}).` };
    }
    await saveFriendState(res.data);
    return { ok: true, data: res.data };
  } catch (err) {
    return { ok: false, unreachable: true, message: describeNetworkError(err, MANUAL_SYNC_TIMEOUT_MS) };
  }
}

export async function sendFriendRequestApi(targetUsername) {
  const cfg = await getAllConfig();
  const base = cleanServerUrl(cfg.server_url);
  if (!base || !cfg.auth_token) {
    return { ok: false, message: 'Iniciá sesión primero.' };
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/friends/request`,
      {
        method: 'POST',
        headers: authHeaders(cfg.auth_token, { 'Content-Type': 'application/json' }),
        bodyObj: { username: targetUsername },
      },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, authError: true, message: 'Sesión vencida. Volvé a iniciar sesión.' };
    }
    if (!res.ok) {
      return { ok: false, message: (res.data && res.data.detail) || `Error (HTTP ${res.status}).` };
    }
    await saveFriendState(res.data);
    return { ok: true, data: res.data };
  } catch (err) {
    return { ok: false, message: describeNetworkError(err, MANUAL_SYNC_TIMEOUT_MS) };
  }
}

export async function respondFriendRequestApi(requestId, action) {
  const cfg = await getAllConfig();
  const base = cleanServerUrl(cfg.server_url);
  if (!base || !cfg.auth_token) {
    return { ok: false, message: 'Iniciá sesión primero.' };
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/friends/respond`,
      {
        method: 'POST',
        headers: authHeaders(cfg.auth_token, { 'Content-Type': 'application/json' }),
        bodyObj: { request_id: requestId, action },
      },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, authError: true, message: 'Sesión vencida. Volvé a iniciar sesión.' };
    }
    if (!res.ok) {
      return { ok: false, message: (res.data && res.data.detail) || `Error (HTTP ${res.status}).` };
    }
    await saveFriendState(res.data);
    return { ok: true, data: res.data };
  } catch (err) {
    return { ok: false, message: describeNetworkError(err, MANUAL_SYNC_TIMEOUT_MS) };
  }
}

export async function removeFriendApi(username) {
  const cfg = await getAllConfig();
  const base = cleanServerUrl(cfg.server_url);
  if (!base || !cfg.auth_token) {
    return { ok: false, message: 'Iniciá sesión primero.' };
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/friends/${encodeURIComponent(username)}`,
      { method: 'DELETE', headers: authHeaders(cfg.auth_token) },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, authError: true, message: 'Sesión vencida. Volvé a iniciar sesión.' };
    }
    if (!res.ok) {
      return { ok: false, message: `Error (HTTP ${res.status}).` };
    }
    await saveFriendState(res.data);
    return { ok: true, data: res.data };
  } catch (err) {
    return { ok: false, message: describeNetworkError(err, MANUAL_SYNC_TIMEOUT_MS) };
  }
}

// --- Sync ---

export async function refreshPendingCount() {
  const [dirty, cfg] = await Promise.all([getDirtyAsientos(), getAllConfig()]);
  const url = cleanServerUrl(cfg.server_url);
  let status = currentState.status;
  let message = currentState.message;

  if (!url || !cfg.auth_token) {
    status = 'unconfigured';
    message = 'Sin sesión';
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
  const cfg = await getAllConfig();
  const base = cleanServerUrl(serverUrl || cfg.server_url);
  if (!base) {
    return { ok: false, message: 'Ingresá una URL del servidor.' };
  }
  try {
    const res = await requestJsonWithTimeout(
      `${base}/api/health`,
      { method: 'GET', headers: authHeaders(cfg.auth_token) },
      MANUAL_SYNC_TIMEOUT_MS
    );
    if (res.status === 401) {
      return { ok: false, authError: true, message: 'Sesión inválida o expirada. Volvé a iniciar sesión.' };
    }
    if (!res.ok) {
      return { ok: false, message: `El servidor respondió HTTP ${res.status}.` };
    }
    const data = res.data || {};
    return {
      ok: true,
      message: `Conectado como ${data.username || cfg.my_name} (${data.asientos_activos ?? 0} asientos).`,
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

    if (!base || !cfg.auth_token) {
      emit({
        status: 'unconfigured',
        message: 'Sin sesión',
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
        lastError: 'El dispositivo no tiene conexión a internet.',
      });
      return { ok: false, offline: true, errorDetail: 'Sin conexión a internet.' };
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
        completado: Boolean(a.completado),
        completado_at: a.completado_at || null,
        estado_updated_at: a.estado_updated_at || null,
      })),
    };

    try {
      const res = await requestJsonWithTimeout(
        `${base}/api/sync`,
        {
          method: 'POST',
          headers: authHeaders(cfg.auth_token, { 'Content-Type': 'application/json' }),
          bodyObj: payload,
        },
        timeoutMs
      );

      if (res.status === 401) {
        const detail = 'Sesión vencida o revocada. Volvé a iniciar sesión en Ajustes.';
        emit({
          status: 'error',
          message: 'Sesión vencida',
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
        rejected: (data.rechazados || []).length,
      };
    } catch (err) {
      const detail = describeNetworkError(err, timeoutMs);
      emit({
        status: 'offline',
        message: dirty.length > 0 ? `PC apagada · ${dirty.length} pend.` : 'PC apagada',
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

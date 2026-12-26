import {
  anularLocalAsiento,
  clearSessionAndData,
  generateUUID,
  getAllAsientos,
  getAllConfig,
  getDirtyAsientos,
  importAsientosBulk,
  purgeExpiredCompletedLocal,
  saveLocalAsiento,
  setConfig,
  setConfigBulk,
  toggleCompletadoLocal,
} from './db.js';
import {
  computeMySummary,
  formatMoney,
  formatShortDate,
  listKnownPeople,
  nameKey,
  normalizeName,
  parseMontoToCentavos,
  splitPagosDeudas,
  todayLocalISO,
} from './ledger.js';
import {
  attachEventSyncListeners,
  cleanServerUrl,
  fetchFriendsFromServer,
  getSyncState,
  loginWithServer,
  logoutFromServer,
  onSyncState,
  refreshPendingCount,
  removeFriendApi,
  respondFriendRequestApi,
  sendFriendRequestApi,
  syncNow,
  testServerConnection,
} from './sync.js';

const DEFAULT_SERVER_URL = 'https://maximo-hplaptop15ef2xxx.tailc71d5b.ts.net';

const VIEW_TITLES = {
  principal: 'Principal',
  pagos: 'Pagos / Deudas',
  amigos: 'Agregar Amigos',
  config: 'Configuración',
};

const state = {
  config: {
    friends: [],
    incoming_requests: [],
    outgoing_requests: [],
    available_users: [],
  },
  asientos: [],
  activeView: 'principal',
  mobilePdTab: 'pagos', // 'pagos' | 'deudas'
  filterMode: 'mine',
  friendSearch: '',
  formDir: 'haber',
  formTipo: 'prestamo',
  selectedAsientoId: null,
};

const $ = (id) => document.getElementById(id);
const els = {
  mobileViewTitle: $('mobile-view-title'),
  headerUser: $('header-user'),
  desktopUserLabel: $('desktop-user-label'),
  syncPill: $('btn-sync-pill'),
  syncPillText: $('sync-pill-text'),
  syncDesktopBtn: $('btn-sync-desktop'),
  syncDesktopText: $('sync-desktop-text'),
  btnTileSync: $('btn-tile-sync'),
  btnHomeNew: $('btn-home-new'),
  btnPagosNew: $('btn-pagos-new'),
  heroHaber: $('hero-haber'),
  heroDebe: $('hero-debe'),
  saldosCount: $('saldos-count'),
  personList: $('person-list'),
  filterPerson: $('filter-person'),
  pdSheets: $('pd-sheets'),
  pdFootnote: $('pd-footnote'),
  pagosList: $('pagos-list'),
  deudasList: $('deudas-list'),
  totalPagosBadge: $('total-pagos-badge'),
  totalDeudasBadge: $('total-deudas-badge'),
  navFriendsBadge: $('nav-friends-badge'),
  topFriendsBadge: $('top-friends-badge'),
  tileFriendsBadge: $('tile-friends-badge'),
  incomingCountPill: $('incoming-count-pill'),
  incomingList: $('incoming-requests-list'),
  cardOutgoing: $('card-outgoing-requests'),
  outgoingList: $('outgoing-requests-list'),
  formFriendReq: $('form-friend-request'),
  inpFriendUsername: $('inp-friend-username'),
  btnRefreshFriends: $('btn-refresh-friends'),
  availableUsersWrap: $('available-users-wrap'),
  friendsCount: $('friends-count'),
  friendsList: $('friends-list'),
  cfgName: $('cfg-name'),
  cfgServer: $('cfg-server'),
  syncInfoBox: $('sync-info-box'),
  formSettings: $('form-settings'),
  btnTestServer: $('btn-test-server'),
  btnSyncManual: $('btn-sync-manual'),
  btnResyncFull: $('btn-resync-full'),
  btnExport: $('btn-export'),
  btnImport: $('btn-import'),
  btnLogout: $('btn-logout'),
  inputImportFile: $('input-import-file'),
  btnFab: $('btn-fab'),
  modalNew: $('modal-new'),
  btnCloseNew: $('btn-close-new'),
  noFriendsWarning: $('no-friends-warning'),
  btnGotoFriends: $('btn-goto-friends'),
  formAsiento: $('form-asiento'),
  dirToggle: $('dir-toggle'),
  tipoToggle: $('tipo-toggle'),
  lblPersona: $('lbl-persona'),
  inpPersona: $('inp-persona'),
  quickPeopleChips: $('quick-people-chips'),
  inpMonto: $('inp-monto'),
  inpConcepto: $('inp-concepto'),
  inpFecha: $('inp-fecha'),
  modalDetail: $('modal-detail'),
  btnCloseDetail: $('btn-close-detail'),
  detailList: $('detail-list'),
  btnToggleDetailComplete: $('btn-toggle-detail-complete'),
  btnAnularAsiento: $('btn-anular-asiento'),
  loginScreen: $('login-screen'),
  formLogin: $('form-login'),
  loginUser: $('login-user'),
  loginPass: $('login-pass'),
  loginServer: $('login-server'),
  loginError: $('login-error'),
  btnLoginSubmit: $('btn-login-submit'),
  toast: $('toast'),
};

let toastTimer = null;
function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2800);
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatDateTime(iso) {
  if (!iso) return 'Nunca';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-AR', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function detectDefaultServerUrl() {
  const isNative = Boolean(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  const isLocalHost = !isNative && /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
  return isLocalHost ? window.location.origin : DEFAULT_SERVER_URL;
}

async function reloadData() {
  await purgeExpiredCompletedLocal();
  const [config, asientos] = await Promise.all([getAllConfig(), getAllAsientos()]);
  state.config = config;
  state.asientos = asientos;
  await refreshPendingCount();
  renderAll();
}

function showLoginScreen(errorMsg = '') {
  els.loginServer.value = state.config.server_url || detectDefaultServerUrl();
  els.loginError.textContent = errorMsg;
  els.loginPass.value = '';
  els.loginScreen.classList.add('open');
  setTimeout(() => els.loginUser.focus(), 60);
}

function hideLoginScreen() {
  els.loginScreen.classList.remove('open');
  els.loginError.textContent = '';
}

function switchView(viewName) {
  if (!VIEW_TITLES[viewName]) return;
  state.activeView = viewName;

  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${viewName}`);
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    if (btn.classList.contains('nav-item') || btn.classList.contains('top-nav-btn') || btn.classList.contains('top-brand')) {
      btn.classList.toggle('active', btn.dataset.view === viewName);
    }
  });

  els.mobileViewTitle.textContent =
    viewName === 'principal' && state.config.my_name
      ? `Principal · ${state.config.my_name}`
      : VIEW_TITLES[viewName];
  els.btnFab.classList.toggle('hidden', viewName === 'config' || viewName === 'amigos');
  if (els.pdFootnote) {
    els.pdFootnote.classList.toggle('hidden', viewName !== 'pagos');
  }

  if (viewName === 'amigos' && state.config.auth_token) {
    refreshFriendsSilently();
  }
}

function renderAll() {
  const myName = state.config.my_name || '';
  els.headerUser.textContent = myName ? `Sesión activa` : 'Iniciá sesión';
  els.desktopUserLabel.textContent = myName || '';
  els.desktopUserLabel.classList.toggle('hidden', !myName);
  if (state.activeView === 'principal') {
    els.mobileViewTitle.textContent = myName ? `Principal · ${myName}` : 'Principal';
  }

  renderPrincipal(myName);
  renderFilterOptions(myName);
  renderPagosDeudas(myName);
  renderFriends();
  renderSettings();
}

function renderPrincipal(myName) {
  const summary = computeMySummary(state.asientos, myName);

  els.heroHaber.textContent = `+ ${formatMoney(summary.meDebenNeto)}`;
  els.heroDebe.textContent = `- ${formatMoney(summary.deboNeto)}`;
  els.saldosCount.textContent = String(summary.personas.length);

  if (summary.personas.length === 0) {
    const friendsCount = (state.config.friends || []).length;
    const hint =
      friendsCount === 0
        ? 'Primero agregá a tu amigo en la sección <strong>Amigos</strong>.'
        : 'Tocá <strong>+ Nuevo movimiento</strong> para anotar un pago o deuda.';
    els.personList.innerHTML = `
      <div class="paper-box empty-state">
        <strong>Sin saldos pendientes</strong>
        <p>${hint}</p>
      </div>
    `;
    return;
  }

  const friendsKeySet = new Set((state.config.friends || []).map((f) => nameKey(f)));

  els.personList.innerHTML = summary.personas
    .map((p) => {
      let badgeClass = 'zero';
      let badgeText = 'A mano';
      if (p.neto > 0) {
        badgeClass = 'pos';
        badgeText = `Te debe ${formatMoney(p.neto)}`;
      } else if (p.neto < 0) {
        badgeClass = 'neg';
        badgeText = `Le debés ${formatMoney(-p.neto)}`;
      }

      const canSaldar = p.neto !== 0 && friendsKeySet.has(p.key);
      const saldarBtn = canSaldar
        ? `<button class="btn-mini" type="button" data-action="saldar" data-person="${escapeHtml(p.nombre)}" data-neto="${p.neto}">Saldar</button>`
        : '';

      return `
        <div class="person-card">
          <button class="person-card-main" type="button" data-action="open-person" data-key="${escapeHtml(p.key)}">
            <div class="person-name">${escapeHtml(p.nombre)}</div>
            <div class="person-meta">${p.movimientos} pend. · Pagos: ${formatMoney(p.haber)} · Deudas: ${formatMoney(p.debe)}</div>
          </button>
          <div class="person-right">
            <span class="saldo-badge mono-num ${badgeClass}">${badgeText}</span>
            ${saldarBtn}
          </div>
        </div>
      `;
    })
    .join('');
}

function renderFilterOptions(myName) {
  const friends = state.config.friends || [];
  const fromHistory = listKnownPeople(state.asientos, myName);
  const seen = new Map();
  for (const name of [...friends, ...fromHistory]) {
    const k = nameKey(name);
    if (k && !seen.has(k)) seen.set(k, name);
  }
  const people = Array.from(seen.values()).sort((a, b) =>
    a.localeCompare(b, 'es', { sensitivity: 'base' })
  );

  const prev = state.filterMode;
  const opts = [
    `<option value="mine">Todos mis amigos</option>`,
    ...people.map(
      (name) => `<option value="person:${escapeHtml(nameKey(name))}">Con ${escapeHtml(name)}</option>`
    ),
  ];

  els.filterPerson.innerHTML = opts.join('');
  if ([...els.filterPerson.options].some((o) => o.value === prev)) {
    els.filterPerson.value = prev;
  } else {
    state.filterMode = 'mine';
    els.filterPerson.value = 'mine';
  }
}

function renderPdRows(items, isPago) {
  if (items.length === 0) {
    return `
      <div class="empty-state">
        <strong>${isPago ? 'Sin pagos registrados' : 'Sin deudas registradas'}</strong>
        <p>${isPago ? 'Anotá lo que te deben con el botón +.' : 'No tenés deudas pendientes en esta hoja.'}</p>
      </div>
    `;
  }

  return items
    .map(({ asiento: a, contraparte }) => {
      const done = Boolean(a.completado);
      const conceptText = a.concepto || (a.tipo === 'pago' ? 'Pago' : 'Préstamo');
      const amountStr = isPago
        ? `+ ${formatMoney(a.monto_centavos)}`
        : `- ${formatMoney(a.monto_centavos)}`;
      const amountClass = isPago ? 'text-haber' : 'text-debe';

      const statusBadge = done
        ? '<span class="status-pill done">Completo</span>'
        : '<span class="status-pill pending">Sin completar</span>';
      const dirtyBadge = a.dirty ? '<span class="status-pill dirty">Pend. sync</span>' : '';

      return `
        <div class="pd-row ${done ? 'completed' : ''}" data-toggle-id="${escapeHtml(a.id)}" role="button" tabindex="0">
          <span class="pd-check" aria-hidden="true">${done ? '✓' : ''}</span>
          <div class="pd-main">
            <div class="pd-concepto">${escapeHtml(conceptText)}</div>
            <div class="pd-sub">
              <strong>${escapeHtml(contraparte)}</strong>
              <span>· ${escapeHtml(formatShortDate(a.fecha))}</span>
              ${dirtyBadge}
            </div>
          </div>
          <div class="pd-right">
            <span class="pd-amount mono-num ${amountClass}">${amountStr}</span>
            <div class="pd-badges">
              ${statusBadge}
              <button type="button" class="btn-info-mini" data-detail-id="${escapeHtml(a.id)}" title="Ver detalle o anular">i</button>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderPagosDeudas(myName) {
  const { pagos, deudas, totalPagos, totalDeudas } = splitPagosDeudas(
    state.asientos,
    myName,
    state.filterMode
  );

  els.totalPagosBadge.textContent = `+ ${formatMoney(totalPagos)}`;
  els.totalDeudasBadge.textContent = `- ${formatMoney(totalDeudas)}`;
  els.pagosList.innerHTML = renderPdRows(pagos, true);
  els.deudasList.innerHTML = renderPdRows(deudas, false);
  els.pdSheets.dataset.mobileTab = state.mobilePdTab;
}

function renderFriends() {
  const friends = state.config.friends || [];
  const incoming = state.config.incoming_requests || [];
  const outgoing = state.config.outgoing_requests || [];
  const available = state.config.available_users || [];
  const q = state.friendSearch.trim().toLowerCase();

  // Badges de notificaciones de solicitudes entrantes
  const badgeEls = [els.navFriendsBadge, els.topFriendsBadge, els.tileFriendsBadge];
  for (const b of badgeEls) {
    if (!b) continue;
    if (incoming.length > 0) {
      b.textContent = String(incoming.length);
      b.classList.remove('hidden');
    } else {
      b.classList.add('hidden');
    }
  }
  els.incomingCountPill.textContent = String(incoming.length);

  // Usuarios disponibles filtrados por la barra de búsqueda
  const filteredAvailable = q
    ? available.filter((u) => u.toLowerCase().includes(q))
    : available;

  if (filteredAvailable.length > 0) {
    els.availableUsersWrap.innerHTML = `
      <div class="field-hint" style="margin-bottom: 6px;">Usuarios disponibles en el servidor (tocá para enviar solicitud):</div>
      <div class="chips">
        ${filteredAvailable
          .map(
            (u) =>
              `<button type="button" class="chip" data-quick-add="${escapeHtml(u)}">+ ${escapeHtml(u)}</button>`
          )
          .join('')}
      </div>
    `;
  } else {
    els.availableUsersWrap.innerHTML = '';
  }

  // Lista de Amigos (Hoja izquierda)
  const filteredFriends = q
    ? friends.filter((f) => f.toLowerCase().includes(q))
    : friends;

  els.friendsCount.textContent = String(friends.length);
  if (filteredFriends.length === 0) {
    els.friendsList.innerHTML = `<div class="empty-state" style="padding: 16px 8px;"><strong>${
      friends.length === 0 ? 'Sin amigos todavía' : 'Sin coincidencias'
    }</strong><p>${
      friends.length === 0 ? 'Buscá a tu amigo arriba para enviarle una solicitud.' : 'Probá con otro nombre.'
    }</p></div>`;
  } else {
    els.friendsList.innerHTML = filteredFriends
      .map(
        (name) => `
        <div class="friend-row">
          <button type="button" data-view-friend="${escapeHtml(nameKey(name))}" style="text-align:left; font-weight:800; padding:0;">
            ${escapeHtml(name)}
          </button>
          <div class="friend-actions">
            <button type="button" class="btn-mini" data-view-friend="${escapeHtml(nameKey(name))}">Ver pagos</button>
            <button type="button" class="btn-trash" data-remove-friend="${escapeHtml(name)}" title="Eliminar amigo" aria-label="Eliminar amigo">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>
            </button>
          </div>
        </div>
      `
      )
      .join('');
  }

  // Solicitudes recibidas (Hoja derecha)
  if (incoming.length === 0) {
    els.incomingList.innerHTML = `<div class="empty-state" style="padding: 16px 8px;"><strong>Sin solicitudes pendientes</strong><p>Cuando alguien te envíe una solicitud aparecerá acá.</p></div>`;
  } else {
    els.incomingList.innerHTML = incoming
      .map(
        (req) => `
        <div class="friend-row">
          <strong>${escapeHtml(req.username)}</strong>
          <div class="friend-actions">
            <button type="button" class="btn-accept" data-accept="${req.request_id}">Aceptar ✓</button>
            <button type="button" class="btn-reject" data-reject="${req.request_id}">Rechazar ✕</button>
          </div>
        </div>
      `
      )
      .join('');
  }

  // Solicitudes enviadas
  els.cardOutgoing.classList.toggle('hidden', outgoing.length === 0);
  els.outgoingList.innerHTML = outgoing
    .map(
      (req) => `
      <div class="friend-row">
        <div>
          <strong>${escapeHtml(req.username)}</strong>
          <div class="text-muted" style="font-size: 0.77rem;">Esperando respuesta...</div>
        </div>
        <button type="button" class="btn-reject" data-remove-friend="${escapeHtml(req.username)}">Cancelar</button>
      </div>
    `
    )
    .join('');
}

function renderSyncInfoBox() {
  const dirtyCount = state.asientos.filter((a) => a.dirty).length;
  const totalCount = state.asientos.length;
  const syncSt = getSyncState();
  const errorLine = syncSt.lastError
    ? `<div class="text-debe" style="margin-top: 6px;"><strong>Último error:</strong> ${escapeHtml(syncSt.lastError)}</div>`
    : '';
  els.syncInfoBox.innerHTML = `
    <div><strong>Movimientos locales:</strong> ${totalCount} (${dirtyCount} pendiente(s) de subir)</div>
    <div><strong>Amigos sincronizados:</strong> ${(state.config.friends || []).length}</div>
    <div><strong>Última sincronización:</strong> ${escapeHtml(formatDateTime(state.config.last_sync_at))}</div>
    <div><strong>Secuencia servidor:</strong> #${state.config.last_server_seq || 0}</div>
    ${errorLine}
  `;
}

function renderSettings() {
  els.cfgName.value = state.config.my_name || '';
  els.cfgServer.value = state.config.server_url || '';
  renderSyncInfoBox();
}

// Modal: Nuevo movimiento (solo amigos confirmados)
function setFormDirection(dir) {
  state.formDir = dir;
  els.dirToggle.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.dir === dir);
  });
  updatePersonaLabel();
}

function setFormTipo(tipo) {
  state.formTipo = tipo;
  els.tipoToggle.querySelectorAll('.seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tipo === tipo);
  });
  updatePersonaLabel();
}

function updatePersonaLabel() {
  if (state.formDir === 'haber') {
    els.lblPersona.textContent = '¿A qué amigo le pagaste?';
  } else {
    els.lblPersona.textContent = '¿Qué amigo te pagó?';
  }
}

function openNewModal({ dir = 'haber', tipo = 'prestamo', persona = '', monto = '', concepto = '' } = {}) {
  const friends = state.config.friends || [];
  const hasFriends = friends.length > 0;

  els.noFriendsWarning.classList.toggle('hidden', hasFriends);
  els.formAsiento.classList.toggle('hidden', !hasFriends);

  if (hasFriends) {
    els.inpPersona.innerHTML = friends
      .map((f) => `<option value="${escapeHtml(f)}">${escapeHtml(f)}</option>`)
      .join('');

    els.quickPeopleChips.innerHTML =
      friends.length > 1
        ? friends
            .slice(0, 6)
            .map((f) => `<button type="button" class="chip" data-pick="${escapeHtml(f)}">${escapeHtml(f)}</button>`)
            .join('')
        : '';

    if (persona) {
      const match = friends.find((f) => nameKey(f) === nameKey(persona));
      if (match) els.inpPersona.value = match;
    }

    setFormDirection(dir);
    setFormTipo(tipo);
    els.inpMonto.value = monto;
    els.inpConcepto.value = concepto;
    els.inpFecha.value = todayLocalISO();
  }

  els.modalNew.classList.add('open');
  if (hasFriends) {
    setTimeout(() => els.inpMonto.focus(), 60);
  }
}

function closeNewModal() {
  els.modalNew.classList.remove('open');
}

// Modal: Detalle
function openDetailModal(id) {
  const a = state.asientos.find((x) => x.id === id);
  if (!a) return;
  state.selectedAsientoId = id;

  const rows = [
    ['Fecha', a.fecha],
    ['Tipo', a.tipo === 'pago' ? 'Pagar' : 'Prestar'],
    ['Acreedor (cobrar)', a.acreedor],
    ['Deudor (debe)', a.deudor],
    ['Monto', formatMoney(a.monto_centavos)],
    ['Concepto', a.concepto || '—'],
    ['Estado', a.completado ? 'Completo (se borra en 24h)' : 'Sin completar'],
    ['Cargado por', a.creado_por],
    ['Sincronización', a.dirty ? 'Pendiente de subir' : 'Sincronizado'],
  ];

  if (a.completado && a.completado_at) {
    rows.push(['Completado el', formatDateTime(a.completado_at)]);
  }

  els.detailList.innerHTML = rows
    .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`)
    .join('');

  els.btnToggleDetailComplete.textContent = a.completado ? 'Marcar sin completar' : 'Marcar completo';
  els.btnAnularAsiento.classList.toggle('hidden', Boolean(a.anulado));
  els.modalDetail.classList.add('open');
}

function closeDetailModal() {
  els.modalDetail.classList.remove('open');
  state.selectedAsientoId = null;
}

// Marcar/desmarcar casilla de completo al tocar el nombre del pago o deuda
async function handleToggleComplete(id) {
  const updated = await toggleCompletadoLocal(id);
  if (!updated) return;
  await reloadData();
  showToast(
    updated.completado
      ? 'Marcado como completo (se borra en 24h)'
      : 'Marcado como sin completar'
  );
  const res = await syncNow({ reason: 'mutation' });
  if (res && res.ok) await reloadData();
}

// Acciones de amigos
async function refreshFriendsSilently() {
  const res = await fetchFriendsFromServer();
  if (res.ok) {
    await reloadData();
  } else if (res.authError) {
    showToast(res.message);
  }
}

async function handleSendFriendRequest(targetName) {
  const clean = normalizeName(targetName);
  if (!clean) return;
  showToast(`Enviando solicitud a ${clean}...`);
  const res = await sendFriendRequestApi(clean);
  if (!res.ok) {
    showToast(res.message);
    return;
  }
  els.inpFriendUsername.value = '';
  state.friendSearch = '';
  await reloadData();
  const status = res.data && res.data.status;
  if (status === 'accepted') {
    showToast(`¡Ya sos amigo de ${res.data.username}!`);
  } else if (status === 'already_friends') {
    showToast(`${res.data.username} ya está en tus amigos.`);
  } else if (status === 'already_pending') {
    showToast(`Ya tenías una solicitud pendiente con ${res.data.username}.`);
  } else {
    showToast(`Solicitud enviada a ${res.data.username}.`);
  }
}

// Navegación global (escritorio + móvil + botones internos con data-view)
document.addEventListener('click', (e) => {
  const navBtn = e.target.closest('[data-view]');
  if (navBtn) {
    switchView(navBtn.dataset.view);
  }
});

// Toggle móvil Pagos | Deudas
document.querySelectorAll('.pd-tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.mobilePdTab = tab.dataset.pd;
    document.querySelectorAll('.pd-tab').forEach((t) => {
      t.classList.toggle('active', t.dataset.pd === state.mobilePdTab);
    });
    els.pdSheets.dataset.mobileTab = state.mobilePdTab;
  });
});

// Clic en filas de Pagos o Deudas (regla: tocar el nombre marca la casilla; botón "i" abre detalle)
function handlePdListClick(e) {
  const infoBtn = e.target.closest('[data-detail-id]');
  if (infoBtn) {
    e.stopPropagation();
    openDetailModal(infoBtn.dataset.detailId);
    return;
  }
  const row = e.target.closest('[data-toggle-id]');
  if (row) {
    handleToggleComplete(row.dataset.toggleId);
  }
}

els.pagosList.addEventListener('click', handlePdListClick);
els.deudasList.addEventListener('click', handlePdListClick);

// Modales y FAB
els.btnFab.addEventListener('click', () => openNewModal());
els.btnHomeNew.addEventListener('click', () => openNewModal());
els.btnPagosNew.addEventListener('click', () => openNewModal());
els.btnCloseNew.addEventListener('click', closeNewModal);
els.modalNew.addEventListener('click', (e) => {
  if (e.target === els.modalNew) closeNewModal();
});

els.btnGotoFriends.addEventListener('click', () => {
  closeNewModal();
  switchView('amigos');
});

els.btnCloseDetail.addEventListener('click', closeDetailModal);
els.modalDetail.addEventListener('click', (e) => {
  if (e.target === els.modalDetail) closeDetailModal();
});

els.btnToggleDetailComplete.addEventListener('click', async () => {
  if (!state.selectedAsientoId) return;
  const id = state.selectedAsientoId;
  closeDetailModal();
  await handleToggleComplete(id);
});

els.dirToggle.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-dir]');
  if (btn) setFormDirection(btn.dataset.dir);
});

els.tipoToggle.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-tipo]');
  if (btn) setFormTipo(btn.dataset.tipo);
});

els.quickPeopleChips.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-pick]');
  if (btn) {
    els.inpPersona.value = btn.dataset.pick;
    els.inpMonto.focus();
  }
});

// Saldos en Principal
els.personList.addEventListener('click', (e) => {
  const saldarBtn = e.target.closest('[data-action="saldar"]');
  if (saldarBtn) {
    const person = saldarBtn.dataset.person;
    const neto = Number(saldarBtn.dataset.neto);
    const montoStr = (Math.abs(neto) / 100).toString();
    openNewModal({
      dir: neto > 0 ? 'debe' : 'haber',
      tipo: 'pago',
      persona: person,
      monto: montoStr,
      concepto: 'Saldar cuenta',
    });
    return;
  }

  const openBtn = e.target.closest('[data-action="open-person"]');
  if (openBtn) {
    state.filterMode = `person:${openBtn.dataset.key}`;
    switchView('pagos');
    renderFilterOptions(state.config.my_name || '');
    renderPagosDeudas(state.config.my_name || '');
  }
});

els.filterPerson.addEventListener('change', () => {
  state.filterMode = els.filterPerson.value;
  renderPagosDeudas(state.config.my_name || '');
});

// Eventos Amigos
els.inpFriendUsername.addEventListener('input', () => {
  state.friendSearch = els.inpFriendUsername.value;
  renderFriends();
});

els.formFriendReq.addEventListener('submit', async (e) => {
  e.preventDefault();
  await handleSendFriendRequest(els.inpFriendUsername.value);
});

els.btnRefreshFriends.addEventListener('click', async () => {
  showToast('Actualizando lista...');
  const res = await fetchFriendsFromServer();
  await reloadData();
  showToast(res.ok ? 'Lista actualizada' : res.message);
});

els.availableUsersWrap.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-quick-add]');
  if (btn) await handleSendFriendRequest(btn.dataset.quickAdd);
});

els.incomingList.addEventListener('click', async (e) => {
  const acceptBtn = e.target.closest('[data-accept]');
  const rejectBtn = e.target.closest('[data-reject]');
  if (!acceptBtn && !rejectBtn) return;

  const requestId = Number((acceptBtn || rejectBtn).dataset.accept || (acceptBtn || rejectBtn).dataset.reject);
  const action = acceptBtn ? 'accept' : 'reject';
  const res = await respondFriendRequestApi(requestId, action);
  if (!res.ok) {
    showToast(res.message);
    return;
  }
  await reloadData();
  showToast(action === 'accept' ? `Ahora sos amigo de ${res.data.username}` : 'Solicitud rechazada');
  if (action === 'accept') {
    const syncRes = await syncNow({ reason: 'mutation' });
    if (syncRes && syncRes.ok) await reloadData();
  }
});

async function handleFriendsListClick(e) {
  const viewBtn = e.target.closest('[data-view-friend]');
  if (viewBtn) {
    state.filterMode = `person:${viewBtn.dataset.viewFriend}`;
    switchView('pagos');
    renderFilterOptions(state.config.my_name || '');
    renderPagosDeudas(state.config.my_name || '');
    return;
  }

  const rmBtn = e.target.closest('[data-remove-friend]');
  if (rmBtn) {
    const name = rmBtn.dataset.removeFriend;
    if (!window.confirm(`¿Eliminar o cancelar relación con ${name}?`)) return;
    const res = await removeFriendApi(name);
    if (!res.ok) {
      showToast(res.message);
      return;
    }
    await reloadData();
    showToast(`Relación con ${name} eliminada`);
  }
}

els.friendsList.addEventListener('click', handleFriendsListClick);
els.outgoingList.addEventListener('click', handleFriendsListClick);

// Guardar nuevo asiento
els.formAsiento.addEventListener('submit', async (e) => {
  e.preventDefault();
  const myName = normalizeName(state.config.my_name);
  const otherName = normalizeName(els.inpPersona.value);
  const montoCentavos = parseMontoToCentavos(els.inpMonto.value);
  const concepto = normalizeName(els.inpConcepto.value);
  const fecha = els.inpFecha.value || todayLocalISO();

  const isFriend = (state.config.friends || []).some((f) => nameKey(f) === nameKey(otherName));
  if (!isFriend) {
    showToast('Solo podés cargar movimientos con tus amigos confirmados.');
    return;
  }
  if (montoCentavos <= 0) {
    showToast('Ingresá un monto mayor a 0.');
    return;
  }

  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const asiento = {
    id: generateUUID(),
    fecha,
    acreedor: state.formDir === 'haber' ? myName : otherName,
    deudor: state.formDir === 'haber' ? otherName : myName,
    monto_centavos: montoCentavos,
    tipo: state.formTipo,
    concepto,
    creado_por: myName,
    creado_at: nowIso,
    anulado: false,
    anulado_at: null,
    anulado_por: null,
    completado: false,
    completado_at: null,
    estado_updated_at: nowIso,
  };

  await saveLocalAsiento(asiento);
  closeNewModal();
  await reloadData();
  showToast('Movimiento guardado');

  const res = await syncNow({ reason: 'mutation' });
  if (res && res.ok) await reloadData();
});

els.btnAnularAsiento.addEventListener('click', async () => {
  if (!state.selectedAsientoId) return;
  if (!window.confirm('¿Anular este movimiento definitivamente?')) return;

  await anularLocalAsiento(state.selectedAsientoId, state.config.my_name || 'Usuario');
  closeDetailModal();
  await reloadData();
  showToast('Movimiento anulado');

  const res = await syncNow({ reason: 'mutation' });
  if (res && res.ok) await reloadData();
});

// Configuración y Sync
els.formSettings.addEventListener('submit', async (e) => {
  e.preventDefault();
  const url = cleanServerUrl(els.cfgServer.value);
  if (!url) {
    showToast('Ingresá una URL válida.');
    return;
  }
  await setConfig('server_url', url);
  await reloadData();
  showToast('URL del servidor guardada');

  const res = await syncNow({ reason: 'manual', force: true });
  if (res && res.ok) await reloadData();
});

els.btnTestServer.addEventListener('click', async () => {
  const url = cleanServerUrl(els.cfgServer.value);
  showToast('Probando conexión...');
  const res = await testServerConnection(url);
  showToast(res.message);
});

async function triggerManualSync() {
  const res = await syncNow({ reason: 'manual', force: true });
  await reloadData();
  if (res && res.ok) {
    const extra = res.rejected ? ` (${res.rejected} rechazados)` : '';
    showToast(`Sincronizado: ${res.sent} subidos, ${res.received} recibidos${extra}`);
  } else if (res && res.authError) {
    showToast('Sesión vencida. Volvé a iniciar sesión.');
    showLoginScreen('Tu sesión venció o fue revocada. Iniciá sesión nuevamente.');
  } else if (res && (res.unreachable || res.offline || res.errorDetail)) {
    showToast(res.errorDetail || 'No se pudo conectar. Queda guardado local.');
  }
}

els.syncPill.addEventListener('click', triggerManualSync);
els.syncDesktopBtn.addEventListener('click', triggerManualSync);
els.btnTileSync.addEventListener('click', triggerManualSync);
els.btnSyncManual.addEventListener('click', triggerManualSync);

els.btnResyncFull.addEventListener('click', async () => {
  await setConfig('last_server_seq', 0);
  await triggerManualSync();
});

els.btnLogout.addEventListener('click', async () => {
  const dirty = await getDirtyAsientos().catch(() => []);
  const msg =
    dirty.length > 0
      ? `Tenés ${dirty.length} movimiento(s) pendiente(s) de subir. Si cerrás sesión ahora se borrarán de este dispositivo. ¿Continuar?`
      : '¿Cerrar sesión en este dispositivo?';
  if (!window.confirm(msg)) return;

  const prevUrl = state.config.server_url || '';
  const prevToken = state.config.auth_token || '';

  // Revocar en servidor sin bloquear el cierre local
  void logoutFromServer(prevUrl, prevToken);

  try {
    await clearSessionAndData(true);
  } catch {
    // Fallback por si el navegador bloqueó la transacción
  }

  state.config = {
    server_url: prevUrl,
    friends: [],
    incoming_requests: [],
    outgoing_requests: [],
    available_users: [],
    last_server_seq: 0,
  };
  state.asientos = [];

  await reloadData().catch(() => renderAll());
  switchView('principal');
  showLoginScreen();
  showToast('Sesión cerrada');
});

// Respaldo JSON
els.btnExport.addEventListener('click', () => {
  const payload = {
    exported_at: new Date().toISOString(),
    user: state.config.my_name,
    asientos: state.asientos,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `libro-diario-${todayLocalISO()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('Respaldo JSON exportado');
});

els.btnImport.addEventListener('click', () => els.inputImportFile.click());

els.inputImportFile.addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  try {
    const parsed = JSON.parse(await file.text());
    const list = Array.isArray(parsed) ? parsed : parsed.asientos || [];
    const count = await importAsientosBulk(list);
    await reloadData();
    showToast(`Se importaron ${count} movimiento(s)`);
  } catch {
    showToast('El archivo JSON no es válido.');
  } finally {
    els.inputImportFile.value = '';
  }
});

// Login
els.formLogin.addEventListener('submit', async (e) => {
  e.preventDefault();
  const username = normalizeName(els.loginUser.value);
  const password = els.loginPass.value;
  const serverUrl = cleanServerUrl(els.loginServer.value);

  if (!username || !password) return;
  els.loginError.textContent = '';
  els.btnLoginSubmit.disabled = true;
  els.btnLoginSubmit.textContent = 'Abriendo...';

  try {
    const res = await loginWithServer(serverUrl, username, password);
    if (!res.ok) {
      els.loginError.textContent = res.message;
      return;
    }

    const d = res.data;
    if (state.config.my_name && nameKey(state.config.my_name) !== nameKey(d.user.username)) {
      await clearSessionAndData(false);
    }

    await setConfigBulk({
      server_url: res.serverUrl,
      auth_token: d.token,
      my_name: d.user.username,
      friends: d.friends || [],
      incoming_requests: d.incoming_requests || [],
      outgoing_requests: d.outgoing_requests || [],
      available_users: d.available_users || [],
    });

    hideLoginScreen();
    await reloadData();
    showToast(`Bienvenido, ${d.user.username}`);

    const syncRes = await syncNow({ reason: 'startup', force: true });
    if (syncRes && syncRes.ok) await reloadData();
  } finally {
    els.btnLoginSubmit.disabled = false;
    els.btnLoginSubmit.textContent = 'Abrir cuaderno';
  }
});

// Estado visual del indicador de sincronización (escritorio + móvil)
onSyncState((st) => {
  els.syncPill.dataset.status = st.status;
  els.syncPillText.textContent = st.message;
  els.syncDesktopBtn.dataset.status = st.status;
  els.syncDesktopText.textContent =
    st.pendingCount > 0 ? `Sincronizar (${st.pendingCount})` : st.status === 'syncing' ? 'Sincronizando...' : 'Sincronizar';
  renderSyncInfoBox();
});

// Inicio
async function init() {
  const isNative = Boolean(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  if (!isNative && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  await reloadData();
  attachEventSyncListeners(reloadData);

  if (!state.config.auth_token || !state.config.my_name) {
    showLoginScreen();
    return;
  }

  hideLoginScreen();
  const res = await syncNow({ reason: 'startup' });
  if (res && res.ok) await reloadData();
}

init();

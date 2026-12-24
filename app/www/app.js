import {
  anularLocalAsiento,
  clearSessionAndData,
  generateUUID,
  getAllAsientos,
  getAllConfig,
  getDirtyAsientos,
  importAsientosBulk,
  saveLocalAsiento,
  setConfig,
  setConfigBulk,
} from './db.js';
import {
  buildLedgerView,
  computeMySummary,
  formatMoney,
  formatShortDate,
  listKnownPeople,
  nameKey,
  normalizeName,
  parseMontoToCentavos,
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

const state = {
  config: {
    friends: [],
    incoming_requests: [],
    outgoing_requests: [],
    available_users: [],
  },
  asientos: [],
  activeView: 'saldos',
  filterMode: 'mine',
  showAnulados: false,
  formDir: 'haber',
  formTipo: 'prestamo',
  selectedAsientoId: null,
};

const $ = (id) => document.getElementById(id);
const els = {
  headerUser: $('header-user'),
  syncPill: $('btn-sync-pill'),
  syncPillText: $('sync-pill-text'),
  heroNeto: $('hero-neto'),
  heroHaber: $('hero-haber'),
  heroDebe: $('hero-debe'),
  saldosCount: $('saldos-count'),
  personList: $('person-list'),
  filterPerson: $('filter-person'),
  chkAnulados: $('chk-anulados'),
  ledgerTbody: $('ledger-tbody'),
  footDebe: $('foot-debe'),
  footHaber: $('foot-haber'),
  ledgerSummaryLabel: $('ledger-summary-label'),
  ledgerSummaryVal: $('ledger-summary-val'),
  navFriendsBadge: $('nav-friends-badge'),
  cardIncoming: $('card-incoming-requests'),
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
  btnSubmitAsiento: $('btn-submit-asiento'),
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
  state.activeView = viewName;
  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${viewName}`);
  });
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  els.btnFab.classList.toggle('hidden', viewName === 'ajustes' || viewName === 'amigos');

  if (viewName === 'amigos' && state.config.auth_token) {
    refreshFriendsSilently();
  }
}

function renderAll() {
  const myName = state.config.my_name || '';
  els.headerUser.textContent = myName ? `Cuenta de ${myName}` : 'Iniciá sesión';

  renderSaldos(myName);
  renderFilterOptions(myName);
  renderLedger(myName);
  renderFriends();
  renderSettings();
}

function renderSaldos(myName) {
  const summary = computeMySummary(state.asientos, myName);

  els.heroNeto.textContent = formatMoney(summary.balanceNeto, { signed: true });
  els.heroNeto.className = `balance-amount mono-num ${
    summary.balanceNeto > 0 ? 'pos' : summary.balanceNeto < 0 ? 'neg' : 'zero'
  }`;
  els.heroHaber.textContent = formatMoney(summary.meDebenNeto);
  els.heroDebe.textContent = formatMoney(summary.deboNeto);
  els.saldosCount.textContent = `${summary.personas.length} cuenta(s)`;

  if (summary.personas.length === 0) {
    const friendsCount = (state.config.friends || []).length;
    const hint =
      friendsCount === 0
        ? 'Primero agregá a tu amigo en la pestaña <strong>Amigos</strong>.'
        : 'Tocá el botón <strong>+</strong> para anotar tu primer préstamo o pago.';
    els.personList.innerHTML = `
      <div class="card empty-state">
        <strong>Todavía no hay movimientos</strong>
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
            <div class="person-meta">${p.movimientos} mov. · H: ${formatMoney(p.haber)} · D: ${formatMoney(p.debe)}</div>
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
    `<option value="mine">Todos mis movimientos</option>`,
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

function renderLedger(myName) {
  const ledger = buildLedgerView(state.asientos, myName, state.filterMode, state.showAnulados);

  if (ledger.rows.length === 0) {
    els.ledgerTbody.innerHTML = `
      <tr>
        <td colspan="3" class="empty-state">
          <strong>Sin asientos en esta vista</strong>
          <p>Usá el botón <strong>+</strong> para registrar un movimiento con un amigo.</p>
        </td>
      </tr>
    `;
  } else {
    els.ledgerTbody.innerHTML = ledger.rows
      .map(({ asiento: a, debe, haber, contraparte }) => {
        const tags = [];
        if (a.tipo === 'pago') tags.push('<span class="tag tag-pago">Pago</span>');
        if (a.dirty) tags.push('<span class="tag tag-dirty">Pendiente</span>');
        if (a.anulado) tags.push('<span class="tag tag-anulado">Anulado</span>');

        const debeCell =
          debe > 0
            ? `<span class="text-debe">${formatMoney(debe)}</span>`
            : `<span class="text-muted">—</span>`;

        const haberCell =
          haber > 0
            ? `<span class="text-haber">${formatMoney(haber)}</span>`
            : `<span class="text-muted">—</span>`;

        return `
          <tr data-id="${escapeHtml(a.id)}" class="${a.anulado ? 'anulado' : ''}">
            <td>
              <div class="row-top">
                <span class="row-date">${escapeHtml(formatShortDate(a.fecha))}</span>
                <span class="row-person">${escapeHtml(contraparte)}</span>
              </div>
              ${a.concepto ? `<div class="row-concepto">${escapeHtml(a.concepto)}</div>` : ''}
              ${tags.length ? `<div class="tags-inline">${tags.join('')}</div>` : ''}
            </td>
            <td class="col-num mono-num">${debeCell}</td>
            <td class="col-num mono-num">${haberCell}</td>
          </tr>
        `;
      })
      .join('');
  }

  els.footDebe.textContent = formatMoney(ledger.totalDebe);
  els.footHaber.textContent = formatMoney(ledger.totalHaber);

  if (ledger.saldoNeto > 0) {
    els.ledgerSummaryLabel.textContent = 'Saldo a tu favor';
    els.ledgerSummaryVal.textContent = formatMoney(ledger.saldoNeto, { signed: true });
    els.ledgerSummaryVal.className = 'mono-num text-haber';
  } else if (ledger.saldoNeto < 0) {
    els.ledgerSummaryLabel.textContent = 'Saldo en contra';
    els.ledgerSummaryVal.textContent = formatMoney(ledger.saldoNeto, { signed: true });
    els.ledgerSummaryVal.className = 'mono-num text-debe';
  } else {
    els.ledgerSummaryLabel.textContent = 'Saldo neto';
    els.ledgerSummaryVal.textContent = '$ 0 (A mano)';
    els.ledgerSummaryVal.className = 'mono-num text-muted';
  }
}

function renderFriends() {
  const friends = state.config.friends || [];
  const incoming = state.config.incoming_requests || [];
  const outgoing = state.config.outgoing_requests || [];
  const available = state.config.available_users || [];

  // Badge en barra inferior
  if (incoming.length > 0) {
    els.navFriendsBadge.textContent = String(incoming.length);
    els.navFriendsBadge.classList.remove('hidden');
  } else {
    els.navFriendsBadge.classList.add('hidden');
  }

  // Solicitudes recibidas
  els.cardIncoming.classList.toggle('hidden', incoming.length === 0);
  els.incomingList.innerHTML = incoming
    .map(
      (req) => `
      <div class="friend-row">
        <div>
          <strong>${escapeHtml(req.username)}</strong>
          <div class="text-muted" style="font-size: 0.78rem;">Quiere agregarte como amigo</div>
        </div>
        <div class="friend-actions">
          <button type="button" class="btn-mini-ok" data-accept="${req.request_id}">Aceptar</button>
          <button type="button" class="btn-mini-danger" data-reject="${req.request_id}">Rechazar</button>
        </div>
      </div>
    `
    )
    .join('');

  // Usuarios disponibles para enviar solicitud con 1 toque
  if (available.length > 0) {
    els.availableUsersWrap.innerHTML = `
      <div class="field-hint" style="margin-bottom: 6px;">Usuarios disponibles en el servidor:</div>
      <div class="chips">
        ${available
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

  // Lista de amigos confirmados
  els.friendsCount.textContent = String(friends.length);
  if (friends.length === 0) {
    els.friendsList.innerHTML = `<div class="text-muted" style="font-size: 0.88rem;">Todavía no tenés amigos confirmados.</div>`;
  } else {
    els.friendsList.innerHTML = friends
      .map(
        (name) => `
        <div class="friend-row">
          <strong>${escapeHtml(name)}</strong>
          <div class="friend-actions">
            <button type="button" class="btn-mini" data-view-friend="${escapeHtml(nameKey(name))}">Ver cuenta</button>
            <button type="button" class="btn-mini-danger" data-remove-friend="${escapeHtml(name)}">Quitar</button>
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
          <div class="text-muted" style="font-size: 0.78rem;">Esperando que acepte...</div>
        </div>
        <div class="friend-actions">
          <button type="button" class="btn-mini-danger" data-remove-friend="${escapeHtml(req.username)}">Cancelar</button>
        </div>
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
    <div><strong>Asientos locales:</strong> ${totalCount} (${dirtyCount} pendiente(s) de subir)</div>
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

// Modal: Nuevo asiento (selector cerrado a amigos)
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
    els.lblPersona.textContent =
      state.formTipo === 'pago' ? '¿A qué amigo le devolviste?' : '¿A qué amigo le prestaste?';
  } else {
    els.lblPersona.textContent =
      state.formTipo === 'pago' ? '¿Qué amigo te devolvió?' : '¿Qué amigo te prestó?';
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

// Modal: Detalle y anulación
function openDetailModal(id) {
  const a = state.asientos.find((x) => x.id === id);
  if (!a) return;
  state.selectedAsientoId = id;

  const rows = [
    ['Fecha', a.fecha],
    ['Tipo', a.tipo === 'pago' ? 'Pago / Devolución' : 'Préstamo / Gasto'],
    ['Acreedor (puso)', a.acreedor],
    ['Deudor (debe)', a.deudor],
    ['Monto', formatMoney(a.monto_centavos)],
    ['Concepto', a.concepto || '—'],
    ['Cargado por', a.creado_por],
    ['Estado sync', a.dirty ? 'Pendiente de subir' : 'Sincronizado'],
  ];

  if (a.anulado) {
    rows.push(['Anulado por', a.anulado_por || '—']);
    rows.push(['Anulado el', formatDateTime(a.anulado_at)]);
  }

  els.detailList.innerHTML = rows
    .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`)
    .join('');

  els.btnAnularAsiento.classList.toggle('hidden', Boolean(a.anulado));
  els.modalDetail.classList.add('open');
}

function closeDetailModal() {
  els.modalDetail.classList.remove('open');
  state.selectedAsientoId = null;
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

// Eventos
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

els.btnFab.addEventListener('click', () => openNewModal());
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
    switchView('diario');
    renderFilterOptions(state.config.my_name || '');
    renderLedger(state.config.my_name || '');
  }
});

els.filterPerson.addEventListener('change', () => {
  state.filterMode = els.filterPerson.value;
  renderLedger(state.config.my_name || '');
});

els.chkAnulados.addEventListener('change', () => {
  state.showAnulados = els.chkAnulados.checked;
  renderLedger(state.config.my_name || '');
});

els.ledgerTbody.addEventListener('click', (e) => {
  const row = e.target.closest('tr[data-id]');
  if (row) openDetailModal(row.dataset.id);
});

// Eventos pestaña Amigos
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
    switchView('diario');
    renderFilterOptions(state.config.my_name || '');
    renderLedger(state.config.my_name || '');
    return;
  }

  const rmBtn = e.target.closest('[data-remove-friend]');
  if (rmBtn) {
    const name = rmBtn.dataset.removeFriend;
    if (!window.confirm(`¿Quitar o cancelar solicitud con ${name}?`)) return;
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

// Guardar asiento (solo con amigos confirmados)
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

  const asiento = {
    id: generateUUID(),
    fecha,
    acreedor: state.formDir === 'haber' ? myName : otherName,
    deudor: state.formDir === 'haber' ? otherName : myName,
    monto_centavos: montoCentavos,
    tipo: state.formTipo,
    concepto,
    creado_por: myName,
    creado_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    anulado: false,
    anulado_at: null,
    anulado_por: null,
  };

  await saveLocalAsiento(asiento);
  closeNewModal();
  await reloadData();
  showToast('Movimiento guardado');

  const res = await syncNow({ reason: 'mutation' });
  if (res && res.ok) {
    await reloadData();
  }
});

els.btnAnularAsiento.addEventListener('click', async () => {
  if (!state.selectedAsientoId) return;
  const ok = window.confirm('¿Anular este asiento? Quedará tachado en el historial y dejará de sumar al saldo.');
  if (!ok) return;

  await anularLocalAsiento(state.selectedAsientoId, state.config.my_name || 'Usuario');
  closeDetailModal();
  await reloadData();
  showToast('Asiento anulado');

  const res = await syncNow({ reason: 'mutation' });
  if (res && res.ok) {
    await reloadData();
  }
});

// Ajustes y sincronización manual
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
els.btnSyncManual.addEventListener('click', triggerManualSync);

els.btnResyncFull.addEventListener('click', async () => {
  await setConfig('last_server_seq', 0);
  await triggerManualSync();
});

els.btnLogout.addEventListener('click', async () => {
  const dirty = await getDirtyAsientos();
  const msg =
    dirty.length > 0
      ? `Tenés ${dirty.length} movimiento(s) pendiente(s) de subir. Si cerrás sesión ahora se borrarán de este dispositivo. ¿Continuar?`
      : '¿Cerrar sesión en este dispositivo?';
  if (!window.confirm(msg)) return;

  await logoutFromServer();
  await clearSessionAndData(true);
  await reloadData();
  switchView('saldos');
  showLoginScreen();
  showToast('Sesión cerrada');
});

// Backup / Import JSON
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
    showToast(`Se importaron ${count} asiento(s)`);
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
  els.btnLoginSubmit.textContent = 'Conectando...';

  try {
    const res = await loginWithServer(serverUrl, username, password);
    if (!res.ok) {
      els.loginError.textContent = res.message;
      return;
    }

    const d = res.data;
    // Si cambió de usuario en este dispositivo, limpiar cache local del usuario previo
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
    els.btnLoginSubmit.textContent = 'Iniciar sesión';
  }
});

// Suscripción al estado del indicador de sync
onSyncState((st) => {
  els.syncPill.dataset.status = st.status;
  els.syncPillText.textContent = st.message;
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
  if (res && res.ok) {
    await reloadData();
  }
}

init();

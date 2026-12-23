import {
  anularLocalAsiento,
  generateUUID,
  getAllAsientos,
  getAllConfig,
  importAsientosBulk,
  saveLocalAsiento,
  setConfig,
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
  getSyncState,
  onSyncState,
  refreshPendingCount,
  syncNow,
  testServerConnection,
} from './sync.js';

const DEFAULT_SERVER_URL = 'https://maximo-hplaptop15ef2xxx.tailc71d5b.ts.net';

const state = {
  config: {},
  asientos: [],
  activeView: 'saldos',
  filterMode: 'mine',
  showAnulados: false,
  formDir: 'haber', // 'haber' | 'debe'
  formTipo: 'prestamo', // 'prestamo' | 'pago'
  selectedAsientoId: null,
};

// Elementos del DOM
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
  cfgName: $('cfg-name'),
  cfgServer: $('cfg-server'),
  cfgToken: $('cfg-token'),
  syncInfoBox: $('sync-info-box'),
  formSettings: $('form-settings'),
  btnTestServer: $('btn-test-server'),
  btnSyncManual: $('btn-sync-manual'),
  btnResyncFull: $('btn-resync-full'),
  btnExport: $('btn-export'),
  btnImport: $('btn-import'),
  inputImportFile: $('input-import-file'),
  btnFab: $('btn-fab'),
  modalNew: $('modal-new'),
  btnCloseNew: $('btn-close-new'),
  formAsiento: $('form-asiento'),
  dirToggle: $('dir-toggle'),
  tipoToggle: $('tipo-toggle'),
  lblPersona: $('lbl-persona'),
  inpPersona: $('inp-persona'),
  datalistPersonas: $('datalist-personas'),
  quickPeopleChips: $('quick-people-chips'),
  inpMonto: $('inp-monto'),
  inpConcepto: $('inp-concepto'),
  inpFecha: $('inp-fecha'),
  modalDetail: $('modal-detail'),
  btnCloseDetail: $('btn-close-detail'),
  detailList: $('detail-list'),
  btnAnularAsiento: $('btn-anular-asiento'),
  modalOnboarding: $('modal-onboarding'),
  formOnboarding: $('form-onboarding'),
  obName: $('ob-name'),
  obServer: $('ob-server'),
  obToken: $('ob-token'),
  toast: $('toast'),
};

let toastTimer = null;
function showToast(msg) {
  els.toast.textContent = msg;
  els.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2600);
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

async function reloadData() {
  const [config, asientos] = await Promise.all([getAllConfig(), getAllAsientos()]);
  state.config = config;
  state.asientos = asientos;
  await refreshPendingCount();
  renderAll();
}

function switchView(viewName) {
  state.activeView = viewName;
  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${viewName}`);
  });
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  els.btnFab.classList.toggle('hidden', viewName === 'ajustes');
}

function renderAll() {
  const myName = state.config.my_name || '';
  els.headerUser.textContent = myName ? `Cuenta de ${myName}` : 'Configurá tu nombre';

  renderSaldos(myName);
  renderFilterOptions(myName);
  renderLedger(myName);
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
  els.saldosCount.textContent = `${summary.personas.length} persona(s)`;

  if (summary.personas.length === 0) {
    els.personList.innerHTML = `
      <div class="card empty-state">
        <strong>Todavía no hay movimientos</strong>
        <p>Tocá el botón <strong>+</strong> para anotar tu primer préstamo o pago.</p>
      </div>
    `;
    return;
  }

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

      const saldarBtn =
        p.neto !== 0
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
  const people = listKnownPeople(state.asientos, myName);
  const prev = state.filterMode;

  const opts = [
    `<option value="mine">Todos mis movimientos</option>`,
    `<option value="all">Todo el grupo</option>`,
    ...people.map((name) => `<option value="person:${escapeHtml(nameKey(name))}">Con ${escapeHtml(name)}</option>`),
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
          <p>Usá el botón <strong>+</strong> para registrar un movimiento.</p>
        </td>
      </tr>
    `;
  } else {
    els.ledgerTbody.innerHTML = ledger.rows
      .map(({ asiento: a, debe, haber, contraparte, tercero }) => {
        const tags = [];
        if (a.tipo === 'pago') tags.push('<span class="tag tag-pago">Pago</span>');
        if (a.dirty) tags.push('<span class="tag tag-dirty">Pendiente</span>');
        if (a.anulado) tags.push('<span class="tag tag-anulado">Anulado</span>');

        const debeCell = tercero
          ? `<span class="text-muted">${formatMoney(a.monto_centavos)}</span>`
          : debe > 0
            ? `<span class="text-debe">${formatMoney(debe)}</span>`
            : `<span class="text-muted">—</span>`;

        const haberCell = tercero
          ? `<span class="text-muted">tercero</span>`
          : haber > 0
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

function renderSyncInfoBox() {
  const dirtyCount = state.asientos.filter((a) => a.dirty).length;
  const totalCount = state.asientos.length;
  const syncSt = getSyncState();
  const errorLine = syncSt.lastError
    ? `<div class="text-debe" style="margin-top: 6px;"><strong>Último error:</strong> ${escapeHtml(syncSt.lastError)}</div>`
    : '';
  els.syncInfoBox.innerHTML = `
    <div><strong>Asientos locales:</strong> ${totalCount} (${dirtyCount} pendiente(s) de subir)</div>
    <div><strong>Última sincronización:</strong> ${escapeHtml(formatDateTime(state.config.last_sync_at))}</div>
    <div><strong>Secuencia servidor:</strong> #${state.config.last_server_seq || 0}</div>
    ${errorLine}
  `;
}

function renderSettings() {
  els.cfgName.value = state.config.my_name || '';
  els.cfgServer.value = state.config.server_url || '';
  els.cfgToken.value = state.config.sync_token || '';
  renderSyncInfoBox();
}

// Modal: Nuevo asiento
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
      state.formTipo === 'pago' ? '¿A quién le devolviste plata?' : '¿A quién le prestaste?';
  } else {
    els.lblPersona.textContent =
      state.formTipo === 'pago' ? '¿Quién te devolvió plata?' : '¿Quién te prestó?';
  }
}

function openNewModal({ dir = 'haber', tipo = 'prestamo', persona = '', monto = '', concepto = '' } = {}) {
  const people = listKnownPeople(state.asientos, state.config.my_name || '');
  els.datalistPersonas.innerHTML = people
    .map((p) => `<option value="${escapeHtml(p)}"></option>`)
    .join('');

  els.quickPeopleChips.innerHTML = people
    .slice(0, 6)
    .map((p) => `<button type="button" class="chip" data-pick="${escapeHtml(p)}">${escapeHtml(p)}</button>`)
    .join('');

  setFormDirection(dir);
  setFormTipo(tipo);
  els.inpPersona.value = persona;
  els.inpMonto.value = monto;
  els.inpConcepto.value = concepto;
  els.inpFecha.value = todayLocalISO();

  els.modalNew.classList.add('open');
  setTimeout(() => {
    (persona ? els.inpMonto : els.inpPersona).focus();
  }, 60);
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

// Eventos
document.querySelectorAll('.nav-item').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

els.btnFab.addEventListener('click', () => openNewModal());
els.btnCloseNew.addEventListener('click', closeNewModal);
els.modalNew.addEventListener('click', (e) => {
  if (e.target === els.modalNew) closeNewModal();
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
    // Si neto > 0, esa persona me debe -> me devuelve (DEBE para mí, tipo pago)
    // Si neto < 0, yo le debo -> le devuelvo (HABER para mí, tipo pago)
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

els.formAsiento.addEventListener('submit', async (e) => {
  e.preventDefault();
  const myName = normalizeName(state.config.my_name);
  const otherName = normalizeName(els.inpPersona.value);
  const montoCentavos = parseMontoToCentavos(els.inpMonto.value);
  const concepto = normalizeName(els.inpConcepto.value);
  const fecha = els.inpFecha.value || todayLocalISO();

  if (!myName) {
    showToast('Primero configurá tu nombre en Ajustes.');
    return;
  }
  if (!otherName) {
    showToast('Ingresá el nombre de la otra persona.');
    return;
  }
  if (nameKey(otherName) === nameKey(myName)) {
    showToast('No podés cargar un movimiento con vos mismo.');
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

  // Un único intento silencioso de sincronizar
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
  const myName = normalizeName(els.cfgName.value);
  if (!myName) {
    showToast('Ingresá tu nombre.');
    return;
  }
  const url = cleanServerUrl(els.cfgServer.value);
  const token = els.cfgToken.value.trim();

  await setConfig('my_name', myName);
  await setConfig('server_url', url);
  await setConfig('sync_token', token);
  await reloadData();
  showToast('Ajustes guardados');

  if (url) {
    const res = await syncNow({ reason: 'manual', force: true });
    if (res && res.ok) await reloadData();
  }
});

els.btnTestServer.addEventListener('click', async () => {
  const url = cleanServerUrl(els.cfgServer.value);
  const token = els.cfgToken.value.trim();
  showToast('Probando conexión...');
  const res = await testServerConnection(url, token);
  showToast(res.message);
});

async function triggerManualSync() {
  const res = await syncNow({ reason: 'manual', force: true });
  await reloadData();
  if (res && res.ok) {
    showToast(`Sincronizado (${res.sent} subidos, ${res.received} recibidos)`);
  } else if (res && res.unconfigured) {
    showToast('Configurá la URL del servidor en Ajustes.');
    switchView('ajustes');
  } else if (res && res.authError) {
    showToast('Clave de grupo inválida.');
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

// Backup / Import JSON
els.btnExport.addEventListener('click', () => {
  const payload = {
    exported_at: new Date().toISOString(),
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

// Onboarding
els.formOnboarding.addEventListener('submit', async (e) => {
  e.preventDefault();
  const myName = normalizeName(els.obName.value);
  if (!myName) return;
  const url = cleanServerUrl(els.obServer.value);
  const token = els.obToken ? els.obToken.value.trim() : '';

  await setConfig('my_name', myName);
  if (url) await setConfig('server_url', url);
  if (token) await setConfig('sync_token', token);
  els.modalOnboarding.classList.remove('open');
  await reloadData();

  if (url) {
    const res = await syncNow({ reason: 'startup', force: true });
    if (res && res.ok) await reloadData();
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
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Service worker opcional si corre en contexto no seguro
    });
  }

  await reloadData();
  attachEventSyncListeners(reloadData);

  if (!state.config.my_name) {
    // Si se abre local en la PC (localhost:8000), usar el origen local; en GitHub Pages sugerir Tailscale Funnel
    const isLocalHost = !isNative && /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname);
    els.obServer.value = isLocalHost ? window.location.origin : DEFAULT_SERVER_URL;
    els.modalOnboarding.classList.add('open');
    els.obName.focus();
    return;
  }

  // Un único intento al abrir la app
  const res = await syncNow({ reason: 'startup' });
  if (res && res.ok) {
    await reloadData();
  }
}

init();

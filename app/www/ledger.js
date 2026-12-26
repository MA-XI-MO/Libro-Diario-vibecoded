// Lógica pura contable: DEBE, HABER, saldos netos y formateo

export function normalizeName(name) {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ');
}

export function nameKey(name) {
  return normalizeName(name).toLowerCase();
}

export function parseMontoToCentavos(rawValue) {
  if (typeof rawValue === 'number') {
    const c = Math.round(rawValue * 100);
    return Number.isFinite(c) && c > 0 ? c : 0;
  }
  let cleaned = String(rawValue || '').trim().replace(/\$/g, '').replace(/\s+/g, '');
  if (!cleaned) return 0;

  // Soportar "1.500,50" (es-AR) y "1500.50"
  const hasComma = cleaned.includes(',');
  const hasDot = cleaned.includes('.');
  if (hasComma && hasDot) {
    if (cleaned.lastIndexOf(',') > cleaned.lastIndexOf('.')) {
      cleaned = cleaned.replace(/\./g, '').replace(',', '.');
    } else {
      cleaned = cleaned.replace(/,/g, '');
    }
  } else if (hasComma) {
    cleaned = cleaned.replace(',', '.');
  }

  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100);
}

export function formatMoney(centavos, { signed = false, currency = true } = {}) {
  const absVal = Math.abs(centavos) / 100;
  const hasDecimals = Math.abs(centavos) % 100 !== 0;
  const formatted = absVal.toLocaleString('es-AR', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: 2,
  });
  const suffix = currency ? ' ARS' : '';
  if (signed) {
    if (centavos > 0) return `+ $${formatted}${suffix}`;
    if (centavos < 0) return `- $${formatted}${suffix}`;
  } else if (centavos < 0) {
    return `- $${formatted}${suffix}`;
  }
  return `$${formatted}${suffix}`;
}

export function todayLocalISO() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatShortDate(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return isoDate || '';
  const [, m, d] = isoDate.split('-');
  return `${d}/${m}`;
}

/**
 * Devuelve un mapa { key -> displayName } prefiriendo nombres con mayúsculas.
 */
export function buildDisplayNames(asientos, myName = '') {
  const map = new Map();
  const register = (raw) => {
    const clean = normalizeName(raw);
    if (!clean) return;
    const key = clean.toLowerCase();
    const prev = map.get(key);
    if (!prev || (prev === prev.toLowerCase() && clean !== clean.toLowerCase())) {
      map.set(key, clean);
    }
  };

  if (myName) register(myName);
  for (const a of asientos) {
    register(a.acreedor);
    register(a.deudor);
  }
  return map;
}

export function listKnownPeople(asientos, myName = '') {
  const names = buildDisplayNames(asientos, myName);
  const myK = nameKey(myName);
  return Array.from(names.entries())
    .filter(([k]) => k !== myK)
    .map(([, v]) => v)
    .sort((a, b) => a.localeCompare(b, 'es', { sensitivity: 'base' }));
}

/**
 * Calcula los saldos desde la perspectiva de `myName`:
 *  - HABER (a favor): acreedor == myName (yo presté / pagué)
 *  - DEBE  (en contra): deudor == myName (me prestaron / me pagaron)
 *  - neto = haber - debe (> 0 te deben, < 0 debés)
 */
export function computeMySummary(asientos, myName) {
  const myK = nameKey(myName);
  const displayNames = buildDisplayNames(asientos, myName);
  const perPerson = new Map();

  let totalHaber = 0;
  let totalDebe = 0;

  for (const a of asientos) {
    if (a.anulado || a.completado) continue;
    const acK = nameKey(a.acreedor);
    const deK = nameKey(a.deudor);
    if (acK !== myK && deK !== myK) continue;

    const otherKey = acK === myK ? deK : acK;
    if (!perPerson.has(otherKey)) {
      perPerson.set(otherKey, {
        key: otherKey,
        nombre: displayNames.get(otherKey) || (acK === myK ? a.deudor : a.acreedor),
        haber: 0,
        debe: 0,
        neto: 0,
        movimientos: 0,
      });
    }

    const entry = perPerson.get(otherKey);
    entry.movimientos += 1;

    if (acK === myK) {
      entry.haber += a.monto_centavos;
      totalHaber += a.monto_centavos;
    } else {
      entry.debe += a.monto_centavos;
      totalDebe += a.monto_centavos;
    }
    entry.neto = entry.haber - entry.debe;
  }

  const personas = Array.from(perPerson.values()).sort((a, b) => {
    const absDiff = Math.abs(b.neto) - Math.abs(a.neto);
    if (absDiff !== 0) return absDiff;
    return a.nombre.localeCompare(b.nombre, 'es', { sensitivity: 'base' });
  });

  // Total neto a favor y total neto que debés (sumando saldos netos por persona)
  let meDebenNeto = 0;
  let deboNeto = 0;
  for (const p of personas) {
    if (p.neto > 0) meDebenNeto += p.neto;
    else if (p.neto < 0) deboNeto += -p.neto;
  }

  return {
    totalHaber,
    totalDebe,
    balanceNeto: totalHaber - totalDebe,
    meDebenNeto,
    deboNeto,
    personas,
  };
}

/**
 * Construye las filas para la tabla DEBE / HABER.
 * filterMode:
 *   - 'mine'  : todos los asientos donde participo yo
 *   - 'all'   : todo el grupo
 *   - 'person:<key>' : cuenta corriente entre yo y esa persona
 */
export function buildLedgerView(asientos, myName, filterMode = 'mine', showAnulados = false) {
  const myK = nameKey(myName);
  const displayNames = buildDisplayNames(asientos, myName);
  const personTargetKey = filterMode.startsWith('person:') ? filterMode.slice(7) : null;

  const rows = [];
  let totalDebe = 0;
  let totalHaber = 0;

  for (const a of asientos) {
    if (!showAnulados && a.anulado) continue;

    const acK = nameKey(a.acreedor);
    const deK = nameKey(a.deudor);
    const involvesMe = acK === myK || deK === myK;

    if (filterMode === 'mine' && !involvesMe) continue;
    if (personTargetKey) {
      const matchesPair =
        (acK === myK && deK === personTargetKey) ||
        (deK === myK && acK === personTargetKey);
      if (!matchesPair) continue;
    }

    let debe = 0;
    let haber = 0;
    let contraparte = '';

    if (filterMode === 'all' && !involvesMe) {
      contraparte = `${displayNames.get(deK) || a.deudor} → ${displayNames.get(acK) || a.acreedor}`;
    } else if (acK === myK) {
      haber = a.monto_centavos;
      contraparte = displayNames.get(deK) || a.deudor;
      if (!a.anulado) totalHaber += haber;
    } else {
      debe = a.monto_centavos;
      contraparte = displayNames.get(acK) || a.acreedor;
      if (!a.anulado) totalDebe += debe;
    }

    rows.push({
      asiento: a,
      debe,
      haber,
      contraparte,
      involvesMe,
      tercero: filterMode === 'all' && !involvesMe,
    });
  }

  return {
    rows,
    totalDebe,
    totalHaber,
    saldoNeto: totalHaber - totalDebe,
  };
}

/**
 * Divide los movimientos del usuario en dos hojas:
 *  - pagos  (acreedor == myName): lo que te deben / a favor (+ ARS)
 *  - deudas (deudor == myName): lo que vos debés (- ARS)
 * Excluye anulados y completados expirados (> 24h).
 */
export function splitPagosDeudas(asientos, myName, filterMode = 'mine') {
  const myK = nameKey(myName);
  const displayNames = buildDisplayNames(asientos, myName);
  const personTargetKey = filterMode.startsWith('person:') ? filterMode.slice(7) : null;
  const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;

  const pagos = [];
  const deudas = [];
  let totalPagos = 0;
  let totalDeudas = 0;

  for (const a of asientos) {
    if (a.anulado) continue;
    if (a.completado && a.completado_at) {
      const ts = Date.parse(a.completado_at);
      if (!Number.isNaN(ts) && ts <= cutoffMs) continue;
    }

    const acK = nameKey(a.acreedor);
    const deK = nameKey(a.deudor);
    if (acK !== myK && deK !== myK) continue;

    if (personTargetKey) {
      const matches =
        (acK === myK && deK === personTargetKey) ||
        (deK === myK && acK === personTargetKey);
      if (!matches) continue;
    }

    if (acK === myK) {
      const contraparte = displayNames.get(deK) || a.deudor;
      pagos.push({ asiento: a, contraparte });
      if (!a.completado) totalPagos += a.monto_centavos;
    } else {
      const contraparte = displayNames.get(acK) || a.acreedor;
      deudas.push({ asiento: a, contraparte });
      if (!a.completado) totalDeudas += a.monto_centavos;
    }
  }

  // Pendientes arriba, completados abajo
  const sortCompletedLast = (x, y) => Number(Boolean(x.asiento.completado)) - Number(Boolean(y.asiento.completado));
  pagos.sort(sortCompletedLast);
  deudas.sort(sortCompletedLast);

  return { pagos, deudas, totalPagos, totalDeudas };
}

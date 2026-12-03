// AirNubeiro 6.2: monitor de flota. Un único Durable Object («flota», SQLite) hace en su alarma, cada minuto, la pasada
// que hoy hace el OPS, con el mismo núcleo (nbv-monitor-core.js). Plan: docs/superpowers/plans/2026-11-25-6.2-monitor-servidor.md
// Clase simple (sin cloudflare:workers: se carga en Node): solo usa fetch y alarm, no RPC.
// Los registros nunca llevan URL, cuerpos, nombres ni callsigns: solo el evento, el tipo de error o el estado HTTP.
import { createCore, VERSION } from './nbv-monitor-core.js';

const FEED = 'https://api.ivao.aero/v2/tracker/whazzup';
const RED = 'ivao'; // la única red de la 6.2; forma parte de la identidad de vuelos y filas
const MIN = 60000, HORA = 3600000, DIA = 24 * HORA;
const SIN_PASADA_MS = 20 * MIN; // más sin una pasada correcta: se descartan los vuelos y la cola (nada atrasado)
const COLA_MS = 20 * MIN; // un mensaje que lleve más en cola se descarta: un aviso caducado no sale tarde
const MARGEN_PARTE_MS = 2 * HORA; // las horas de un parte, respecto a la vida de la fila (sin probar en uso real)
const ABIERTA_MS = 12 * HORA, ON_MS = 2 * HORA, CADUCA_MS = 365 * DIA;
const APARCADO_NM = 3; // cubre el rodaje de llegada que no se llegó a ver
const REESCRIBE_MS = 5 * MIN - 30000; // cada 5 min: el medio minuto absorbe la deriva de la alarma (si no, saldría a los 6)
const FEED_MS = 20000, ENVIO_MS = 10000, ENVIOS_HASTA_MS = 40000, MAX_ENVIOS = 30;
const PAGINA = 500, MAX_PARTES = 500, PARTE_MS = 48 * HORA, MAX_TELEX = 40;
const MARCA = { div: 'alDiv', dep: 'alDep', arr: 'alArr', lost: 'alLost' };

const MAX_VUELOS = 100;
const ESQUEMA = [
  'CREATE TABLE IF NOT EXISTS estado (id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL, lastRun INTEGER NOT NULL)',
  'CREATE TABLE IF NOT EXISTS registro (red TEXT NOT NULL, id TEXT NOT NULL, cs TEXT NOT NULL, det INTEGER NOT NULL, actualizado INTEGER NOT NULL, abierta INTEGER NOT NULL, aterrizaje INTEGER, json TEXT NOT NULL, PRIMARY KEY (red, id))',
  'CREATE INDEX IF NOT EXISTS registro_cambios ON registro (actualizado, red, id)',
  'CREATE INDEX IF NOT EXISTS registro_pierna ON registro (red, cs, det)',
  'CREATE INDEX IF NOT EXISTS registro_abiertas ON registro (abierta, actualizado)',
  'CREATE INDEX IF NOT EXISTS registro_aterrizaje ON registro (aterrizaje)',
  'CREATE TABLE IF NOT EXISTS partes (n INTEGER PRIMARY KEY AUTOINCREMENT, cs TEXT NOT NULL, recibido INTEGER NOT NULL, json TEXT NOT NULL)',
];

export const modeOf = env => (env?.MONITOR === 'sombra' || env?.MONITOR === 'on' ? env.MONITOR : 'off');
export const effectiveMode = env => (modeOf(env) === 'on' && !env.DISCORD_WEBHOOK ? 'sombra' : modeOf(env));

const anota = (event, data) => console.log(JSON.stringify({ app: 'nbv-monitor', event, ...data }));
// La siguiente alarma, en punto de minuto (la de la sonda B): la hora actual al minuto más cercano, más uno
const siguiente = now => (Math.round(now / MIN) + 1) * MIN;
// Huella corta (FNV-1a) del payload de la tarjeta, para saber si hay que editarla
function huella(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return `${(h >>> 0).toString(36)}.${s.length}`;
}

// Petición con plazo, que incluye leer el cuerpo. Sin temporizadores vivos al terminar: impedirían hibernar al objeto
async function conPlazo(fetchFn, url, init, ms, lee) {
  const corte = new AbortController(), plazo = setTimeout(() => corte.abort(), ms);
  try { return await lee(await fetchFn(url, { ...init, signal: corte.signal })); } finally { clearTimeout(plazo); }
}
const descarta = res => { res.body?.cancel().catch(() => {}); };

// null = feed fallido (HTTP, red, plazo, JSON roto o sin pilotos): un fallo del feed no es una desconexión
async function pilotosDelFeed(fetchFn) {
  try {
    return await conPlazo(fetchFn, FEED, { headers: { 'User-Agent': 'AirNubeiro-Monitor/1.0' } }, FEED_MS, async res => {
      if (!res.ok) { descarta(res); return null; }
      const pilots = (await res.json())?.clients?.pilots;
      return Array.isArray(pilots) && pilots.length ? pilots : null;
    });
  } catch { return null; }
}

// POST ?wait=true (mensaje nuevo) o PATCH /messages/{id}, conservando la query del webhook. status 0 = red, plazo o URL
async function envia(fetchFn, webhook, payload, msgId) {
  let url;
  try { url = new URL(webhook); } catch { /* se trata abajo */ }
  if (url?.protocol !== 'https:') return { ok: false, status: 0, urlMala: true };
  try {
    if (msgId) url.pathname += `/messages/${encodeURIComponent(msgId)}`; else url.searchParams.set('wait', 'true');
    const init = { method: msgId ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, allowed_mentions: { parse: [] } }) }; // solo en el servidor: la huella de la tarjeta se calcula sin esto
    return await conPlazo(fetchFn, url.href, init, ENVIO_MS, async res => {
      let id;
      if (res.ok && !msgId) id = (await res.json().catch(() => null))?.id; else descarta(res);
      return { ok: res.ok, status: res.status, id: id && String(id) };
    });
  } catch { return { ok: false, status: 0 }; }
}

function leeEstado(sql, now) {
  const r = sql.exec('SELECT json, lastRun FROM estado WHERE id = 1').toArray()[0];
  const estado = r ? JSON.parse(r.json) : { flights: { [RED]: {} }, daily: null, pend: [], purgado: null };
  if (r && now - r.lastRun > SIN_PASADA_MS) { estado.flights = { [RED]: {} }; estado.pend = []; delete estado.tarjetas; }
  return estado;
}

// Filas que necesita la pasada, siempre por columnas con índice («+red» deja elegir el índice de la otra condición):
// abiertas recientes, ON reciente, la de cada vuelo del estado (aunque lleve horas aparcado) y, para el resumen, las del día
function carga(sql, now, flights, dia, partes, tarjetas) {
  const filas = new Map();
  const lee = (where, ...args) => {
    for (const r of sql.exec(`SELECT id, det, actualizado, abierta, aterrizaje, json FROM registro WHERE ${where}`, ...args).toArray()) filas.set(r.id, r);
  };
  lee('abierta = 1 AND actualizado >= ? AND +red = ?', now - ABIERTA_MS, RED);
  lee('aterrizaje >= ? AND +red = ?', now - ON_MS, RED);
  for (const f of Object.values(flights)) if (f.logId && !filas.has(f.logId)) lee('red = ? AND id = ?', RED, f.logId);
  // Las piernas a las que puede ir cada parte, y las que tienen la tarjeta pendiente por un parte
  for (const p of partes) lee('red = ? AND cs = ? AND det > ? AND det < ?', RED, p.cs, p.det - ABIERTA_MS, p.det + ABIERTA_MS);
  for (const id of tarjetas) if (!filas.has(id)) lee('red = ? AND id = ?', RED, id);
  if (dia != null) {
    lee('aterrizaje >= ? AND aterrizaje < ? AND +red = ?', dia, dia + DIA, RED);
    lee('abierta = 1 AND actualizado >= ? AND +red = ?', dia, RED);
  }
  return filas;
}

const sinLast = e => JSON.stringify({ ...e, last: 0 });
// Escribe las filas nuevas y las que cambian algo distinto de «last»; solo con «last» distinto, cada REESCRIBE_MS.
// En el UPDATE van únicamente las columnas que cambian: cada índice tocado cuenta como otra fila escrita
function escribe(sql, filas, rows, at) {
  for (const e of rows) {
    e.red = RED;
    const json = JSON.stringify(e), old = filas.get(e.id);
    if (old && (json === old.json || (at - old.actualizado < REESCRIBE_MS && sinLast(e) === sinLast(JSON.parse(old.json))))) continue;
    const abierta = e.st === 'activo' || e.st === 'desconectado' ? 1 : 0, aterrizaje = e.t.on || null;
    if (!old) sql.exec('INSERT INTO registro (red, id, cs, det, actualizado, abierta, aterrizaje, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', RED, e.id, e.cs, e.t.det, at, abierta, aterrizaje, json);
    else {
      const set = { actualizado: at, json, ...(abierta !== old.abierta ? { abierta } : {}), ...(aterrizaje !== old.aterrizaje ? { aterrizaje } : {}) };
      sql.exec(`UPDATE registro SET ${Object.keys(set).map(k => `${k} = ?`).join(', ')} WHERE red = ? AND id = ?`, ...Object.values(set), RED, e.id);
    }
    filas.set(e.id, { id: e.id, det: e.t.det, actualizado: at, abierta, aterrizaje, json });
  }
}

// Sin estado previo (tras un corte o tras salir del estado), un avión en tierra con el mismo plan y donde se vio por última vez
// la última pierna ya completada de su callsign es esa misma pierna, ya registrada. Solo si se la vio hace menos de 12 h:
// en la fila o, mientras siga ignorado, en estado.aparcados (así no hay que reescribir la fila ni caduca estando a la vista)
function sigueAparcado(sql, estado, haversineNm, flt, now) {
  if (!flt.onGround) return false;
  const r = sql.exec('SELECT json FROM registro WHERE red = ? AND cs = ? ORDER BY det DESC LIMIT 1', RED, flt.callsign).toArray()[0];
  const e = r && JSON.parse(r.json);
  const sigue = !!e?.pos && e.st === 'completado' && e.dep === flt.dep && e.arr === flt.arr && e.eobt === flt.plannedDepTime
    && now - Math.max(e.last, estado.aparcados?.[flt.callsign] || 0) < ABIERTA_MS
    && haversineNm(flt.lat, flt.lng, ...e.pos) <= APARCADO_NM;
  if (sigue) (estado.aparcados ||= {})[flt.callsign] = now;
  return sigue;
}

// Día UTC (ms) que toca resumir: de 23:59Z (hoy) a 00:05Z (ayer); null fuera de la ventana
function diaDelResumen(now) {
  const hoy = Math.floor(now / DIA) * DIA, ms = now - hoy;
  return ms >= DIA - MIN ? hoy : ms < 5 * MIN ? hoy - DIA : null;
}
const fecha = ms => new Date(ms).toISOString().slice(0, 10);

// La pierna de un parte: mismo origen, detección a menos de 12 h y todas sus horas (OOOI y TELEX) dentro de la vida de la
// fila; si casan varias, la de detección más cercana. Nunca «la última»: un parte retrasado no puede caer en la rotación siguiente
function piernaDe(rows, p) {
  const horas = [...Object.values(p.t || {}), ...(p.telex || []).map(x => x.at)], lejos = e => Math.abs(e.t.det - p.det);
  return rows.filter(e => e.cs === p.cs && e.dep === p.dep && lejos(e) < ABIERTA_MS && horas.every(h => h >= e.t.det - MARGEN_PARTE_MS && h <= e.last + MARGEN_PARTE_MS))
    .sort((a, b) => lejos(a) - lejos(b))[0];
}

// msgs, t, tech y fuel sustituyen; telex se funde por key (o por at). Los TELEX quedan en la fila para su tarjeta.
// Un ON anterior a la detección o al despegue (el del parte o el de la fila) no se aplica. Devuelve el ON aplicado
function aplicaParte(e, p) {
  const t = { ...p.t };
  if (t.on < Math.max(e.t.det, e.t.off || 0, t.off || 0)) delete t.on;
  Object.assign(e.t, t);
  for (const k of ['msgs', 'tech', 'fuel']) if (p[k]) e[k] = p[k];
  for (const { key, at, auto, ok, st } of p.telex || []) {
    if (key) {
      (e.msgSentAt ||= {})[key] = at;
      (e.msgStatus ||= {})[key] = st || (ok ? e.msgStatus[key] || 'sent' : 'error');
    } else e.dcTelex = [...(e.dcTelex || []).filter(x => x.at !== at), { at, auto, ok }].sort((a, b) => a.at - b.at).slice(-MAX_TELEX);
  }
  // Tope por fila: se quedan las claves más recientes
  for (const key of Object.keys(e.msgSentAt || {}).sort((a, b) => e.msgSentAt[b] - e.msgSentAt[a]).slice(MAX_TELEX)) { delete e.msgSentAt[key]; delete e.msgStatus[key]; }
  return t.on;
}

/** Una pasada. storage es ctx.storage. Lanza solo si falla el almacenamiento o el núcleo */
export async function tick(storage, env, { now, fetchFn = fetch, core = createCore }) {
  const mode = effectiveMode(env), inicio = Date.now();
  if (mode === 'off') return { ran: false, sent: 0, reason: 'off' };
  const pilots = await pilotosDelFeed(fetchFn);
  if (!pilots) { anota('feed_fallido'); return { ran: false, sent: 0, reason: 'feed' }; }

  // Desde aquí y hasta guardar no hay ningún await: nada se intercala entre leer y escribir
  const sql = storage.sql, estado = leeEstado(sql, now), flights = estado.flights[RED];
  // aparcados solo vale 12 h: lo caducado se olvida
  for (const [cs, t] of Object.entries(estado.aparcados || {})) if (now - t >= ABIERTA_MS) delete estado.aparcados[cs];
  if (estado.aparcados && !Object.keys(estado.aparcados).length) delete estado.aparcados;
  let dia = diaDelResumen(now);
  if (dia != null && estado.daily === fecha(dia)) dia = null;
  // Solo se aplican y se borran las partes leídas aquí: las que lleguen durante un envío esperan a la pasada siguiente
  const cola = sql.exec('SELECT n, recibido, json FROM partes ORDER BY n').toArray();
  const partes = cola.filter(r => now - r.recibido <= PARTE_MS).map(r => JSON.parse(r.json));
  // Tarjetas de piernas con un parte, pendientes de editar aunque su vuelo ya no esté en el estado: { id: desde cuándo }
  const tarjetas = Object.fromEntries(Object.entries(estado.tarjetas || {}).filter(([, desde]) => now - desde < ABIERTA_MS));
  const filas = carga(sql, now, flights, dia, partes, Object.keys(tarjetas));
  const { NBV, aptKnown, haversineNm } = core({ nbv_flightlog: `[${[...filas.values()].sort((a, b) => a.det - b.det).map(r => r.json).join(',')}]` });
  NBV.APP = 'Servidor';
  const log = NBV.flightLog, nuevos = [];
  const alerta = (e, a) => {
    // Con la fila ya despegada, un PREFLIGHT (reaparecido sin estado, en tierra lejos del destino) no es un retraso de salida
    if (a.type === 'dep' && e.t.off && flights[e.cs]?.phase === 'PREFLIGHT') return;
    // Una pierna cerrada ya no se retrasa: si vuelve al aire con el plan viejo, la ETA no es la suya
    if ((a.type === 'dep' || a.type === 'arr') && e.st === 'completado') return;
    if (log.claim(e.id, MARCA[a.type], now, { t: now, txt: a.text, ...(a.min != null ? { min: a.min } : {}) })) nuevos.push(NBV.dcMsg.dispatch(e, a));
  };

  // El mismo orden que scan() y opsDispatchTick
  const prefijo = String(env.VA_PREFIX || 'NBV').toUpperCase();
  const flota = pilots.filter(p => String(p?.callsign || '').toUpperCase().startsWith(prefijo));
  for (const { cs } of NBV.opsLogic.offline(flights, new Set(flota.map(p => p.callsign.toUpperCase())), now)) {
    const e = log.offline(cs, now), a = e && flights[cs] && NBV.dispatch.lost(flights[cs]);
    if (a) alerta(e, a);
  }
  let ignorados = 0;
  for (const pilot of flota) {
    const prev = flights[pilot.callsign.toUpperCase()] || null;
    // Tope de vuelos a la vez: cualquier NBV... del feed entra en la flota, y los falsos no deben llenar filas y tarjetas
    if (!prev && Object.keys(flights).length >= MAX_VUELOS) { ignorados++; continue; }
    let { flt } = NBV.opsLogic.update(pilot, prev, { now, pv: null });
    // Con la fila ya cerrada, en el aire con otro origen y sin pasar por PREFLIGHT (al despegar o con el plan cambiado en vuelo):
    // es otra pierna y empieza de cero, con su fila
    const fila = prev && log.rows().find(x => x.id === prev.logId);
    if (fila?.st === 'completado' && flt.firstSeen === prev.firstSeen && flt.phase !== 'LANDED' && flt.dep !== fila.dep) ({ flt } = NBV.opsLogic.update(pilot, null, { now, pv: null }));
    if (!prev && sigueAparcado(sql, estado, haversineNm, flt, now)) continue;
    // El ON solo vale si una pasada reciente vio este vuelo en ruta o bajando; si no, no se sabe cuándo fue y no se pone
    flt.onUnseen = !((prev?.phase === 'ENROUTE' || prev?.phase === 'DESCENT') && now - prev.lastSeen <= SIN_PASADA_MS);
    flights[flt.callsign] = flt;
    // decide() pone enrouteStart, que usa el retraso de salida. Aquí no se envía nada: sin generadores y con ROUTE INFO
    // «cada 1e9 min» (en «smart» contaría en la fila unos ROUTE INFO que nadie ha enviado)
    NBV.opsLogic.decide(flt, pilot, { now, riMode: 1e9, hasGen: () => false, wasSentRecently: () => false });
    // La misma pierna sigue en su fila aunque sea una reutilizada, con otra hora de detección en el id
    if (prev && prev.firstSeen === flt.firstSeen) flt.logId = prev.logId;
    const e = log.track(flt, now);
    flt.logId = e.id;
    // La última hora de salida que ha dado el feed para esta ruta (planDep se queda con la primera, antes de una corrección)
    if (flt.dep === e.dep && flt.arr === e.arr) e.eobt = pilot.flightPlan?.departureTime ?? null;
    if (flt.phase === 'LANDED' && flt.onGround) e.pos = [+flt.lat.toFixed(3), +flt.lng.toFixed(3)];
    for (const a of NBV.dispatch.evaluate(flt, now, { apt: aptKnown })) alerta(e, a);
  }
  if (ignorados) anota('vuelos_ignorados', { n: ignorados, tope: MAX_VUELOS });
  // Partes del OPS, ya con las filas de esta pasada
  for (const parte of partes) {
    try {
      const e = piernaDe(log.rows(), parte);
      if (!e) continue; // ninguna pierna casa: se descarta
      const on = aplicaParte(e, parte);
      if (on != null) {
        NBV.opsLogic.simLanding(Object.values(flights).find(f => f.logId === e.id), { type: 'ON', t: on });
        e.st = 'completado';
      }
      if (mode === 'on' && e.dcMsg && !e.dcGone) tarjetas[e.id] = now;
    } catch (err) { anota('parte_fallido', { error: String(err?.name || 'Error') }); }
  }
  // Informe de fin de vuelo, como opsReportTick
  for (const e of [...log.rows()]) {
    if (e.reportAt || !e.t?.on || now - e.t.on >= ON_MS) continue;
    try {
      const informe = NBV.flightReport.build(e, NBV.acProfiles.get(e.ac), now);
      if (informe.complete && log.claim(e.id, 'reportAt', now)) nuevos.push(NBV.dcMsg.report(e, informe));
    } catch (err) { anota('informe_fallido', { error: String(err?.name || 'Error') }); }
  }
  // Resumen diario, como opsDailyTick
  if (dia != null) {
    const resumen = NBV.dispatch.daySummary(log.dayRows(dia, now), dia);
    if (resumen.lines.length) nuevos.push(NBV.dcMsg.daily(resumen));
    estado.daily = fecha(dia);
  }
  // En sombra todo queda marcado como cubierto y no hay cola: al pasar a «on» no sale nada atrasado.
  // La cola es [{ at, msg }]; sin envíos tampoco hay con qué recuperarse, así que se olvida el fallo del webhook
  estado.pend = mode === 'on' ? [...estado.pend.filter(x => now - x.at <= COLA_MS), ...nuevos.map(msg => ({ at: now, msg }))] : [];
  if (mode !== 'on') delete estado.fallo;

  // Marcas, filas y cola, en una sola transacción asegurada en disco antes de enviar. lastRun solo avanza aquí
  const guarda = async antes => {
    storage.transactionSync(() => {
      if (Object.keys(tarjetas).length) estado.tarjetas = tarjetas; else delete estado.tarjetas;
      // Estrictamente posterior a todo lo guardado, aunque el reloj no avance: el cursor de /api/registro es
      // (actualizado, red, id) y una fila escrita después de una lectura no puede quedar por detrás de él
      const ultimo = sql.exec('SELECT MAX(actualizado) AS n FROM registro').toArray()[0].n;
      const at = Math.max(now + (Date.now() - inicio), (ultimo || 0) + 1);
      antes?.();
      escribe(sql, filas, [...log.rows()], at);
      sql.exec('INSERT INTO estado (id, json, lastRun) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, lastRun = excluded.lastRun', JSON.stringify(estado), now);
    });
    await storage.sync();
  };
  await guarda(() => {
    if (cola.length) sql.exec('DELETE FROM partes WHERE n <= ?', cola.at(-1).n);
    if (estado.purgado === fecha(now)) return;
    sql.exec('DELETE FROM registro WHERE det < ?', now - CADUCA_MS);
    estado.purgado = fecha(now);
  });

  let sent = 0, frenado = false; // frenado: 429 o webhook rechazado; como mucho un intento rechazado por pasada
  const puede = () => !frenado && sent < MAX_ENVIOS && Date.now() - inicio < ENVIOS_HASTA_MS;
  const manda = async (payload, msgId) => {
    sent++;
    const r = await envia(fetchFn, env.DISCORD_WEBHOOK, payload, msgId);
    // Rechazo del webhook, no del mensaje (en un PATCH, 404 es la tarjeta borrada). Cualquier otro 4xx es de ese mensaje:
    // se trata como un 5xx, sin frenar la cola ni marcar el monitor
    const rechazado = !!r.urlMala || r.status === 401 || r.status === 403 || (r.status === 404 && !msgId);
    if (rechazado) estado.fallo = 'webhook'; else if (r.ok) delete estado.fallo;
    const reintenta = rechazado || r.status === 429; // no ha salido: se conserva
    if (reintenta) frenado = true;
    if (!r.ok) anota('envio_fallido', { metodo: msgId ? 'PATCH' : 'POST', status: r.status });
    return { ...r, reintenta };
  };
  if (mode === 'on') {
    // Mensajes nuevos: salen de la cola antes de enviarse (como mucho una vez); vuelven con un 429 o con el webhook rechazado
    while (estado.pend.length && puede()) {
      const item = estado.pend.shift();
      await guarda();
      const fallo = estado.fallo, r = await manda(item.msg);
      if (r.reintenta) estado.pend.unshift(item);
      if (r.reintenta || estado.fallo !== fallo) await guarda();
    }
    // Tarjeta viva de cada vuelo y, después, las de piernas con un parte que ya no están en el estado (solo se editan)
    const porId = new Map(log.rows().map(e => [e.id, e]));
    const vivas = Object.values(flights).map(flt => [porId.get(flt.logId), flt]), enEstado = new Set(vivas.map(([e]) => e?.id));
    for (const id of Object.keys(tarjetas)) {
      const e = porId.get(id);
      if (e && !enEstado.has(id)) vivas.push([e, { phase: e.st === 'completado' ? 'LANDED' : e.t.dsc ? 'DESCENT' : e.t.off ? 'ENROUTE' : 'PREFLIGHT' }]);
    }
    for (const [e, flt] of vivas) {
      if (!puede()) break;
      if (!e || e.dcGone || (e.dcAt && !e.dcMsg)) continue; // dcAt sin id: el POST se perdió y no se repite
      // Los TELEX que guarde la fila mandan sobre los del estado
      const payload = NBV.dcMsg.card(e, { ...flt, msgSentAt: e.msgSentAt || flt.msgSentAt, msgStatus: e.msgStatus || flt.msgStatus, dcTelex: e.dcTelex || flt.dcTelex }, { phase: true, telex: true });
      const marca = huella(JSON.stringify(payload));
      if (!e.dcAt) {
        e.dcAt = now;
        await guarda();
        const r = await manda(payload);
        if (r.reintenta) delete e.dcAt;
        else if (r.id) { e.dcMsg = r.id; e.dcHuella = marca; }
      } else if (e.dcHuella !== marca) {
        const r = await manda(payload, e.dcMsg);
        if (r.ok) e.dcHuella = marca;
        else if (r.status === 404) e.dcGone = now;
        else { if (r.reintenta) await guarda(); continue; }
        delete tarjetas[e.id];
      } else { delete tarjetas[e.id]; continue; }
      await guarda();
    }
  }
  return { ran: true, sent };
}

export class Monitor {
  constructor(ctx, env) {
    this.ctx = ctx; this.env = env;
    for (const q of ESQUEMA) ctx.storage.sql.exec(q);
  }

  salud() {
    const r = this.ctx.storage.sql.exec('SELECT json, lastRun FROM estado WHERE id = 1').toArray()[0];
    const mode = effectiveMode(this.env), fallo = (mode === 'on' && r && JSON.parse(r.json).fallo) || null;
    return Response.json({ mode, lastRun: r?.lastRun ?? null, version: VERSION, fallo });
  }

  // El JSON guardado se concatena tal cual, sin volver a leerlo. Se pide una fila de más para saber si queda otra página
  registro(q) {
    const filas = this.ctx.storage.sql.exec(`SELECT actualizado, red, id, json FROM registro WHERE (actualizado, red, id) > (?, ?, ?) ORDER BY actualizado, red, id LIMIT ${PAGINA + 1}`,
      Number(q.get('desde')), q.get('desdeRed') || '', q.get('desdeId') || '').toArray();
    const pagina = filas.slice(0, PAGINA), u = pagina.at(-1);
    const next = filas.length > PAGINA ? { desde: u.actualizado, red: u.red, id: u.id } : null;
    return new Response(`{"rows":[${pagina.map(r => r.json).join(',')}],"next":${JSON.stringify(next)},"now":${Date.now()}}`, { headers: { 'Content-Type': 'application/json' } });
  }

  // Solo de un vuelo activo o visto en las últimas 12 h; se aplica en la pasada siguiente
  parte(json) {
    const sql = this.ctx.storage.sql, { red, cs } = JSON.parse(json), now = Date.now();
    const r = sql.exec('SELECT json FROM estado WHERE id = 1').toArray()[0], estado = r ? JSON.parse(r.json) : null;
    const visto = !!estado?.flights?.[red]?.[cs] || now - (estado?.aparcados?.[cs] || 0) < ABIERTA_MS
      || sql.exec('SELECT 1 FROM registro WHERE red = ? AND cs = ? AND actualizado >= ? LIMIT 1', red, cs, now - ABIERTA_MS).toArray().length > 0;
    if (!visto) return new Response(null, { status: 404 });
    if (sql.exec('SELECT COUNT(*) AS n FROM partes').toArray()[0].n >= MAX_PARTES) return new Response(null, { status: 429 });
    sql.exec('INSERT INTO partes (cs, recibido, json) VALUES (?, ?, ?)', cs, now, json);
    return Response.json({ ok: true }, { status: 202 });
  }

  // No lanza y no hay reserva de solapamiento: el objeto no ejecuta dos alarmas a la vez
  async alarm() {
    if (modeOf(this.env) === 'off') return; // la cadena se detiene
    try {
      // Lo primero y sin await por medio: la siguiente alarma, asegurada en disco
      this.ctx.storage.setAlarm(siguiente(Date.now()));
      await this.ctx.storage.sync();
      await tick(this.ctx.storage, this.env, { now: Date.now() });
    } catch (e) { anota('error', { error: String(e?.name || 'Error') }); }
  }

  // Rutas internas: desde fuera solo llega lo que reenvíe el Worker, ya comprobado por api.js
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/salud') return this.salud();
      if (url.pathname === '/registro') return this.registro(url.searchParams);
      if (url.pathname === '/parte' && request.method === 'POST') return this.parte(await request.text());
    } catch (e) { anota('error', { error: String(e?.name || 'Error') }); return new Response(null, { status: 503 }); }
    if (url.pathname !== '/armar') return new Response('Not found', { status: 404 });
    // El vigilante (cron) solo pone la alarma si falta; no hace la pasada
    if (modeOf(this.env) !== 'off' && (await this.ctx.storage.getAlarm()) == null) await this.ctx.storage.setAlarm(siguiente(Date.now()));
    return new Response(null, { status: 204 });
  }
}

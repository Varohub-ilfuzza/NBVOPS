// AirNubeiro 6.2: monitor de flota. Un único Durable Object («flota», SQLite) hace en su alarma, cada minuto, la pasada
// que hoy hace el OPS, con el mismo núcleo (nbv-monitor-core.js). Plan: docs/superpowers/plans/2026-11-25-6.2-monitor-servidor.md
// Clase simple (sin cloudflare:workers: se carga en Node): solo usa fetch y alarm, no RPC.
// Los registros nunca llevan URL, cuerpos, nombres ni callsigns: solo el evento, el tipo de error o el estado HTTP.
import { createCore, VERSION } from './nbv-monitor-core.js';

const FEED = 'https://api.ivao.aero/v2/tracker/whazzup', FEED_VATSIM = 'https://data.vatsim.net/v3/vatsim-data.json';
const TODAS = ['ivao', 'vatsim']; // lista cerrada de redes; la red forma parte de la identidad de vuelos y filas
const MAX_FEED = 6e6, VATSIM_MS = 8000; // seguridad M4: tope de bytes del feed de VATSIM y su plazo
const MAX_FEED_IVAO = 20e6; // shortcut: sin medir el whazzup en hora punta; medir en sombra y ajustar (el de IVAO no puede caerse por un tope de más)
const TOTAL_MS = 55000; // tope de toda la pasada (feeds y envíos, contando el último envío), por debajo de los 60 s de la alarma
const CONGELADO_MS = 2 * 60000; // la hora del feed de VATSIM sin avanzar más de esto entre pasadas: feed caído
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

// 6.3: REDES = 'ivao,vatsim' (exacto) activa VATSIM; vacío, desconocido o en mayúsculas = solo IVAO (seguridad B4)
export const redesOf = env => (env?.REDES === 'ivao,vatsim' ? TODAS : ['ivao']);
// estado.aparcados: la clave de IVAO es el callsign (como en la 6.2); la de otra red, «red:callsign»
const apKey = (red, cs) => (red === 'ivao' ? cs : `${red}:${cs}`);

// Petición con plazo, que incluye leer el cuerpo. Sin temporizadores vivos al terminar: impedirían hibernar al objeto
async function conPlazo(fetchFn, url, init, ms, lee) {
  const corte = new AbortController(), plazo = setTimeout(() => corte.abort(), ms);
  try { return await lee(await fetchFn(url, { ...init, signal: corte.signal })); } finally { clearTimeout(plazo); }
}
const descarta = res => { res.body?.cancel().catch(() => {}); };

// JSON del cuerpo con tope de bytes (M4): al pasarlo se cancela la descarga y la pasada de esa red se da por fallida.
// El error lleva los bytes leídos (o declarados) para anotarlos: solo un número
async function leeJson(res, max) {
  const grande = bytes => Object.assign(new Error('feed demasiado grande'), { bytes });
  const decl = Number(res.headers.get('content-length'));
  if (decl > max) { descarta(res); throw grande(decl); }
  const rd = res.body.getReader(), dec = new TextDecoder();
  let n = 0, txt = '';
  for (;;) {
    const { done, value } = await rd.read();
    if (done) break;
    if ((n += value.byteLength) > max) { await rd.cancel().catch(() => {}); throw grande(n); }
    txt += dec.decode(value, { stream: true });
  }
  return JSON.parse(txt + dec.decode());
}
const anotaGrande = (red, e) => { if (Number.isFinite(e?.bytes)) anota('feed_grande', { red, bytes: e.bytes }); };
// Del feed solo se queda lo de la VA: lo demás se suelta antes de la siguiente descarga (memoria del objeto)
const delaVa = (pilots, prefijo) => pilots.filter(p => String(p?.callsign || '').toUpperCase().startsWith(prefijo));

// null = feed fallido (HTTP, red, plazo, JSON roto o sin pilotos): un fallo del feed no es una desconexión. Devuelve solo los pilotos de la VA
async function pilotosDelFeed(fetchFn, prefijo) {
  try {
    return await conPlazo(fetchFn, FEED, { headers: { 'User-Agent': 'AirNubeiro-Monitor/1.0' } }, FEED_MS, async res => {
      if (!res.ok) { descarta(res); return null; }
      const pilots = (await leeJson(res, MAX_FEED_IVAO))?.clients?.pilots;
      return Array.isArray(pilots) && pilots.length ? delaVa(pilots, prefijo) : null;
    });
  } catch (e) { anotaGrande('ivao', e); return null; }
}

// VATSIM: { pilots (crudos, solo los de la VA), updated (ms del update_timestamp o null) }; null = feed fallido (HTTP, tipo, red, plazo, tamaño, JSON o sin pilotos)
async function feedVatsim(fetchFn, prefijo) {
  try {
    return await conPlazo(fetchFn, FEED_VATSIM, { headers: { 'User-Agent': 'AirNubeiro-Monitor/1.0' } }, VATSIM_MS, async res => {
      if (!res.ok || !/json/i.test(res.headers.get('content-type') || '')) { descarta(res); return null; }
      const raw = await leeJson(res, MAX_FEED), ts = Date.parse(String(raw?.general?.update_timestamp ?? '').replace(/(\.\d{3})\d+/, '$1')); // fracciones de 7 dígitos recortadas a ms (como NBV.vatsim)
      return Array.isArray(raw?.pilots) && raw.pilots.length ? { pilots: delaVa(raw.pilots, prefijo), updated: Number.isFinite(ts) ? ts : null } : null;
    });
  } catch (e) { anotaGrande('vatsim', e); return null; }
}

// Feed congelado, como en el OPS: la hora del feed no avanza en más de 2 min entre pasadas (se mide con el reloj propio)
function congelado(estado, ts, now) {
  if (ts == null) return true; // sin hora legible el feed no se puede dar por vivo (como NBV.vatsim.stale)
  if (estado.vatStamp?.ts !== ts) { estado.vatStamp = { ts, at: now }; return false; }
  return now - estado.vatStamp.at > CONGELADO_MS;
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

const sinVuelos = () => ({ ivao: {}, vatsim: {} });
// estado.redes: última pasada correcta de cada red. Migración de la 6.2: sin «redes» (ivao = lastRun, vatsim null) ni «vatsim»;
// un `flights` plano (callsign → vuelo) pasa a flights.ivao. Los callsigns van en mayúsculas: no chocan con «ivao»/«vatsim»
function leeEstado(sql, now) {
  const r = sql.exec('SELECT json, lastRun FROM estado WHERE id = 1').toArray()[0];
  const estado = r ? JSON.parse(r.json) : { flights: sinVuelos(), redes: { ivao: null, vatsim: null }, daily: null, pend: [], purgado: null };
  if (!estado.flights || typeof estado.flights !== 'object') estado.flights = {};
  if (!('ivao' in estado.flights) && !('vatsim' in estado.flights)) estado.flights = { ivao: estado.flights, vatsim: {} };
  for (const red of TODAS) estado.flights[red] ||= {};
  estado.redes = { ivao: r?.lastRun ?? null, vatsim: null, ...estado.redes };
  if (r && now - r.lastRun > SIN_PASADA_MS) { estado.flights = sinVuelos(); estado.pend = []; delete estado.tarjetas; }
  // Una red sin pasada correcta en 20 min olvida sus vuelos (nada atrasado), aunque la otra siga viva
  else for (const red of TODAS) if (estado.redes[red] != null && now - estado.redes[red] > SIN_PASADA_MS) estado.flights[red] = {};
  return estado;
}

// Filas que necesita la pasada, siempre por columnas con índice («+red» deja elegir el índice de la otra condición):
// abiertas recientes, ON reciente, la de cada vuelo del estado (aunque lleve horas aparcado) y, para el resumen, las del día
function carga(sql, now, RED, flights, dia, partes, tarjetas) {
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
function escribe(sql, RED, filas, rows, at) {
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
function sigueAparcado(sql, RED, estado, haversineNm, flt, now) {
  if (!flt.onGround) return false;
  const r = sql.exec('SELECT json FROM registro WHERE red = ? AND cs = ? ORDER BY det DESC LIMIT 1', RED, flt.callsign).toArray()[0];
  const e = r && JSON.parse(r.json);
  const sigue = !!e?.pos && e.st === 'completado' && e.dep === flt.dep && e.arr === flt.arr && e.eobt === flt.plannedDepTime
    && now - Math.max(e.last, estado.aparcados?.[apKey(RED, flt.callsign)] || 0) < ABIERTA_MS
    && haversineNm(flt.lat, flt.lng, ...e.pos) <= APARCADO_NM;
  if (sigue) (estado.aparcados ||= {})[apKey(RED, flt.callsign)] = now;
  return sigue;
}

// Día UTC (ms) que toca resumir: de 23:59Z (hoy) a 00:05Z (ayer); null fuera de la ventana
function diaDelResumen(now) {
  const hoy = Math.floor(now / DIA) * DIA, ms = now - hoy;
  return ms >= DIA - MIN ? hoy : ms < 5 * MIN ? hoy - DIA : null;
}
// Con varias redes, el resumen que no salió en su ventana (p. ej. caen los dos feeds en la última pasada) tiene un plazo propio hasta las 00:15Z
// y sale con las redes que haya (M2). Con una sola red no hay plazo extra: como en la 6.2
const PLAZO_TARDE_MS = 15 * MIN;
const diaTarde = now => { const hoy = Math.floor(now / DIA) * DIA, ms = now - hoy; return ms >= 5 * MIN && ms < PLAZO_TARDE_MS ? hoy - DIA : null; };
const fecha = ms => new Date(ms).toISOString().slice(0, 10);

// La pierna de un parte: mismo origen, detección a menos de 12 h y todas sus horas (OOOI y TELEX) dentro de la vida de la
// fila; si casan varias, la de detección más cercana. Nunca «la última»: un parte retrasado no puede caer en la rotación siguiente
function piernaDe(rows, p) {
  const horas = [...Object.values(p.t || {}), ...(p.telex || []).map(x => x.at)], lejos = e => Math.abs(e.t.det - p.det);
  return rows.filter(e => (e.red || 'ivao') === p.red && e.cs === p.cs && e.dep === p.dep && lejos(e) < ABIERTA_MS && horas.every(h => h >= e.t.det - MARGEN_PARTE_MS && h <= e.last + MARGEN_PARTE_MS))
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
  const mode = effectiveMode(env), inicio = Date.now(), redes = redesOf(env), prefijo = String(env.VA_PREFIX || 'NBV').toUpperCase();
  if (mode === 'off') return { ran: false, sent: 0, reason: 'off' };
  // Los feeds, uno tras otro (CPU y memoria del objeto). Un feed fallido no tiene pasada: su red no cambia en nada
  const feeds = {};
  for (const red of redes) {
    if (red === 'vatsim') feeds.vatsim = await feedVatsim(fetchFn, prefijo);
    else { const pilots = await pilotosDelFeed(fetchFn, prefijo); feeds.ivao = pilots && { pilots }; }
    if (!feeds[red]) anota('feed_caido', { red });
  }
  if (!redes.some(r => feeds[r])) { anota('feed_fallido'); return { ran: false, sent: 0, reason: 'feed' }; }
  const finFeeds = Date.now(); // los envíos cuentan desde aquí (H5); toda la pasada, desde «inicio»

  // Desde aquí y hasta guardar no hay ningún await: nada se intercala entre leer y escribir
  const sql = storage.sql, estado = leeEstado(sql, now);
  if (feeds.vatsim && congelado(estado, feeds.vatsim.updated, now)) { feeds.vatsim = null; anota('feed_congelado', { red: 'vatsim' }); }
  const ok = redes.filter(r => feeds[r]);
  if (!ok.length) return { ran: false, sent: 0, reason: 'feed' };
  // aparcados solo vale 12 h: lo caducado se olvida
  for (const [cs, t] of Object.entries(estado.aparcados || {})) if (now - t >= ABIERTA_MS) delete estado.aparcados[cs];
  if (estado.aparcados && !Object.keys(estado.aparcados).length) delete estado.aparcados;
  // M1: una red que ya no se sigue (REDES de vuelta a «ivao») no deja marca ni vuelos en el estado
  for (const red of TODAS) if (!redes.includes(red)) { estado.redes[red] = null; estado.flights[red] = {}; }
  let dia = diaDelResumen(now) ?? (redes.length > 1 ? diaTarde(now) : null);
  if (dia != null && estado.daily === fecha(dia)) dia = null;
  // El resumen junta las redes: espera a que todas tengan pasada, salvo en la última de la ventana (entonces sale con las que haya, avisándolo)
  const sinRed = redes.filter(r => !ok.includes(r));
  // «Última» según la alarma que viene de verdad (siguiente), no now + 1 min: una alarma retrasada no la adelanta (M2)
  if (dia != null && sinRed.length && diaDelResumen(siguiente(now)) === dia) dia = null;
  // Solo se aplican y se borran las partes leídas aquí: las que lleguen durante un envío esperan a la pasada siguiente
  const cola = sql.exec('SELECT n, recibido, json FROM partes ORDER BY n').toArray().map(r => ({ n: r.n, vigente: now - r.recibido <= PARTE_MS, p: JSON.parse(r.json) }));
  const partes = cola.filter(r => r.vigente).map(r => r.p);
  // Tarjetas de piernas con un parte, pendientes de editar aunque su vuelo ya no esté en el estado: { id: desde cuándo }
  const tarjetas = Object.fromEntries(Object.entries(estado.tarjetas || {}).filter(([, desde]) => now - desde < ABIERTA_MS));
  // Una pasada por red con feed válido, con su propio núcleo y sus filas cargadas por red
  const pasadas = ok.map(red => {
    const flights = estado.flights[red], filas = carga(sql, now, red, flights, dia, partes.filter(p => p.red === red), Object.keys(tarjetas));
    const { NBV, aptKnown, haversineNm } = core({ nbv_flightlog: `[${[...filas.values()].sort((a, b) => a.det - b.det).map(r => r.json).join(',')}]` });
    NBV.APP = 'Servidor';
    return { red, flights, filas, NBV, aptKnown, haversineNm, log: NBV.flightLog };
  });
  const nuevos = []; // el mismo orden que scan() y opsDispatchTick
  let ignorados = 0;
  for (const { red, flights, NBV, aptKnown, haversineNm, log } of pasadas) {
    const alerta = (e, a) => {
      // Con la fila ya despegada, un PREFLIGHT (reaparecido sin estado, en tierra lejos del destino) no es un retraso de salida
      if (a.type === 'dep' && e.t.off && flights[e.cs]?.phase === 'PREFLIGHT') return;
      // Una pierna cerrada ya no se retrasa: si vuelve al aire con el plan viejo, la ETA no es la suya
      if ((a.type === 'dep' || a.type === 'arr') && e.st === 'completado') return;
      if (log.claim(e.id, MARCA[a.type], now, { t: now, txt: a.text, ...(a.min != null ? { min: a.min } : {}) })) nuevos.push(NBV.dcMsg.dispatch(e, a));
    };
    // VATSIM: el feed ya trae solo los de la VA; por toPilot (valida y construye campo a campo; sin la opción apt: misma tabla que el OPS)
    const flota = red === 'vatsim' ? feeds[red].pilots.map(p => NBV.vatsim.toPilot(p)).filter(Boolean) : feeds[red].pilots;
    for (const { cs } of NBV.opsLogic.offline(flights, new Set(flota.map(p => p.callsign.toUpperCase())), now)) {
      const e = log.offline(cs, now), a = e && flights[cs] && NBV.dispatch.lost(flights[cs]);
      if (a) alerta(e, a);
    }
    for (const pilot of flota) {
      const prev = flights[pilot.callsign.toUpperCase()] || null;
      // Tope de vuelos a la vez (por red): cualquier NBV... del feed entra en la flota, y los falsos no deben llenar filas y tarjetas
      if (!prev && Object.keys(flights).length >= MAX_VUELOS) { ignorados++; continue; }
      let { flt } = NBV.opsLogic.update(pilot, prev, { now, pv: null });
      // Con la fila ya cerrada, en el aire con otro origen y sin pasar por PREFLIGHT (al despegar o con el plan cambiado en vuelo):
      // es otra pierna y empieza de cero, con su fila
      const fila = prev && log.rows().find(x => x.id === prev.logId);
      if (fila?.st === 'completado' && flt.firstSeen === prev.firstSeen && flt.phase !== 'LANDED' && flt.dep !== fila.dep) ({ flt } = NBV.opsLogic.update(pilot, null, { now, pv: null }));
      flt.red = red;
      if (!prev && sigueAparcado(sql, red, estado, haversineNm, flt, now)) continue;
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
      // Solo con la posición del piloto finita: flt.lat/lng valen 0 si falta (safeNum) y dejarían [0, 0] (revisor B4)
      const lt = pilot.lastTrack;
      if (flt.phase === 'LANDED' && flt.onGround && Number.isFinite(lt?.latitude) && Number.isFinite(lt?.longitude)) e.pos = [+flt.lat.toFixed(3), +flt.lng.toFixed(3)];
      for (const a of NBV.dispatch.evaluate(flt, now, { apt: aptKnown })) alerta(e, a);
    }
    // Partes del OPS, ya con las filas de esta pasada (piernaDe filtra por red)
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
    estado.redes[red] = now;
  }
  if (ignorados) anota('vuelos_ignorados', { n: ignorados, tope: MAX_VUELOS });
  // Resumen diario, como opsDailyTick, con las filas de todas las redes
  if (dia != null) {
    // De la red sin pasada se usan sus filas del día ya guardadas (B3): el resumen es completo con lo último que se sabe de ella
    const guardadas = sinRed.flatMap(red => {
      const filas = carga(sql, now, red, {}, dia, [], []);
      return core({ nbv_flightlog: `[${[...filas.values()].sort((a, b) => a.det - b.det).map(x => x.json).join(',')}]` }).NBV.flightLog.dayRows(dia, now);
    });
    const resumen = pasadas[0].NBV.dispatch.daySummary([...pasadas.flatMap(P => P.log.dayRows(dia, now)), ...guardadas], dia);
    if (sinRed.length) resumen.text += `
⚠ ${sinRed.map(x => x.toUpperCase()).join(' y ')} sin pasada en este momento: se incluyen sus últimos vuelos conocidos`;
    if (resumen.lines.length) nuevos.push(pasadas[0].NBV.dcMsg.daily(resumen));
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
      for (const P of pasadas) escribe(sql, P.red, P.filas, [...P.log.rows()], at);
      sql.exec('INSERT INTO estado (id, json, lastRun) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, lastRun = excluded.lastRun', JSON.stringify(estado), now);
    });
    await storage.sync();
  };
  await guarda(() => {
    // Las partes de una red sin pasada esperan a la siguiente (salvo las caducadas)
    // Salvo las de una red sin pasada reciente o que ya no se sigue: esas se borran (si no, llenarían el cupo de las demás)
    const viva = red => redes.includes(red) && now - (estado.redes[red] ?? -Infinity) <= SIN_PASADA_MS;
    for (const r of cola) if (!r.vigente || ok.includes(r.p.red) || !viva(r.p.red)) sql.exec('DELETE FROM partes WHERE n = ?', r.n);
    if (estado.purgado === fecha(now)) return;
    sql.exec('DELETE FROM registro WHERE det < ?', now - CADUCA_MS);
    estado.purgado = fecha(now);
  });

  let sent = 0, frenado = false; // frenado: 429 o webhook rechazado; como mucho un intento rechazado por pasada
  const puede = () => !frenado && sent < MAX_ENVIOS && Date.now() - finFeeds < ENVIOS_HASTA_MS && Date.now() - inicio < TOTAL_MS - ENVIO_MS; // un envío empezado aquí dura como mucho ENVIO_MS: la pasada no pasa de TOTAL_MS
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
    const vivas = [];
    for (const { flights, log, NBV } of pasadas) {
      const porId = new Map(log.rows().map(e => [e.id, e])), enEstado = new Set();
      for (const flt of Object.values(flights)) { vivas.push([porId.get(flt.logId), flt, NBV]); enEstado.add(flt.logId); }
      for (const id of Object.keys(tarjetas)) {
        const e = porId.get(id);
        if (e && !enEstado.has(id)) vivas.push([e, { phase: e.st === 'completado' ? 'LANDED' : e.t.dsc ? 'DESCENT' : e.t.off ? 'ENROUTE' : 'PREFLIGHT' }, NBV]);
      }
    }
    for (const [e, flt, NBV] of vivas) {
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
    const mode = effectiveMode(this.env), estado = r && JSON.parse(r.json), fallo = (mode === 'on' && estado?.fallo) || null;
    // Solo marcas de tiempo de la última pasada correcta de cada red, nunca mensajes de error (seguridad B1). La 6.2 no guardaba «redes»: ivao = lastRun
    const seguidas = redesOf(this.env); // M1: una red que ya no se sigue no se publica, aunque el estado aún tenga su marca
    const marca = red => { const t = estado?.redes?.[red] ?? (red === 'ivao' ? r?.lastRun : null); return seguidas.includes(red) && Number.isFinite(t) ? t : null; };
    const redes = { ivao: marca('ivao'), vatsim: marca('vatsim') }, now = Date.now();
    // Antigüedad calculada aquí: el OPS no tiene que fiarse de su reloj (H9). lastRun = la de IVAO (compatibilidad con el OPS 6.2)
    const redesEdad = { ivao: redes.ivao == null ? null : Math.max(0, now - redes.ivao), vatsim: redes.vatsim == null ? null : Math.max(0, now - redes.vatsim) };
    return Response.json({ mode, lastRun: redes.ivao, redes, redesEdad, version: VERSION, fallo });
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
    if (!redesOf(this.env).includes(red)) return new Response(null, { status: 404 }); // una red que no se sigue no tiene vuelos que reciban partes
    const visto = !!estado?.flights?.[red]?.[cs] || now - (estado?.aparcados?.[apKey(red, cs)] || 0) < ABIERTA_MS
      || sql.exec('SELECT 1 FROM registro WHERE red = ? AND cs = ? AND actualizado >= ? LIMIT 1', red, cs, now - ABIERTA_MS).toArray().length > 0;
    if (!visto) return new Response(null, { status: 404 });
    // El cupo es por red: los partes de una no dejan sin sitio a los de la otra
    if (sql.exec("SELECT COUNT(*) AS n FROM partes WHERE json_extract(json, '$.red') = ?", red).toArray()[0].n >= MAX_PARTES) return new Response(null, { status: 429 });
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

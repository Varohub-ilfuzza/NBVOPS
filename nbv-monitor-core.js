// GENERADO por build.js (tools/monitor-core.js) desde src/core: 01-utilidades.js, 04-vatsim.js, 05-geo.js, 08-discord-mensajes.js, 10-fase.js, 10-ops-logica.js, 18-registro-vuelos.js, 28-perfiles-avion.js, 29-informe-vuelo.js, 30-despacho.js.
// NO EDITAR: cambia src/core y ejecuta npm run build.
export const VERSION = '6.3.0';

// Cada llamada crea un núcleo con estado propio. initial: claves de almacenamiento (nbv_flightlog) con su texto
export function createCore(initial = {}) {
// Como en localStorage, todo es texto: un objeto sin serializar se leería como si la clave no existiera
for (const [k, v] of Object.entries(initial)) if (typeof v !== 'string') throw new TypeError('createCore: ' + k + ' debe ser texto (JSON.stringify)');
const mem = new Map(Object.entries(initial));
// localStorage y NBV.store van sobre mem (aquí no hay navegador). soleWriter: el servidor es el único que escribe el
// registro, así que flightLog no lo relee ni lo reescribe; mem conserva lo cargado y las filas al día son flightLog.rows()
const localStorage = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => { mem.set(k, String(v)); }, removeItem: k => { mem.delete(k); } };
const NBV = { VERSION, app: { saveCfg() {}, log() {}, sound: null } };
NBV.store = {
  soleWriter: true,
  raw: k => localStorage.getItem(k),
  json(k, def = null) { const v = localStorage.getItem(k); if (v == null) return def; try { return JSON.parse(v); } catch (e) { return def; } },
};

// ══════════════════════════════════════════════════════════════════
//  UTILIDADES
// ══════════════════════════════════════════════════════════════════
/** Elemento por id. Tipado amplio: la app lo usa con inputs, selects, iframes… @type {(id: string) => any} */
const $ = id => document.getElementById(id);
// Escapa para HTML, también dentro de atributos ("…" y '…'): revisión 5.1 #1 (antes no escapaba las comillas)
const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
function esc(s) { return (s == null ? '' : String(s)).replace(/[&<>"']/g, c => ESC_MAP[c]); }
function ts() { return new Date().toISOString().replace('T', ' ').substring(0, 19) + 'Z'; }
function tsShort() { return new Date().toISOString().substring(11, 19); }
function ss(c, t) { const b = $('sBar'), x = $('sTxt'); if (b) b.className = 'sb ' + c; if (x) x.textContent = t; }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function safeNum(v) { return typeof v === 'number' ? v : (v && typeof v === 'object') ? 0 : (parseFloat(v) || 0); }
function safeStr(v) { return typeof v === 'string' ? v : (v && typeof v === 'object') ? (v.id || v.code || v.icaoCode || '') : String(v ?? ''); }
function hhmmz(d) { return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}z`; }

function splitMsg(txt, max) {
  txt = String(txt || '');
  if (txt.length <= max) return [txt];
  const chunks = []; let pos = 0;
  while (pos < txt.length) {
    let end = Math.min(pos + max, txt.length);
    if (end < txt.length) { const nl = txt.lastIndexOf('\n', end); if (nl > pos + 50) end = nl; }
    chunks.push(txt.substring(pos, end).trim());
    pos = end;
  }
  return chunks.filter(Boolean);
}

// Hoppie solo admite ASCII: normaliza tildes/ñ y elimina el resto
function sanitizeForHoppie(txt) {
  if (!txt) return '';
  return String(txt)
    .replace(/[¿¡]/g, '')
    .replace(/[→⇒]/g, '>').replace(/[←]/g, '<').replace(/[—–]/g, '-').replace(/[°º]/g, '').replace(/…/g, '...')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\x00-\x7F]/g, '');
}

// Quita envoltorios {tipo {contenido}} de las respuestas inforeq/poll
function cleanHoppie(txt) {
  if (!txt) return '';
  let s = String(txt).trim();
  const m = s.match(/^\{[^{]*\{(.+)\}\s*\}$/s);
  if (m) return m[1].trim();
  if (s.startsWith('{') && s.endsWith('}')) return s.substring(1, s.length - 1).trim();
  return s;
}

// ── Audio (Web Audio, sin archivos) ──
let audioCtx;
// Contexto de audio compartido (se crea en el primer sonido); 13-sonido… lo usa por aquí (regla R2)
function audioContext() { if (!audioCtx) audioCtx = new (window.AudioContext || /** @type {any} */ (window).webkitAudioContext)(); return audioCtx; }
// ¿Sonido desactivado? La página lo dice (NBV.app.sound) y, si no, la configuración común
function soundMuted() { return NBV.app.sound ? !NBV.app.sound.get() : NBV.cfg?.loadShared?.().snd === false; }
function beep(freq = 880, dur = 0.15, vol = 0.25) {
  if (soundMuted()) return;
  try {
    audioContext();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = freq; g.gain.value = vol;
    o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + dur);
  } catch (e) {}
}
function notifySound() { NBV.sound.play('ok'); }
function errorSound() { NBV.sound.play('error'); }

// ══════════════════════════════════════════════════════════════════
//  VATSIM — feed v3 con caché compartida (6.3). Lectura directa (CORS abierto), sin proxy.
//  Solo pasan los campos de la lista permitida: `name`, `cid` y el resto del piloto no salen de `clean` ni se registran jamás.
// ══════════════════════════════════════════════════════════════════
NBV.vatsim = (() => {
  const FEED = 'https://data.vatsim.net/v3/vatsim-data.json'; // fija: status.json no tiene CORS (si cambia, el feed cuenta como caído)
  const TTL = 15000;          // el feed se regenera cada 15 s
  const TIMEOUT = 8000;       // plazo de la descarga (cabeceras y cuerpo)
  const MAX_BYTES = 6e6;      // el feed real ronda 1,6 MB
  const STALE_MS = 120000;    // update_timestamp de más de 2 min: desactualizado
  const MAX_ITEMS = 20000;    // tope de entradas por lista
  const ATIS_MAX = 2000; // callsign de ATC: hasta 16 (XXXX_XXXX_CTR = 13); más largo se descarta, nunca se trunca (atcType dejaría de reconocerlo)
  let cache = null, cacheAt = 0, inflight = null;
  function shared() {
    try { const P = /** @type {any} */ (window.parent); if (window.parent !== window && P.NBV?.vatsim && P.NBV.vatsim !== api) return P.NBV.vatsim; } catch (e) {}
    return null;
  }
  const up = v => typeof v === 'string' ? v.trim().toUpperCase() : '';
  const only = (v, re) => { const s = up(v); return re.test(s) ? s : ''; };
  const num = (v, lo, hi) => { const n = typeof v === 'number' ? v : NaN; return Number.isFinite(n) && n >= lo && n <= hi ? n : null; };
  const list = v => Array.isArray(v) ? v.slice(0, MAX_ITEMS) : [];
  const freq = v => only(v, /^\d{3}\.\d{3}$/);
  // El feed trae fracciones de 7 dígitos («…12.1234567Z»): se recortan a milisegundos para no depender de cómo las lea el motor (WebKit)
  const ts = v => Date.parse(String(v ?? '').replace(/(\.\d{3})\d+/, '$1'));
  // Construye objetos NUEVOS campo a campo (nunca `...p`)
  function clean(raw) {
    const upd = ts(raw?.general?.update_timestamp);
    const atis = [], controllers = [], pilots = [];
    for (const a of list(raw?.atis)) {
      const callsign = only(a?.callsign, /^[A-Z0-9_]{3,16}$/); if (!callsign) continue;
      const txt = Array.isArray(a.text_atis) ? a.text_atis.filter(l => typeof l === 'string').join(' ') : '';
      atis.push({ callsign, atis_code: only(a.atis_code, /^[A-Z]{0,2}$/), text_atis: txt.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, ATIS_MAX), frequency: freq(a.frequency) });
    }
    for (const c of list(raw?.controllers)) {
      const callsign = only(c?.callsign, /^[A-Z0-9_]{3,16}$/); if (!callsign) continue;
      controllers.push({ callsign, frequency: freq(c.frequency) });
    }
    for (const p of list(raw?.pilots)) {
      const callsign = only(p?.callsign, /^[A-Z0-9]{3,10}$/); if (!callsign) continue; // callsign no válido: se ignora el piloto
      const f = p.flight_plan && typeof p.flight_plan === 'object' ? p.flight_plan : {};
      pilots.push({
        callsign, latitude: num(p.latitude, -90, 90), longitude: num(p.longitude, -180, 180), altitude: num(p.altitude, -2000, 100000),
        groundspeed: num(p.groundspeed, 0, 3000), heading: num(p.heading, 0, 360), qnh_mb: num(p.qnh_mb, 800, 1100), last_updated: only(p.last_updated, /^[0-9T:.+-]{10,32}Z?$/),
        flight_plan: { departure: only(f.departure, /^[A-Z0-9]{4}$/), arrival: only(f.arrival, /^[A-Z0-9]{4}$/), alternate: only(f.alternate, /^[A-Z0-9]{4}$/),
          aircraft_short: only(f.aircraft_short, /^[A-Z0-9]{2,4}$/), deptime: only(f.deptime, /^\d{4}$/), enroute_time: only(f.enroute_time, /^\d{4}$/), altitude: only(f.altitude, /^[A-Z0-9]{0,8}$/) },
      });
    }
    return { updated: Number.isFinite(upd) ? upd : null, atis, controllers, pilots };
  }
  // Lee el cuerpo con tope de bytes; se descarta (y se cancela la descarga) si lo supera
  async function readLimited(r) {
    const tooBig = async () => { try { await r.body?.cancel(); } catch (e) {} throw new Error('VATSIM: feed demasiado grande'); };
    if (Number(r.headers.get('content-length')) > MAX_BYTES) return tooBig();
    if (!r.body?.getReader) { const t = await r.text(); if (t.length > MAX_BYTES) throw new Error('VATSIM: feed demasiado grande'); return t; }
    const rd = r.body.getReader(), dec = new TextDecoder(); let n = 0, out = '';
    for (;;) {
      const { done, value } = await rd.read(); if (done) break;
      n += value.length; if (n > MAX_BYTES) { try { await rd.cancel(); } catch (e) {} throw new Error('VATSIM: feed demasiado grande'); }
      out += dec.decode(value, { stream: true });
    }
    return out + dec.decode();
  }
  // Cualquier fallo (red, plazo, HTTP, tipo, tamaño, JSON) = feed no disponible; el mensaje no lleva datos del feed
  async function get({ maxAge = TTL } = {}) {
    const p = shared(); if (p) return p.get({ maxAge });
    if (cache && Date.now() - cacheAt < maxAge) return cache;
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const r = await NBV.net.req(FEED, { timeout: TIMEOUT, retries: 0, cache: 'no-store' });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        if (!/json/i.test(r.headers.get('content-type') || '')) throw new Error('tipo de contenido no JSON');
        const data = clean(JSON.parse(await readLimited(r)));
        cache = data; cacheAt = Date.now();
        return data;
      } catch (e) { throw new Error(`VATSIM: feed no disponible (${e?.name === 'SyntaxError' ? 'JSON no válido' : String(e?.message || e).slice(0, 60)})`); }
    })();
    try { return await inflight; } finally { inflight = null; }
  }
  function last() { const p = shared(); return p ? p.last() : cache; }
  // Desactualizado: sin hora, de más de 2 min o con la hora adelantada más de 5 min
  function stale(data, now = Date.now()) { const a = data?.updated == null ? NaN : now - data.updated; return !Number.isFinite(a) || a > STALE_MS || a < -300000; }
  // Texto del feed o de Hoppie para mostrar o reenviar: solo ASCII imprimible, sin @ (no queda @everyone/@here), enlaces ni comillas invertidas; recorte n
  const safe = (s, n = 2000) => String(s ?? '').replace(/[^\x20-\x7E\n]+/g, ' ').replace(/@/g, '(at)').replace(/`/g, "'").replace(/https?:\/\/\S*/gi, '[enlace]').slice(0, n);
  const pilots = d => d?.pilots || [];
  const controllers = d => d?.controllers || [];
  // ATIS de un aeropuerto: ICAO_ATIS, ICAO_D_ATIS o ICAO_A_ATIS (misma forma que NBV.ivao.atisFor).
  // use 'A' (llegada) o 'D' (salida): solo ICAO_<use>_ATIS e ICAO_ATIS, con el de la preferencia primero (A3: el de salida no vale en ARR INFO); sin use, los tres
  function atisFor(data, icao, use) {
    icao = up(icao); if (!/^[A-Z0-9]{4}$/.test(icao)) return [];
    const order = use === 'A' || use === 'D' ? [`${icao}_${use}_ATIS`, `${icao}_ATIS`] : [`${icao}_ATIS`, `${icao}_D_ATIS`, `${icao}_A_ATIS`];
    return (data?.atis || []).filter(a => order.includes(a.callsign) && a.text_atis)
      .sort((a, b) => order.indexOf(a.callsign) - order.indexOf(b.callsign))
      .map(a => ({ station: a.callsign, letter: a.atis_code, text: a.text_atis, frequency: a.frequency }));
  }
  // ATC relevante: la regla de NBV.ivao.atcFor (posiciones del ICAO + CTR/FSS del país), sin _OBS ni 199.998
  function atcFor(data, icao, { includeGround = false } = {}) {
    icao = up(icao); if (!/^[A-Z0-9]{4}$/.test(icao)) return [];
    const p2 = icao.substring(0, 2);
    return controllers(data).filter(c => !/_OBS$/.test(c.callsign) && c.frequency !== '199.998').map(c => ({ ...c, type: atcType(c.callsign) })).filter(c => {
      if (!includeGround && (c.type === 'GND' || c.type === 'DEL')) return false;
      return c.callsign.startsWith(icao) || ((c.type === 'CTR' || c.type === 'FSS') && c.callsign.startsWith(p2));
    });
  }
  // ── Adaptador a la forma de piloto de IVAO (paso 6). Función pura: valida de nuevo (acepta la lectura limpia o cruda) y construye campo a campo.
  const GND_GS = 50, GND_NM = 5, GND_FT = 10000, GND_ABOVE_FT = 1000; // regla de suelo D11
  const tableApt = icao => { const c = APT_COORDS[icao]; return c ? { lat: c[0], lon: c[1], elev: c[2] } : null; };
  const hhmm = v => { const m = /^(\d{2})(\d{2})$/.exec(up(v)); return m && +m[1] < 24 && +m[2] < 60 ? { h: +m[1], m: +m[2] } : null; };
  // Nivel del plan → «F350»/«A050»; lo que no se reconoce queda vacío (la letra es informativa: parseLevel trata F y A igual; sin verificar formatos métricos)
  function planLevel(v) {
    const s = up(v); let m = /^F(?:L)?(\d{3})$/.exec(s) || /^A(\d{3})$/.exec(s);
    if (m) return s[0] + m[1];
    if (!/^\d{1,5}$/.test(s)) return '';
    const n = +s, h = Math.round(n / 100);
    if (n < 1000) return n > 0 ? 'F' + String(n).padStart(3, '0') : '';
    return n % 100 === 0 && h < 1000 ? (n >= 18000 ? 'F' : 'A') + String(h).padStart(3, '0') : '';
  }
  // Suelo por aeropuerto: del plan (con coordenadas: ≤5 NM; sin ellas: <10.000 ft) y el más cercano de APT_COORDS (desvíos). Gana 'coords'.
  // Con elevación conocida (c.elev), 'coords' exige además altitud ≤ elevación + 1.000 ft; si no, ese aeropuerto cuenta como 'alt' (<10.000 ft: llegada deducida, reversible)
  function groundBasis(lat, lon, alt, gs, icaos, apt) {
    if (gs === null || gs >= GND_GS) return null;
    let alt_ = false;
    const near = (la, lo) => lat !== null && lon !== null && haversineNm(lat, lon, la, lo) <= GND_NM;
    const low = alt !== null && alt < GND_FT;
    const at = c => !near(c.lat, c.lon) ? null : typeof c.elev !== 'number' || (alt !== null && alt <= c.elev + GND_ABOVE_FT) ? 'coords' : low ? 'alt' : null;
    for (const i of icaos) { const c = apt(i), b = c ? at(c) : low ? 'alt' : null; if (b === 'coords') return 'coords'; if (b) alt_ = true; }
    for (const k in APT_COORDS) { const b = at({ lat: APT_COORDS[k][0], lon: APT_COORDS[k][1], elev: APT_COORDS[k][2] }); if (b === 'coords') return 'coords'; if (b) alt_ = true; }
    return alt_ ? 'alt' : null;
  }
  // apt(icao) → {lat, lon} | null: solo para pruebas; en producción no se pasa (regla A2: OPS y servidor usan la misma APT_COORDS)
  function toPilot(p, { apt: aptIn = tableApt } = {}) {
    const apt = icao => { const c = aptIn(icao); return c && Number.isFinite(c.lat) && Number.isFinite(c.lon) ? c : null; };
    const callsign = up(p?.callsign); if (!/^[A-Z0-9]{3,10}$/.test(callsign)) return null;
    const f = p.flight_plan && typeof p.flight_plan === 'object' ? p.flight_plan : {};
    const dep = only(f.departure, /^[A-Z0-9]{4}$/), arr = only(f.arrival, /^[A-Z0-9]{4}$/), alt2 = only(f.alternate, /^[A-Z0-9]{4}$/);
    const latitude = num(p.latitude, -90, 90), longitude = num(p.longitude, -180, 180), altitude = num(p.altitude, -2000, 100000), groundSpeed = num(p.groundspeed, 0, 3000);
    const dt = hhmm(f.deptime), et = hhmm(f.enroute_time), basis = groundBasis(latitude, longitude, altitude, groundSpeed, [dep, arr, alt2].filter(Boolean), apt);
    const lastTrack = { latitude, longitude, altitude, groundSpeed, heading: num(p.heading, 0, 360), onGround: basis !== null, groundBasis: basis, derived: true };
    const qnh = num(p.qnh_mb, 800, 1100), feedTs = ts(up(p.last_updated)); // feedTs: instante del piloto en el feed (last_updated): dos pasadas con el mismo no cuentan como dos en gndRun/airRun
    if (qnh !== null) lastTrack.qnh_mb = qnh;
    if (Number.isFinite(feedTs)) lastTrack.feedTs = feedTs;
    const dist = icao => { const c = icao && latitude !== null && longitude !== null ? apt(icao) : null; return c ? haversineNm(latitude, longitude, c.lat, c.lon) : undefined; };
    const dd = dist(dep), ad = dist(arr);
    if (dd !== undefined) lastTrack.departureDistance = dd;
    if (ad !== undefined) lastTrack.arrivalDistance = ad;
    return { callsign, lastTrack, flightPlan: { departureId: dep, arrivalId: arr, aircraftId: only(f.aircraft_short, /^[A-Z0-9]{2,4}$/),
      departureTime: dt && (dt.h || dt.m) ? up(f.deptime) : null, eet: et ? et.h * 3600 + et.m * 60 : null, level: planLevel(f.altitude) } };
  }
  // A11: hora del feed («07:05Z», «--:--Z» si no la trae) para los textos de TRAFFIC y ATIS del OPS
  const feedHm = d => d?.updated == null || !Number.isFinite(d.updated) ? '--:--Z' : new Date(d.updated).toISOString().slice(11, 16) + 'Z';
  const api = { get, last, clean, stale, safe, feedHm, pilots, controllers, atisFor, atcFor, toPilot, planLevel, TTL, FEED, STALE_MS, MAX_BYTES, TIMEOUT };
  return api;
})();
// ══════════════════════════════════════════════════════════════════
//  GEO
// ══════════════════════════════════════════════════════════════════
function haversineNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065, toR = Math.PI / 180;
  const dLat = (lat2 - lat1) * toR, dLon = (lon2 - lon1) * toR;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toR) * Math.cos(lat2 * toR) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
function bearing(lat1, lon1, lat2, lon2) {
  const toR = Math.PI / 180, dLon = (lon2 - lon1) * toR;
  const y = Math.sin(dLon) * Math.cos(lat2 * toR);
  const x = Math.cos(lat1 * toR) * Math.sin(lat2 * toR) - Math.sin(lat1 * toR) * Math.cos(lat2 * toR) * Math.cos(dLon);
  return ((Math.atan2(y, x) * 180 / Math.PI) + 360) % 360;
}
const bearingTo = bearing;
function isAhead(pLat, pLon, pHdg, tLat, tLon) {
  let diff = Math.abs(bearing(pLat, pLon, tLat, tLon) - (pHdg || 0));
  if (diff > 180) diff = 360 - diff;
  return diff < 100;
}
// SIGMET (6.3): formas = lista de polígonos (AREAS) o un solo polígono o un punto; devuelve siempre lista de anillos [{lat,lon}]
function sigmetShapes(coords, geom) {
  if (!Array.isArray(coords) || !coords.length) return [];
  const rings = Array.isArray(coords[0]) ? coords : [coords]; // lista de polígonos (AREAS) o un solo anillo/punto
  return rings.filter(Array.isArray).map(r => r.filter(p => p && isFinite(p.lat) && isFinite(p.lon)).map(p => ({ lat: +p.lat, lon: +p.lon }))).filter(r => r.length);
}
// Distancia de un punto a un segmento (NM) con proyección plana local centrada en el punto; a y b ya en NM
function distSegNm(ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}
// Distancia de un punto a un anillo SIGMET: 0 si está dentro; si no, al lado más cercano. Longitudes desenrolladas (antimeridiano).
// shortcut: un polígono que rodea el polo sin vértice en 90°N/S se trata como plano; pasar a geometría esférica si la API los trae.
function distToRingNm(lat, lon, ring, open = false) { // open: polilínea sin cerrar (geom LINE): sin «dentro» y sin lado de cierre
  const r = []; let prev = null;
  for (const p of ring) { let l = p.lon; if (prev !== null) { while (l - prev > 180) l -= 360; while (l - prev < -180) l += 360; } r.push({ lat: p.lat, lon: l }); prev = l; }
  if (r.length === 1) return haversineNm(lat, lon, r[0].lat, r[0].lon);
  const k = 60 * Math.cos(lat * Math.PI / 180);
  let best = Infinity;
  for (const dl of [0, 360, -360]) {
    const x = lon + dl;
    if (!open && r.length > 2) { // dentro (ray casting)
      let inside = false;
      for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
        if (((r[i].lat > lat) !== (r[j].lat > lat)) && (x < (r[j].lon - r[i].lon) * (lat - r[i].lat) / (r[j].lat - r[i].lat) + r[i].lon)) inside = !inside;
      }
      if (inside) return 0;
    }
    for (let i = 0; i < (open ? r.length - 1 : r.length); i++) {
      const a = r[i], b = r[(i + 1) % r.length];
      best = Math.min(best, distSegNm((a.lon - x) * k, (a.lat - lat) * 60, (b.lon - x) * k, (b.lat - lat) * 60));
    }
  }
  return best;
}
// Distancia mínima de un punto a un SIGMET (NM). coords: lista de puntos o lista de polígonos (geom AREAS).
// marginNm se resta a los SIGMET de un punto y a los de línea (geom LINE: polilínea sin cerrar; «WI nn NM OF LINE»).
function distToPolyNm(lat, lon, coords, geom, marginNm = 0) {
  let min = Infinity;
  for (const ring of sigmetShapes(coords, geom)) {
    const line = geom === 'LINE', d = distToRingNm(lat, lon, ring, line);
    min = Math.min(min, ring.length === 1 || line ? Math.max(0, d - (marginNm || 0)) : d);
  }
  return min;
}

// [lat, lon, elevación en ft]. Elevaciones: aviationweather.gov/api/data/airport, 2026-12-04 (m → ft). La tercera cifra la usa NBV.vatsim (suelo: «coords» solo hasta elevación + 1.000 ft).
const APT_COORDS = {
  'LEMD':[40.472,-3.561,1932],'LEBL':[41.297,2.078,7],'LEPA':[39.551,2.739,26],'LEAL':[38.282,-0.558,85],
  'LEMG':[36.675,-4.499,16],'LEZL':[37.418,-5.893,85],'LEBB':[43.301,-2.911,125],'LEST':[42.896,-8.415,1191],
  'LECO':[43.302,-8.377,262],'LEVX':[42.232,-8.627,830],'LEVC':[39.489,-0.473,190],'LEXJ':[43.427,-3.820,3],
  'LEAS':[43.564,-6.035,394],'LEIB':[38.873,1.373,13],'LEZG':[41.666,-1.042,804],'LEGE':[41.901,2.760,459],
  'GCXO':[28.483,-16.341,2077],'GCLP':[27.932,-15.387,52],'GCFV':[28.453,-13.864,82],'GCTS':[28.045,-16.572,194],
  'GCRR':[28.945,-13.605,30],'GCLA':[28.626,-17.756,66],
  // aviationweather.gov/api/data/airport, 2026-12-04 (paso 5 de la 6.3)
  // Elevaciones de estos cuatro: AIP ENAIRE AD 2 (LEGR 1860, LEJR 93, LEMH 303, LERS 233 ft), consultado 2026-12-06
  'LEGR':[37.188,-3.776,1860],'LEJR':[36.744,-6.061,93],'LEMH':[39.864,4.221,303],'LERS':[41.148,1.168,233],
  'LPPT':[38.774,-9.134,322],'LPPR':[41.236,-8.681,210],'LPFR':[37.014,-7.966,10],'LPMA':[32.694,-16.774,358],
  'LFPG':[49.010,2.548,351],'LFPO':[48.723,2.359,289],'LFBO':[43.629,1.364,492],'LFML':[43.437,5.214,66],
  'LFMN':[43.658,7.216,13],'LFLL':[45.726,5.091,768],'LFSB':[47.590,7.529,860],
  'EGLL':[51.470,-0.461,85],'EGKK':[51.148,-0.190,190],'EGSS':[51.885,0.235,331],'EGGW':[51.875,-0.368,522],
  'EGCC':[53.354,-2.275,256],'EGGP':[53.334,-2.850,75],'EGPH':[55.950,-3.373,95],'EGBB':[52.454,-1.748,299],
  'EDDF':[50.033,8.570,371],'EDDM':[48.354,11.786,1460],'EDDB':[52.362,13.509,157],'EDDL':[51.289,6.767,121],
  'EDDK':[50.866,7.143,302],'EDDS':[48.690,9.222,1227],'EDDH':[53.630,9.988,26],
  'LIRF':[41.800,12.239,7],'LIMC':[45.630,8.723,725],'LIPZ':[45.505,12.352,10],'LIPE':[44.535,11.289,125],
  'LIMF':[45.200,7.650,968],'LIRN':[40.886,14.291,249],'LICC':[37.467,15.066,20],'LICJ':[38.176,13.091,66],
  'EHAM':[52.308,4.764,-7],'EBBR':[50.901,4.484,161],'EBCI':[50.459,4.454,607],'EIDW':[53.421,-6.270,246],'EICK':[51.841,-8.491,518],
  'ESSA':[59.652,17.919,118],'ESGG':[57.663,12.280,499],'ENGM':[60.194,11.100,669],'ENBR':[60.294,5.218,161],'EKCH':[55.618,12.656,13],
  'LOWW':[48.110,16.570,587],'LSZH':[47.458,8.548,1391],'LSGG':[46.238,6.109,1348],
  'LKPR':[50.101,14.260,1194],'EPWA':[52.166,20.967,351],'EPKK':[50.078,19.785,778],
  'LGAV':[37.936,23.944,272],'LGTS':[40.520,22.971,13],'LGIR':[35.340,25.180,121],
  'LTFM':[41.275,28.752,325],'LTAI':[36.899,30.800,164],'LTBS':[36.713,28.793,7],
};
function calcDistToAirport(lat, lon, icao) {
  const c = APT_COORDS[String(icao || '').toUpperCase()];
  return c ? haversineNm(lat, lon, c[0], c[1]) : null;
}

// ══════════════════════════════════════════════════════════════════
//  MENSAJES DE DISCORD (6.2) — payloads de los embeds, sin DOM, red ni almacenamiento: los usan el OPS (09-discord.js,
//  que los envía por su cola) y el núcleo del monitor. NBV.APP y NBV.VERSION van en el pie
//  NBV.dcMsg: COLORS · embed(o) · card(entry, flt, { phase, telex }) · report(entry, report) · dispatch(entry, alert) · daily(sum)
// ══════════════════════════════════════════════════════════════════
function dTrunc(s, max = 1024) { s = String(s || ''); return s.length > max ? s.slice(0, max - 1) + '…' : s; }
NBV.dcMsg = (() => {
  const COLORS = { PREFLIGHT: 0xFBBF24, ENROUTE: 0x60A5FA, DESCENT: 0xA78BFA, LANDED: 0x34D399, DETECTED: 0x2E8CF0, TELEX: 0x6EE7B7, ALERT: 0xF87171, TEST: 0x7289DA };
  function embed({ color, title, description = undefined, fields = [], footer = '' }) {
    return { embeds: [{ color, title: dTrunc(title, 256), description: description ? dTrunc(description, 4000) : undefined,
      fields: fields.slice(0, 25).map(f => ({ name: dTrunc(f.name, 256), value: dTrunc(String(f.value || '—'), 1024), inline: f.inline !== false })),
      footer: { text: footer || `AirNubeiro ${NBV.APP || 'ACARS'} v${NBV.VERSION} • ${new Date().toISOString().slice(11, 19)}Z` },
      timestamp: new Date().toISOString() }] };
  }

  const DC_CARD_MAX = 4000; // descripción del embed (Discord admite 4096)
  const DC_ST_LABEL = { sent: 'enviado', delivered: 'entregado', held: 'retenido', unpicked: 'sin recoger', error: 'error', sending: 'enviando', pending: 'pendiente', skip: 'omitido' };
  const dcHM = t => new Date(t).toISOString().slice(11, 16) + 'Z';
  // opts.phase / opts.telex: qué líneas entran (en el OPS, sus casillas de Discord)
  function card(entry, flt = {}, { phase: withPhase, telex }) {
    const t = entry.t || {}, ev = [], vat = (entry.red || flt.red) === 'vatsim'; // 6.3: la red solo se muestra si es VATSIM (la salida de IVAO no cambia)
    const add = (at, txt) => { if (at) ev.push({ at, txt }); };
    add(t.det, vat ? 'Detectado en VATSIM' : 'Detectado en IVAO');
    const ded = !!(entry.arrivalDeduced || flt.arrivalDeduced); // 6.3: llegada solo deducida (VATSIM, sin coordenadas o por altitud)
    for (const k of ['out', 'off', 'on', 'in']) add(t[k], k === 'on' && ded ? 'ON · llegada (deducida)' : k.toUpperCase());
    // 6.0 (revisión): «Fase ENROUTE» y «Fase LANDED» salían de t.off y t.on, el mismo minuto que las líneas OFF y ON (los tiempos del
    // simulador pisan a los de IVAO en la fila): eran líneas repetidas. Queda la de DESCENT, que no tiene OOOI
    if (withPhase) add(t.dsc, 'Fase DESCENT');
    if (telex) for (const [k, at] of Object.entries(flt.msgSentAt || {})) {
      const st = flt.msgStatus?.[k];
      add(at, `TELEX ${k.toUpperCase().replace(/_/g, ' ')}${st ? ' · ' + (DC_ST_LABEL[st] || st) : ''}`);
    }
    if (telex) for (const x of flt.dcTelex || []) add(x.at, `TELEX ${x.auto ? 'AUTO' : 'MANUAL'} · ${x.ok ? 'enviado' : 'error'}`);
    for (const k of ['alDiv', 'alDep', 'alArr', 'alLost']) if (entry[k]?.t) add(entry[k].t, `⚠ ${entry[k].txt || ''}`);
    ev.sort((a, b) => a.at - b.at);
    const lines = ev.map(e => `${dcHM(e.at)} ${e.txt}`);
    while (lines.length > 1 && lines.join('\n').length > DC_CARD_MAX) lines.shift(); // se recorta por el principio (lo más antiguo)
    const cs = entry.cs || flt.callsign || '?', dep = entry.dep || flt.dep || '?', arr = entry.arr || flt.arr || '?';
    const route = entry.arrOrig && entry.arrOrig !== arr ? `${dep}→${entry.arrOrig} ⇒ ${arr}` : `${dep}→${arr}`;
    const phase = flt.phase || (entry.st === 'completado' ? 'LANDED' : 'PREFLIGHT');
    const p = embed({ color: COLORS[phase] || COLORS.DETECTED, title: `✈ ${cs} ${route}`, description: lines.join('\n') || undefined,
      fields: [{ name: 'Avión', value: flt.aircraft || entry.ac || '—' }, { name: 'Piloto', value: flt.pilotName || entry.pilot || '—' }, { name: 'Fase', value: phase }, ...(vat ? [{ name: 'Red', value: 'VATSIM' }] : [])],
      footer: `AirNubeiro ${NBV.APP || 'OPS'} v${NBV.VERSION}` });
    // Pie y timestamp sin la hora actual: el payload solo cambia cuando cambia el vuelo (si no, cada pasada sería una edición)
    p.embeds[0].timestamp = ev.length ? new Date(ev[ev.length - 1].at).toISOString() : undefined;
    return p;
  }

  // 6.0: informe de fin de vuelo (NBV.flightReport) como embed; Mensajes y la nota del perfil a lo ancho
  function report(entry, report) {
    return embed({ color: COLORS.LANDED, title: `📋 Informe ${entry.cs} ${entry.dep || '?'}→${entry.arr || '?'}`,
      fields: report.fields.slice(0, 25).map(f => ({ name: f.label, value: f.value, inline: !/^(Mensajes|Nota)/.test(f.label) })) });
  }
  // 6.0 (fase 2): alerta de despacho (NBV.dispatch) como mensaje nuevo: rojo el desvío y la desconexión, ámbar los retrasos
  const DC_DISPATCH_TITLE = { div: 'Desvío', dep: 'Retraso de salida', arr: 'Retraso de llegada', lost: 'Desconexión en vuelo' };
  function dispatch(entry, alert) {
    return embed({ color: alert.type === 'div' || alert.type === 'lost' ? COLORS.ALERT : 0xFBBF24,
      title: `⚠ ${entry.cs} — ${DC_DISPATCH_TITLE[alert.type] || alert.type}`,
      fields: [{ name: 'Ruta', value: `${entry.dep || '?'}→${entry.arrOrig || entry.arr || '?'}` }, { name: 'Detalle', value: dTrunc(alert.text, 512), inline: false }] });
  }
  // 6.0 (fase 2): resumen diario (NBV.dispatch.daySummary) como un mensaje
  function daily(sum) {
    return embed({ color: COLORS.DETECTED, title: `📊 Resumen del día ${sum.day}`, description: sum.text });
  }

  return { COLORS, embed, card, report, dispatch, daily };
})();
// ══════════════════════════════════════════════════════════════════
//  FASE DE VUELO — phpVMS > estado IVAO > tendencia vertical real > heurística
//  5.3.1 (vuelo de prueba 07-nov-2026, LECO→LEAS): `lastTrack.altitudeDifference` de IVAO NO es una tendencia
//  vertical, es la diferencia fija entre altitud real y barométrica (−335…+778 ft en crucero en el whazzup).
//  Usarla como «está bajando» marcaba DESCENT a 3.500 ft en el ascenso. Ahora el descenso se decide con la
//  tendencia real entre pasadas (o la velocidad vertical de FSUIPC, si es tu avión) y cerca del destino.
// ══════════════════════════════════════════════════════════════════
const PHASE_DSC = { STEP_FT: 150, SIM_VS: -400, RUNS: 2, BELOW_MAX_FT: 1000 };

// Tendencia vertical acumulada: dscRun = pasadas seguidas bajando; maxAlt = altitud máxima del tramo.
// simVs (ft/min, opcional) manda sobre la diferencia de altitud entre pasadas.
function phaseTrend(prev, alt, simVs = null) {
  // ivaoAlt: la altitud de IVAO de la pasada anterior (flt.alt puede venir del simulador, con otra referencia)
  const prevAlt = prev && typeof prev.ivaoAlt === 'number' ? prev.ivaoAlt : prev && typeof prev.alt === 'number' ? prev.alt : alt;
  const maxAlt = Math.max(prev?.maxAlt || 0, alt);
  let run = prev?.dscRun || 0;
  const down = typeof simVs === 'number' ? simVs <= PHASE_DSC.SIM_VS : prevAlt - alt >= PHASE_DSC.STEP_FT;
  const up = typeof simVs === 'number' ? simVs >= 300 : alt - prevAlt >= PHASE_DSC.STEP_FT;
  if (down) run++;
  else if (up || maxAlt - alt < 300) run = 0; // sube, o ha vuelto al nivel de crucero
  return { dscRun: run, maxAlt };
}
// Cerca del destino para empezar a bajar: ~4 NM por cada 1.000 ft + 30 NM (FL170 ≈ 98 NM, FL370 ≈ 178 NM)
function phaseNearDest(arrDist, alt) { return arrDist === null || arrDist <= Math.max(40, alt / 1000 * 4 + 30); }

// 6.3 (paso 7): reglas SOLO para pilotos con suelo derivado (lastTrack.derived, NBV.vatsim.toPilot); IVAO no pasa por aquí.
// Suelo = GS < 50 y aeropuerto (derivado); hace falta confirmarlo en DRV.GND_RUN pasadas seguidas (gndRun).
const DRV = { GND_RUN: 2, REAL_FLIGHT_FT: 500, BACK_FT: 300, BACK_GS: 50, AIR_RUN: 2, AIR_GS: 80, LEG_RUN: 10, STALE_MS: 300000 }; // STALE_MS: ausencia; por encima del intervalo del OPS (45 s por defecto, configurable) y del servidor (60 s)
// Las cuentas de pasadas seguidas se reinician si pasó más de STALE_MS desde la pasada anterior (ausencia del feed); sin now no se envejece
const stale = (prev, now) => typeof now === 'number' && typeof prev?.lastSeen === 'number' && now - prev.lastSeen > DRV.STALE_MS;
// Misma hora del feed que la pasada anterior (feedTs): la pasada no cuenta
const sameFeed = (prev, lt) => typeof lt.feedTs === 'number' && prev?.feedTs === lt.feedTs;
const derivedRun = (prev, lt, now) => lt.onGround === true ? (stale(prev, now) ? 0 : prev?.gndRun || 0) + (sameFeed(prev, lt) ? 0 : 1) : 0;
// pasadas seguidas en el aire con GS > 50 (para salir de un LANDED deducido tras una pausa)
const derivedAir = (prev, lt, now) => lt.onGround !== true && safeNum(lt.groundSpeed) > DRV.AIR_GS ? (stale(prev, now) ? 0 : prev?.airRun || 0) + (sameFeed(prev, lt) ? 0 : 1) : 0;
// Devuelve la fase, o null si no decide (en el aire y no en LANDED: sigue la heurística de detectPhase).
function derivedPhase(pilot, prev, tr, now) {
  const lt = pilot.lastTrack || {}, gs = safeNum(lt.groundSpeed), alt = safeNum(lt.altitude), prevPhase = prev?.phase || null;
  const run = derivedRun(prev, lt, now);
  if (prevPhase === 'LANDED') {
    const nd = safeStr(pilot.flightPlan?.departureId).toUpperCase(), na = safeStr(pilot.flightPlan?.arrivalId).toUpperCase();
    if (run >= DRV.GND_RUN && nd && na && (nd !== prev.dep || na !== prev.arr)) return 'PREFLIGHT'; // pierna nueva
    // Vuelta atrás (falso LANDED): solo en una llegada DEDUCIDA cuyo envío no se ha dado (arrivalSent lo pone el botón «Enviar llegada»); no depende de sent.landed (el servidor no envía)
    // Sale con GS > 50 y +300 ft sobre la llegada, o en el aire con GS > 50 durante AIR_RUN pasadas seguidas
    if (prev.arrivalDeduced && !prev.arrivalSent && (prev.taxiRun || 0) < DRV.LEG_RUN && gs > DRV.BACK_GS && // B10: con LEG_RUN pasadas de rodaje (en suelo con GS > 0; una pausa con GS 0 no suma) no se deshace (volver a despegar es otra pierna)
       (alt >= (typeof prev.arrivalAlt === 'number' ? prev.arrivalAlt : alt) + DRV.BACK_FT || derivedAir(prev, lt, now) >= DRV.AIR_RUN)) {
      const prevAlt = typeof prev.ivaoAlt === 'number' ? prev.ivaoAlt : typeof prev.alt === 'number' ? prev.alt : alt;
      return alt - prevAlt >= PHASE_DSC.STEP_FT ? 'ENROUTE' : 'DESCENT';
    }
    return 'LANDED';
  }
  // Reinicio con el avión ya en el stand de destino (sin pasada anterior): llegada deducida (mensajes pendientes), nunca PREFLIGHT
  if (!prevPhase && lt.onGround === true && typeof lt.arrivalDistance === 'number' && lt.arrivalDistance < 5 && safeNum(lt.departureDistance) > 20) return 'LANDED';
  if (run >= DRV.GND_RUN) { // vuelo real: la altitud máxima de la pierna supera en 500 ft la de tierra (sin ella, la de ahora)
    const base = typeof prev?.gndAlt === 'number' ? prev.gndAlt : alt;
    if (prevPhase !== 'ENROUTE' && prevPhase !== 'DESCENT') return 'PREFLIGHT';
    if (tr.maxAlt < base + DRV.REAL_FLIGHT_FT) return 'PREFLIGHT'; // nunca voló de verdad (despegue abortado)
    return tr.maxAlt - alt >= DRV.REAL_FLIGHT_FT ? 'LANDED' : prevPhase; // GS 0 sin bajar 500 ft de la altitud máxima: pausa en vuelo, sigue la fase
  }
  // Desde PREFLIGHT no se sale al aire hasta superar gndAlt + 500 ft (una carrera de despegue abortada con GS ≥ 50 no es vuelo); sin gndAlt, como antes
  if (prevPhase === 'PREFLIGHT' && typeof prev.gndAlt === 'number' && alt <= prev.gndAlt + DRV.REAL_FLIGHT_FT) return 'PREFLIGHT';
  return lt.onGround === true ? prevPhase || 'PREFLIGHT' : null; // una sola pasada en suelo no cambia la fase
}

function detectPhase(pilot, prev, trend = null, now) {
  const lt = pilot.lastTrack || {};
  const onGround = lt.onGround === true || lt.onGround === 1;
  const gs = safeNum(lt.groundSpeed), alt = safeNum(lt.altitude);
  const arrDist = typeof lt.arrivalDistance === 'number' ? lt.arrivalDistance : null;
  const st = typeof lt.state === 'string' ? lt.state.toLowerCase() : '';
  const prevPhase = prev?.phase || null;
  // En tierra junto al destino y lejos del origen = ya ha volado (útil al detectarlo por primera vez)
  const atDest = onGround && arrDist !== null && arrDist < 5 && safeNum(lt.departureDistance) > 20;
  const flown = prevPhase === 'ENROUTE' || prevPhase === 'DESCENT' || prevPhase === 'LANDED' || atDest;
  const tr = trend || phaseTrend(prev, alt);
  const descending = tr.dscRun >= PHASE_DSC.RUNS && tr.maxAlt - alt >= PHASE_DSC.BELOW_MAX_FT && phaseNearDest(arrDist, alt);

  if (pilot._phpvmsPhase) {
    const pm = { DEP: 'PREFLIGHT', BST: 'PREFLIGHT', TXI: 'PREFLIGHT', TOF: 'ENROUTE', ICL: 'ENROUTE', ENR: 'ENROUTE', INP: 'ENROUTE',
      APR: 'DESCENT', FIN: 'DESCENT', LDG: 'LANDED', ARR: 'LANDED', ONB: 'LANDED', CMP: 'LANDED' };
    const p = pm[String(pilot._phpvmsPhase).toUpperCase()];
    if (p) return p;
  }
  if (lt.derived === true) { const d = derivedPhase(pilot, prev, tr, now); if (d) return d; }
  if (st) {
    // On Blocks / Landed tras haber volado = LANDED (antes volvía a PREFLIGHT)
    if (st.includes('landed') || st.includes('on block') || st.includes('arrived')) return flown || st.includes('landed') ? 'LANDED' : 'PREFLIGHT';
    if (st.includes('boarding') || st.includes('departing') || st.includes('taxi')) {
      if (prevPhase === 'ENROUTE' || prevPhase === 'DESCENT') return 'LANDED'; // aterrizó entre scans
      if (prevPhase === 'LANDED') {
        // Nueva pierna con el mismo callsign: plan de vuelo distinto → PREFLIGHT
        const nd = safeStr(pilot.flightPlan?.departureId).toUpperCase(), na = safeStr(pilot.flightPlan?.arrivalId).toUpperCase();
        return (nd && na && (nd !== prev.dep || na !== prev.arr)) ? 'PREFLIGHT' : 'LANDED';
      }
      return 'PREFLIGHT';
    }
    if (st.includes('approach') || st.includes('landing') || st.includes('descen')) return 'DESCENT';
    if (st.includes('climb') || st.includes('en route')) {
      if (prevPhase === 'DESCENT') return 'DESCENT';
      if (prevPhase === 'ENROUTE' && descending) return 'DESCENT';
      return 'ENROUTE';
    }
  }
  if (onGround) return flown ? 'LANDED' : 'PREFLIGHT';
  if (prevPhase === 'LANDED') return 'LANDED';
  if (prevPhase === 'DESCENT') return 'DESCENT';
  if (prevPhase === 'ENROUTE' && descending) return 'DESCENT';
  if (gs > 40 || alt > 1000) return 'ENROUTE';
  return prevPhase || 'PREFLIGHT';
}

// ══════════════════════════════════════════════════════════════════
//  LÓGICA DEL MONITOR OPS (v5) — sin DOM, sin red y sin almacenamiento
//  Decide el estado de cada vuelo y qué hay que hacer con él; quien la usa ejecuta
//  las acciones (registro, sonido, Discord, envío a Hoppie). Hoy la usa scan() del
//  OPS Center; está pensada para que la reutilice el futuro monitor en la nube.
//  El tiempo llega como parámetro (now) y las consultas externas como funciones.
// ══════════════════════════════════════════════════════════════════
NBV.opsLogic = (() => {
  const PHASE_DEDUP = { preflight: 90, enroute: 90, descent: 60, landed: 60 }; // minutos sin reenviar tras recargar
  const newSent = () => ({ preflight: false, enroute: false, descent: false, landed: false });

  // Minutos estimados en ruta: plan IVAO → SimBrief → distancia → regla por región
  function estimateEnrouteMin(pilot, flt) {
    const eet = safeNum(pilot.flightPlan?.eet);
    if (eet > 0) return Math.round(eet / 60);
    if (flt._sbEet) return flt._sbEet;
    const lt = pilot.lastTrack || {};
    const total = safeNum(lt.departureDistance) + safeNum(lt.arrivalDistance);
    if (total > 20) return Math.round(total / (flt.gs > 300 ? flt.gs : 440) * 60);
    if (flt.dep !== '????' && flt.arr !== '????') {
      if (flt.dep.substring(0, 2) === flt.arr.substring(0, 2)) return 75;
      if (flt.dep[0] === flt.arr[0]) return 150;
      return 300;
    }
    return 0;
  }

  // Vuelos que ya no están en IVAO. 5.3.1 (vuelo de prueba, 14:51Z): el whazzup puede omitir un avión 1–2 min
  // (pasó en la carrera de despegue y tras aterrizar) y el vuelo se daba por desconectado en la primera pasada.
  // Ahora hace falta faltar OFFLINE_SCANS pasadas seguidas y OFFLINE_GRACE_MS, y nunca mientras el simulador
  // (FSUIPC) siga dando datos de ese avión (simLive). A los 5 min de desconectado se elimina.
  // 5.5.2 (A1): IVAO deja de listar al piloto varios minutos en el rodaje de llegada. Desconectado, el vuelo sigue en el
  // dashboard (tarjeta en gris) hasta OFFLINE_KEEP: 15 min en DESCENT y LANDED, 5 min en el resto (como antes).
  const OFFLINE_SCANS = 3, OFFLINE_GRACE_MS = 180000;
  const OFFLINE_KEEP = { arrival: 900000, other: 300000 };
  const keepMs = f => (f.phase === 'DESCENT' || f.phase === 'LANDED') ? OFFLINE_KEEP.arrival : OFFLINE_KEEP.other;
  function offline(flights, onlineCs, now, { simLive = null } = {}) {
    const gone = [];
    for (const cs of Object.keys(flights)) {
      const f = flights[cs];
      if (onlineCs.has(cs) || f.srcPhpvms) { f.missSince = null; f.missScans = 0; continue; }
      if (f.offlineSince) { if (now - f.offlineSince > keepMs(f)) delete flights[cs]; continue; }
      if (simLive && simLive(cs)) { f.missSince = null; f.missScans = 0; continue; }
      f.missSince = f.missSince || now; f.missScans = (f.missScans || 0) + 1;
      if (f.missScans >= OFFLINE_SCANS && now - f.missSince >= OFFLINE_GRACE_MS) { f.offlineSince = now; gone.push({ type: 'offline', cs }); }
    }
    return gone;
  }

  // 6.0: nivel del plan IVAO en pies: F330 (FL) y A045 (cientos de pies) ×100; S1130 (decenas de metros) → pies. Si no se entiende, 0
  function parseLevel(level) {
    const s = safeStr(level).trim().toUpperCase();
    let m = s.match(/^[FA](\d{3})$/);
    if (m) return Number(m[1]) * 100;
    m = s.match(/^S(\d{4})$/);
    return m ? Math.round(Number(m[1]) * 10 * 3.28084) : 0;
  }

  // Estado nuevo de un vuelo a partir del piloto IVAO, el estado anterior y los datos de phpVMS (pv).
  // Eventos, en orden: newLeg (misma matrícula, nueva pierna), detected (primera vez), phase (cambio de fase).
  function update(pilot, prevIn, { now, pv, simVs = null }) {
    const cs = pilot.callsign.toUpperCase();
    const fp = pilot.flightPlan, track = pilot.lastTrack || {};
    const curDep = safeStr(fp?.departureId).toUpperCase(), curArr = safeStr(fp?.arrivalId).toUpperCase();
    const events = [];
    let prev = prevIn || null;
    if (prev?.srcPhpvms) prev = { ...prev, srcPhpvms: false }; // pasa a IVAO como fuente principal
    if (pv?.phpvmsPhase) pilot._phpvmsPhase = pv.phpvmsPhase;
    const trend = phaseTrend(prev, safeNum(track.altitude), simVs); // 5.3.1: tendencia vertical real
    let newPhase = detectPhase(pilot, prev, trend, now);
    // 5.5.2 (A2): aterrizado por el simulador (simLanding). El whazzup llega con retraso y puede seguir dando al piloto en el aire
    // (Approach, En Route): con la misma ruta no se vuelve a DESCENT ni se repiten los mensajes de llegada
    const sameRoute = prev && (!curDep || curDep === prev.dep) && (!curArr || curArr === prev.arr);
    // Revisión: la guarda caduca a los SIM_GUARD_MS (5 min); el retraso del whazzup es de 1–2 min
    if (prev?.landedBySim && (newPhase === 'ENROUTE' || newPhase === 'DESCENT') && sameRoute && now - prev.landedBySim < SIM_GUARD_MS) newPhase = 'LANDED';

    // Nueva pierna con el mismo callsign → reiniciar estado de mensajes
    if (prev && prev.phase === 'LANDED' && newPhase === 'PREFLIGHT') {
      events.push({ type: 'newLeg', cs, dep: curDep, arr: curArr });
      prev = { ...prev, phase: 'PREFLIGHT', sent: newSent(), msgStatus: {}, msgBodies: {}, msgDelivered: {}, msgSentAt: {}, dcTelex: [], enrouteStart: 0, estEnrouteMin: 0,
        riSent1: false, riSent2: false, assignedParking: null, standSrc: null, standPos: null, lastRouteInfo: 0, riFrom: 0, routeInfoCount: 0, firstSeen: now, plannedDepTime: null, dep: curDep, arr: curArr,
        maxAlt: 0, maxGs: 0, crzGsSum: 0, crzGsN: 0, dscRun: 0, oooi: {}, landedBySim: null, planLevel: 0, arrOrig: curArr, depOrig: curDep, planEetMin: 0,
        arrivalDeduced: false, gndRun: 0, gndAlt: null, arrivalAlt: null, airRun: 0, arrivalSent: false }; // 6.3: campos de suelo derivado (inocuos en IVAO: el flt solo los lleva con derived) // planLevel: el de la pierna nueva sale de su plan
    }
    // 6.0: GS máxima (en el aire) y media de crucero: ENROUTE en el aire, a menos de 2.000 ft de la altitud máxima y sin subir (menos de 200 ft
    // sobre la pasada anterior de IVAO, ivaoAlt: flt.alt puede ser la del simulador; en la subida la altitud actual es la máxima).
    // Las tres vuelven a 0 en PREFLIGHT, como maxAlt.
    // planLevel en pies del nivel del plan IVAO (F330, A045, S1130); no interviene en el crucero (el ATC puede dejarlo más bajo)
    const gs = safeNum(track.groundSpeed), alt = safeNum(track.altitude), onGround = track.onGround === true || track.onGround === 1;
    const planLevel = parseLevel(fp?.level) || prev?.planLevel || 0, planKind = /^A\d/i.test(fp?.level || '') ? 'A' : fp?.level ? 'F' : prev?.planKind || null; // C6: la letra del plan (A = altitud, F = nivel)
    // 6.0: destino original de la pierna (para el desvío): sigue al plan solo en PREFLIGHT en tierra; EET del plan IVAO en minutos (no SimBrief ni estimación)
    // 6.0 (revisión): «????» o vacío no cuenta como destino (un vuelo sin plan no se queda con «????» al presentarlo); depOrig, igual con el origen
    const icao = v => (v && v !== '????' ? v : '');
    const keepOrig = !(newPhase === 'PREFLIGHT' && onGround);
    const arrOrig = (keepOrig && icao(prev?.arrOrig)) || curArr || icao(prev?.arr) || null;
    const depOrig = (keepOrig && icao(prev?.depOrig)) || curDep || icao(prev?.dep) || null;
    const planEetMin = safeNum(fp?.eet) > 0 ? Math.round(fp.eet / 60) : (prev?.planEetMin || 0);
    const cruise = newPhase === 'ENROUTE' && !onGround && trend.maxAlt - alt < 2000 && alt - (prev?.ivaoAlt ?? prev?.alt ?? alt) < 200;
    const flt = {
      callsign: cs, phase: newPhase, prevPhase: prev?.phase || null,
      dep: curDep || prev?.dep || pv?.dep || '????',
      arr: curArr || prev?.arr || pv?.arr || '????',
      alt: safeNum(track.altitude), prevAlt: prev?.alt ?? safeNum(track.altitude),
      gs: safeNum(track.groundSpeed), heading: safeNum(track.heading) || prev?.heading || 0,
      onGround: track.onGround === true || track.onGround === 1,
      lat: safeNum(track.latitude), lng: safeNum(track.longitude),
      aircraft: safeStr(fp?.aircraftId) || prev?.aircraft || pv?.aircraft || '????',
      ivaoState: safeStr(track.state),
      arrivalDist: typeof track.arrivalDistance === 'number' ? track.arrivalDistance : null,
      pilotName: prev?.pilotName || pv?.pilotName || '', pilotIdent: prev?.pilotIdent || pv?.pilotIdent || '',
      registration: prev?.registration || pv?.registration || '', acName: prev?.acName || pv?.acName || '',
      phpvmsRoute: prev?.phpvmsRoute || pv?.route || '', planFL: prev?.planFL || pv?.planFL || 0,
      progressPct: pv?.progressPct || prev?.progressPct || 0,
      arrLat: prev?.arrLat ?? pv?.arrLat ?? null, arrLon: prev?.arrLon ?? pv?.arrLon ?? null,
      pirepId: prev?.pirepId || pv?.pirepId || null, _phpvmsPhase: pv?.phpvmsPhase || '',
      plannedDepTime: prev?.plannedDepTime ?? fp?.departureTime ?? null,
      firstSeen: prev?.firstSeen || now, lastSeen: now,
      enrouteStart: prev?.enrouteStart || 0, estEnrouteMin: prev?.estEnrouteMin || 0, _sbEet: prev?._sbEet || 0,
      riSent1: prev?.riSent1 || false, riSent2: prev?.riSent2 || false,
      assignedParking: prev?.assignedParking || null, standSrc: prev?.standSrc || null, standPos: prev?.standPos || null, lastRouteInfo: prev?.lastRouteInfo || 0, riFrom: prev?.riFrom || 0, routeInfoCount: prev?.routeInfoCount || 0,
      offlineSince: null, missSince: null, missScans: 0, srcSim: false, srcPhpvms: false,
      ivaoAlt: safeNum(track.altitude), maxAlt: newPhase === 'PREFLIGHT' ? 0 : trend.maxAlt, dscRun: trend.dscRun,
      sent: prev?.sent || newSent(), msgStatus: prev?.msgStatus || {}, msgBodies: prev?.msgBodies || {},
      msgDelivered: prev?.msgDelivered || {}, msgSentAt: prev?.msgSentAt || {}, dcTelex: prev?.dcTelex || [], oooi: prev?.oooi || {}, // 6.0: dcTelex, TELEX de la tarjeta viva
      landedBySim: prev?.landedBySim || null,
      maxGs: newPhase === 'PREFLIGHT' ? 0 : Math.max(prev?.maxGs || 0, onGround ? 0 : gs),
      crzGsSum: newPhase === 'PREFLIGHT' ? 0 : (prev?.crzGsSum || 0) + (cruise ? gs : 0),
      crzGsN: newPhase === 'PREFLIGHT' ? 0 : (prev?.crzGsN || 0) + (cruise ? 1 : 0), planLevel, planKind,
      // 6.0 (revisión): cruise, para la ETA del retraso de llegada (NBV.dispatch); sin pasada anterior no se sabe si sube
      arrOrig, depOrig, planEetMin, cruise: cruise && !!prev,
    };
    if (track.derived === true) { // 6.3 (paso 7): estado del suelo derivado; IVAO no lleva estos campos
      const wasLanded = prev?.phase === 'LANDED';
      Object.assign(flt, {
        gndRun: derivedRun(prev, track, now), taxiRun: newPhase === 'LANDED' ? (wasLanded ? prev.taxiRun || 0 : 0) + (track.onGround === true && safeNum(track.groundSpeed) > 0 && !sameFeed(prev, track) ? 1 : 0) : 0, // C2: solo el rodaje (GS > 0) cuenta para LEG_RUN
        airRun: derivedAir(prev, track, now), arrivalSent: !!prev?.arrivalSent, feedTs: track.feedTs ?? null, // arrivalSent: lo pone «Enviar llegada» (opsSendArrival)
        arrivalReverted: wasLanded && (newPhase === 'ENROUTE' || newPhase === 'DESCENT'), // una sola pasada: el registro deshace la llegada
        // en PREFLIGHT en tierra se guarda la altitud de tierra (gndAlt) para exigir vuelo real
        gndAlt: newPhase === 'PREFLIGHT' && onGround ? alt : (prev?.gndAlt ?? null),
        arrivalAlt: newPhase === 'LANDED' ? (wasLanded && typeof prev.arrivalAlt === 'number' ? prev.arrivalAlt : alt) : null,
        arrivalDeduced: newPhase === 'LANDED' && (wasLanded ? !!prev.arrivalDeduced : !/^(LDG|ARR|ONB|CMP)$/i.test(pv?.phpvmsPhase || '')) }); // B7: un LANDED de phpVMS confirma la llegada // A2 (auditoría 6.3): toda llegada VATSIM es deducida (pendiente y reversible hasta «Enviar llegada»): una pausa en final corta daba 'coords' y enviaba la llegada sin vuelta atrás
    }
    if (flt.arrivalReverted) { // vuelta atrás: los mensajes de llegada vuelven a estar pendientes (sent.landed y cualquier clave landed* de sent)
      flt.sent = { ...flt.sent }; for (const k of Object.keys(flt.sent)) if (k.startsWith('landed')) flt.sent[k] = false;
    }
    if (!prev) events.push({ type: 'detected', cs });
    else if (prev.phase !== newPhase) events.push({ type: 'phase', cs, from: prev.phase, to: newPhase });
    return { flt, events };
  }

  // 5.5.2 (A2): el ON del OOOI (FSUIPC) de tu avión da el aterrizaje aunque IVAO no lo liste en el rodaje. Solo desde el aire
  // (ENROUTE o DESCENT); devuelve true si ha pasado el vuelo a LANDED (quien llama ejecuta entonces decide()).
  // Revisión del punto 4: el ON del OOOI sale a los 5 s en tierra, también en una toma y despegue o en un go-around tras tocar. Además del ON,
  // el aterrizaje exige GS < SIM_LANDED_KT sostenida SIM_LANDED_MS en tierra: rollout(since, {onGround, gs}, now) → { since, done }
  const SIM_LANDED_KT = 40, SIM_LANDED_MS = 10000, SIM_GUARD_MS = 300000;
  function rollout(since, s, now) {
    if (!s || !s.onGround || !(s.gs < SIM_LANDED_KT)) return { since: null, done: false };
    since = since ?? now;
    return { since, done: now - since >= SIM_LANDED_MS };
  }
  function simLanding(flt, ev) {
    if (!flt || !ev || ev.type !== 'ON' || (flt.phase !== 'ENROUTE' && flt.phase !== 'DESCENT')) return false;
    flt.phase = 'LANDED'; flt.landedBySim = ev.t;
    return true;
  }

  // 5.5.2 (A4): mensajes de llegada enviados que el avión no ha recogido en UNPICKED_MS (3 min): claves que pasan a «sin recoger»
  // Revisión: la comprobación de entrega va cada 55 s; checkedAt (la última) tiene que ser de después de los 3 min, o un mensaje recogido
  // a los 2:50 que aún no se ha comprobado pasaba a «sin recoger» en falso
  const UNPICKED_MS = 180000;
  function unpicked(flt, now, checkedAt) {
    const st = flt?.msgStatus || {}, at = flt?.msgSentAt || {};
    return Object.keys(st).filter(k => st[k] === 'sent' && k.startsWith('landed_') && now - at[k] > UNPICKED_MS && checkedAt >= at[k] + UNPICKED_MS);
  }

  // 5.5.2 (A3): ¿el avión sigue escuchando Hoppie? Figurar en online.html no basta: tras aterrizar el Fenix deja de consultar
  // y sigue en la lista. Si tiene un mensaje esperando en Hoppie (sin recoger) desde hace más de PICKUP_STALE_MS (5 min), no consulta.
  // Sin nada esperando no se puede saber (una consulta sin mensajes no deja rastro): decide solo la lista, como antes.
  const PICKUP_STALE_MS = 300000;
  function listening({ inList, oldestPendingMs, now }) {
    if (!inList) return false;
    if (typeof oldestPendingMs === 'number' && now - oldestPendingMs > PICKUP_STALE_MS) return false;
    return true;
  }

  // 5.5.4: «retenidos» de llegada (LANDED u OOOI IN) que se reenvían solos cuando el avión reaparece: con menos de RESEND_MAX_MS desde que
  // se generaron (msgSentAt). Más viejos, o sin hora, solo salen con el clic del despachador
  const RESEND_MAX_MS = 3600000;
  function resendable(flt, now) {
    const st = flt?.msgStatus || {}, at = flt?.msgSentAt || {};
    return Object.keys(st).filter(k => st[k] === 'held' && (k.startsWith('landed_') || k === 'oooi_in') && now - at[k] <= RESEND_MAX_MS);
  }

  // Qué hacer con el vuelo ya actualizado (y con los datos del simulador inyectados). Modifica sus marcas
  // (sent, riSent, routeInfoCount…) y devuelve las acciones en orden:
  //   eet {min} · phaseSkip {ph} · phase {ph} · riRestored · routeinfo {key, significant}
  // opts: now, riMode ('smart' | minutos), hasGen(ph), wasSentRecently(cs, dep, arr, clave, ms)
  function decide(flt, pilot, { now, riMode, hasGen, wasSentRecently }) {
    const acts = [], cs = flt.callsign, phase = flt.phase;
    if (phase === 'ENROUTE' && !flt.enrouteStart) {
      flt.enrouteStart = now;
      flt.estEnrouteMin = estimateEnrouteMin(pilot, flt);
      acts.push({ type: 'eet', min: flt.estEnrouteMin });
    }
    // Mensajes por fase (dedup en memoria + registro persistente)
    const ph = phase.toLowerCase();
    if (hasGen(ph) && !flt.sent[ph]) {
      flt.sent[ph] = true;
      acts.push({ type: wasSentRecently(cs, flt.dep, flt.arr, ph, PHASE_DEDUP[ph] * 60000) ? 'phaseSkip' : 'phase', ph });
    }
    // ROUTE INFO: «smart» = a los 15 min de crucero (solo si hay algo significativo) y a mitad de ruta; o cada N min
    if ((phase === 'ENROUTE' || phase === 'DESCENT') && flt.lat && flt.lng) {
      const minEnr = flt.enrouteStart ? (now - flt.enrouteStart) / 60000 : 0;
      const riDedupMs = riMode === 'smart' ? 12 * 60000 : Math.max(5, parseInt(riMode) || 10) * 60000;
      if (!flt.riSent1 && wasSentRecently(cs, flt.dep, flt.arr, 'routeinfo', riDedupMs)) { flt.riSent1 = true; acts.push({ type: 'riRestored' }); }
      const fire = significant => { flt.routeInfoCount++; acts.push({ type: 'routeinfo', key: `routeinfo_${flt.routeInfoCount}`, significant }); };
      if (riMode === 'smart') {
        if (!flt.riSent1 && minEnr >= 15) { flt.riSent1 = true; fire(true); }
        const mid = flt.estEnrouteMin / 2;
        if (!flt.riSent2 && flt.estEnrouteMin > 0 && mid >= 25 && minEnr >= mid) { flt.riSent2 = true; fire(false); }
        if (!flt.riSent2 && flt.estEnrouteMin === 0 && minEnr >= 30 && flt.riSent1) { flt.riSent2 = true; fire(false); }
      } else {
        const riMin = Math.max(5, parseInt(riMode) || 10);
        // 5.5.2: el primero sale a los N min de crucero (riFrom = inicio del crucero, o el primer instante evaluado si el vuelo entra ya en DESCENT); luego cada N
        if (!flt.riFrom) flt.riFrom = flt.enrouteStart || now;
        if ((now - (flt.lastRouteInfo || flt.riFrom)) / 60000 >= riMin) { flt.lastRouteInfo = now; fire(false); }
      }
    }
    return acts;
  }

  return { PHASE_DEDUP, OFFLINE_SCANS, OFFLINE_GRACE_MS, OFFLINE_KEEP, newSent, estimateEnrouteMin, offline, update, simLanding, rollout, SIM_LANDED_KT, SIM_LANDED_MS, SIM_GUARD_MS, unpicked, UNPICKED_MS, listening, PICKUP_STALE_MS, resendable, RESEND_MAX_MS, decide };
})();

// ══════════════════════════════════════════════════════════════════
//  REGISTRO DE VUELOS (5.1) — una entrada por pierna detectada por el OPS
//  Clave nbv_flightlog (NBV.store), máx. 500 entradas (se descartan las más antiguas).
//  Horas en ms UTC: detección (primera vez en IVAO), despegue (paso a ENROUTE), descenso y aterrizaje
//  (paso a LANDED), y último dato. Los mensajes se resumen por estado a partir de la tarjeta del vuelo.
//  Sin DOM: lo usa scan() del OPS y la pantalla «Registro de vuelos»; pensado también para el PIREP (5.2).
//  Revisión 5.1: una pierna que reaparece (OPS recargado tras caducar su estado, o caída de IVAO) sigue en su
//  misma fila durante 12 h; las que llevan 12 h sin datos se muestran «Sin datos»; el CSV neutraliza fórmulas;
//  al guardar se fusiona con lo que haya escrito otra ventana del OPS.
//  6.0 (fase 2): destino original (arrOrig), salida prevista (planDep), tarjeta de Discord (dcAt/dcMsg/dcGone) y
//  marcas de alerta una vez por pierna (alDiv/alDep/alArr/alLost = { t, txt, min? }), puestas con claim y pegajosas.
// ══════════════════════════════════════════════════════════════════
NBV.flightLog = (() => {
  const KEY = 'nbv_flightlog', MAX = 500, SAVE_EVERY = 5 * 60000, REUSE_MS = 12 * 3600000;
  const PH = { PREFLIGHT: 'det', ENROUTE: 'off', DESCENT: 'dsc', LANDED: 'on' };
  // Campos que pone annotate/claim (6.0: informe enviado, TechLog, PIREP; fase 2: tarjeta de Discord y alertas de despacho)
  const STICKY = ['reportAt', 'tech', 'pirep', 'dcAt', 'dcMsg', 'dcGone', 'alDiv', 'alDep', 'alArr', 'alLost'];
  let cache = null, savedAt = 0;
  function load() {
    if (!cache) { const v = NBV.store.json(KEY, []); cache = Array.isArray(v) ? v.filter(e => e && typeof e.id === 'string') : []; }
    return cache;
  }
  // 6.2: con NBV.store.soleWriter (solo el núcleo del servidor, único que escribe el registro) no hay otras ventanas:
  // save() y claim() trabajan solo con la memoria, y quien usa el núcleo persiste las filas de rows()
  const sole = () => !!NBV.store.soleWriter;
  const byDet = (a, b) => (a.t?.det || 0) - (b.t?.det || 0);
  // Fusiona por id con lo guardado (otra ventana del OPS puede haber escrito): gana la entrada con dato más reciente
  function save(now) {
    savedAt = now || Date.now();
    if (sole()) { load().sort(byDet); return; } // el mismo orden que deja la fusión (offline() toma la última fila)
    const byId = new Map();
    const stored = NBV.store.json(KEY, []);
    for (const e of [...(Array.isArray(stored) ? stored : []), ...load()]) {
      if (!e || typeof e.id !== 'string') continue;
      const o = byId.get(e.id);
      if (!o) { byId.set(e.id, e); continue; }
      const [win, lose] = (e.last || 0) >= (o.last || 0) ? [e, o] : [o, e];
      // 6.0: lo anotado es pegajoso; otra ventana con la fila sin anotar (track cada escaneo) no lo borra
      for (const k of STICKY) if (win[k] == null && lose[k] != null) win[k] = lose[k];
      // 6.0 (revisión): dueña de la tarjeta de Discord: gana la más reciente (no es pegajosa: otra ventana la puede tomar)
      if (lose.dcOwner && (lose.dcOwner.t || 0) > (win.dcOwner?.t || 0)) win.dcOwner = lose.dcOwner;
      byId.set(e.id, win);
    }
    cache = [...byId.values()].sort(byDet).slice(-MAX);
    try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) {}
  }
  function msgSummary(flt) {
    const n = { sent: 0, delivered: 0, held: 0, error: 0 };
    for (const st of Object.values(flt.msgStatus || {})) {
      if (st === 'sent' || st === 'delivered') n.sent++;
      if (st === 'delivered') n.delivered++;
      if (st === 'held') n.held++;
      if (st === 'error') n.error++;
    }
    return n;
  }
  // Actualiza (o crea) la entrada de la pierna en curso. Guarda si cambia algo relevante o cada 5 min.
  function track(flt, now) {
    if (!flt || !flt.callsign || flt.srcPhpvms) return null;
    // 6.2: flt.logId = la fila que ya lleva este vuelo (con una reutilizada, el id calculado no es el suyo y, ya completada, no casaba)
    const list = load(), id = flt.logId || `${flt.callsign}|${flt.firstSeen || now}`;
    // Misma pierna reaparecida (otra hora de detección): la última fila abierta del callsign con la misma ruta.
    // 6.0: casa por el destino original (un desvío en el aire no parte la pierna en dos filas) o por el actual
    // (recarga sin estado del OPS: el vuelo nuevo toma como original el destino ya desviado)
    let e = list.find(x => x.id === id) || [...list].reverse().find(x => x.cs === flt.callsign && (x.st === 'activo' || x.st === 'desconectado')
      && x.dep === flt.dep && (x.red || 'ivao') === (flt.red || 'ivao') && ((x.arrOrig || x.arr) === (flt.arrOrig || flt.arr) || x.arr === flt.arr) && now - (x.last || 0) < REUSE_MS);
    if (!e) {
      // B1: una llegada deducida sin cerrar del mismo callsign y red es de la pierna anterior: el informe se cierra (gone) al abrirse la nueva
      for (const x of list) if (x.cs === flt.callsign && x.st === 'completado' && x.arrivalDeduced && !x.gone && (x.red || 'ivao') === (flt.red || 'ivao')) x.gone = now;
      e = { id, cs: flt.callsign, t: { det: flt.firstSeen || now }, st: 'activo' };
      list.push(e);
      if (list.length > MAX) list.splice(0, list.length - MAX);
    }
    const before = JSON.stringify({ ...e, last: 0 });
    // 6.2: en el servidor, una pierna ya cerrada conserva su ruta y su plan (el plan que llega después es el de la siguiente)
    const cerrada = sole() && e.st === 'completado';
    if (!cerrada) { e.dep = flt.dep; e.arr = flt.arr; e.ac = flt.aircraft; }
    // 6.0: destino original de la pierna (no cambia con un desvío). Revisión: sigue al plan mientras el vuelo está en PREFLIGHT en tierra
    // (el plan se presenta o se corrige en la puerta) y mientras falte; «????» no cuenta como destino
    const icao = v => (v && v !== '????' ? v : null), cand = icao(flt.arrOrig) || icao(flt.arr);
    if (!cerrada && (!icao(e.arrOrig) || (cand && flt.phase === 'PREFLIGHT' && flt.onGround))) e.arrOrig = cand;
    if (!cerrada) e.planDep = NBV.dispatch.planDepMs(flt.plannedDepTime, flt.firstSeen || now) ?? e.planDep ?? null; // 6.0: salida prevista del plan IVAO (ms UTC)
    if (flt.registration) e.reg = flt.registration;
    if (flt.pilotName) e.pilot = flt.pilotName;
    e.red = flt.red || 'ivao'; // 6.3: red del vuelo (sin red = IVAO)
    delete e.gone; // 6.3: si el vuelo está en el feed, no ha salido de la red (ver offline)
    if (flt.arrivalSent) e.arrivalSent = true; else delete e.arrivalSent; // B1: «Enviar llegada» pulsado: el informe ya puede salir
    if (flt.arrivalDeduced) e.arrivalDeduced = true; else delete e.arrivalDeduced; // 6.3: llegada deducida (para la tarjeta y el informe); en IVAO el campo no existe
    if (flt.pirepId) e.pirepId = flt.pirepId; // 5.2: PIREP de vmsACARS visto en vuelo (comprobación de PIREP)
    if (flt.arrivalReverted) { delete e.t.on; if (e.st === 'completado') e.st = 'activo'; } // 6.3: vuelta atrás de una llegada deducida: se deshace el ON y el cierre
    const k = PH[flt.phase];
    if (k && !e.t[k] && !(k === 'on' && flt.onUnseen)) e.t[k] = now; // 6.2: onUnseen (solo el servidor): no se vio aterrizar
    for (const k of ['out', 'off', 'on', 'in']) if (flt.oooi?.[k]) e.t[k] = flt.oooi[k]; // 5.5: los tiempos del simulador pisan a los deducidos de IVAO
    if (flt.phase === 'LANDED') e.st = 'completado';
    else if (e.st !== 'completado') e.st = 'activo';
    // 6.0: nivel máximo y planificado (pies; planFL de phpVMS en FL si < 1000, gana a planLevel de IVAO), GS máxima y media de crucero.
    // Los máximos no bajan nunca en una entrada: una pierna reaparecida (estado reiniciado) no los pierde.
    const plan = flt.planFL ? (flt.planFL < 1000 ? flt.planFL * 100 : flt.planFL) : (flt.planLevel || null);
    e.fl = { max: Math.max(flt.maxAlt || 0, e.fl?.max || 0), plan: (cerrada ? e.fl?.plan : plan || e.fl?.plan) || null };
    if (cerrada ? e.fl.planAlt : !flt.planFL && flt.planKind === 'A') e.fl.planAlt = true; else delete e.fl.planAlt; // C6: el plan era una altitud (A050), no un nivel
    e.gs = { max: Math.max(flt.maxGs || 0, e.gs?.max || 0), avg: flt.crzGsN ? Math.round(flt.crzGsSum / flt.crzGsN) : (e.gs?.avg ?? null) };
    if (flt.fuelAt) e.fuel = { ...e.fuel, ...flt.fuelAt }; // kg en OUT/OFF/ON/IN (solo avión propio, si el simulador lo da)
    // 6.2: en el servidor msgStatus va vacío; no borra el resumen de mensajes que dejó un parte del OPS
    if (!sole() || !e.msgs || Object.keys(flt.msgStatus || {}).length) e.msgs = msgSummary(flt);
    e.ri = flt.routeInfoCount || 0; e.last = now;
    if (JSON.stringify({ ...e, last: 0 }) !== before || now - savedAt >= SAVE_EVERY) save(now);
    return e;
  }
  // El vuelo ha desaparecido de IVAO: la pierna activa queda «desconectado» (las completadas no cambian)
  function offline(cs, now) {
    const e = [...load()].reverse().find(x => x.cs === cs);
    // 6.3: una llegada solo deducida que sale de la red queda como «gone» (el informe de fin de vuelo ya puede salir); no es una desconexión en vuelo: null
    if (e && e.st === 'completado' && e.arrivalDeduced && !e.gone) { e.gone = now; e.last = now; save(now); return null; }
    if (!e || e.st !== 'activo') return null;
    e.st = 'desconectado'; e.last = now; save(now);
    return e;
  }
  // 5.2: añade datos a una fila (TechLog del vuelo, resultado de la comprobación de PIREP) y guarda
  function annotate(id, patch, now = Date.now()) {
    const e = load().find(x => x.id === id);
    if (!e) return null;
    Object.assign(e, patch); save(now); // last no se toca (es el último dato del vuelo); lo anotado lo protege STICKY en save()
    return e;
  }
  // 6.0: reserva un campo de una fila (p. ej. reportAt) una sola vez entre ventanas del OPS. La caché de esta ventana
  // puede no tener aún lo que otra ventana guardó: se relee la fila guardada; si ya lo tiene, se copia a la caché y false.
  // 6.0 (fase 2): value es lo que se guarda (la marca de alerta { t, txt, min? }, el id del mensaje); por omisión, now.
  function claim(id, field, now = Date.now(), value = now) {
    const e = load().find(x => x.id === id);
    if (!e) return false;
    const stored = sole() ? null : NBV.store.json(KEY, []), s = Array.isArray(stored) ? stored.find(x => x && x.id === id) : null;
    if (s && s[field] != null) { e[field] = s[field]; return false; }
    if (e[field] != null) return false;
    annotate(id, { [field]: value }, now);
    return true;
  }
  const blockMin = e => (e.t.off && e.t.on && e.t.on > e.t.off ? Math.round((e.t.on - e.t.off) / 60000) : null);
  // 6.0: tiempo de bloque OUT → IN (minutos), null si falta alguno
  const blockTimeMin = e => (e.t?.out && e.t?.in && e.t.in > e.t.out ? Math.round((e.t.in - e.t.out) / 60000) : null);
  // Más reciente primero; q filtra por callsign, aeropuerto, avión, matrícula o piloto.
  // Una fila «en curso» sin datos desde hace 12 h se muestra «sindatos» (OPS cerrado en mitad del vuelo).
  function matches(e, q) {
    const s = String(q).trim().toUpperCase();
    return !s || [e.cs, e.dep, e.arr, e.ac, e.reg, e.pilot].some(v => String(v || '').toUpperCase().includes(s));
  }
  function list(q = '', now = Date.now()) {
    return load().filter(e => matches(e, q)).slice().reverse()
      .map(e => (e.st === 'activo' && now - (e.last || 0) >= REUSE_MS ? { ...e, st: 'sindatos' } : e));
  }
  // 6.0 (fase 2): filas del día UTC que empieza en dayStartMs para el resumen diario: las aterrizadas (ON) ese día y
  // las que siguen «en curso» (st 'activo'), se perdieron (st 'desconectado') o se quedaron sin datos (st 'sindatos', de list), sin ON,
  // detectadas ese día; quien llama las distingue por st
  const OPEN_ST = new Set(['activo', 'desconectado', 'sindatos']);
  function dayRows(dayStartMs, now = Date.now()) {
    const end = dayStartMs + 24 * 3600000, inDay = t => t != null && t >= dayStartMs && t < end;
    return list('', now).filter(e => inDay(e.t?.on) || (!e.t?.on && OPEN_ST.has(e.st) && inDay(e.t?.det)));
  }
  const iso = t => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') + 'Z' : '');
  // Celda CSV: comillas si hace falta y apóstrofo delante de = + - @ (Excel lo ejecutaría como fórmula); los números, tal cual
  const cell = v => { let x = v == null ? '' : String(v); if (typeof v !== 'number' && !/^-?\d+(\.\d+)?$/.test(x) && /^[=+\-@\t\r]/.test(x)) x = "'" + x; return /[;"\n\r]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; };
  // CSV con «;» (Excel en español) y BOM UTF-8
  // 6.0: perfil del tipo (core/28, se resuelve al llamar) para fuel_est_kg (estimado) y perfil
  const prof = e => NBV.acProfiles.get(e.ac);
  // 6.0 (revisión): retraso_min solo con el despegue observado: OFF al menos 1 min después de la detección (un vuelo visto ya en el aire
  // tiene t.off = detección) o un OUT del simulador (vio el vuelo desde la puerta)
  const offSeen = e => !!e.t.off && (e.t.off - (e.t.det || 0) >= 60000 || !!e.t.out);
  function csv(rows = list()) {
    const head = ['callsign', 'origen', 'destino', 'avion', 'matricula', 'piloto', 'deteccion_utc', 'despegue_utc', 'descenso_utc', 'aterrizaje_utc', 'ultimo_dato_utc', 'tiempo_vuelo_min', 'estado', 'msgs_enviados', 'msgs_entregados', 'msgs_retenidos', 'msgs_error', 'route_info',
      'toma_fpm', 'pista', 'defectos_vuelo', 'pirep_id', 'pirep', 'pirep_incidencias', 'out_utc', 'in_utc',
      'fl_max', 'fl_plan', 'gs_max', 'gs_crz', 'bloque_min', 'fuel_est_kg', 'fuel_real_kg', 'perfil',
      'retraso_min', 'desvio'];
    const origen = rows.some(e => e.origen === 'servidor' || e.origen === 'ambos'); // 6.2: solo si alguna fila viene del servidor (NBV.remoteLog)
    if (origen) head.push('origen');
    const lines = rows.map(e => [e.cs, e.dep, e.arr, e.ac, e.reg, e.pilot, iso(e.t.det), iso(e.t.off), iso(e.t.dsc), iso(e.t.on), iso(e.last), blockMin(e), e.st,
      e.msgs?.sent ?? 0, e.msgs?.delivered ?? 0, e.msgs?.held ?? 0, e.msgs?.error ?? 0, e.ri ?? 0,
      e.tech?.landing?.vs ?? '', e.tech?.landing?.rwy ?? '', (e.tech?.defects || []).map(d => `ATA${d.ata} ${d.title}`).join(' | '),
      e.pirepId ?? '', e.pirep?.label ?? '', (e.pirep?.issues || []).join(' | '), iso(e.t.out), iso(e.t.in),
      e.fl?.max || '', e.fl?.plan ?? '', e.gs?.max || '', e.gs?.avg ?? '', blockTimeMin(e) ?? '',
      NBV.flightReport.build(e, prof(e)).fuelEstKg ?? '', e.fuel?.out != null && e.fuel?.in != null ? Math.round(e.fuel.out - e.fuel.in) : '',
      prof(e) === NBV.acProfiles.DEFAULT ? '' : prof(e).name,
      e.planDep && offSeen(e) ? Math.round((e.t.off - e.planDep) / 60000) : '', e.arrOrig && e.arr && e.arrOrig !== e.arr ? `${e.arrOrig}>${e.arr}` : '', ...(origen ? [e.origen] : [])].map(cell).join(';'));
    return '﻿' + [head.join(';'), ...lines].join('\r\n') + '\r\n';
  }
  function clear() { cache = []; try { localStorage.removeItem(KEY); } catch (e) {} }
  // 6.2: rows() = las filas en memoria, los mismos objetos (sin copiar ni mostrar «sindatos» como list). Devuelve el array
  // interno: en el servidor, save() (desde track, offline, annotate y claim) lo reordena en el sitio; quien vaya a recorrerlo
  // llamando a esas funciones, que lo copie antes
  return { KEY, MAX, rows: load, track, offline, annotate, claim, dayRows, list, matches, csv, clear, blockMin, blockTimeMin, iso, _reset() { cache = null; savedAt = 0; } };
})();

// ══════════════════════════════════════════════════════════════════
//  PERFILES DE AVIÓN (6.0) — qué sabe el ACARS de cada tipo OACI
//  burnKgH: consumo medio público redondeado (kg/h), solo para estimar; null = desconocido.
//  arrival: 'normal' o 'clearsInit' (el avión borra INIT al llegar, como el Fenix).
//  note: aviso para el piloto, o ''. Tipos sin perfil (o '????', vacío) → DEFAULT.
// ══════════════════════════════════════════════════════════════════
NBV.acProfiles = (() => {
  const A350_NOTE = 'El avión genera su FLIGHTREPORT local (INIB), que no viaja por Hoppie';
  const p = (icao, name, burnKgH, arrival, note) => Object.freeze({ icao, name, burnKgH, arrival, note: note || '' });
  const TABLE = Object.freeze({
    A319: p('A319', 'A319', 2300, 'normal'),
    A320: p('A320', 'Fenix A320', 2500, 'clearsInit'),
    A20N: p('A20N', 'A320neo', 2200, 'normal'),
    A321: p('A321', 'Fenix A321', 2900, 'clearsInit'),
    A21N: p('A21N', 'A321neo', 2500, 'normal'),
    A359: p('A359', 'A350-900', 5800, 'normal', A350_NOTE),
    A35K: p('A35K', 'A350-1000', 6600, 'normal', A350_NOTE),
    B738: p('B738', 'B737-800', 2500, 'normal'),
    B38M: p('B38M', 'B737 MAX 8', 2200, 'normal'),
    AT72: p('AT72', 'ATR 72', 750, 'normal'),
    AT76: p('AT76', 'ATR 72', 750, 'normal'),
    E190: p('E190', 'E190', 1800, 'normal'),
    E195: p('E195', 'E195', 1900, 'normal'),
    CRJ9: p('CRJ9', 'CRJ-900', 1500, 'normal'),
  });
  const DEFAULT = p('', 'Genérico', null, 'normal');
  const get = icao => TABLE[String(icao || '').trim().toUpperCase()] || DEFAULT;
  return Object.freeze({ get, DEFAULT, TABLE });
})();
// ══════════════════════════════════════════════════════════════════
//  INFORME DE FIN DE VUELO (6.0) — lo que el OPS sabe de una pierna del registro, campo a campo
//  build(entry, profile, now) → { fields: [{ label, value, src }], text, complete, fuelEstKg }
//  src: 'ivao' (visto en IVAO / el OPS) · 'sim' (FSUIPC, solo tu avión) · 'techlog' · 'est' (estimado por el perfil).
//  El combustible estimado (burnKgH × tiempo de vuelo) va siempre rotulado «estimado»: nunca es una medida.
//  text: una línea «etiqueta: valor» por campo, en ASCII (se pega en el formulario de phpVMS). Campos sin dato no salen.
//  complete: hay IN, o la pierna está completada y han pasado COMPLETE_AFTER_ON_MS desde el ON.
//  6.3: con una llegada solo deducida (e.arrivalDeduced, VATSIM) no basta el tiempo: hasta el IN o hasta que el vuelo salga de la red (e.gone), para que
//  una vuelta atrás (que deshace el ON) no deje publicado un informe falso; la llegada real sí lo genera.
// ══════════════════════════════════════════════════════════════════
NBV.flightReport = (() => {
  const COMPLETE_AFTER_ON_MS = 15 * 60000;
  const z = t => new Date(t).toISOString().slice(11, 16) + 'Z';
  const dur = m => `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m (${m} min)`;
  const fl = ft => 'FL' + String(Math.round(ft / 100)).padStart(3, '0');
  const ascii = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\u00b7/g, '-').replace(/[\u00ab\u00bb]/g, '"').replace(/\u2192/g, '->').replace(/[^\x20-\x7e]/g, '?');
  function build(entry, profile, now = Date.now()) {
    const e = entry || {}, t = e.t || {}, p = profile || NBV.acProfiles.DEFAULT, fields = [];
    const add = (label, value, src) => { if (value != null && value !== '' && value !== false) fields.push({ label, value: String(value), src }); };
    const own = !!(t.out || t.in), tsrc = own ? 'sim' : 'ivao';
    const route = e.dep || e.arr ? `${e.dep || '?'}-${e.arr || '?'}` : '';
    add('Vuelo', [[e.cs, route].filter(Boolean).join(' '), [e.ac, e.reg].filter(Boolean).join(' ')].filter(Boolean).join(' · '), 'ivao');
    add('Piloto', e.pilot, 'ivao');
    const vat = e.red === 'vatsim';
    if (vat) add('Red', 'VATSIM', 'ivao'); // 6.3: solo VATSIM; en IVAO el informe no cambia
    add('Calzos fuera (OUT)', t.out && z(t.out), 'sim');
    add('Despegue (OFF)', t.off && z(t.off), tsrc);
    add('Aterrizaje (ON)', t.on && z(t.on) + (e.arrivalDeduced ? ' · llegada (deducida)' : ''), tsrc);
    add('Calzos (IN)', t.in && z(t.in), 'sim');
    const block = NBV.flightLog.blockTimeMin({ t }), flight = NBV.flightLog.blockMin({ t });
    add('Bloque', block != null && dur(block), 'sim');
    add('Tiempo de vuelo', flight != null && dur(flight), tsrc);
    if (e.fl?.max > 0) add((vat ? 'ALT máx (feed) / ' : 'FL máx / ') + (e.fl.planAlt ? 'ALT planificada' : vat ? 'FL planificado' : 'planificado'), (vat ? Math.round(e.fl.max / 100) * 100 + 'FT' : fl(e.fl.max)) + (e.fl.plan ? ' / ' + (e.fl.planAlt ? 'A' + String(Math.round(e.fl.plan / 100)).padStart(3, '0') : fl(e.fl.plan)) : ''), 'ivao'); // B3: la altitud del feed de VATSIM no es un nivel
    if (e.gs?.max > 0) add('GS máx / media de crucero', e.gs.max + (e.gs.avg != null ? ' / ' + e.gs.avg : '') + ' kt', 'ivao');
    const fuelEstKg = p.burnKgH && flight ? Math.round(p.burnKgH * flight / 60) : null;
    add('Combustible estimado', fuelEstKg != null && `${fuelEstKg} kg (perfil ${p.name}, ${p.burnKgH} kg/h)`, 'est');
    const f = e.fuel || {};
    const gate = f.out != null && f.in != null, air = f.off != null && f.on != null;
    add('Combustible real', (gate || air) && `${Math.round(gate ? f.out - f.in : f.off - f.on)} kg (${gate ? 'OUT-IN' : 'OFF-ON'})`, 'sim');
    const ld = e.tech?.landing;
    add('Toma', ld && ld.vs != null && `${ld.vs} fpm${ld.rwy ? ' pista ' + ld.rwy : ''}`, 'techlog');
    const m = e.msgs;
    add('Mensajes', m && `${m.sent || 0} enviados, ${m.delivered || 0} entregados, ${m.held || 0} retenidos, ${m.error || 0} con error`
      + (p.arrival === 'clearsInit' && m.held > 0 ? ' (retenidos de llegada: esperado en este tipo)' : ''), 'ivao');
    add('PIREP', e.pirep?.label, 'ivao');
    add('Nota del perfil', p.note, 'ivao');
    const sim = fields.some(x => x.src === 'sim');
    const text = [...fields.map((x, i) => (i === 0 && x.label === 'Vuelo' ? `Vuelo ${x.value}` : `${x.label}: ${x.value}`)),
      `Datos del OPS AirNubeiro (${vat ? 'VATSIM' : 'IVAO'}${sim ? ' + FSUIPC' : ''}${e.tech ? ' + TechLog' : ''})`].map(ascii).join('\n');
    const complete = !!t.in || (e.st === 'completado' && !!t.on && now - t.on >= COMPLETE_AFTER_ON_MS && (!e.arrivalDeduced || !!e.gone || !!e.arrivalSent));
    return { fields, text, complete, fuelEstKg };
  }
  return Object.freeze({ build, COMPLETE_AFTER_ON_MS });
})();
// ══════════════════════════════════════════════════════════════════
//  DISPATCH DE FLOTA (6.0 fase 2) — alertas de desvío, retraso y desconexión, sin DOM, red ni almacenamiento
//  planDepMs(plannedDepTime, refMs) → hora prevista del plan IVAO en ms UTC, en el día de refMs con ajuste de ±12 h
//  TAXI_MIN: rodaje que se concede sobre la salida prevista (EOBT) cuando no hay OUT del simulador
//  evaluate(flt, now, ctx) → condiciones vigentes [{ type: 'div'|'dep'|'arr', text, min? }]. Sin memoria: la
//  «una vez por vuelo y tipo» la pone quien llama (el OPS, con claim). ctx.apt(icao) → { lat, lon } | null
//  lost(flt) → { type: 'lost', text } | null: solo en el aire (ENROUTE/DESCENT y no onGround)
//  daySummary(rows, dayStartMs) → { day, flights, blockMin, lines, text }: resumen del día UTC con las filas de flightLog.dayRows
// ══════════════════════════════════════════════════════════════════
NBV.dispatch = (() => {
  const DELAY_MIN = 15, DIV_NM = 10, TAXI_MIN = 15, M = 60000, DAY = 86400000, HALF = DAY / 2;
  const z = ms => hhmmz(new Date(ms)).toUpperCase();
  const airborne = f => (f.phase === 'ENROUTE' || f.phase === 'DESCENT') && !f.onGround;

  // Minuto del día (UTC) de la hora prevista: segundos desde 00:00Z (IVAO v2), epoch en segundos o «HHMM»/«HH:MM»
  function planMinOfDay(pdt) {
    if (pdt == null || pdt === '') return null;
    const s = String(pdt).trim();
    if (typeof pdt === 'string' && /^\d{1,2}:?\d{2}$/.test(s) && (s.includes(':') || s.length === 4)) {
      const m = s.match(/^(\d{1,2}):?(\d{2})$/), h = Number(m[1]), mi = Number(m[2]);
      return h < 24 && mi < 60 ? h * 60 + mi : null;
    }
    if (typeof pdt === 'number' || /^\d+$/.test(s)) {
      const n = Number(pdt);
      if (n > 1e9) { const d = new Date(n * 1000); return d.getUTCHours() * 60 + d.getUTCMinutes(); }
      return n >= 0 && n < 86400 ? Math.floor(n / 60) : null;
    }
    const m = s.match(/(\d{1,2}):?(\d{2})/);
    return m ? parseInt(m[1]) * 60 + parseInt(m[2]) : null;
  }

  function planDepMs(plannedDepTime, refMs) {
    const min = planMinOfDay(plannedDepTime);
    if (min == null || !Number.isFinite(refMs)) return null;
    let pd = Math.floor(refMs / DAY) * DAY + min * M;
    if (pd - refMs > HALF) pd -= DAY; // prevista ayer (vuelo que cruza la medianoche)
    else if (refMs - pd > HALF) pd += DAY; // prevista mañana
    return pd;
  }

  // 6.0 (fase 2, revisión): «????» o vacío = sin destino/origen
  const icao = v => (v && v !== '????' ? v : null);
  // Despegue observado: el OFF del simulador o un enrouteStart al menos OBS_MS después de la detección (un vuelo visto ya en el aire
  // lo tiene igual a la detección, más los milisegundos entre update() y decide() de la misma pasada)
  const OBS_MS = 60000;
  const offSeen = f => f.oooi?.off || (f.enrouteStart && f.firstSeen && f.enrouteStart - f.firstSeen >= OBS_MS ? f.enrouteStart : 0);
  function evaluate(flt, now, ctx = {}) {
    const out = [];
    if (!flt) return out;
    const pd = planDepMs(flt.plannedDepTime, flt.firstSeen || now);
    // Retraso de salida. 6.0 (revisión): con el OUT del simulador, OUT frente a la prevista (EOBT); sin él, el despegue (o «sin despegar»
    // en PREFLIGHT) frente a la prevista + TAXI_MIN de rodaje. min = minutos de retraso sobre esa referencia
    const outT = flt.oooi?.out, off = offSeen(flt);
    if (pd != null && (outT || off || flt.phase === 'PREFLIGHT')) {
      const ref = outT ? pd : pd + TAXI_MIN * M, late = Math.floor(((outT || off || now) - ref) / M);
      const what = outT ? 'salida (OUT)' : off ? 'despegue' : 'sin despegar', note = outT ? '' : `, rodaje ${TAXI_MIN} min`;
      if (late >= DELAY_MIN) out.push({ type: 'dep', min: late, text: `${what} +${late} min (prevista ${z(pd)}${note})` });
    }
    // Retraso de llegada: ETA (distancia / GS) frente a salida prevista + rodaje + EET del plan IVAO. 6.0 (revisión): solo en crucero
    // estable (flt.cruise de opsLogic.update: ENROUTE en el aire, cerca de la altitud máxima y sin subir) o en DESCENT; en la subida la GS
    // es baja y la ETA sale tarde
    const gs = safeNum(flt.gs), stable = (flt.phase === 'ENROUTE' && flt.cruise === true && !flt.onGround) || flt.phase === 'DESCENT';
    if (flt.planEetMin > 0 && pd != null && stable && gs > 100 && typeof flt.arrivalDist === 'number') {
      const eta = now + flt.arrivalDist / gs * 3600000, late = Math.floor((eta - (pd + (TAXI_MIN + flt.planEetMin) * M)) / M);
      if (late >= DELAY_MIN) out.push({ type: 'arr', min: late, text: `llegada estimada +${late} min (ETA ${z(eta)})` });
    }
    // Desvío: destino del plan cambiado en el aire (con el mismo origen: otro origen es otro plan), o aterrizado lejos del destino original.
    // 6.0 (revisión): en tierra (LANDED) el plan de la pierna siguiente no es un desvío
    const orig = icao(flt.arrOrig), arr = icao(flt.arr);
    if (orig && arr && arr !== orig && airborne(flt) && (!icao(flt.depOrig) || flt.dep === flt.depOrig)) out.push({ type: 'div', text: `desvío ${orig} → ${arr}` });
    else if (orig && flt.phase === 'LANDED' && typeof ctx.apt === 'function') {
      const a = ctx.apt(orig);
      if (a && Number.isFinite(a.lat) && Number.isFinite(a.lon) && Number.isFinite(flt.lat) && Number.isFinite(flt.lng)) {
        const d = haversineNm(flt.lat, flt.lng, a.lat, a.lon);
        if (d > DIV_NM) out.push({ type: 'div', text: `desvío: aterrizado a ${Math.round(d)} NM de ${orig}` });
      }
    }
    return out;
  }

  function lost(flt) {
    if (!flt || !airborne(flt)) return null;
    const fl = String(Math.max(0, Math.round(safeNum(flt.alt) / 100))).padStart(3, '0');
    return { type: 'lost', text: `perdido de ${flt.red === 'vatsim' ? 'VATSIM' : 'IVAO'} en ${flt.red === 'vatsim' ? 'ALT' + Math.round(safeNum(flt.alt) / 100) * 100 + 'FT' : 'FL' + fl} cerca de ${safeNum(flt.lat).toFixed(1)},${safeNum(flt.lng).toFixed(1)}` };
  }

  // 6.0 (fase 2): resumen diario. Un vuelo cuenta el día de su ON, con bloque OUT→IN (blockTimeMin) o, si falta, OFF→ON
  // (blockMin) marcado «(vuelo)». Los que no han aterrizado (en curso, desconectados, sin datos) van en su línea sin sumar bloque;
  // retrasos (alDep/alArr) y desvíos (alDiv), en líneas aparte
  const hm = m => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
  const OPEN_LABEL = { activo: 'en vuelo', desconectado: 'desconectado', sindatos: 'sin datos' };
  function daySummary(rows, dayStartMs) {
    const end = dayStartMs + DAY, FL = NBV.flightLog;
    const route = e => `${e.cs || '?'} ${e.dep || '?'}→${e.arr || '?'}`;
    const all = (rows || []).filter(e => e && e.t).slice().sort((a, b) => (a.t.on || a.t.det || 0) - (b.t.on || b.t.det || 0));
    const landed = all.filter(e => e.t.on >= dayStartMs && e.t.on < end), open = all.filter(e => !landed.includes(e) && OPEN_LABEL[e.st]);
    const lines = [], extra = [];
    let block = 0;
    for (const e of landed) {
      const bt = FL.blockTimeMin(e), bf = bt == null ? FL.blockMin(e) : null;
      if (bt != null) block += bt; else if (bf != null) block += bf;
      lines.push(`${route(e)} · bloque ${bt != null ? hm(bt) : bf != null ? hm(bf) + ' (vuelo)' : '—'}`);
    }
    for (const e of open) lines.push(`${route(e)} · ${OPEN_LABEL[e.st]}`);
    for (const e of [...landed, ...open]) {
      if (e.alDep) extra.push(`${e.cs} · retraso de salida${e.alDep.min != null ? ` +${e.alDep.min} min` : `: ${e.alDep.txt || ''}`}`);
      if (e.alArr) extra.push(`${e.cs} · retraso de llegada${e.alArr.min != null ? ` +${e.alArr.min} min` : `: ${e.alArr.txt || ''}`}`);
      if (e.alDiv) extra.push(`${e.cs} · ${e.alDiv.txt || 'desvío'}`);
    }
    lines.push(...extra);
    const day = new Date(dayStartMs).toISOString().slice(0, 10);
    const nVat = landed.filter(e => e.red === 'vatsim').length; // 6.3: desglose por red solo si hay vuelos de VATSIM (con solo IVAO, el texto de siempre)
    const head = `${landed.length} vuelo${landed.length === 1 ? '' : 's'} · bloque total ${hm(block)}${nVat ? ` · IVAO ${landed.length - nVat} · VATSIM ${nVat}` : ''}`;
    return { day, flights: landed.length, blockMin: block, lines, text: [head, ...lines].join('\n') };
  }

  return { DELAY_MIN, DIV_NM, TAXI_MIN, OBS_MS, planDepMs, evaluate, lost, daySummary };
})();

// Coordenadas de la tabla del núcleo (NBV.apt vive en un fichero que usa el DOM y no se incluye)
function aptKnown(icao) {
  const c = APT_COORDS[String(icao || '').toUpperCase()];
  return c ? { lat: c[0], lon: c[1] } : null;
}
return { NBV, mem, aptKnown, haversineNm };
}

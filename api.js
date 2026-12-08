// AirNubeiro 6.2: API del monitor de flota, en el Worker. Comprueba origen, limitador, método, clave, tamaño y formato:
// solo lo válido llega al objeto, así lo rechazado no gasta sus cupos. Al objeto va siempre una petición nueva a una ruta
// interna fija, sin las cabeceras ni la ruta originales (/armar no es alcanzable). Los registros no llevan clave ni cuerpos.
import { allowedOrigin, cors, RATE_KEY } from './worker.js';

const MAX_PARTE = 16 * 1024, KEY_MIN = 32, HORA = 3600000;
const METODO = new Map([['/api/salud', 'GET'], ['/api/registro', 'GET'], ['/api/parte', 'POST']]);
const REDES = ['ivao', 'vatsim']; // lista cerrada (seguridad B1): también la usa el cursor
const ERRORES = { 404: 'No encontrado', 429: 'Demasiadas peticiones', 503: 'Servidor no disponible' };

// Caché de salud (sin clave) en la memoria de cada isolate, para no gastar el cupo del objeto. Solo el cuerpo de un 200:
// las cabeceras CORS son las de cada petición
const SALUD_MS = 30000;
export const saludCache = { at: 0, body: null };

// Servida desde la caché, la antigüedad de cada red (redesEdad, calculada al pedirla al objeto) ha crecido lo que lleva guardada:
// se le suma, para que el OPS no vea las redes más frescas de lo que están (solo los números no nulos; el resto no se toca)
const conEdad = (body, edad) => {
  if (!(edad > 0)) return body;
  try {
    const j = JSON.parse(body);
    for (const k of Object.keys(j.redesEdad || {})) if (Number.isFinite(j.redesEdad[k])) j.redesEdad[k] += edad;
    return JSON.stringify(j);
  } catch { return body; }
};

const anota = (event, data) => console.log(JSON.stringify({ app: 'nbv-api', event, ...data }));
const responde = (status, body, origin) => new Response(body, { status, headers: {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(body ? { 'Content-Type': 'application/json' } : {}), ...(origin ? cors(origin) : {}),
} });
const niega = (status, msg, origin) => { anota('deny', { status }); return responde(status, JSON.stringify({ error: msg }), origin); };

// Comparación en tiempo constante de los SHA-256 (timingSafeEqual es de Workers; en Node, el bucle equivalente)
async function mismaClave(a, b) {
  const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
  if (crypto.subtle.timingSafeEqual) return crypto.subtle.timingSafeEqual(x, y);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let dif = 0;
  for (let i = 0; i < u.length; i++) dif |= u[i] ^ v[i];
  return dif === 0;
}

// ── Formato del parte: lista cerrada ──
const solo = (v, campos) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every(k => campos.includes(k));
const opt = (v, f) => v === undefined || f(v);
const nulo = (v, f) => v === undefined || v === null || f(v);
const texto = (v, re) => typeof v === 'string' && re.test(v);
const natural = v => Number.isFinite(v) && v >= 0;
const bool = v => typeof v === 'boolean';
const lista = (v, max, f) => Array.isArray(v) && v.length <= max && v.every(f);
// key y st acaban como claves de objetos del núcleo: ni «__proto__» ni «constructor»
const clave = v => texto(v, /^[A-Za-z0-9_]{1,40}$/) && !(v in Object.prototype);

function parteValido(p, now) {
  const hora = v => Number.isFinite(v) && v >= now - 48 * HORA && v <= now + 5 * 60000;
  const horas = (v, campos, f) => solo(v, campos) && Object.values(v).every(f);
  return solo(p, ['v', 'red', 'cs', 'dep', 'det', 't', 'fuel', 'tech', 'msgs', 'telex'])
    && p.v === 1 && REDES.includes(p.red) && texto(p.cs, /^[A-Z0-9]{3,10}$/) && texto(p.dep, /^[A-Z0-9?]{4}$/) && hora(p.det)
    && opt(p.t, v => horas(v, ['out', 'off', 'on', 'in'], hora))
    && opt(p.fuel, v => horas(v, ['out', 'in'], natural))
    && opt(p.tech, v => solo(v, ['landing', 'defects'])
      && nulo(v.landing, l => solo(l, ['vs', 'rwy', 'g', 'stable']) && Number.isFinite(l.vs)
        && nulo(l.rwy, r => texto(r, /^.{0,8}$/s)) && nulo(l.g, natural) && nulo(l.stable, bool))
      && opt(v.defects, d => lista(d, 20, x => solo(x, ['ata', 'title']) && (natural(x.ata) || texto(x.ata, /^[0-9A-Za-z-]{0,8}$/))
        && texto(x.title, /^.{0,120}$/s))))
    && opt(p.msgs, v => solo(v, ['sent', 'delivered', 'held', 'error']) && ['sent', 'delivered', 'held', 'error'].every(k => natural(v[k])))
    && opt(p.telex, v => lista(v, 40, x => solo(x, ['key', 'at', 'auto', 'ok', 'st']) && nulo(x.key, clave) && hora(x.at)
      && bool(x.auto) && bool(x.ok) && nulo(x.st, clave)));
}

// Cursor de /api/registro: solo estos tres parámetros pasan al objeto
function cursor(q) {
  const desde = q.get('desde') ?? '0', red = q.get('desdeRed') ?? '', id = q.get('desdeId') ?? '';
  return /^\d{1,15}$/.test(desde) && (red === '' || REDES.includes(red)) && id.length <= 64 ? new URLSearchParams({ desde, desdeRed: red, desdeId: id }) : null;
}

/** Respuesta de la API, o null si la ruta no empieza por /api/ */
export async function handleApi(request, env, { now }) {
  const url = new URL(request.url), ruta = url.pathname;
  if (!ruta.startsWith('/api/')) return null;
  const origin = allowedOrigin(request);
  if (origin === null) return niega(403, 'Origen no permitido');
  if (request.method === 'OPTIONS') return responde(204, null, origin);
  const no = (status, msg) => niega(status, msg, origin);
  if (env?.LIMITER) {
    let pasa = true;
    // shortcut: como en el proxy, si falla el limitador se deja pasar; queda registrado
    try { pasa = (await env.LIMITER.limit({ key: RATE_KEY(request) })).success; } catch (e) { anota('limiter_error', { error: String(e?.name || 'Error') }); }
    if (!pasa) return no(429, ERRORES[429]);
  }
  const metodo = METODO.get(ruta);
  if (!metodo) return no(404, ERRORES[404]);
  if (request.method !== metodo) return no(405, 'Método no permitido');
  // Tope propio (30/min por IP y ruta) para lo que lee o escribe en el objeto; /api/salud queda fuera. Mismo criterio: si falta o falla, pasa
  if (env?.LIMITER_API && ruta !== '/api/salud') {
    let pasa = true;
    try { pasa = (await env.LIMITER_API.limit({ key: `${ruta}|${RATE_KEY(request)}` })).success; } catch (e) { anota('limiter_error', { error: String(e?.name || 'Error') }); }
    if (!pasa) return no(429, ERRORES[429]);
  }
  if (!env?.FLOTA || typeof env.VA_KEY !== 'string' || env.VA_KEY.length < KEY_MIN) return no(503, ERRORES[503]);

  let interna = 'https://flota/salud', init;
  if (ruta !== '/api/salud') {
    const auth = request.headers.get('Authorization') || '';
    if (!auth.startsWith('Bearer ') || !(await mismaClave(auth.slice(7), env.VA_KEY))) return no(401, 'Clave no válida');
  }
  if (ruta === '/api/registro') {
    const q = cursor(url.searchParams);
    if (!q) return no(400, 'Formato no válido');
    interna = `https://flota/registro?${q}`;
  } else if (ruta === '/api/parte') {
    if (Number(request.headers.get('content-length')) > MAX_PARTE) return no(413, 'Cuerpo demasiado grande');
    let parte;
    try {
      // Sin Content-Length (o con uno falso) se corta al pasar del tope: salir del bucle cancela el stream
      const trozos = [];
      let leido = 0;
      for await (const trozo of request.body ?? []) {
        if ((leido += trozo.byteLength) > MAX_PARTE) return no(413, 'Cuerpo demasiado grande');
        trozos.push(trozo);
      }
      parte = JSON.parse(await new Blob(trozos).text());
    } catch { return no(400, 'Formato no válido'); }
    if (!parteValido(parte, now)) return no(400, 'Formato no válido');
    interna = 'https://flota/parte';
    init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(parte) };
  }

  const salud = ruta === '/api/salud', edad = now - saludCache.at;
  if (salud && saludCache.body !== null && edad >= 0 && edad < SALUD_MS) return responde(200, conEdad(saludCache.body, edad), origin);
  try {
    const r = await env.FLOTA.getByName('flota').fetch(interna, init);
    if (salud && r.status === 200) {
      const body = await r.text();
      Object.assign(saludCache, { at: now, body });
      return responde(200, body, origin);
    }
    if (r.status === 200 || r.status === 202) return responde(r.status, r.body, origin);
    return r.status === 404 || r.status === 429 ? no(r.status, ERRORES[r.status]) : no(503, ERRORES[503]);
  } catch (e) { // el objeto falla o ha agotado un cupo
    anota('objeto_en_fallo', { error: String(e?.name || 'Error') });
    return no(503, ERRORES[503]);
  }
}

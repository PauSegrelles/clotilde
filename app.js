// Clotilde — Spotify por voz con razonamiento de Claude.
// Web estática (GitHub Pages), sin servidor:
//   · Voz: Web Speech API en castellano (es-ES).
//   · Manos libres: escucha siempre y se activa con «Oye Clotilde».
//   · Cerebro: Claude (API de Anthropic) interpreta la frase, busca en Spotify y elige.
//   · Sin clave de Claude funciona igual con un intérprete básico de órdenes.

const SCOPES = 'user-read-playback-state user-modify-playback-state';
const API = 'https://api.spotify.com/v1';
const REDIRECT_URI = location.origin + location.pathname;
const LANG = 'es-ES';
const WAKE = 'clotilde';

const $ = (id) => document.getElementById(id);
const store = {
  get: (k) => localStorage.getItem('sv_' + k),
  set: (k, v) => localStorage.setItem('sv_' + k, v),
  del: (k) => localStorage.removeItem('sv_' + k),
};

function status(msg, isError = false) {
  $('status').textContent = msg;
  $('status').classList.toggle('error', isError);
}

/* ================= Spotify: inicio de sesión (PKCE) ================= */

function randomString(len = 64) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => chars[b % chars.length]).join('');
}

async function sha256base64url(text) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function login() {
  const clientId = store.get('clientId');
  if (!clientId) { showSetup(true); throw new Error('Primero pon tu Client ID de Spotify (⚙).'); }
  const verifier = randomString();
  const state = randomString(16);
  store.set('verifier', verifier);
  store.set('state', state);
  const params = new URLSearchParams({
    response_type: 'code', client_id: clientId, scope: SCOPES, redirect_uri: REDIRECT_URI,
    code_challenge_method: 'S256', code_challenge: await sha256base64url(verifier), state,
  });
  location.href = 'https://accounts.spotify.com/authorize?' + params;
  throw new Error('Redirigiendo a Spotify…');
}

async function tokenRequest(body) {
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: store.get('clientId'), ...body }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || 'Error de token');
  store.set('access', data.access_token);
  store.set('expires', String(Date.now() + (data.expires_in - 60) * 1000));
  if (data.refresh_token) store.set('refresh', data.refresh_token);
}

async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  if (!q.has('code') && !q.has('error')) return;
  history.replaceState(null, '', REDIRECT_URI);
  if (q.get('error')) throw new Error('Spotify rechazó el acceso: ' + q.get('error'));
  if (q.get('state') !== store.get('state')) throw new Error('Estado OAuth no válido, vuelve a conectar.');
  await tokenRequest({
    grant_type: 'authorization_code', code: q.get('code'),
    redirect_uri: REDIRECT_URI, code_verifier: store.get('verifier'),
  });
  store.del('verifier');
  store.del('state');
}

async function getToken() {
  if (store.get('access') && Date.now() < Number(store.get('expires'))) return store.get('access');
  if (store.get('refresh')) {
    try {
      await tokenRequest({ grant_type: 'refresh_token', refresh_token: store.get('refresh') });
      return store.get('access');
    } catch { /* cae al login */ }
  }
  return login();
}

function logout() {
  ['access', 'refresh', 'expires'].forEach(store.del);
  status('Sesión de Spotify cerrada.');
}

/* ================= Spotify: API ================= */

async function api(path, opts = {}, retried = false) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + (await getToken()), 'Content-Type': 'application/json', ...opts.headers },
  });
  if (res.status === 401 && !retried) { store.del('access'); return api(path, opts, true); }
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    const err = new Error(data?.error?.message || 'HTTP ' + res.status);
    err.status = res.status;
    err.reason = data?.error?.reason;
    throw err;
  }
  return data;
}

const itemCache = new Map(); // uri → objeto de Spotify (para mostrar y reproducir)

function summarize(item, type) {
  itemCache.set(item.uri, { item, type });
  const s = { uri: item.uri, nombre: item.name };
  if (type === 'track') {
    s.artistas = item.artists?.map((a) => a.name).join(', ');
    s.album = item.album?.name;
    s.año = item.album?.release_date?.slice(0, 4);
  } else if (type === 'album') {
    s.artistas = item.artists?.map((a) => a.name).join(', ');
    s.año = item.release_date?.slice(0, 4);
    s.tipo_album = item.album_type;
  } else if (type === 'playlist') {
    s.autor = item.owner?.display_name;
    s.canciones = item.tracks?.total ?? item.items?.total;
  } else if (type === 'artist') {
    s.generos = item.genres?.slice(0, 3).join(', ');
  }
  if (item.popularity != null) s.popularidad = item.popularity;
  return s;
}

async function spotifySearch(type, query, limit = 5) {
  const data = await api(`/search?${new URLSearchParams({ q: query, type, limit: String(limit) })}`);
  return (data[type + 's']?.items || []).filter(Boolean);
}

function showResult(item, type) {
  const img = (item.images || item.album?.images || [])[0]?.url;
  $('resImg').src = img || 'icon.svg';
  $('resTitle').textContent = item.name;
  $('resSub').textContent = {
    track: item.artists?.map((a) => a.name).join(', '),
    album: 'Álbum · ' + item.artists?.map((a) => a.name).join(', '),
    artist: 'Artista',
    playlist: 'Playlist · ' + (item.owner?.display_name || ''),
  }[type] || '';
  $('resLink').href = item.external_urls?.spotify || '#';
  $('result').hidden = false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickDevice() {
  let { devices } = await api('/me/player/devices');
  if (devices.length) return devices.find((d) => d.is_active) || devices[0];
  status('Abriendo Spotify… (si no se abre, ábrelo tú)');
  window.location.href = 'spotify:';
  for (let i = 0; i < 10; i++) {
    await sleep(1500);
    ({ devices } = await api('/me/player/devices'));
    if (devices.length) return devices[0];
  }
  return null;
}

// Devuelve un texto con lo que ha pasado (se lo damos a Claude como resultado).
async function play(uri) {
  const cached = itemCache.get(uri);
  const type = cached?.type || uri.split(':')[1];
  if (cached) showResult(cached.item, type);
  const body = type === 'track' ? { uris: [uri] } : { context_uri: uri };
  try {
    const device = await pickDevice();
    if (!device) throw Object.assign(new Error('Sin dispositivo'), { reason: 'NO_ACTIVE_DEVICE' });
    await api(`/me/player/play?device_id=${device.id}`, { method: 'PUT', body: JSON.stringify(body) });
    return `Reproduciendo en el dispositivo «${device.name}».`;
  } catch (e) {
    if (e.reason === 'PREMIUM_REQUIRED' || e.reason === 'NO_ACTIVE_DEVICE' || e.status === 403 || e.status === 404) {
      window.location.href = uri; // abre la app de Spotify en ese elemento
      const url = cached?.item.external_urls?.spotify;
      if (url) setTimeout(() => { if (!document.hidden) window.open(url, '_blank'); }, 1500);
      return e.reason === 'NO_ACTIVE_DEVICE'
        ? 'No había Spotify abierto; lo he abierto en la app y el usuario debe pulsar play.'
        : 'La cuenta no es Premium; lo he abierto en la app de Spotify y el usuario debe pulsar play.';
    }
    throw e;
  }
}

async function control(action) {
  const map = {
    pause: ['PUT', '/me/player/pause'],
    resume: ['PUT', '/me/player/play'],
    next: ['POST', '/me/player/next'],
    previous: ['POST', '/me/player/previous'],
    shuffle_on: ['PUT', '/me/player/shuffle?state=true'],
    shuffle_off: ['PUT', '/me/player/shuffle?state=false'],
  };
  try {
    if (action === 'vol_up' || action === 'vol_down') {
      const pb = await api('/me/player');
      const vol = pb?.device?.volume_percent ?? 50;
      const nv = Math.max(0, Math.min(100, vol + (action === 'vol_up' ? 15 : -15)));
      await api(`/me/player/volume?volume_percent=${nv}`, { method: 'PUT' });
      return `Volumen al ${nv}%.`;
    }
    const [method, path] = map[action];
    await api(path, { method });
    return 'Hecho.';
  } catch (e) {
    if (e.reason === 'PREMIUM_REQUIRED' || e.status === 403) return 'No se puede: los controles requieren Spotify Premium.';
    return 'No se puede: no hay nada sonando ahora mismo.';
  }
}

async function nowPlaying() {
  const pb = await api('/me/player');
  if (!pb?.item) return 'No suena nada ahora mismo.';
  const t = pb.item;
  return JSON.stringify({
    sonando: pb.is_playing, cancion: t.name,
    artistas: t.artists?.map((a) => a.name).join(', '), album: t.album?.name,
    año: t.album?.release_date?.slice(0, 4),
  });
}

/* ================= Claude: el cerebro ================= */

const SYSTEM = `Eres Clotilde, una asistente de voz que controla Spotify para Pau, en España.
Recibes lo que el reconocimiento de voz ha entendido en castellano. Puede traer errores:
palabras partidas o mal escritas («moto mami» = «Motomami», «vino tinto» puede ser «Vinotinto»),
nombres en inglés escritos como suenan, o la palabra «Clotilde» al principio. Razona qué quiso decir.

Cómo actuar:
- Para poner música: usa buscar_spotify (puedes probar varias búsquedas o tipos si la primera no encaja),
  elige el resultado que mejor encaje con la intención (artista correcto, versión original antes que
  covers/karaoke/remix salvo que lo pida, lo más popular si hay duda) y luego llama a reproducir.
- Si pide «algo de X», «música para…» o un estado de ánimo, busca una playlist o el artista adecuado.
- Pausa, sigue, siguiente, anterior, volumen o aleatorio: usa controlar.
- «¿Qué suena?» o preguntas sobre la canción actual: usa que_suena.
- Si la frase no tiene nada que ver con música, responde brevemente igualmente.
- No preguntes salvo que sea imposible decidir; elige lo más probable.

Tu respuesta final se lee en voz alta: una sola frase corta y natural en castellano de España,
sin markdown, sin emojis y sin URIs. Ejemplo: «Pongo Motomami de Rosalía».`;

const TOOLS = [
  {
    name: 'buscar_spotify',
    description: 'Busca en Spotify y devuelve hasta 5 candidatos con su uri. Úsalo antes de reproducir.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        tipo: { type: 'string', enum: ['track', 'album', 'artist', 'playlist'], description: 'track = canción' },
        consulta: { type: 'string', description: 'Texto de búsqueda. Admite filtros de Spotify como artist:Rosalía o album:Motomami.' },
      },
      required: ['tipo', 'consulta'],
      additionalProperties: false,
    },
  },
  {
    name: 'reproducir',
    description: 'Reproduce en Spotify una uri obtenida con buscar_spotify (canción, álbum, artista o playlist).',
    strict: true,
    input_schema: {
      type: 'object',
      properties: { uri: { type: 'string', description: 'p. ej. spotify:album:...' } },
      required: ['uri'],
      additionalProperties: false,
    },
  },
  {
    name: 'controlar',
    description: 'Controla la reproducción actual.',
    strict: true,
    input_schema: {
      type: 'object',
      properties: {
        accion: { type: 'string', enum: ['pause', 'resume', 'next', 'previous', 'vol_up', 'vol_down', 'shuffle_on', 'shuffle_off'] },
      },
      required: ['accion'],
      additionalProperties: false,
    },
  },
  {
    name: 'que_suena',
    description: 'Dice qué está sonando ahora en Spotify.',
    strict: true,
    input_schema: { type: 'object', properties: {}, required: [], additionalProperties: false },
  },
];

let anthropicClient = null;
let conversation = []; // memoria corta: «pon otra de ese grupo» funciona
let conversationTurns = 0;

async function getClaude() {
  if (anthropicClient) return anthropicClient;
  const { default: Anthropic } = await import('https://esm.sh/@anthropic-ai/sdk');
  // La clave solo vive en el localStorage de este navegador; nunca va al repositorio.
  anthropicClient = new Anthropic({ apiKey: store.get('claudeKey'), dangerouslyAllowBrowser: true });
  return anthropicClient;
}

async function runTool(name, input) {
  if (name === 'buscar_spotify') {
    const items = await spotifySearch(input.tipo, input.consulta);
    if (!items.length) return 'Sin resultados.';
    return JSON.stringify(items.map((it) => summarize(it, input.tipo)));
  }
  if (name === 'reproducir') return play(input.uri);
  if (name === 'controlar') return control(input.accion);
  if (name === 'que_suena') return nowPlaying();
  throw new Error('Herramienta desconocida: ' + name);
}

async function askClaude(phrase) {
  const client = await getClaude();
  const model = store.get('claudeModel') || 'claude-opus-5-5';
  // Empezamos conversación nueva cada 8 órdenes o tras 10 min sin hablar, para que sea rápida y barata.
  const idle = Date.now() - Number(store.get('lastTalk') || 0) > 10 * 60 * 1000;
  if (conversationTurns >= 8 || idle) { conversation = []; conversationTurns = 0; }
  store.set('lastTalk', String(Date.now()));
  conversation.push({ role: 'user', content: phrase });
  conversationTurns++;

  for (let step = 0; step < 8; step++) {
    const params = {
      model,
      max_tokens: 4000,
      system: SYSTEM,
      tools: TOOLS,
      output_config: { effort: 'low' }, // respuesta rápida: es una orden de voz
      cache_control: { type: 'ephemeral' },
      messages: conversation,
    };
    if (model.startsWith('claude-opus')) {
      // Si un filtro de seguridad rechazara la petición, el servidor la reintenta con otro modelo.
      params.betas = ['server-side-fallback-2026-07-01'];
      params.fallbacks = 'default';
    }
    const res = await client.beta.messages.create(params);
    conversation.push({ role: 'assistant', content: res.content }); // tal cual, con bloques de thinking

    if (res.stop_reason === 'refusal') return 'Eso no lo puedo hacer.';
    if (res.stop_reason !== 'tool_use') {
      return res.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ').trim() || 'Hecho.';
    }
    const results = [];
    for (const block of res.content) {
      if (block.type !== 'tool_use') continue;
      status(block.name === 'buscar_spotify' ? `Buscando «${block.input.consulta}»…` : 'Un momento…');
      try {
        results.push({ type: 'tool_result', tool_use_id: block.id, content: String(await runTool(block.name, block.input)) });
      } catch (e) {
        results.push({ type: 'tool_result', tool_use_id: block.id, content: 'Error: ' + e.message, is_error: true });
      }
    }
    conversation.push({ role: 'user', content: results }); // todos los resultados en un solo mensaje
  }
  return 'Lo he intentado, pero no lo he conseguido.';
}

function claudeErrorText(e) {
  if (e?.status === 401) return 'La clave de Claude no es válida. Revísala en ⚙.';
  if (e?.status === 429) return 'Claude está saturado, prueba en unos segundos.';
  if (e?.status === 400 && /credit/i.test(e.message)) return 'Tu cuenta de Claude no tiene saldo.';
  return 'Error con Claude: ' + (e?.message || e);
}

/* ================= Intérprete básico (sin Claude) ================= */

function normalize(s) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.,!?¡¿]/g, '').trim();
}

function parseCommand(raw) {
  const t = normalize(raw);
  if (/^(pausa|pausar|para|parar|stop|deten|detener|silencio)\b/.test(t)) return { action: 'pause' };
  if (/^(sigue|seguir|continua|continuar|reanuda|reanudar|play|dale)$/.test(t)) return { action: 'resume' };
  if (/^(siguiente|salta|saltar|next|otra)\b/.test(t)) return { action: 'next' };
  if (/^(anterior|atras|la de antes)\b/.test(t)) return { action: 'previous' };
  if (/^(sube|subir|mas alto)/.test(t)) return { action: 'vol_up' };
  if (/^(baja|bajar|mas bajo)/.test(t)) return { action: 'vol_down' };
  let rest = t.replace(/^(por favor\s+)?(pon|ponme|pone|poner|reproduce|reproducir|toca|tocar|escuchar|quiero escuchar|play|busca|buscar|abre|abrir)\s+(me\s+)?/, '');
  const kinds = [
    { type: 'playlist', re: /^(la |mi |una )?(playlist|lista( de reproduccion)?|lista)\s+(de\s+)?/ },
    { type: 'album', re: /^(el |un )?(album|disco)\s+(de\s+)?/ },
    { type: 'artist', re: /^(al |el |la |a )?(artista|grupo|cantante|banda)\s+/ },
    { type: 'track', re: /^(la |una )?(cancion|tema)\s+(de\s+)?/ },
  ];
  let type = 'track';
  for (const k of kinds) if (k.re.test(rest)) { type = k.type; rest = rest.replace(k.re, ''); break; }
  if (/^(musica|algo) de /.test(rest)) { type = 'artist'; rest = rest.replace(/^(musica|algo) de /, ''); }
  let by = null;
  if ((type === 'track' || type === 'album') && rest.includes(' de ')) {
    const i = rest.lastIndexOf(' de ');
    by = rest.slice(i + 4).trim();
    rest = rest.slice(0, i).trim();
  }
  return { type, query: rest.trim(), by };
}

async function basicRun(phrase) {
  const cmd = parseCommand(phrase);
  if (cmd.action) return control(cmd.action);
  if (!cmd.query) return 'No he entendido qué quieres poner.';
  const q = cmd.by ? `${cmd.query} ${cmd.by}` : cmd.query;
  const [item] = await spotifySearch(cmd.type, q, 1);
  if (!item) return `No he encontrado «${cmd.query}».`;
  summarize(item, cmd.type);
  await play(item.uri);
  return `Pongo ${item.name}.`;
}

/* ================= Ejecutar una orden ================= */

let busy = false;

async function run(phrase) {
  phrase = phrase.trim();
  if (!phrase || busy) return;
  busy = true;
  $('heard').textContent = `«${phrase}»`;
  try {
    await getToken();
    status('Pensando…');
    let reply;
    if (store.get('claudeKey')) {
      try { reply = await askClaude(phrase); } catch (e) { reply = claudeErrorText(e); }
    } else {
      reply = await basicRun(phrase);
    }
    status(reply);
    await speak(reply);
  } catch (e) {
    status(e.message, true);
  } finally {
    busy = false;
  }
}

/* ================= Voz: hablar ================= */

function speak(text) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window) || store.get('mute') === '1' || !text) return resolve();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = LANG;
    const v = speechSynthesis.getVoices().find((x) => x.lang === LANG) || speechSynthesis.getVoices().find((x) => x.lang.startsWith('es'));
    if (v) u.voice = v;
    u.onend = u.onerror = () => resolve();
    speaking = true;
    speechSynthesis.speak(u);
    setTimeout(resolve, 8000);
  }).finally(() => { speaking = false; });
}

function beep(freq = 880) {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.frequency.value = freq; g.gain.value = 0.15;
    o.connect(g).connect(ctx.destination);
    o.start(); o.stop(ctx.currentTime + 0.15);
    setTimeout(() => ctx.close(), 400);
  } catch { /* sin audio */ }
}

/* ================= Voz: escuchar ================= */

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let speaking = false;

function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}

// Busca «Clotilde» (o algo que suene parecido: «clotilda», «clo tilde», «cloti») y
// devuelve el texto que va detrás, o null si no aparece.
function splitWake(text) {
  const words = normalize(text).split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    for (const size of [1, 2]) {
      const chunk = words.slice(i, i + size).join('');
      if (chunk.length < 4) continue;
      const dist = lev(chunk, WAKE);
      if (dist <= 2 || (chunk.startsWith('cloti') && chunk.length <= 9)) {
        const original = text.trim().split(/\s+/);
        return original.slice(i + size).join(' ').replace(/^[,.\s]+/, '');
      }
    }
  }
  return null;
}

// --- Modo botón: una sola frase ---
let rec = null;

function listenOnce() {
  if (!Recognition) return status('Tu navegador no reconoce voz (usa Chrome, Edge o Safari). Puedes escribir la orden.', true);
  if (handsFree) stopHandsFree();
  if (rec) return rec.stop();
  rec = new Recognition();
  rec.lang = LANG;
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  $('btnMic').classList.add('listening');
  status('Escuchando…');
  let finalText = '';
  rec.onresult = (ev) => {
    const r = ev.results[ev.results.length - 1];
    $('heard').textContent = r[0].transcript;
    if (r.isFinal) finalText = r[0].transcript;
  };
  rec.onerror = (ev) => status(ev.error === 'not-allowed' ? 'Permite el micrófono para usar la voz.' : 'Error de voz: ' + ev.error, true);
  rec.onend = () => {
    $('btnMic').classList.remove('listening');
    rec = null;
    const cmd = finalText ? (splitWake(finalText) ?? finalText) : '';
    if (cmd) run(cmd);
    else if ($('status').textContent === 'Escuchando…') status('No te he oído, prueba otra vez.');
  };
  rec.start();
}

// --- Modo manos libres: escucha siempre y espera «Oye Clotilde» ---
let handsFree = false;
let hfRec = null;
let armedUntil = 0; // tras oír solo «Oye Clotilde», la siguiente frase es la orden

function startHandsFree() {
  if (!Recognition) return status('Tu navegador no reconoce voz. Usa Chrome o Edge en el PC.', true);
  handsFree = true;
  store.set('handsFree', '1');
  $('hf').checked = true;
  $('btnMic').classList.add('waiting');
  status('Manos libres: di «Oye Clotilde» y lo que quieras.');
  hfLoop();
}

function stopHandsFree() {
  handsFree = false;
  store.set('handsFree', '0');
  $('hf').checked = false;
  $('btnMic').classList.remove('waiting', 'listening');
  if (hfRec) { hfRec.onend = null; hfRec.abort(); hfRec = null; }
  status('Manos libres desactivado.');
}

function hfLoop() {
  if (!handsFree) return;
  hfRec = new Recognition();
  hfRec.lang = LANG;
  hfRec.continuous = true;
  hfRec.interimResults = true;
  hfRec.onresult = (ev) => {
    if (busy || speaking) return; // no escucharse a sí misma
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      const text = r[0].transcript;
      const afterWake = splitWake(text);
      if (!r.isFinal) {
        if (afterWake !== null || Date.now() < armedUntil) {
          $('btnMic').classList.add('listening');
          $('heard').textContent = text;
        }
        continue;
      }
      if (afterWake !== null) {
        beep();
        if (afterWake.split(/\s+/).filter(Boolean).length >= 1) { armedUntil = 0; run(afterWake); }
        else { armedUntil = Date.now() + 8000; status('¿Sí? Te escucho…'); }
      } else if (Date.now() < armedUntil) {
        armedUntil = 0;
        run(text);
      }
      $('btnMic').classList.remove('listening');
    }
  };
  hfRec.onerror = (ev) => {
    if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
      stopHandsFree();
      status('Permite el micrófono para el modo manos libres.', true);
    }
  };
  // Chrome corta la escucha continua cada cierto tiempo: la reanudamos.
  hfRec.onend = () => { if (handsFree) setTimeout(hfLoop, 300); };
  try { hfRec.start(); } catch { setTimeout(hfLoop, 1000); }
}

/* ================= Interfaz ================= */

function showSetup(show) {
  $('setup').hidden = !show;
  $('redirectUri').textContent = REDIRECT_URI;
  $('clientId').value = store.get('clientId') || '';
  $('claudeKey').value = store.get('claudeKey') || '';
  $('claudeModel').value = store.get('claudeModel') || 'claude-opus-5-5';
  $('mute').checked = store.get('mute') === '1';
}

$('btnSettings').onclick = () => showSetup($('setup').hidden);
$('btnSave').onclick = async () => {
  const id = $('clientId').value.trim();
  const key = $('claudeKey').value.trim();
  if (key) store.set('claudeKey', key); else store.del('claudeKey');
  store.set('claudeModel', $('claudeModel').value);
  store.set('mute', $('mute').checked ? '1' : '0');
  anthropicClient = null;
  conversation = [];
  const changedId = id && id !== store.get('clientId');
  if (id) store.set('clientId', id);
  showSetup(false);
  if (changedId || !store.get('refresh')) {
    logout();
    try { await login(); } catch (e) { status(e.message); }
  } else status(key ? 'Guardado. Clotilde razona con Claude.' : 'Guardado. Sin clave de Claude: modo básico.');
};
$('btnLogout').onclick = logout;
$('btnMic').onclick = async () => {
  try { await getToken(); } catch (e) { return status(e.message); }
  listenOnce();
};
$('hf').onchange = async () => {
  if ($('hf').checked) {
    try { await getToken(); } catch (e) { $('hf').checked = false; return status(e.message); }
    startHandsFree();
  } else stopHandsFree();
};
$('textForm').onsubmit = (e) => { e.preventDefault(); run($('textCmd').value); $('textCmd').value = ''; };

(async () => {
  try { await handleRedirect(); } catch (e) { status(e.message, true); }
  if (!store.get('clientId')) { showSetup(true); return status('Primero configura tu Client ID de Spotify.'); }
  $('brain').textContent = store.get('claudeKey') ? 'Cerebro: Claude' : 'Modo básico (sin Claude)';
  // Atajo: ?q=pon+motomami (útil para atajos de iOS / Android)
  const q = new URLSearchParams(location.search).get('q');
  if (q) { store.set('pendingQ', q); history.replaceState(null, '', REDIRECT_URI); }
  const pending = store.get('pendingQ');
  if (pending) {
    try { await getToken(); } catch { return; }
    store.del('pendingQ');
    run(pending);
  } else if (store.get('refresh')) status('Conectado. Pulsa el micro o activa manos libres.');
  else status('Pulsa el micro para conectar con Spotify.');
  if (store.get('handsFree') === '1' && store.get('refresh')) startHandsFree();
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

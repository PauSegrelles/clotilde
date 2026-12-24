// Spotify por voz — web estática, sin backend (OAuth PKCE).
// Funciona en GitHub Pages. Voz: Web Speech API (Chrome/Edge/Safari, Android, iOS).

const SCOPES = 'user-read-playback-state user-modify-playback-state';
const API = 'https://api.spotify.com/v1';
const REDIRECT_URI = location.origin + location.pathname;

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

/* ---------------- Auth (PKCE) ---------------- */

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
  if (!clientId) return showSetup(true);
  const verifier = randomString();
  const state = randomString(16);
  store.set('verifier', verifier);
  store.set('state', state);
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: SCOPES,
    redirect_uri: REDIRECT_URI,
    code_challenge_method: 'S256',
    code_challenge: await sha256base64url(verifier),
    state,
  });
  location.href = 'https://accounts.spotify.com/authorize?' + params;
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
  if (q.get('error')) return status('Spotify rechazó el acceso: ' + q.get('error'), true);
  if (q.get('state') !== store.get('state')) return status('Estado OAuth no válido, vuelve a conectar.', true);
  await tokenRequest({
    grant_type: 'authorization_code',
    code: q.get('code'),
    redirect_uri: REDIRECT_URI,
    code_verifier: store.get('verifier'),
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
  await login();
  throw new Error('Redirigiendo a Spotify…');
}

function logout() {
  ['access', 'refresh', 'expires'].forEach(store.del);
  status('Sesión cerrada.');
}

/* ---------------- API ---------------- */

async function api(path, opts = {}) {
  const res = await fetch(API + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + (await getToken()), 'Content-Type': 'application/json', ...opts.headers },
  });
  if (res.status === 401) { store.del('access'); return api(path, opts); }
  if (res.status === 204 || res.headers.get('content-length') === '0') return null;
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

/* ---------------- Interpretar la frase ---------------- */

function normalize(s) {
  return s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[.,!?¡¿]/g, '').trim();
}

// Devuelve { action } para controles o { type, query, by } para búsquedas.
function parseCommand(raw) {
  const t = normalize(raw);

  if (/^(pausa|pausar|para|parar|stop|deten|detener|silencio)\b/.test(t)) return { action: 'pause' };
  if (/^(sigue|seguir|continua|continuar|reanuda|reanudar|play|dale)$/.test(t)) return { action: 'resume' };
  if (/^(siguiente|salta|saltar|next|otra)\b/.test(t)) return { action: 'next' };
  if (/^(anterior|atras|previous|la de antes)\b/.test(t)) return { action: 'previous' };

  // Quitar verbo inicial: pon, ponme, reproduce, toca, escuchar, play...
  let rest = t.replace(/^(por favor\s+)?(pon|ponme|pone|poner|reproduce|reproducir|toca|tocar|escuchar|quiero escuchar|play|busca|buscar|abre|abrir)\s+(me\s+)?/, '');
  // Quitar artículo/posesivo: el, la, los, las, un, una, mi
  const kinds = [
    { type: 'playlist', re: /^(la |mi |una )?(playlist|lista( de reproduccion)?|lista)\s+(de\s+)?/ },
    { type: 'album', re: /^(el |un )?(album|disco)\s+(de\s+)?/ },
    { type: 'artist', re: /^(al |el |la |a )?(artista|grupo|cantante|banda)\s+/ },
    { type: 'track', re: /^(la |una )?(cancion|tema)\s+(de\s+)?/ },
  ];
  let type = 'track';
  for (const k of kinds) {
    if (k.re.test(rest)) { type = k.type; rest = rest.replace(k.re, ''); break; }
  }
  // "música de X" → artista
  if (/^(musica|algo) de /.test(rest)) { type = 'artist'; rest = rest.replace(/^(musica|algo) de /, ''); }

  // "X de Y" → canción/álbum X del artista Y (usa la última " de ")
  let by = null;
  if ((type === 'track' || type === 'album') && rest.includes(' de ')) {
    const i = rest.lastIndexOf(' de ');
    by = rest.slice(i + 4).trim();
    rest = rest.slice(0, i).trim();
  }
  return { type, query: rest.trim(), by };
}

/* ---------------- Reproducir ---------------- */

async function search({ type, query, by }) {
  let q = query;
  if (by) q = `${type === 'album' ? 'album' : 'track'}:${query} artist:${by}`;
  const data = await api(`/search?${new URLSearchParams({ q, type, limit: '1' })}`);
  let item = data[type + 's']?.items?.find(Boolean);
  if (!item && by) return search({ type, query: `${query} ${by}` }); // reintento sin filtros
  return item;
}

function showResult(item, type) {
  const img = (item.images || item.album?.images || [])[0]?.url;
  $('resImg').src = img || 'icon.svg';
  $('resTitle').textContent = item.name;
  const sub = {
    track: item.artists?.map((a) => a.name).join(', '),
    album: 'Álbum · ' + item.artists?.map((a) => a.name).join(', '),
    artist: 'Artista',
    playlist: 'Playlist · ' + (item.owner?.display_name || ''),
  }[type];
  $('resSub').textContent = sub;
  $('resLink').href = item.external_urls.spotify;
  $('result').hidden = false;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pickDevice() {
  let { devices } = await api('/me/player/devices');
  if (devices.length) return devices.find((d) => d.is_active) || devices[0];
  // Ningún Spotify abierto: lo abrimos y esperamos a que aparezca.
  status('Abriendo Spotify… (si no se abre, ábrelo tú y vuelve a pedirlo)');
  window.location.href = 'spotify:';
  for (let i = 0; i < 10; i++) {
    await sleep(1500);
    ({ devices } = await api('/me/player/devices'));
    if (devices.length) return devices[0];
  }
  return null;
}

async function play(item, type) {
  const body = type === 'track' ? { uris: [item.uri] } : { context_uri: item.uri };
  try {
    const device = await pickDevice();
    if (!device) throw Object.assign(new Error('Sin dispositivo'), { reason: 'NO_ACTIVE_DEVICE' });
    await api(`/me/player/play?device_id=${device.id}`, { method: 'PUT', body: JSON.stringify(body) });
    status(`▶ Sonando en ${device.name}`);
  } catch (e) {
    if (e.reason === 'PREMIUM_REQUIRED' || e.reason === 'NO_ACTIVE_DEVICE' || e.status === 403 || e.status === 404) {
      // Cuenta gratuita o sin dispositivo: abrir directamente en la app de Spotify.
      status(e.reason === 'PREMIUM_REQUIRED' || e.status === 403
        ? 'Tu cuenta no es Premium: lo abro en Spotify para que le des a play.'
        : 'No encuentro Spotify abierto: lo abro con el enlace.');
      window.location.href = item.uri; // spotify:track:… abre la app (PC y móvil)
      setTimeout(() => { if (!document.hidden) window.open(item.external_urls.spotify, '_blank'); }, 1500);
    } else throw e;
  }
}

async function control(action) {
  const map = {
    pause: ['PUT', '/me/player/pause', '⏸ Pausado'],
    resume: ['PUT', '/me/player/play', '▶ Reanudado'],
    next: ['POST', '/me/player/next', '⏭ Siguiente'],
    previous: ['POST', '/me/player/previous', '⏮ Anterior'],
  };
  const [method, path, msg] = map[action];
  try {
    await api(path, { method });
    status(msg);
  } catch (e) {
    status(e.reason === 'PREMIUM_REQUIRED' ? 'Los controles requieren Spotify Premium.' : 'No hay nada sonando ahora mismo.', true);
  }
}

async function run(phrase) {
  if (!phrase.trim()) return;
  $('heard').textContent = `«${phrase}»`;
  try {
    const cmd = parseCommand(phrase);
    if (cmd.action) return await control(cmd.action);
    if (!cmd.query) return status('No he entendido qué quieres poner.', true);
    status('Buscando…');
    const item = await search(cmd);
    if (!item) return status(`No he encontrado ${cmd.type === 'track' ? 'la canción' : 'el ' + cmd.type} «${cmd.query}».`, true);
    showResult(item, cmd.type);
    await play(item, cmd.type);
  } catch (e) {
    status(e.message, true);
  }
}

/* ---------------- Voz ---------------- */

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;

function listen() {
  if (!Recognition) return status('Tu navegador no soporta reconocimiento de voz (usa Chrome, Edge o Safari). Puedes escribir el comando.', true);
  if (rec) return rec.stop();
  rec = new Recognition();
  rec.lang = store.get('lang') || 'es-ES'; // castellano siempre, aunque el navegador esté en inglés
  rec.interimResults = true;
  rec.continuous = false;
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
    if (finalText) run(finalText);
    else if ($('status').textContent === 'Escuchando…') status('No te he oído, prueba otra vez.');
  };
  rec.start();
}

/* ---------------- UI ---------------- */

function showSetup(show) {
  $('setup').hidden = !show;
  $('redirectUri').textContent = REDIRECT_URI;
  $('clientId').value = store.get('clientId') || '';
}

$('btnSettings').onclick = () => showSetup($('setup').hidden);
$('btnSave').onclick = () => {
  const id = $('clientId').value.trim();
  if (!id) return;
  store.set('clientId', id);
  logout();
  login();
};
$('btnLogout').onclick = logout;
$('btnMic').onclick = async () => {
  // Pide token antes de escuchar para no perder la frase con una redirección.
  try { await getToken(); } catch (e) { return status(e.message); }
  listen();
};
$('textForm').onsubmit = (e) => { e.preventDefault(); run($('textCmd').value); $('textCmd').value = ''; };

// Atajo: index.html?q=pon+queen  (útil para atajos de iOS / Android o Google Assistant)
(async () => {
  try {
    await handleRedirect();
  } catch (e) { status(e.message, true); }
  if (!store.get('clientId')) { showSetup(true); return status('Primero configura tu Client ID.'); }
  const q = new URLSearchParams(location.search).get('q');
  if (q) { store.set('pendingQ', q); history.replaceState(null, '', REDIRECT_URI); }
  const pending = store.get('pendingQ');
  if (pending) {
    try { await getToken(); } catch { return; } // redirige y vuelve
    store.del('pendingQ');
    run(pending);
  } else if (store.get('refresh')) status('Conectado. Pulsa el micro.');
  else status('Pulsa el micro para conectar con Spotify.');
})();

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

# Clotilde 🎙️ — tu música por voz

Busca y reproduce **canciones, álbumes, artistas o playlists** de Spotify hablando. Todo es gratis, sin servidor y con el código en GitHub.

| Modo | Dónde | Cómo se activa |
|---|---|---|
| **Web** (`index.html`) | Móvil y PC (Chrome, Edge, Safari) en GitHub Pages | Botón del micrófono |
| **PC** (`pc/`) | Windows, arranca solo con el PC | Palabra clave **«Oye Clotilde»** |

Ejemplos: «Oye Clotilde, pon *Bohemian Rhapsody* de *Queen*» · «pon el álbum *Motomami*» · «pon la playlist *Éxitos España*» · «pon el artista *Bad Bunny*» · «pausa» · «sigue» · «siguiente» · «anterior» · «sube» / «baja».

> **Premium vs gratis:** reproducir directamente por la API exige **Spotify Premium**. Con una cuenta gratuita la app busca igual y abre el resultado en Spotify, y tú le das a play.

---

## 1. Crear la app en Spotify (una vez, gratis)

1. Entra en <https://developer.spotify.com/dashboard> → **Create app**.
2. Añade estas **Redirect URIs**:
   - `https://pausegrelles.github.io/clotilde/` (modo web)
   - `http://127.0.0.1:8888/callback` (modo PC)
3. En APIs marca **Web API**. Guarda y copia el **Client ID** (no hace falta el secret).
4. En modo desarrollo, añade tu email en **User Management** (y el de cualquier otra persona que vaya a usarla).

## 2. Modo web en GitHub Pages (móvil + PC)

1. Crea un repositorio público `clotilde` y sube estos archivos.
2. **Settings → Pages → Deploy from a branch → `main` / root**.
3. Abre `https://pausegrelles.github.io/clotilde/`, pulsa ⚙, pega el Client ID y conecta.
4. En el móvil: menú del navegador → **Añadir a pantalla de inicio** y se queda como una app.

**Manos libres:** activa el interruptor «Manos libres» y la web escucha siempre en castellano mientras la pestaña esté abierta (mejor en Chrome o Edge en el PC). Al oír «Oye Clotilde», ejecuta lo que digas después.

**Razonamiento con Claude (opcional):** en ⚙ pega una clave de la API de Claude (créala en <https://platform.claude.com/settings/keys> y ponle un límite de gasto). Claude corrige lo que el reconocimiento entiende mal («moto mami» → MOTOMAMI), busca varios candidatos en Spotify, elige el que mejor encaja y te contesta en voz alta. Entiende órdenes como «el último disco de Rosalía», «algo tranquilo para cenar» o «¿qué suena?». La clave se guarda solo en tu navegador. Esta parte **no es gratis**: cada orden se paga en tu cuenta de Claude (céntimos con Opus 5.5, mucho menos con Haiku 5.5). Sin clave, la web funciona igual con un intérprete básico y gratuito.

Atajo: `…/clotilde/?q=pon motomami` ejecuta la orden directamente (útil con Atajos de iOS o Rutinas de Android).

## 3. Modo PC siempre escuchando («Oye Clotilde»)

En PowerShell, desde la carpeta del repo:

```powershell
powershell -ExecutionPolicy Bypass -File .\pc\instalar.ps1 -ClientId TU_CLIENT_ID
```

El instalador:
- instala Python 3.12 con `winget` si no lo tienes,
- copia el programa a `%USERPROFILE%\SpotifyVoz`,
- instala `vosk`, `sounddevice`, `SpeechRecognition` y `spotipy`,
- descarga el modelo de voz offline en español (unos 40 MB),
- abre el navegador **una vez** para que conectes Spotify,
- crea el arranque automático en la carpeta *Inicio* de Windows.

A partir de ahí, cada vez que enciendas el PC queda escuchando en segundo plano, sin ventana.

**Claude con tu suscripción (sin coste extra):** tras «Oye Clotilde», las órdenes sencillas (pausa, sigue, siguiente, anterior, sube, baja) se hacen en tu PC sin gastar nada. Las peticiones de música van a **Claude Code** (`claude -p`) con tu cuenta Pro/Max: sin clave de API ni cobro por orden, aunque cuenta para el límite de uso de tu plan. Para gastar lo mínimo usa **Haiku**, sustituye el prompt de Claude Code por uno de 5 líneas, desactiva sus herramientas y solo le deja las 4 de Spotify (buscar, reproducir, controlar, qué suena). Claude Code debe tener la sesión iniciada con tu cuenta de Claude, y no debe haber una variable `ANTHROPIC_API_KEY` definida, porque entonces se cobraría por la API. Si Claude Code no está disponible, se usa el intérprete básico.

**Privacidad:** mientras espera la palabra clave, el audio se procesa **solo en tu PC** con Vosk. Solo después de «Oye Clotilde» se envía la orden a Google para transcribirla mejor (gratis, sin clave). Sin internet se usa Vosk también para la orden. Para que no salga nada de tu PC, pon `"usar_google_para_la_orden": false` en `config.json`.

Ajustes en `%USERPROFILE%\SpotifyVoz\config.json`: `palabra_clave`, `sensibilidad` (0–1; súbela si se activa sola, bájala si no te oye), `idioma`.

Probar sin voz: `python spotify_voz.py --probar "pon el álbum motomami"`. El registro se guarda en `spotify_voz.log`.

Desinstalar: `powershell -ExecutionPolicy Bypass -File $env:USERPROFILE\SpotifyVoz\desinstalar.ps1`

## Cómo funciona

- Inicio de sesión **OAuth PKCE**: no hay secretos ni servidor propio.
- `GET /v1/search` busca el primer resultado del tipo pedido.
- `PUT /v1/me/player/play` reproduce en el dispositivo activo. Si Spotify no está abierto, lo abre con `spotify:` y espera a que aparezca.
- Si la API responde `403 PREMIUM_REQUIRED`, abre `spotify:track:…` en la app.

"""
Spotify por voz — modo PC siempre escuchando.

1. Espera, SIN conexión (Vosk), a oír la palabra clave (por defecto «oye spotify»).
   Mientras espera no se envía audio a ningún sitio.
2. Al oírla pita y graba la orden («pon el álbum Motomami»).
3. Transcribe la orden (Google gratis; si no hay internet, Vosk offline).
4. Busca en Spotify y lo reproduce (Premium) o lo abre en la app (cuenta gratis).

Uso:  python spotify_voz.py          (primera vez: abre el navegador para conectar Spotify)
      pythonw spotify_voz.py         (sin ventana; es lo que usa el autoarranque)
"""
import json
import logging
import os
import queue
import re
import sys
import time
import unicodedata
import urllib.request
import zipfile
from difflib import SequenceMatcher
from pathlib import Path

import sounddevice as sd
import speech_recognition as sr
import spotipy
from spotipy.oauth2 import SpotifyPKCE
from vosk import KaldiRecognizer, Model, SetLogLevel

HERE = Path(__file__).resolve().parent
CONFIG_FILE = HERE / "config.json"
LOG_FILE = HERE / "spotify_voz.log"
RATE = 16000
BLOCK = 4000  # 0,25 s

DEFAULT_CONFIG = {
    "client_id": "PEGA_AQUI_TU_CLIENT_ID",
    "redirect_uri": "http://127.0.0.1:8888/callback",
    "palabra_clave": "oye clotilde",
    "sensibilidad": 0.75,
    "idioma": "es-ES",
    "modelo_vosk": "vosk-model-small-es-0.42",
    "segundos_max_orden": 8,
    "usar_google_para_la_orden": True,
}

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(message)s",
    handlers=[logging.FileHandler(LOG_FILE, encoding="utf-8")]
    + ([logging.StreamHandler(sys.stdout)] if sys.stdout else []),
)
log = logging.info


# ---------------------------------------------------------------- config / modelo

def load_config():
    if not CONFIG_FILE.exists():
        CONFIG_FILE.write_text(json.dumps(DEFAULT_CONFIG, indent=2, ensure_ascii=False), encoding="utf-8")
    cfg = {**DEFAULT_CONFIG, **json.loads(CONFIG_FILE.read_text(encoding="utf-8"))}
    if not cfg["client_id"] or cfg["client_id"].startswith("PEGA_"):
        sys.exit(f"Edita {CONFIG_FILE} y pon tu client_id de Spotify.")
    return cfg


def ensure_model(name):
    path = HERE / name
    if path.exists():
        return path
    url = f"https://alphacephei.com/vosk/models/{name}.zip"
    log(f"Descargando modelo de voz offline ({url}) …")
    zip_path = HERE / f"{name}.zip"
    urllib.request.urlretrieve(url, zip_path)
    with zipfile.ZipFile(zip_path) as z:
        z.extractall(HERE)
    zip_path.unlink()
    return path


# ---------------------------------------------------------------- interpretar la frase

def normalize(s):
    s = unicodedata.normalize("NFD", s.lower())
    s = "".join(c for c in s if unicodedata.category(c) != "Mn")
    return re.sub(r"[.,!?¡¿]", "", s).strip()


def parse_command(raw):
    t = normalize(raw)
    if re.match(r"^(pausa|pausar|para|parar|stop|deten|detener|silencio)\b", t):
        return {"action": "pause"}
    if re.match(r"^(sigue|seguir|continua|continuar|reanuda|reanudar|play|dale)$", t):
        return {"action": "resume"}
    if re.match(r"^(siguiente|salta|saltar|next|otra)\b", t):
        return {"action": "next"}
    if re.match(r"^(anterior|atras|previous|la de antes)\b", t):
        return {"action": "previous"}
    if re.match(r"^(sube|subir|mas alto)", t):
        return {"action": "vol_up"}
    if re.match(r"^(baja|bajar|mas bajo)", t):
        return {"action": "vol_down"}

    rest = re.sub(r"^(por favor\s+)?(pon|ponme|pone|poner|reproduce|reproducir|toca|tocar|escuchar|"
                  r"quiero escuchar|play|busca|buscar|abre|abrir)\s+(me\s+)?", "", t)
    kinds = [
        ("playlist", r"^(la |mi |una )?(playlist|lista( de reproduccion)?|lista)\s+(de\s+)?"),
        ("album", r"^(el |un )?(album|disco)\s+(de\s+)?"),
        ("artist", r"^(al |el |la |a )?(artista|grupo|cantante|banda)\s+"),
        ("track", r"^(la |una )?(cancion|tema)\s+(de\s+)?"),
    ]
    kind = "track"
    for k, rx in kinds:
        if re.match(rx, rest):
            kind, rest = k, re.sub(rx, "", rest)
            break
    if re.match(r"^(musica|algo) de ", rest):
        kind, rest = "artist", re.sub(r"^(musica|algo) de ", "", rest)

    by = None
    if kind in ("track", "album") and " de " in rest:
        i = rest.rfind(" de ")
        rest, by = rest[:i].strip(), rest[i + 4:].strip()
    return {"type": kind, "query": rest.strip(), "by": by}


# ---------------------------------------------------------------- Spotify

class Player:
    def __init__(self, cfg):
        auth = SpotifyPKCE(
            client_id=cfg["client_id"],
            redirect_uri=cfg["redirect_uri"],
            scope="user-read-playback-state user-modify-playback-state",
            cache_path=str(HERE / ".spotify_token"),
            open_browser=True,
        )
        self.sp = spotipy.Spotify(auth_manager=auth)
        self.sp.current_user()  # fuerza el login la primera vez

    def search(self, kind, query, by=None):
        q = f"{'album' if kind == 'album' else 'track'}:{query} artist:{by}" if by else query
        items = self.sp.search(q=q, type=kind, limit=1)[kind + "s"]["items"]
        items = [i for i in items if i]
        if not items and by:
            return self.search(kind, f"{query} {by}")
        return items[0] if items else None

    def device(self):
        devices = self.sp.devices()["devices"]
        if not devices:
            log("Spotify no está abierto: lo abro…")
            os.startfile("spotify:") if os.name == "nt" else os.system("xdg-open spotify: || open spotify:")
            for _ in range(12):
                time.sleep(1.5)
                devices = self.sp.devices()["devices"]
                if devices:
                    break
        if not devices:
            return None
        return next((d for d in devices if d["is_active"]), devices[0])

    def play(self, item, kind):
        try:
            dev = self.device()
            if not dev:
                raise RuntimeError("sin dispositivo")
            if kind == "track":
                self.sp.start_playback(device_id=dev["id"], uris=[item["uri"]])
            else:
                self.sp.start_playback(device_id=dev["id"], context_uri=item["uri"])
            log(f"▶ {item['name']} en {dev['name']}")
        except (spotipy.SpotifyException, RuntimeError) as e:
            # Cuenta gratis (403 PREMIUM_REQUIRED) o sin dispositivo: abrir en la app.
            log(f"No puedo reproducir por API ({e}); lo abro en la app de Spotify.")
            if os.name == "nt":
                os.startfile(item["uri"])
            else:
                os.system(f"xdg-open {item['uri']} || open {item['uri']}")

    def control(self, action):
        try:
            if action == "pause":
                self.sp.pause_playback()
            elif action == "resume":
                self.sp.start_playback()
            elif action == "next":
                self.sp.next_track()
            elif action == "previous":
                self.sp.previous_track()
            elif action in ("vol_up", "vol_down"):
                pb = self.sp.current_playback()
                vol = (pb or {}).get("device", {}).get("volume_percent") or 50
                self.sp.volume(max(0, min(100, vol + (15 if action == "vol_up" else -15))))
            log(f"Control: {action}")
        except spotipy.SpotifyException as e:
            log(f"Control {action} falló: {e}")

    def run(self, phrase):
        cmd = parse_command(phrase)
        if "action" in cmd:
            return self.control(cmd["action"])
        if not cmd["query"]:
            return log("No he entendido qué poner.")
        item = self.search(cmd["type"], cmd["query"], cmd["by"])
        if not item:
            return log(f"No encontrado: {cmd}")
        self.play(item, cmd["type"])


# ---------------------------------------------------------------- audio

def heard_wake_word(heard, wake, threshold):
    """True si en lo oído aparece algo parecido a la palabra clave (o a su última palabra)."""
    words = normalize(heard).split()
    target_last = wake.split()[-1]
    n = len(wake.split())
    for size in {1, 2, n, n + 1}:
        for i in range(len(words) - size + 1):
            chunk = "".join(words[i:i + size])
            if SequenceMatcher(None, chunk, target_last).ratio() >= threshold + 0.05:
                return True
            if SequenceMatcher(None, chunk, wake.replace(" ", "")).ratio() >= threshold:
                return True
    return False


def beep(high=True):
    if os.name == "nt":
        import winsound
        winsound.Beep(1200 if high else 600, 150)


def main():
    SetLogLevel(-1)
    cfg = load_config()
    model = Model(str(ensure_model(cfg["modelo_vosk"])))
    player = Player(cfg)
    wake = normalize(cfg["palabra_clave"])
    wake_last = wake.split()[-1]  # «clotilde»: basta con oír esta palabra
    google = sr.Recognizer()

    audio_q = queue.Queue()
    stream = sd.RawInputStream(samplerate=RATE, blocksize=BLOCK, dtype="int16", channels=1,
                               callback=lambda data, *_: audio_q.put(bytes(data)))

    def new_wake_rec():
        # Reconocimiento libre offline; la palabra clave se compara "a oído" (fuzzy),
        # porque un nombre como «Clotilde» puede salir como «clo tilde», «clotilda»…
        return KaldiRecognizer(model, RATE)

    wake_rec = new_wake_rec()
    log(f"Escuchando. Di «{cfg['palabra_clave']}» y tu orden.")
    with stream:
        while True:
            data = audio_q.get()
            final = wake_rec.AcceptWaveform(data)
            text = json.loads(wake_rec.Result() if final else wake_rec.PartialResult())
            heard = text.get("text") or text.get("partial") or ""
            if not heard_wake_word(heard, wake, cfg["sensibilidad"]):
                if final:
                    wake_rec = new_wake_rec()
                continue

            # ---- palabra clave detectada: grabar la orden
            beep()
            log("Palabra clave detectada, escuchando orden…")
            cmd_rec = KaldiRecognizer(model, RATE)
            frames, start, said_something = [], time.time(), False
            vosk_text = ""
            while time.time() - start < cfg["segundos_max_orden"]:
                chunk = audio_q.get()
                frames.append(chunk)
                if cmd_rec.AcceptWaveform(chunk):
                    vosk_text = json.loads(cmd_rec.Result()).get("text", "")
                    if vosk_text:
                        break  # fin de frase (silencio tras hablar)
                elif json.loads(cmd_rec.PartialResult()).get("partial"):
                    said_something = True
                elif not said_something and time.time() - start > 4:
                    break  # no dijo nada
            if not vosk_text:
                vosk_text = json.loads(cmd_rec.FinalResult()).get("text", "")

            phrase = vosk_text
            if cfg["usar_google_para_la_orden"] and frames:
                try:  # Google reconoce mejor nombres de canciones; solo se envía la orden.
                    phrase = google.recognize_google(sr.AudioData(b"".join(frames), RATE, 2),
                                                     language=cfg["idioma"])
                except (sr.UnknownValueError, sr.RequestError) as e:
                    log(f"Google no disponible ({type(e).__name__}); uso Vosk.")
            # Por si la palabra clave quedó dentro de la frase:
            phrase = re.sub(rf"^.*?\b{re.escape(wake_last)}\b[\s,]*", "", phrase, flags=re.I)
            log(f"Orden: «{phrase}»")
            if phrase.strip():
                beep(False)
                try:
                    player.run(phrase)
                except Exception as e:  # que nunca se caiga
                    log(f"Error: {e}")
            # vaciar el audio acumulado mientras se ejecutaba y volver a esperar
            while not audio_q.empty():
                audio_q.get_nowait()
            wake_rec = new_wake_rec()


def cli():
    args = sys.argv[1:]
    if "--preparar" in args:  # crea config.json y descarga el modelo, sin pedir nada
        if not CONFIG_FILE.exists():
            CONFIG_FILE.write_text(json.dumps(DEFAULT_CONFIG, indent=2, ensure_ascii=False), encoding="utf-8")
        cfg = {**DEFAULT_CONFIG, **json.loads(CONFIG_FILE.read_text(encoding="utf-8"))}
        ensure_model(cfg["modelo_vosk"])
        print("Modelo y config listos:", CONFIG_FILE)
        return
    if "--client-id" in args:  # guarda el Client ID y conecta Spotify (abre el navegador)
        cid = args[args.index("--client-id") + 1]
        cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8")) if CONFIG_FILE.exists() else dict(DEFAULT_CONFIG)
        cfg["client_id"] = cid
        CONFIG_FILE.write_text(json.dumps(cfg, indent=2, ensure_ascii=False), encoding="utf-8")
        Player(load_config())
        print("Spotify conectado. Ya puedes arrancarlo (o reiniciar el PC).")
        return
    if "--probar" in args:  # prueba una orden escrita: --probar "pon motomami"
        Player(load_config()).run(" ".join(args[args.index("--probar") + 1:]))
        return
    main()


if __name__ == "__main__":
    try:
        cli()
    except KeyboardInterrupt:
        pass

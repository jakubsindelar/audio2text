"""Konfigurace přes env proměnné (viz .env.example)."""
import os
from pathlib import Path


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, "") or default)
    except ValueError:
        return default


BASE_DIR = Path(__file__).resolve().parent.parent.parent

DATA_DIR = Path(os.environ.get("DATA_DIR", BASE_DIR / "data"))
MODELS_DIR = Path(os.environ.get("MODELS_DIR", BASE_DIR / "models"))
STATIC_DIR = Path(os.environ.get("STATIC_DIR", BASE_DIR / "frontend" / "dist"))

AUDIO_DIR = DATA_DIR / "audio"
DB_PATH = DATA_DIR / "audio2text.db"

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "large-v3")
WHISPER_COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "int8")
# kolik přepisů může běžet souběžně — každý job má vlastní proces s vlastním
# modelem v RAM (large-v3 ~4 GB/job!), víc jobů dává smysl s medium/small
MAX_JOBS = max(1, _int("MAX_JOBS", 1))
# vláken na jeden job — default: jádra rozdělená mezi souběžné joby
WHISPER_THREADS = _int("WHISPER_THREADS", max(1, (os.cpu_count() or 4) // MAX_JOBS))
# 1 = greedy (nejrychlejší), 5 = beam search (o něco přesnější, výrazně pomalejší)
WHISPER_BEAM_SIZE = _int("WHISPER_BEAM_SIZE", 1)
LANGUAGE = os.environ.get("LANGUAGE", "cs")

# Diarizace: pyannote model je na HF gated → potřeba HF_TOKEN pro první stažení
DIARIZATION = os.environ.get("DIARIZATION", "1") not in ("0", "false", "no", "")
HF_TOKEN = os.environ.get("HF_TOKEN") or None
DIARIZATION_MODEL = os.environ.get(
    "DIARIZATION_MODEL", "pyannote/speaker-diarization-3.1"
)


# pyannote cachuje vnitřní modely do PYANNOTE_CACHE (default ~/.cache/torch),
# což by v kontejneru nepřežilo recreate — směrujeme do models/ volume
os.environ.setdefault("PYANNOTE_CACHE", str(MODELS_DIR / "pyannote"))

# --- Přihlášení přes Google (OIDC) ---
# Auth se zapíná vyplněním GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET v .env.
# Bez nich aplikace běží bez přihlášení (čistě lokální režim).
GOOGLE_CLIENT_ID = os.environ.get("GOOGLE_CLIENT_ID") or None
GOOGLE_CLIENT_SECRET = os.environ.get("GOOGLE_CLIENT_SECRET") or None
AUTH_ENABLED = bool(GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET)
# Veřejná adresa aplikace (kvůli OAuth redirectu); na internetu musí být https
BASE_URL = os.environ.get("BASE_URL", "http://localhost:8000").rstrip("/")
# Kdo se smí přihlásit — čárkami oddělené Google e-maily
ALLOWED_EMAILS = {
    e.strip().lower()
    for e in os.environ.get("ALLOWED_EMAILS", "").split(",")
    if e.strip()
}


def session_secret() -> str:
    """Tajemství pro podpis session cookie — z env, jinak persistentně v data/."""
    env = os.environ.get("SESSION_SECRET")
    if env:
        return env
    ensure_dirs()
    path = DATA_DIR / ".session_secret"
    if path.exists():
        return path.read_text().strip()
    import secrets

    secret = secrets.token_hex(32)
    path.write_text(secret)
    path.chmod(0o600)
    return secret


def ensure_dirs() -> None:
    for d in (DATA_DIR, AUDIO_DIR, MODELS_DIR):
        d.mkdir(parents=True, exist_ok=True)

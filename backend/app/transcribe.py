"""Přepis + diarizace jako background job.

Worker drží frontu (max. jeden přepis naráz) a každý job spouští jako
SAMOSTATNÝ PROCES (`python -m app.run_job <id>`). Zastavení = ukončení
procesu — funguje okamžitě a spolehlivě i v případě, že se výpočet
uvnitř modelu zasekne. Vedlejší přínos: paměť modelů se po každém
přepisu vrací systému.

Těžké závislosti (faster-whisper, pyannote) se importují líně až v job
procesu, takže API běží i v dev prostředí bez nich.
"""
import json
import logging
import queue
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

from . import config
from .models import Record, SessionLocal

log = logging.getLogger(__name__)

_queue: "queue.Queue[int]" = queue.Queue()
_worker_started = False

_lock = threading.Lock()
_cancelled: set[int] = set()
_running: dict[int, subprocess.Popen] = {}

# podíl času diarizace vůči délce nahrávky (empirický odhad pro ETA)
DIARIZATION_RTF = 0.08


# ---------------------------------------------------------------- worker

def start_worker() -> None:
    global _worker_started
    if _worker_started:
        return
    _worker_started = True
    for i in range(config.MAX_JOBS):
        threading.Thread(
            target=_worker_loop, name=f"transcribe-worker-{i}", daemon=True
        ).start()
    log.info("Spuštěno %d souběžných přepisovacích workerů", config.MAX_JOBS)


def enqueue(record_id: int) -> None:
    with _lock:
        _cancelled.discard(record_id)
    _queue.put(record_id)


def request_cancel(record_id: int) -> None:
    """Zastaví přepis: běžícímu jobu ukončí proces, čekajícímu nastaví flag."""
    with _lock:
        _cancelled.add(record_id)
        proc = _running.get(record_id)
        if proc is not None:
            proc.terminate()


def _worker_loop() -> None:
    while True:
        record_id = _queue.get()
        try:
            with _lock:
                cancelled_in_queue = record_id in _cancelled
                if cancelled_in_queue:
                    _cancelled.discard(record_id)
            if cancelled_in_queue:
                _set_state(record_id, "zastaveno", progress=None, eta_s=None, faze=None)
                continue

            proc = subprocess.Popen(
                [sys.executable, "-m", "app.run_job", str(record_id)],
                cwd=str(Path(__file__).resolve().parent.parent),
            )
            with _lock:
                _running[record_id] = proc

            returncode = proc.wait()
            _finalize(record_id, returncode)
        except Exception:  # noqa: BLE001 — job nesmí shodit worker
            log.exception("Přepis záznamu %s selhal", record_id)
            _set_state(record_id, "error", chyba="Interní chyba workeru")
        finally:
            with _lock:
                _running.pop(record_id, None)
                _cancelled.discard(record_id)
            _queue.task_done()


def _finalize(record_id: int, returncode: int) -> None:
    """Po skončení job procesu uklidí stav podle výsledku."""
    with _lock:
        was_cancelled = record_id in _cancelled

    with SessionLocal() as db:
        record = db.get(Record, record_id)
        if record is None:
            return
        stav = record.stav

    if stav in ("transcribed", "error"):
        return  # job dokončil / ohlásil chybu sám
    if was_cancelled:
        log.info("Přepis záznamu %s zastaven uživatelem", record_id)
        _set_state(record_id, "zastaveno", progress=None, eta_s=None, faze=None)
    else:
        log.error("Job přepisu %s skončil neočekávaně (kód %s)", record_id, returncode)
        _set_state(
            record_id,
            "error",
            chyba=f"Přepis neočekávaně skončil (kód {returncode})",
            progress=None,
            eta_s=None,
            faze=None,
        )


def _set_state(record_id: int, stav: str, **fields) -> None:
    with SessionLocal() as db:
        record = db.get(Record, record_id)
        if record is None:
            return
        record.stav = stav
        for key, value in fields.items():
            setattr(record, key, value)
        db.commit()


# ---------------------------------------------------------- job (subprocess)

def run_job(record_id: int) -> None:
    """Celý přepis jednoho záznamu — běží v samostatném procesu."""
    started = time.monotonic()

    with SessionLocal() as db:
        record = db.get(Record, record_id)
        if record is None:
            return
        audio_path = Path(record.audio_path)

    _set_state(
        record_id, "transcribing",
        chyba=None, progress=0.0, eta_s=None, faze="prevod", doba_prepisu=None,
    )

    try:
        with tempfile.TemporaryDirectory(dir=config.DATA_DIR) as tmp:
            wav_path = Path(tmp) / "audio.wav"
            _to_wav(audio_path, wav_path)
            duration = _audio_duration(wav_path)

            segments = _run_whisper(wav_path, record_id, duration)

            if config.DIARIZATION:
                _set_state(
                    record_id, "transcribing",
                    faze="diarizace",
                    progress=0.85,
                    eta_s=int(duration * DIARIZATION_RTF) if duration else None,
                )
                turns = _run_diarization(wav_path)
                _assign_speakers(segments, turns)

        _set_state(
            record_id, "transcribed",
            prevedeny_text=compose_text(segments, use_edits=False),
            segmenty=json.dumps(segments, ensure_ascii=False),
            progress=1.0,
            eta_s=None,
            faze=None,
            doba_prepisu=int(time.monotonic() - started),
        )
    except Exception as exc:  # noqa: BLE001 — chybu hlásíme do DB
        logging.exception("Přepis záznamu %s selhal", record_id)
        _set_state(record_id, "error", chyba=str(exc), eta_s=None, faze=None)
        raise SystemExit(1)


def _audio_duration(wav_path: Path) -> float:
    result = subprocess.run(
        [
            "ffprobe", "-v", "quiet",
            "-show_entries", "format=duration",
            "-of", "csv=p=0",
            str(wav_path),
        ],
        capture_output=True,
        text=True,
    )
    try:
        return float(result.stdout.strip())
    except ValueError:
        return 0.0


def _to_wav(src: Path, dst: Path) -> None:
    """Konverze vstupu (mp3, m4a, …) na 16kHz mono WAV pro Whisper i pyannote."""
    result = subprocess.run(
        ["ffmpeg", "-y", "-i", str(src), "-ac", "1", "-ar", "16000", str(dst)],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise RuntimeError(f"ffmpeg selhal: {result.stderr[-500:]}")


def _run_whisper(wav_path: Path, record_id: int, duration: float) -> list[dict]:
    from faster_whisper import WhisperModel

    _set_state(record_id, "transcribing", faze="model")
    log.info("Načítám Whisper model %s…", config.WHISPER_MODEL)
    model = WhisperModel(
        config.WHISPER_MODEL,
        device="cpu",
        compute_type=config.WHISPER_COMPUTE_TYPE,
        cpu_threads=config.WHISPER_THREADS,
        download_root=str(config.MODELS_DIR),
    )

    raw_segments, _info = model.transcribe(
        str(wav_path),
        language=config.LANGUAGE,
        beam_size=config.WHISPER_BEAM_SIZE,
        vad_filter=True,
    )

    _set_state(record_id, "transcribing", faze="prepis")

    # whisper je 0–85 % celkového průběhu (zbytek diarizace), bez ní 0–100 %
    whisper_share = 0.85 if config.DIARIZATION else 1.0
    started = time.monotonic()
    last_report = 0.0

    segments = []
    for seg in raw_segments:
        text = seg.text.strip()
        if not text:
            continue
        segments.append(
            {
                "start": round(seg.start, 2),
                "end": round(seg.end, 2),
                "speaker": None,
                "text": text,
                "edited_text": None,
            }
        )

        now = time.monotonic()
        if duration > 0 and now - last_report >= 2:
            last_report = now
            frac = min(seg.end / duration, 1.0)
            elapsed = now - started
            eta = None
            if frac > 0.005 and elapsed >= 10:
                eta = elapsed * (1 - frac) / frac
                if config.DIARIZATION:
                    eta += duration * DIARIZATION_RTF
            _set_state(
                record_id,
                "transcribing",
                progress=round(frac * whisper_share, 3),
                eta_s=int(eta) if eta is not None else None,
            )
    return segments


def _run_diarization(wav_path: Path) -> list[tuple[float, float, str]]:
    from pyannote.audio import Pipeline

    log.info("Načítám diarizační pipeline %s…", config.DIARIZATION_MODEL)
    # cache řídí PYANNOTE_CACHE (viz config) — config i vnitřní modely
    # pipeline tak končí na stejném místě, v models/ volume
    pipeline = Pipeline.from_pretrained(
        config.DIARIZATION_MODEL,
        use_auth_token=config.HF_TOKEN,
    )
    if pipeline is None:
        raise RuntimeError(
            "Diarizační pipeline se nepodařilo načíst — model je na Hugging Face "
            "gated, zkontroluj HF_TOKEN a odsouhlasení podmínek modelu."
        )

    diarization = pipeline(str(wav_path))
    turns = [
        (turn.start, turn.end, label)
        for turn, _, label in diarization.itertracks(yield_label=True)
    ]
    turns.sort(key=lambda t: t[0])
    return turns


def _assign_speakers(
    segments: list[dict], turns: list[tuple[float, float, str]]
) -> None:
    """Spáruje Whisper segmenty s mluvčími podle největšího časového překryvu."""
    labels: dict[str, str] = {}

    def czech_label(raw: str) -> str:
        if raw not in labels:
            labels[raw] = f"Mluvčí {len(labels) + 1}"
        return labels[raw]

    for seg in segments:
        best_overlap = 0.0
        best_label = None
        for start, end, label in turns:
            overlap = min(seg["end"], end) - max(seg["start"], start)
            if overlap > best_overlap:
                best_overlap = overlap
                best_label = label
        if best_label is not None:
            seg["speaker"] = czech_label(best_label)


def _fmt_ts(sec: float) -> str:
    total = int(sec)
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def compose_text(
    segments: list[dict],
    use_edits: bool,
    speakers: bool = True,
    names: dict[str, str] | None = None,
    times: bool = False,
) -> str:
    """Složí segmenty do textu; při změně mluvčího nový odstavec.

    `names` mapuje rozpoznané mluvčí na uživatelská jména ("Mluvčí 1" → "Jana").
    `times=True` dá každou větu na vlastní řádek s [start–konec].
    """
    lines: list[str] = []
    current_speaker: str | None = None
    for seg in segments:
        if seg.get("excluded"):
            continue
        text = (seg.get("edited_text") if use_edits else None) or seg.get("text") or ""
        text = text.strip()
        if not text:
            continue
        speaker = seg.get("speaker")
        if speakers and speaker and speaker != current_speaker:
            if lines:
                lines.append("")
            display = (names or {}).get(speaker) or speaker
            lines.append(f"{display}:")
            current_speaker = speaker
        if times:
            lines.append(f"[{_fmt_ts(seg['start'])}–{_fmt_ts(seg['end'])}] {text}")
        elif lines and lines[-1] and not lines[-1].endswith(":"):
            lines[-1] += " " + text
        else:
            lines.append(text)
    return "\n".join(lines).strip()

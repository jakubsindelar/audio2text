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

# Podíl času diarizace vůči délce nahrávky — jen HRUBÝ prvotní odhad ETA,
# než se rozběhne progress hook (ten pak ETA dopočítává z reálného průběhu).
# Na CPU je pyannote řádově ~0,5× délky nahrávky (P2 v VYLEPSENI.md).
DIARIZATION_RTF = 0.5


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
        audio_path = config.audio_path_for(record.audio_path)
        saved = json.loads(record.segmenty) if record.segmenty else None
        num_speakers = record.pocet_mluvcich  # V3a: nápověda pro diarizaci

    # P3: pokud už přepis v DB je a chybí jen diarizace (žádný segment nemá
    # mluvčího), přeskoč Whisper a dojeď rovnou diarizaci. Nastává po restartu
    # kontejneru během diarizace (_requeue_unfinished) — 3h přepis se nedělá znovu.
    resume_diar = bool(
        config.DIARIZATION and saved and not any(s.get("speaker") for s in saved)
    )

    _set_state(
        record_id, "transcribing",
        chyba=None,
        progress=0.85 if resume_diar else 0.0,
        eta_s=None,
        faze="diarizace" if resume_diar else "prevod",
        doba_prepisu=None,
    )

    try:
        mluvci_embeddings: dict[str, list[float]] = {}  # V3b
        navrhy: dict[str, dict] = {}  # V3b
        with tempfile.TemporaryDirectory(dir=config.DATA_DIR) as tmp:
            wav_path = Path(tmp) / "audio.wav"
            _to_wav(audio_path, wav_path)
            duration = _audio_duration(wav_path)

            word_index = None
            if resume_diar:
                segments = saved
            else:
                segments, word_index = _run_whisper(wav_path, record_id, duration)
                # P3: ulož přepis do DB hned po Whisperu — přežije i přerušení
                # (dlouhé) diarizace; po restartu se pak dělá už jen diarizace.
                if config.DIARIZATION:
                    _set_state(
                        record_id, "transcribing",
                        faze="diarizace",
                        progress=0.85,
                        eta_s=int(duration * DIARIZATION_RTF) if duration else None,
                        prevedeny_text=compose_text(segments, use_edits=False),
                        segmenty=json.dumps(segments, ensure_ascii=False),
                    )

            if config.DIARIZATION:
                turns, cluster_emb = _run_diarization(
                    wav_path, record_id, num_speakers=num_speakers
                )
                segments, label_map = _assign_speakers(segments, turns, word_index)
                # V3b: embedding pod uživatelský label + návrhy jmen z profilů
                for raw_label, cz in label_map.items():
                    if raw_label in cluster_emb:
                        mluvci_embeddings[cz] = cluster_emb[raw_label]
                navrhy = _match_profiles(mluvci_embeddings)

        _set_state(
            record_id, "transcribed",
            prevedeny_text=compose_text(segments, use_edits=False),
            segmenty=json.dumps(segments, ensure_ascii=False),
            progress=1.0,
            eta_s=None,
            faze=None,
            doba_prepisu=int(time.monotonic() - started),
            mluvci_embeddings=(
                json.dumps(mluvci_embeddings) if mluvci_embeddings else None
            ),
            mluvci_navrhy=(
                json.dumps(navrhy, ensure_ascii=False) if navrhy else None
            ),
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


_device_cache: str | None = None


def _resolve_device() -> str:
    """V7a: vybere zařízení (cuda | mps | cpu) podle configu a dostupnosti."""
    global _device_cache
    if _device_cache is not None:
        return _device_cache
    want = config.DEVICE
    try:
        import torch

        cuda = torch.cuda.is_available()
        mps = (
            getattr(torch.backends, "mps", None) is not None
            and torch.backends.mps.is_available()
        )
    except Exception:  # noqa: BLE001 — bez torch (dev bez ML) padáme na cpu
        cuda = mps = False
    if want == "auto":
        dev = "cuda" if cuda else "mps" if mps else "cpu"
    elif want == "cuda":
        dev = "cuda" if cuda else "cpu"
    elif want == "mps":
        dev = "mps" if mps else "cpu"
    else:
        dev = "cpu"
    if want not in ("auto", dev):
        log.warning("Zařízení %s není dostupné → používám %s", want, dev)
    log.info("Výpočetní zařízení: %s (DEVICE=%s)", dev, want)
    _device_cache = dev
    return dev


_engine_cache: str | None = None


def _resolve_engine() -> str:
    """V7d: engine přepisu — 'mlx' (Apple Silicon/Metal) nebo 'faster-whisper'."""
    global _engine_cache
    if _engine_cache is not None:
        return _engine_cache
    want = config.TRANSCRIBE_ENGINE
    if want in ("faster-whisper", "mlx"):
        engine = want
    elif _resolve_device() == "mps":
        try:
            import mlx_whisper  # noqa: F401

            engine = "mlx"
        except Exception:  # noqa: BLE001 — mlx není → faster-whisper
            engine = "faster-whisper"
    else:
        engine = "faster-whisper"
    log.info("Engine přepisu: %s (TRANSCRIBE_ENGINE=%s)", engine, want)
    _engine_cache = engine
    return engine


def _fw_segments(wav_path: Path, record_id: int):
    """faster-whisper (CTranslate2, cuda/cpu) → normalizované segmenty (dict)."""
    from faster_whisper import WhisperModel

    _set_state(record_id, "transcribing", faze="model")
    # V7a: CTranslate2 umí cuda/cpu; mps → cpu (Metal neumí — ten řeší mlx engine)
    wh_device = "cuda" if _resolve_device() == "cuda" else "cpu"
    log.info("Načítám Whisper model %s (%s)…", config.WHISPER_MODEL, wh_device)
    model = WhisperModel(
        config.WHISPER_MODEL,
        device=wh_device,
        compute_type=config.WHISPER_COMPUTE_TYPE,
        cpu_threads=config.WHISPER_THREADS,
        download_root=str(config.MODELS_DIR),
    )
    # Přesnost (V6) + ochrana proti „repetition loop" (P6): kontext mezi segmenty
    # + penalizace opakování (+ post-filtr _collapse_repeats).
    raw, _info = model.transcribe(
        str(wav_path),
        language=config.LANGUAGE,
        beam_size=config.WHISPER_BEAM_SIZE,
        vad_filter=True,
        condition_on_previous_text=True,
        repetition_penalty=1.1,
        no_repeat_ngram_size=3,
        word_timestamps=True,  # V3a-B: časy slov pro přiřazení mluvčího po slovech
    )
    _set_state(record_id, "transcribing", faze="prepis")
    for seg in raw:
        yield {
            "start": seg.start,
            "end": seg.end,
            "text": seg.text,
            "words": [(w.start, w.end, w.word) for w in (seg.words or [])],
        }


# mlx na Metalu ≈ 0,35× délky nahrávky (odhad průběhu — mlx nestreamuje)
MLX_RTF = 0.35


def _mlx_segments(
    wav_path: Path, record_id: int, duration: float, whisper_share: float
):
    """mlx-whisper (Apple Silicon, Metal) → normalizované segmenty (dict).

    mlx-whisper nestreamuje (celý přepis spočítá naráz), takže nejde hlásit
    průběh po segmentech. Přepis proto běží ve vlákně a progress/ETA se odhaduje
    z času (MLX_RTF). Zacyklení řeší condition_on_previous_text + _collapse_repeats.
    """
    import mlx_whisper
    import threading

    _apply_mlx_limits()  # V7d: strop RAM, ať přepis nesežere celou paměť PC
    _set_state(record_id, "transcribing", faze="model")
    log.info("MLX Whisper model %s (Metal)…", config.MLX_WHISPER_MODEL)
    _set_state(record_id, "transcribing", faze="prepis")

    box: dict = {}

    def _work() -> None:
        try:
            box["result"] = mlx_whisper.transcribe(
                str(wav_path),
                path_or_hf_repo=config.MLX_WHISPER_MODEL,
                language=config.LANGUAGE,
                word_timestamps=True,
                condition_on_previous_text=True,
            )
        except Exception as exc:  # noqa: BLE001 — chybu předáme ven z vlákna
            box["error"] = exc

    th = threading.Thread(target=_work, daemon=True)
    th.start()
    # odhad průběhu z času (doraz na 100 % až po dokončení)
    est = max(duration * MLX_RTF, 3.0) if duration else 0.0
    started = time.monotonic()
    while th.is_alive():
        th.join(timeout=2.0)
        if est <= 0:
            continue
        elapsed = time.monotonic() - started
        frac = min(elapsed / est, 0.97)
        eta = max(est - elapsed, 0.0)
        if config.DIARIZATION:
            eta += duration * DIARIZATION_RTF
        _set_state(
            record_id,
            "transcribing",
            progress=round(frac * whisper_share, 3),
            eta_s=int(eta),
        )
    if "error" in box:
        raise box["error"]
    _clear_mlx_cache()  # vrať uvolněnou GPU/RAM paměť systému
    for seg in (box.get("result") or {}).get("segments", []):
        yield {
            "start": seg["start"],
            "end": seg["end"],
            "text": seg["text"],
            "words": [
                (w["start"], w["end"], w["word"]) for w in seg.get("words", [])
            ],
        }


def _apply_mlx_limits() -> None:
    """V7d: omezí paměť MLX (Metal, unified memory), ať přepis nesežere celou RAM."""
    try:
        import mlx.core as mx
    except Exception:  # noqa: BLE001
        return
    metal = getattr(mx, "metal", None)

    def call(name: str, arg: int) -> None:
        fn = getattr(mx, name, None) or (getattr(metal, name, None) if metal else None)
        if fn is None:
            return
        try:
            fn(arg)
        except Exception:  # noqa: BLE001 — jen best-effort limit
            pass

    call("set_cache_limit", config.MLX_CACHE_LIMIT_MB * 1024 * 1024)
    if config.MLX_MEMORY_LIMIT_GB > 0:
        call("set_memory_limit", int(config.MLX_MEMORY_LIMIT_GB * 1024**3))
        log.info(
            "MLX limit paměti: %.1f GB (cache %d MB)",
            config.MLX_MEMORY_LIMIT_GB,
            config.MLX_CACHE_LIMIT_MB,
        )


def _clear_mlx_cache() -> None:
    try:
        import mlx.core as mx

        fn = getattr(mx, "clear_cache", None) or getattr(
            getattr(mx, "metal", None), "clear_cache", None
        )
        if fn:
            fn()
    except Exception:  # noqa: BLE001
        pass


def _run_whisper(
    wav_path: Path, record_id: int, duration: float
) -> tuple[list[dict], list[list[tuple[float, float, str]]]]:
    engine = _resolve_engine()
    # whisper je 0–85 % celkového průběhu (zbytek diarizace), bez ní 0–100 %
    whisper_share = 0.85 if config.DIARIZATION else 1.0
    raw_segments = (
        _mlx_segments(wav_path, record_id, duration, whisper_share)
        if engine == "mlx"
        else _fw_segments(wav_path, record_id)
    )
    started = time.monotonic()
    last_report = 0.0

    segments: list[dict] = []
    for seg in raw_segments:
        text = (seg["text"] or "").strip()
        if not text:
            continue
        segments.append(
            {
                "start": round(seg["start"], 2),
                "end": round(seg["end"], 2),
                "speaker": None,
                "text": text,
                "edited_text": None,
                # V3a-B/C: časy + text slov (transientně; přiřazení a dělení po slovech)
                "words": list(seg["words"]),
            }
        )

        now = time.monotonic()
        # progress po segmentech jen pro streamující engine; mlx si ho hlásí sám (z času)
        if engine != "mlx" and duration > 0 and now - last_report >= 2:
            last_report = now
            frac = min(seg["end"] / duration, 1.0)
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
    # pojistka proti zbylým zacykleným během (P6): sekvenci ≥ 3 stejných
    # po sobě jdoucích textů nahraď jediným (nejdelším) segmentem
    segments = _collapse_repeats(segments)
    # V3a-B: časy slov ven jako paralelní seznam a ze segmentů je odstraníme
    # (do DB se neukládají — editor je nepotřebuje)
    word_index = [s.pop("words", []) for s in segments]
    return segments, word_index


def _collapse_repeats(segments: list[dict], min_run: int = 3) -> list[dict]:
    """Sloučí zacyklené běhy Whisperu: sekvenci ≥ min_run stejných po sobě
    jdoucích textů nahradí jediným (nejdelším) segmentem."""
    result: list[dict] = []
    i = 0
    while i < len(segments):
        j = i
        text = segments[i]["text"]
        while j + 1 < len(segments) and segments[j + 1]["text"] == text:
            j += 1
        run = segments[i : j + 1]
        if len(run) >= min_run:
            result.append(max(run, key=lambda s: s["end"] - s["start"]))
        else:
            result.extend(run)
        i = j + 1
    return result


class _DiarizationHook:
    """pyannote progress hook (P1/P2): průběžně zapisuje postup a ETA diarizace
    do DB. Bez něj visel ukazatel na 85 % a diarizace působila zaseklá. Kroky
    mapuje do 85–99 % celkového průběhu (embedding je dominantní/nejpomalejší)."""

    def __init__(self, record_id: int) -> None:
        self.record_id = record_id
        self._last_write = 0.0
        self._emb_started: float | None = None

    def __call__(
        self, step_name, step_artifact=None, file=None, total=None, completed=None
    ) -> None:
        if completed is None or not total:
            return
        frac = max(0.0, min(completed / total, 1.0))
        name = (step_name or "").lower()
        eta = None
        if "embed" in name:  # dominantní, nejpomalejší krok
            progress = 0.87 + 0.12 * frac
            if self._emb_started is None:
                self._emb_started = time.monotonic()
            if frac > 0.03:
                elapsed = time.monotonic() - self._emb_started
                eta = int(elapsed * (1 - frac) / frac)
        elif "segment" in name:
            progress = 0.85 + 0.02 * frac
        else:
            return
        now = time.monotonic()
        if now - self._last_write < 2 and frac < 1.0:
            return
        self._last_write = now
        _set_state(
            self.record_id, "transcribing",
            faze="diarizace", progress=round(progress, 3), eta_s=eta,
        )


_torch_load_patched = False


def _patch_torch_load_for_pyannote() -> None:
    """torch ≥ 2.6 změnil default torch.load(weights_only=True), což rozbíjí
    načítání pyannote checkpointů (obsahují i ne-tensor objekty). Modely stahujeme
    z HF do vlastní cache = důvěryhodné, takže vrátíme weights_only=False.
    Aplikuje se jen na torch ≥ 2.6 a jen jednou."""
    global _torch_load_patched
    if _torch_load_patched:
        return
    import torch

    ver = tuple(int(x) for x in torch.__version__.split("+")[0].split(".")[:2])
    if ver < (2, 6):
        _torch_load_patched = True
        return
    _orig_load = torch.load

    def _load(*args, **kwargs):
        # přepsat i explicitní weights_only=True (Lightning ho posílá napevno)
        kwargs["weights_only"] = False
        return _orig_load(*args, **kwargs)

    torch.load = _load
    _torch_load_patched = True


def _run_diarization(
    wav_path: Path, record_id: int | None = None, num_speakers: int | None = None
) -> tuple[list[tuple[float, float, str]], dict[str, list[float]]]:
    _patch_torch_load_for_pyannote()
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

    # V7a: pyannote (PyTorch) umí cuda/mps/cpu — přesuň pipeline na zvolené zařízení
    device = _resolve_device()
    if device != "cpu":
        import torch

        pipeline.to(torch.device(device))

    # P1: progress hook průběžně hlásí postup diarizace do DB
    hook = _DiarizationHook(record_id) if record_id is not None else None
    # V3a: num_speakers = přesný počet mluvčích (None = pyannote hádá)
    if num_speakers:
        log.info("Diarizace s pevným počtem mluvčích: %d", num_speakers)
    # V3b: return_embeddings=True → hlasový otisk každého shluku (pro profily)
    result = pipeline(
        str(wav_path), hook=hook, num_speakers=num_speakers, return_embeddings=True
    )
    diarization, raw_emb = result if isinstance(result, tuple) else (result, None)
    turns = [
        (turn.start, turn.end, label)
        for turn, _, label in diarization.itertracks(yield_label=True)
    ]
    turns.sort(key=lambda t: t[0])
    return turns, _embeddings_by_label(diarization, raw_emb)


def _embeddings_by_label(diarization, raw_emb) -> dict[str, list[float]]:
    """Přiřadí pyannote embedding labelu shluku (embeddings[i] ~ sorted(labels())[i])."""
    import math

    out: dict[str, list[float]] = {}
    if raw_emb is None:
        return out
    for i, label in enumerate(sorted(diarization.labels())):
        if i >= len(raw_emb):
            break
        vec = [float(x) for x in raw_emb[i]]
        if not vec or any(math.isnan(x) for x in vec):
            continue  # shluk bez použitelného otisku
        out[label] = vec
    return out


def _cosine(a: list[float], b: list[float]) -> float:
    import math

    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(x * x for x in b))
    return dot / (na * nb) if na and nb else 0.0


def _match_profiles(mluvci_embeddings: dict[str, list[float]]) -> dict[str, dict]:
    """Ke každému 'Mluvčí N' najde nejbližší uložený profil nad prahem (návrh jména)."""
    if not mluvci_embeddings:
        return {}
    from sqlalchemy import select

    from .models import SessionLocal, VoiceProfile

    with SessionLocal() as db:
        profiles = [
            (p.jmeno, json.loads(p.embedding))
            for p in db.scalars(select(VoiceProfile)).all()
        ]
    if not profiles:
        return {}
    out: dict[str, dict] = {}
    for cz, vec in mluvci_embeddings.items():
        best_name, best_score = None, 0.0
        for name, pvec in profiles:
            sim = _cosine(vec, pvec)
            if sim > best_score:
                best_score, best_name = sim, name
        if best_name and best_score >= config.VOICE_MATCH_THRESHOLD:
            out[cz] = {"jmeno": best_name, "score": round(best_score, 3)}
    return out


def embed_sample(audio_path: Path) -> list[float]:
    """V3b: vytáhne hlasový otisk z krátkého vzorku (bere ho jako jednoho mluvčího)."""
    with tempfile.TemporaryDirectory(dir=config.DATA_DIR) as tmp:
        wav_path = Path(tmp) / "sample.wav"
        _to_wav(audio_path, wav_path)
        _turns, embeddings = _run_diarization(wav_path, num_speakers=1)
    if not embeddings:
        raise RuntimeError("Z nahrávky se nepodařilo získat hlasový otisk.")
    return next(iter(embeddings.values()))


# V3a-C: skupinu slov kratší než tohle nerozdělujeme zvlášť (potlačí šumové dělení)
MIN_SPLIT_GROUP_S = 0.4


def _assign_speakers(
    segments: list[dict],
    turns: list[tuple[float, float, str]],
    word_index: list[list[tuple[float, float, str]]] | None = None,
) -> tuple[list[dict], dict[str, str]]:
    """Přiřadí mluvčí a vrátí (segmenty, mapa label → „Mluvčí N").

    Se slovními časy (`word_index`):
    - V3a-B: mluvčí segmentu se určí po slovech (ne podle celé věty);
    - V3a-C: obsahuje-li věta slova různých mluvčích, rozdělí se na hranici na
      víc segmentů (každý svého mluvčího). Izolovaná přehození a krátké skupiny
      se vyhladí, aby se věta netříštila šumem.
    Bez slov (resume po restartu) se použije překryv celého segmentu.
    """
    labels: dict[str, str] = {}

    def czech_label(raw: str) -> str:
        if raw not in labels:
            labels[raw] = f"Mluvčí {len(labels) + 1}"
        return labels[raw]

    def label_for_span(start: float, end: float) -> str | None:
        best_overlap = 0.0
        best_label = None
        for t_start, t_end, label in turns:
            overlap = min(end, t_end) - max(start, t_start)
            if overlap > best_overlap:
                best_overlap = overlap
                best_label = label
        return best_label

    new_segments: list[dict] = []
    for i, seg in enumerate(segments):
        words = word_index[i] if word_index and i < len(word_index) else None
        if not words:
            lbl = label_for_span(seg["start"], seg["end"])
            if lbl is not None:
                seg["speaker"] = czech_label(lbl)
            new_segments.append(seg)
            continue

        seg_lbl = label_for_span(seg["start"], seg["end"])
        # mluvčí každého slova (None → nejbližší předchozí, jinak mluvčí věty)
        wsp: list[str | None] = []
        for w_start, w_end, _wt in words:
            lbl = label_for_span(w_start, w_end)
            if lbl is None:
                lbl = wsp[-1] if wsp and wsp[-1] is not None else seg_lbl
            wsp.append(lbl)
        # vyhlazení izolovaných přehození (1 slovo mezi dvěma stejnými)
        for k in range(1, len(wsp) - 1):
            if wsp[k] != wsp[k - 1] and wsp[k - 1] == wsp[k + 1]:
                wsp[k] = wsp[k - 1]

        # skupiny po sobě jdoucích slov stejného mluvčího
        groups: list[tuple[str | None, list[tuple[float, float, str]]]] = []
        for word, lbl in zip(words, wsp):
            if groups and groups[-1][0] == lbl:
                groups[-1][1].append(word)
            else:
                groups.append((lbl, [word]))
        groups = _merge_short_groups(groups)

        if len(groups) <= 1:
            lbl = groups[0][0] if groups else seg_lbl
            if lbl is not None:
                seg["speaker"] = czech_label(lbl)
            new_segments.append(seg)
        else:
            for lbl, gwords in groups:
                text = "".join(w[2] for w in gwords).strip()
                if not text:
                    continue
                new_segments.append(
                    {
                        "start": round(gwords[0][0], 2),
                        "end": round(gwords[-1][1], 2),
                        "speaker": czech_label(lbl) if lbl is not None else None,
                        "text": text,
                        "edited_text": None,
                    }
                )
    return new_segments, labels


def _merge_short_groups(
    groups: list[tuple[str | None, list[tuple[float, float, str]]]],
) -> list[tuple[str | None, list[tuple[float, float, str]]]]:
    """Skupinu slov kratší než MIN_SPLIT_GROUP_S sloučí do delší sousední
    (potlačí drobné šumové dělení); pak spojí sousední skupiny téhož mluvčího."""

    def dur(g) -> float:
        return g[1][-1][1] - g[1][0][0]

    while len(groups) > 1:
        idx = next(
            (k for k, g in enumerate(groups) if dur(g) < MIN_SPLIT_GROUP_S), None
        )
        if idx is None:
            break
        if idx == 0:
            tgt = 1
        elif idx == len(groups) - 1:
            tgt = idx - 1
        else:
            tgt = idx - 1 if dur(groups[idx - 1]) >= dur(groups[idx + 1]) else idx + 1
        words = sorted(groups[tgt][1] + groups[idx][1], key=lambda w: w[0])
        groups[tgt] = (groups[tgt][0], words)
        groups.pop(idx)

    coalesced: list[tuple[str | None, list[tuple[float, float, str]]]] = []
    for lbl, gw in groups:
        if coalesced and coalesced[-1][0] == lbl:
            coalesced[-1][1].extend(gw)
        else:
            coalesced.append((lbl, list(gw)))
    return coalesced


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
    sections: bool = True,
) -> str:
    """Složí segmenty do textu; při změně mluvčího nový odstavec.

    `names` mapuje rozpoznané mluvčí na uživatelská jména ("Mluvčí 1" → "Jana").
    `times=True` dá každou větu na vlastní řádek s [start–konec].
    `sections=True` vloží název úseku (V1) jako nadpis před segment, který ho začíná.
    """
    lines: list[str] = []
    current_speaker: str | None = None
    prev_section: str | None = None  # název úseku posledního vypsaného segmentu
    for seg in segments:
        if seg.get("excluded"):
            continue
        text = (seg.get("edited_text") if use_edits else None) or seg.get("text") or ""
        text = text.strip()
        if not text:
            continue
        # úsek = souvislý běh segmentů se stejným názvem → nadpis jen na jeho začátku
        section = (seg.get("section") or "").strip()
        if sections and section and section != prev_section:
            if lines:
                lines.append("")
            lines.append(section)
            lines.append("")
            current_speaker = None  # po nadpisu se mluvčí vypíše znovu
        prev_section = section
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

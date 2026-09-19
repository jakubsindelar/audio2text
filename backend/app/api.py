"""REST API — /api/records…."""
import json
import mimetypes
import re
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel
from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from . import config, transcribe
from .auth import require_user
from .models import Record, SessionLocal, VoiceProfile

# celé API záznamů je chráněné přihlášením (pokud je auth zapnutá)
router = APIRouter(prefix="/api", dependencies=[Depends(require_user)])

CHUNK_SIZE = 64 * 1024

# mimetypes vrací pro některé formáty typy, které prohlížeče nepřehrají
# (např. .m4a → audio/mp4a-latm) — mapujeme na typy podporované <audio>
AUDIO_MIME = {
    ".mp3": "audio/mpeg",
    ".m4a": "audio/mp4",
    ".mp4": "audio/mp4",
    ".aac": "audio/aac",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".oga": "audio/ogg",
    ".opus": "audio/ogg",
    ".flac": "audio/flac",
    ".webm": "audio/webm",
}


class SegmentIn(BaseModel):
    start: float
    end: float
    speaker: str | None = None
    text: str
    edited_text: str | None = None
    approved: bool = False
    excluded: bool = False
    # V1: název úseku, který tímto segmentem začíná (None = segment není začátek úseku)
    section: str | None = None


class RecordUpdate(BaseModel):
    nazev: str | None = None
    segmenty: list[SegmentIn] | None = None
    mluvci: dict[str, str] | None = None
    pocet_mluvcich: int | None = None


class VoiceProfileFromRecord(BaseModel):
    record_id: int
    speaker: str
    jmeno: str


def _record_dict(record: Record, with_detail: bool = True) -> dict:
    data = {
        "id": record.id,
        "nazev": record.nazev,
        "stav": record.stav,
        "chyba": record.chyba,
        "progress": record.progress,
        "eta_s": record.eta_s,
        "faze": record.faze,
        "doba_prepisu": record.doba_prepisu,
        "pocet_mluvcich": record.pocet_mluvcich,
        "mluvci": json.loads(record.mluvci) if record.mluvci else {},
        # V3b: návrhy jmen z hlasových profilů + mluvčí, u nichž je otisk (lze enrollovat)
        "mluvci_navrhy": (
            json.loads(record.mluvci_navrhy) if record.mluvci_navrhy else {}
        ),
        "mluvci_embed_keys": list(
            (json.loads(record.mluvci_embeddings) if record.mluvci_embeddings else {})
        ),
        "created_at": record.created_at.isoformat() if record.created_at else None,
        "updated_at": record.updated_at.isoformat() if record.updated_at else None,
    }
    if with_detail:
        data["prevedeny_text"] = record.prevedeny_text
        data["upraveny_text"] = record.upraveny_text
        data["segmenty"] = json.loads(record.segmenty) if record.segmenty else []
    return data


def _get_or_404(db, record_id: int) -> Record:
    record = db.get(Record, record_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Záznam nenalezen")
    return record


@router.post("/records", status_code=201)
async def upload_record(file: UploadFile):
    if not file.filename:
        raise HTTPException(status_code=400, detail="Chybí soubor")

    suffix = Path(file.filename).suffix.lower() or ".bin"
    audio_path = config.AUDIO_DIR / f"{uuid.uuid4().hex}{suffix}"
    with audio_path.open("wb") as out:
        while chunk := await file.read(1024 * 1024):
            out.write(chunk)

    with SessionLocal() as db:
        record = Record(
            nazev=Path(file.filename).stem,
            audio_path=str(audio_path),
            stav="uploaded",
        )
        db.add(record)
        db.commit()
        record_id = record.id

    # přepis se spouští automaticky po uploadu
    transcribe.enqueue(record_id)

    with SessionLocal() as db:
        return _record_dict(_get_or_404(db, record_id))


@router.post("/records/{record_id}/transcribe")
def retranscribe(record_id: int):
    with SessionLocal() as db:
        record = _get_or_404(db, record_id)
        if record.stav == "transcribing":
            raise HTTPException(status_code=409, detail="Přepis už běží")
        record.stav = "uploaded"
        record.chyba = None
        # P3: vyčisti dosavadní přepis, ať nové spuštění vždy přepíše znovu
        # (jinak by resume-logika v run_job přeskočila Whisper a dělala jen diarizaci)
        record.segmenty = None
        record.prevedeny_text = None
        record.faze = None
        record.progress = 0.0
        record.eta_s = None
        db.commit()
        data = _record_dict(record)
    transcribe.enqueue(record_id)
    return data


@router.post("/records/{record_id}/cancel")
def cancel_transcription(record_id: int):
    with SessionLocal() as db:
        record = _get_or_404(db, record_id)
        if record.stav not in ("uploaded", "transcribing"):
            raise HTTPException(status_code=409, detail="Přepis neběží")
        if record.stav == "uploaded":
            # ještě čeká ve frontě — stav přepneme rovnou
            record.stav = "zastaveno"
            db.commit()
        data = _record_dict(record)
    # běžícímu přepisu worker ukončí proces — zastaví se během okamžiku
    transcribe.request_cancel(record_id)
    return data


@router.get("/records")
def list_records():
    with SessionLocal() as db:
        records = db.scalars(select(Record).order_by(Record.created_at.desc())).all()
        return [_record_dict(r, with_detail=False) for r in records]


@router.get("/records/{record_id}")
def get_record(record_id: int):
    with SessionLocal() as db:
        return _record_dict(_get_or_404(db, record_id))


@router.put("/records/{record_id}")
def update_record(record_id: int, payload: RecordUpdate):
    with SessionLocal() as db:
        record = _get_or_404(db, record_id)
        if payload.nazev is not None:
            record.nazev = payload.nazev.strip() or record.nazev
        # V3a: počet mluvčích — rozlišíme „neposláno" od „posláno null" přes fields_set
        if "pocet_mluvcich" in payload.model_fields_set:
            n = payload.pocet_mluvcich
            record.pocet_mluvcich = n if (n and n >= 1) else None
        if payload.mluvci is not None:
            cleaned = {k: v.strip() for k, v in payload.mluvci.items() if v.strip()}
            record.mluvci = json.dumps(cleaned, ensure_ascii=False) if cleaned else None
        names = json.loads(record.mluvci) if record.mluvci else {}
        if payload.segmenty is not None:
            segments = [s.model_dump() for s in payload.segmenty]
            record.segmenty = json.dumps(segments, ensure_ascii=False)
            record.upraveny_text = transcribe.compose_text(
                segments, use_edits=True, names=names
            )
            # edited (Zkorigováno) = všechny nevynechané věty schválené;
            # rozpracovaná korektura = koriguje_se; netknuté = transcribed
            if record.stav in ("transcribed", "koriguje_se", "edited"):
                relevant = [s for s in segments if not s.get("excluded")]
                touched = any(
                    s.get("edited_text") or s.get("approved") or s.get("excluded")
                    for s in segments
                )
                if relevant and all(s.get("approved") for s in relevant):
                    record.stav = "edited"
                elif touched:
                    record.stav = "koriguje_se"
                else:
                    record.stav = "transcribed"
        elif payload.mluvci is not None and record.segmenty:
            record.upraveny_text = transcribe.compose_text(
                json.loads(record.segmenty), use_edits=True, names=names
            )
        db.commit()
        return _record_dict(record)


@router.delete("/records/{record_id}", status_code=204)
def delete_record(record_id: int):
    with SessionLocal() as db:
        record = _get_or_404(db, record_id)
        audio_path = config.audio_path_for(record.audio_path)
        db.delete(record)
        db.commit()
    audio_path.unlink(missing_ok=True)
    return Response(status_code=204)


# ---------------------------------------------------- V3b: hlasové profily

@router.get("/voice-profiles")
def list_voice_profiles():
    with SessionLocal() as db:
        profs = db.scalars(select(VoiceProfile).order_by(VoiceProfile.jmeno)).all()
        return [
            {
                "id": p.id,
                "jmeno": p.jmeno,
                "created_at": p.created_at.isoformat() if p.created_at else None,
            }
            for p in profs
        ]


@router.post("/voice-profiles/from-record", status_code=201)
def create_profile_from_record(payload: VoiceProfileFromRecord):
    jmeno = payload.jmeno.strip()
    if not jmeno:
        raise HTTPException(status_code=400, detail="Chybí jméno profilu")
    with SessionLocal() as db:
        record = _get_or_404(db, payload.record_id)
        embs = json.loads(record.mluvci_embeddings) if record.mluvci_embeddings else {}
        vec = embs.get(payload.speaker)
        if not vec:
            raise HTTPException(
                status_code=409,
                detail="Pro tohoto mluvčího není uložený hlasový otisk "
                "(nahrávku je potřeba přepsat znovu s aktuální verzí).",
            )
        prof = VoiceProfile(jmeno=jmeno, embedding=json.dumps(vec))
        db.add(prof)
        db.commit()
        return {"id": prof.id, "jmeno": prof.jmeno}


@router.post("/voice-profiles/from-sample", status_code=201)
async def create_profile_from_sample(
    jmeno: str = Form(...), file: UploadFile = File(...)
):
    name = jmeno.strip()
    if not name:
        raise HTTPException(status_code=400, detail="Chybí jméno profilu")
    if not file.filename:
        raise HTTPException(status_code=400, detail="Chybí soubor")
    suffix = Path(file.filename).suffix.lower() or ".bin"
    tmp_path = config.AUDIO_DIR / f"sample_{uuid.uuid4().hex}{suffix}"
    with tmp_path.open("wb") as out:
        while chunk := await file.read(1024 * 1024):
            out.write(chunk)
    try:
        vec = await run_in_threadpool(transcribe.embed_sample, tmp_path)
    except Exception as exc:  # noqa: BLE001 — chybu vrátíme klientovi
        raise HTTPException(
            status_code=422, detail=f"Nepodařilo se získat hlasový otisk: {exc}"
        )
    finally:
        tmp_path.unlink(missing_ok=True)
    with SessionLocal() as db:
        prof = VoiceProfile(jmeno=name, embedding=json.dumps(vec))
        db.add(prof)
        db.commit()
        return {"id": prof.id, "jmeno": prof.jmeno}


@router.delete("/voice-profiles/{profile_id}", status_code=204)
def delete_voice_profile(profile_id: int):
    with SessionLocal() as db:
        prof = db.get(VoiceProfile, profile_id)
        if prof:
            db.delete(prof)
            db.commit()
    return Response(status_code=204)


@router.get("/records/{record_id}/export")
def export_record(
    record_id: int,
    speakers: bool = True,
    times: bool = False,
    sections: bool = True,
):
    with SessionLocal() as db:
        record = _get_or_404(db, record_id)
        segments = json.loads(record.segmenty) if record.segmenty else []
        if not segments:
            raise HTTPException(status_code=409, detail="Záznam zatím nemá přepis")
        # export až po schválení všech nevynechaných vět
        relevant = [s for s in segments if not s.get("excluded")]
        if not relevant or not all(s.get("approved") for s in relevant):
            raise HTTPException(
                status_code=409,
                detail="Export je dostupný až po schválení všech vět",
            )
        names = json.loads(record.mluvci) if record.mluvci else {}
        text = transcribe.compose_text(
            segments, use_edits=True, speakers=speakers, names=names,
            times=times, sections=sections,
        )
        filename = re.sub(r"[^\w. -]", "_", record.nazev or "prepis") + ".txt"
    # BOM kvůli správné detekci UTF-8 ve Windows aplikacích (Word, Notepad)
    return Response(
        content="\ufeff" + text,
        media_type="text/plain; charset=utf-8",
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


@router.api_route("/records/{record_id}/audio", methods=["GET", "HEAD"])
def stream_audio(record_id: int, request: Request):
    with SessionLocal() as db:
        record = _get_or_404(db, record_id)
        audio_path = config.audio_path_for(record.audio_path)

    if not audio_path.is_file():
        raise HTTPException(status_code=404, detail="Audio soubor nenalezen")

    file_size = audio_path.stat().st_size
    media_type = (
        AUDIO_MIME.get(audio_path.suffix.lower())
        or mimetypes.guess_type(audio_path.name)[0]
        or "application/octet-stream"
    )

    # podpora Range headeru kvůli seekování v <audio>
    range_header = request.headers.get("range")
    start, end = 0, file_size - 1
    status_code = 200
    if range_header:
        match = re.match(r"bytes=(\d*)-(\d*)$", range_header.strip())
        if match:
            if match.group(1):
                start = int(match.group(1))
                if match.group(2):
                    end = min(int(match.group(2)), file_size - 1)
            elif match.group(2):
                start = max(file_size - int(match.group(2)), 0)
            if start > end or start >= file_size:
                raise HTTPException(status_code=416, detail="Range mimo soubor")
            status_code = 206

    content_length = end - start + 1

    def iter_file():
        with audio_path.open("rb") as f:
            f.seek(start)
            remaining = content_length
            while remaining > 0:
                chunk = f.read(min(CHUNK_SIZE, remaining))
                if not chunk:
                    break
                remaining -= len(chunk)
                yield chunk

    headers = {
        "Accept-Ranges": "bytes",
        "Content-Length": str(content_length),
    }
    if status_code == 206:
        headers["Content-Range"] = f"bytes {start}-{end}/{file_size}"

    if request.method == "HEAD":
        return Response(status_code=status_code, media_type=media_type, headers=headers)

    return StreamingResponse(
        iter_file(), status_code=status_code, media_type=media_type, headers=headers
    )

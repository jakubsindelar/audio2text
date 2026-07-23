"""REST API — /api/records… dle PLAN.md."""
import json
import mimetypes
import re
import uuid
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request, UploadFile
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel
from sqlalchemy import select

from . import config, transcribe
from .auth import require_user
from .models import Record, SessionLocal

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


class RecordUpdate(BaseModel):
    nazev: str | None = None
    segmenty: list[SegmentIn] | None = None
    mluvci: dict[str, str] | None = None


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
        "mluvci": json.loads(record.mluvci) if record.mluvci else {},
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
        audio_path = Path(record.audio_path)
        db.delete(record)
        db.commit()
    audio_path.unlink(missing_ok=True)
    return Response(status_code=204)


@router.get("/records/{record_id}/export")
def export_record(record_id: int, speakers: bool = True, times: bool = False):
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
            segments, use_edits=True, speakers=speakers, names=names, times=times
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
        audio_path = Path(record.audio_path)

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

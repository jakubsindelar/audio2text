"""FastAPI aplikace — API + servírování React buildu."""
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from starlette.middleware.sessions import SessionMiddleware

from . import config, transcribe
from .api import router
from .auth import router as auth_router
from .models import init_db

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")


@asynccontextmanager
async def lifespan(app: FastAPI):
    init_db()
    transcribe.start_worker()
    _requeue_unfinished()
    if config.AUTH_ENABLED:
        if config.ALLOWED_EMAILS:
            logging.info(
                "Google přihlášení zapnuto, povolené účty: %s",
                ", ".join(sorted(config.ALLOWED_EMAILS)),
            )
        else:
            logging.warning(
                "Google přihlášení zapnuto, ale ALLOWED_EMAILS je PRÁZDNÉ — "
                "nikdo se nedostane dovnitř (každý účet dostane 403). "
                "Doplň do .env aspoň svůj e-mail.",
            )
    yield


def _requeue_unfinished() -> None:
    """Přepisy přerušené restartem (uploaded/transcribing) se zařadí znovu."""
    from sqlalchemy import select

    from .models import Record, SessionLocal

    with SessionLocal() as db:
        ids = db.scalars(
            select(Record.id)
            .where(Record.stav.in_(["uploaded", "transcribing"]))
            .order_by(Record.created_at)
        ).all()
    for record_id in ids:
        logging.getLogger(__name__).info("Obnovuji přepis záznamu %s po restartu", record_id)
        transcribe.enqueue(record_id)


app = FastAPI(title="audio2text", lifespan=lifespan)
app.add_middleware(
    SessionMiddleware,
    secret_key=config.session_secret(),
    same_site="lax",
    https_only=config.BASE_URL.startswith("https://"),
)
app.include_router(auth_router)
app.include_router(router)

if config.STATIC_DIR.is_dir():
    app.mount("/", StaticFiles(directory=config.STATIC_DIR, html=True), name="static")

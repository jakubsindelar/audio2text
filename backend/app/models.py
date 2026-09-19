"""SQLite schéma (SQLAlchemy) — tabulka records."""
from datetime import datetime, timezone

from sqlalchemy import Integer, String, Text, DateTime, create_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, sessionmaker

from . import config


class Base(DeclarativeBase):
    pass


def _now() -> datetime:
    return datetime.now(timezone.utc)


class Record(Base):
    __tablename__ = "records"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    nazev: Mapped[str] = mapped_column(String, default="")
    audio_path: Mapped[str] = mapped_column(String)
    # uploaded / transcribing / transcribed / edited / error / zastaveno
    stav: Mapped[str] = mapped_column(String, default="uploaded")
    prevedeny_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    upraveny_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    # JSON: [{start, end, speaker, text, edited_text, approved}]
    segmenty: Mapped[str | None] = mapped_column(Text, nullable=True)
    # JSON: {"Mluvčí 1": "Jana Nováková", …} — uživatelská jména mluvčích
    mluvci: Mapped[str | None] = mapped_column(Text, nullable=True)
    chyba: Mapped[str | None] = mapped_column(Text, nullable=True)
    # průběh přepisu: 0.0–1.0, odhad zbývajících sekund,
    # fáze (prevod/model/prepis/diarizace), doba dokončeného přepisu v sekundách
    progress: Mapped[float | None] = mapped_column(nullable=True)
    eta_s: Mapped[int | None] = mapped_column(Integer, nullable=True)
    faze: Mapped[str | None] = mapped_column(String, nullable=True)
    doba_prepisu: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # V3a: očekávaný počet mluvčích (nápověda pro diarizaci); None = pyannote hádá
    pocet_mluvcich: Mapped[int | None] = mapped_column(Integer, nullable=True)
    # V3b: hlasové otisky shluků JSON {"Mluvčí 1": [float,…]} (pro enrollment
    # z přepisu) a návrhy jmen JSON {"Mluvčí 1": {"jmeno": …, "score": …}}
    mluvci_embeddings: Mapped[str | None] = mapped_column(Text, nullable=True)
    mluvci_navrhy: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=_now, onupdate=_now)


class VoiceProfile(Base):
    """V3b: uložený hlasový otisk známé osoby (jen lokálně, biometrická data)."""

    __tablename__ = "voice_profiles"

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    jmeno: Mapped[str] = mapped_column(String)
    # JSON list[float] — embedding z pyannote/wespeaker
    embedding: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=_now)


engine = create_engine(
    f"sqlite:///{config.DB_PATH}",
    connect_args={"check_same_thread": False},
)
SessionLocal = sessionmaker(bind=engine, expire_on_commit=False)


def init_db() -> None:
    config.ensure_dirs()
    Base.metadata.create_all(engine)
    _migrate()


def _migrate() -> None:
    """create_all nepřidává sloupce do existující tabulky — doplníme ručně."""
    from sqlalchemy import text

    with engine.connect() as conn:
        existing = {row[1] for row in conn.execute(text("PRAGMA table_info(records)"))}
        for name, ddl in (
            ("progress", "REAL"),
            ("eta_s", "INTEGER"),
            ("faze", "TEXT"),
            ("doba_prepisu", "INTEGER"),
            ("mluvci", "TEXT"),
            ("pocet_mluvcich", "INTEGER"),
            ("mluvci_embeddings", "TEXT"),
            ("mluvci_navrhy", "TEXT"),
        ):
            if name not in existing:
                conn.execute(text(f"ALTER TABLE records ADD COLUMN {name} {ddl}"))
        conn.commit()

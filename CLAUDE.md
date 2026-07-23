# CLAUDE.md — audio2text

Lokální webová aplikace pro přepis českých audio nahrávek (faster-whisper + pyannote diarizace), korekturu po větách a export do TXT. Jednouživatelská (volitelně Google přihlášení pro provoz mimo localhost), **vše běží lokálně — žádná data nesmí odcházet do cloudu** (požadavek uživatele). Deník projektu: [MEMORY.md](MEMORY.md).

Komunikace s uživatelem probíhá **česky**.

## Zásady práce (úspora tokenů)

- Výstupy příkazů vždy filtruj (`| tail -n`, `grep`). Logy a výstupní soubory background tasků čti **výhradně tailem** (`tail -n 20`), nikdy celé — zacyklený task umí vyrobit tisíce řádků.
- Ověřuj funkčnost přes API (`curl`) a DOM eval v náhledu. **Screenshot jen při skutečné vizuální změně** (layout, barvy), max 1 na funkci.
- Více drobných úprav dávkuj do **jednoho** cyklu build → deploy → ověření; neiteruj po jedné změně.
- Z JSON odpovědí API vypisuj jen potřebná pole (python filtr), ne celé segmenty.
- `curl` piš ve tvaru `curl -s http://localhost:8000/…` (URL hned po `-s`), aby zabral allowlist v `.claude/settings.json`.

## Příkazy

```bash
# Produkce (jediný podporovaný běh aplikace)
docker compose up -d --build          # build + start na http://localhost:8000
docker logs audio2text-audio2text-1   # logy

# Vývoj frontendu (Vite dev server s proxy na :8000, config v .claude/launch.json)
cd frontend && npm install && npm run dev     # :5173
cd frontend && npm run build                  # dist/ → servíruje FastAPI

# Backend bez Dockeru (bez ML závislostí — přepis skončí stavem error, API funguje)
cd backend && python3 -m venv .venv && .venv/bin/pip install fastapi 'uvicorn[standard]' sqlalchemy python-multipart
.venv/bin/uvicorn app.main:app --app-dir backend --port 8000
```

Po změně backendu/frontendu je potřeba `docker compose up -d --build` (frontend build je první fáze Dockerfile). **Pozor: restart kontejneru zabije běžící přepisy** — po startu se ale samy znovu zařadí do fronty (`_requeue_unfinished` v main.py).

## Architektura

Jeden kontejner: FastAPI servíruje API i React build (`/app/static`).

- `backend/app/api.py` — REST API `/api/records…` (upload, CRUD, export, audio streaming s Range, cancel); celý router chráněný `require_user`
- `backend/app/auth.py` — Google OAuth (OIDC, authlib): `/auth/login|callback|logout`, `/api/me`; **zapíná se vyplněním `GOOGLE_CLIENT_ID/SECRET` v .env**, jinak aplikace běží bez přihlášení; whitelist `ALLOWED_EMAILS`; session cookie (SessionMiddleware, tajemství v `data/.session_secret`)
- `backend/app/transcribe.py` — worker: fronta jobů, **každý přepis běží jako samostatný subprocess** (`python -m app.run_job <id>`); zastavení = SIGTERM procesu (funguje okamžitě i při zaseknutém výpočtu). `MAX_JOBS` workerů souběžně. Model se načítá v každém jobu znovu (RAM se po jobu uvolní).
- `backend/app/models.py` — SQLAlchemy schéma + mini-migrace (ALTER TABLE pro nové sloupce v `_migrate()` — **nové sloupce přidávej tam**)
- `backend/app/config.py` — env proměnné; nastavuje `PYANNOTE_CACHE` do models/ volume
- `frontend/src/RecordDetail.jsx` — editor: párované řádky věta+korektura, schvalování (zamyká korekturu), vynechávání vět, rozdělení věty (SplitDialog), panel mluvčích, filtry, autosave 2,5 s

### Datový model (tabulka `records`)

Stavy: `uploaded → transcribing → transcribed → koriguje_se → edited`, plus `error` (sloupec `chyba`) a `zastaveno`. `edited` (Zkorigováno) = všechny nevynechané věty schválené; `koriguje_se` = rozpracovaná korektura; přepočítává se při každém PUT se segmenty.
Průběh přepisu: `progress` (0–1), `eta_s`, `faze` (prevod/model/prepis/diarizace), `doba_prepisu` (s).
`segmenty` (JSON): `[{start, end, speaker, text, edited_text, approved, excluded}]` — `speaker` je stabilní label („Mluvčí 1"), uživatelská jména jsou v sloupci `mluvci` (JSON mapa).
Export TXT (UTF-8 s BOM) skládá `edited_text ?? text`, přeskakuje `excluded`, mluvčí mapuje přes `mluvci`; parametry `?speakers=&times=`; server vrací 409, dokud nejsou všechny nevynechané věty schválené.

## Konfigurace (.env)

`WHISPER_MODEL` (large-v3/medium/small), `WHISPER_COMPUTE_TYPE=int8`, `WHISPER_BEAM_SIZE=1`, `WHISPER_THREADS`, `MAX_JOBS` (souběžné přepisy — každý job drží vlastní model v RAM: large-v3 ~4 GB!), `LANGUAGE=cs`, `DIARIZATION=1`, `HF_TOKEN` (jen jednorázové stažení gated pyannote modelů), `HF_HUB_OFFLINE=1` (po stažení modelů zakazuje veškerou komunikaci s HF — držet zapnuté, viz soukromí).

## Známé zádrhely (nerozbít!)

- `huggingface_hub==0.25.2` pin — pyannote 3.3.2 používá `use_auth_token`, hub ≥ 1.0 ho odstranil
- `matplotlib` v requirements — pyannote ho importuje, ale závislosti ho už netahají
- torch/torchaudio se instalují v Dockerfile zvlášť z CPU indexu (jinak CUDA balast)
- `PYANNOTE_CACHE` musí mířit do models/ volume, jinak offline režim po recreate kontejneru nenajde modely
- `.m4a` → `audio/mp4` mapa v api.py (mimetypes vrací nepřehratelný `audio/mp4a-latm`)
- SQLite: `check_same_thread=False`, zápisy z worker threadu i job subprocesů

## Výkon (změřeno na tomto stroji, Docker 11 CPU / 17,5 GB)

large-v3 ≈ 0,9–1× realtime (97min nahrávka ≈ 3 h vč. diarizace při nižším výkonu stroje). small ≈ 20s audio za ~10 s + diarizace. Nápady na zrychlení viz MEMORY.md.

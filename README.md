# audio2text

Lokální webová aplikace pro přepis českých audio nahrávek na text (faster-whisper + pyannote diarizace), ruční korekturu po segmentech a export do TXT. Detailní návrh viz [PLAN.md](PLAN.md).

## Spuštění (Docker)

```bash
cp .env.example .env
# do .env doplň HF_TOKEN (kvůli gated pyannote modelu; jen pro první stažení)
docker compose up --build
```

Aplikace poběží na http://localhost:8000. Whisper model (a pyannote) se stáhnou při prvním přepisu do `models/` — poprvé to chvíli trvá, pak už je vše offline.

> **RAM:** large-v3 + pyannote potřebují ~5–6 GB. V Docker Desktop na Macu navyš limit paměti, nebo nastav `WHISPER_MODEL=medium`/`small` v `.env`.

## Vývoj bez Dockeru

Backend (přepis vyžaduje `pip install faster-whisper pyannote.audio torch torchaudio`; bez nich API běží, ale přepis skončí chybou):

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --reload
```

Frontend (Vite dev server s proxy na :8000):

```bash
cd frontend
npm install
npm run dev
```

## Multi-arch build (amd64 + arm64)

```bash
docker buildx build --platform linux/amd64,linux/arm64 -t audio2text:latest .
```

## Licence

[Apache License 2.0](LICENSE) — volně použitelné, upravitelné a šiřitelné.
Copyright © 2026 Jakub Šindelář.

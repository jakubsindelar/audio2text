# audio2text

Lokální webová aplikace pro přepis českých audio nahrávek na text (faster-whisper + pyannote diarizace), ruční korekturu po segmentech a export do TXT.

## Funkce

**Přepis a mluvčí**
- Přepis češtiny modelem **Whisper large-v3**, celý běží **lokálně** (nic neodchází do cloudu).
- **GPU akcelerace** — Apple Metal (mlx) na Macu, NVIDIA CUDA na Linuxu, jinak CPU.
- **Diarizace** (rozlišení mluvčích) přes pyannote; lze zadat i **počet mluvčích** pro přesnější přiřazení.
- **Hlasové profily** — pojmenování mluvčích podle uloženého hlasu (návrhy jmen napříč nahrávkami).

**Korektura**
- Editace po větách s párovým zobrazením originál / korektura, **schvalování** (zamyká větu), **vynechávání** vět z exportu, **rozdělení** a **slučování** bloků, autosave.
- Změna mluvčího u věty i **hromadné přeřazení** mezi mluvčími.
- **Úseky (kapitoly)** — pojmenované, **rozbalovací** (ve výchozím stavu sbalené), s **posunem začátku i konce**.
- **Sledování přehrávání** — editor sám odroluje, zvýrazní a rozbalí právě přehrávanou pasáž.

**Výstup, mobil, přístup**
- **Export do TXT** (volitelně s mluvčími, časy a nadpisy úseků).
- **PWA** — instalace na telefon, responzivní rozvržení včetně bezpečných zón (notch), **offline korektura** stažených nahrávek.
- Volitelné **přihlášení přes Google** (whitelist e-mailů) pro provoz mimo localhost.

Detailní changelog a plánovaná vylepšení: [VYLEPSENI.md](VYLEPSENI.md).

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

## Nasazení

- **Docker (CPU)** — viz výše; funguje všude, na Macu jede na CPU.
- **Docker + NVIDIA (CUDA)** — GPU akcelerace na Linux serveru s kartou.
- **Debian 13 nativně** — systemd + nginx + Let's Encrypt: [deploy/debian/README.md](deploy/debian/README.md).
- **macOS nativně (Apple Metal)** — nejrychlejší na Macu (mlx-whisper): [deploy/macos/README.md](deploy/macos/README.md).

## Licence

[Apache License 2.0](LICENSE) — volně použitelné, upravitelné a šiřitelné.
Copyright © 2026 Jakub Šindelář.

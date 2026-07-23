# PLAN — audio2text

Webová aplikace pro přepis českých audio nahrávek na text, jeho ruční korekturu a export výsledku.

## Cíl a tok aplikace

1. Uživatel nahraje audio soubor do aplikace.
2. Přepis se spustí automaticky po uploadu — lokálním modelem (žádné cloudové API), včetně rozlišení mluvčích (diarizace).
3. Uloží se přepsaný text včetně časových značek a mluvčího u každého segmentu.
4. Uživatel tlačítkem převezme přepis do editace a opravuje text po segmentech — vazba čas ↔ věta zůstává zachovaná.
5. U nejasného místa si kliknutím na segment přehraje odpovídající úsek audia.
6. Výsledek se uloží a lze jej exportovat jako `.txt` (podklad pro pozdější dokumentaci).

Aplikace je jednouživatelská, běží lokálně — bez autentizace.

## Technologie

| Vrstva | Volba | Důvod |
|---|---|---|
| Přepis (STT) | faster-whisper (Whisper large-v3, konfigurovatelně medium/small) | Nejlepší čeština mezi lokálními modely; CTranslate2 + int8 běží rychle na CPU; vrací segmenty s časy |
| Diarizace | whisperX (pyannote.audio) | Označení mluvčích u segmentů; běží lokálně na CPU. Pozn.: pyannote model je na Hugging Face „gated" — jednorázově potřeba HF token pro stažení, pak plně offline |
| Backend | Python 3.12 + FastAPI | Jednotný jazyk s ASR ekosystémem; async API; background tasky pro přepis |
| Databáze | SQLite | Jednouživatelská aplikace, nulová údržba, jeden soubor na volume |
| Frontend | React + Vite | Interaktivní editor; build servírován přímo z FastAPI (jeden kontejner) |
| Audio zpracování | ffmpeg | Konverze vstupních formátů (mp3, m4a, wav…) na formát pro Whisper |
| Kontejnerizace | Docker (python:3.12-slim + ffmpeg), multi-arch buildx (amd64 + arm64) | Běh na MacBooku (ARM64) i x86; Docker na macOS nemá GPU → CPU-optimalizovaný přepis |

## Architektura

Jeden kontejner: FastAPI servíruje API i statický React build.

- Přepis běží jako background task; frontend zjišťuje stav pollingem (`status: uploaded → transcribing → transcribed → edited`).
- Docker volumes:
  - `data/` — audio soubory + SQLite databáze
  - `models/` — cache stažených Whisper modelů (nestahují se při každém startu)
- Konfigurace přes env proměnné: velikost modelu (`WHISPER_MODEL`), počet vláken, jazyk (`cs`).

## Datový model

Tabulka `records`:

| Sloupec | Typ | Popis |
|---|---|---|
| id | INTEGER PK | |
| nazev | TEXT | Název záznamu (default: název souboru) |
| audio_path | TEXT | Cesta k originálnímu audio souboru |
| stav | TEXT | uploaded / transcribing / transcribed / edited |
| prevedeny_text | TEXT | Celý výstup přepisu (needitovatelný originál, složený ze segmentů) |
| upraveny_text | TEXT | Finální korigovaný text (složený z editovaných segmentů při uložení/exportu) |
| segmenty | TEXT (JSON) | `[{start, end, speaker, text, edited_text}]` — čas, mluvčí, originál a korektura každého segmentu |
| created_at | TIMESTAMP | |
| updated_at | TIMESTAMP | |

Editace probíhá po segmentech (`edited_text` u každého segmentu), takže vazba čas ↔ věta ↔ mluvčí zůstává zachovaná i po korektuře. Export spojí editované segmenty do souvislého textu (volitelně s prefixem mluvčího).

## API (návrh)

- `POST /api/records` — upload audia (multipart), vytvoří záznam a automaticky spustí přepis na pozadí
- `POST /api/records/{id}/transcribe` — ruční (opakované) spuštění přepisu
- `GET /api/records/{id}` — detail včetně stavu, textů a segmentů
- `GET /api/records` — seznam záznamů
- `PUT /api/records/{id}` — uložení upraveného textu / názvu
- `GET /api/records/{id}/audio` — stream audia (podpora Range headeru pro seek)
- `GET /api/records/{id}/export` — stažení upraveného textu jako `.txt`
- `DELETE /api/records/{id}` — smazání záznamu

## UI (editor záznamu)

Dvousloupcové rozložení:

- **Vlevo:** originální segmenty přepisu s časy a mluvčím; klik na segment = seek audia na `start` a přehrání úseku
- **Vpravo:** tytéž segmenty editovatelné (korektura po větách); tlačítko „Převzít přepis" předvyplní `edited_text` originálem
- Nahoře: audio přehrávač (`<audio>`), název záznamu, stav, tlačítka Uložit / Export TXT
- Zvýraznění aktuálně přehrávaného segmentu podle pozice přehrávače

## Struktura repozitáře

```
audio2text/
├── backend/
│   ├── app/
│   │   ├── main.py          # FastAPI app, mount static
│   │   ├── api.py           # endpointy /api/records…
│   │   ├── models.py        # SQLite schéma (SQLAlchemy)
│   │   ├── transcribe.py    # faster-whisper + diarizace, background job
│   │   └── config.py        # env proměnné
│   └── requirements.txt     # pinované verze
├── frontend/                # React + Vite (build → servíruje FastAPI)
├── data/                    # volume: audio + SQLite (v .gitignore)
├── models/                  # volume: cache modelů (v .gitignore)
├── Dockerfile
├── docker-compose.yml
└── .env.example             # WHISPER_MODEL, HF_TOKEN, …
```

## Provozní poznámky

- **Diarizace — implementace:** začneme s faster-whisper + pyannote.audio napřímo (spárování segmentů s mluvčími podle překryvu časů). whisperX je alternativa, ale má křehčí závislosti a jeho alignment pro češtinu není nutný — stačí segmentové časy z Whisperu.
- **HF token:** pyannote model je gated → `HF_TOKEN` v `.env`, stažení jednorázově do `models/`, pak offline.
- **Souběh:** přepis běží max. jeden naráz (fronta), jinak by na CPU došla paměť.
- **RAM:** large-v3 + pyannote ≈ 5–6 GB → v Docker Desktop na Macu nutno navýšit limit paměti; pro slabší stroje `WHISPER_MODEL=medium/small`.
- **Vývoj:** frontend přes Vite dev server s proxy na API; v produkci se servíruje build z FastAPI.

## Kroky implementace

1. Kostra projektu: Dockerfile, docker-compose.yml, FastAPI skeleton, SQLite schéma
2. Upload audia + uložení záznamu + seznam záznamů
3. Integrace faster-whisper + whisperX diarizace: automatický background přepis po uploadu, ukládání segmentů s mluvčími
4. Frontend: seznam záznamů, upload, detail se stavem přepisu
5. Editor: segmenty s časy, přehrávání úseků, editace a ukládání upraveného textu
6. Export TXT, mazání záznamů, drobnosti (přejmenování, re-transkripce)
7. Multi-arch build a otestování na ARM64 i x86

## Rozhodnuto

- Editace po segmentech (vazba čas ↔ věta ↔ mluvčí zachována)
- Přepis se spouští automaticky po uploadu
- Jednouživatelské, lokální, bez autentizace
- Diarizace ano (whisperX + pyannote)

## Otevřené otázky

- Formáty vstupního audia (default: vše, co zvládne ffmpeg)
- Maximální délka/velikost nahrávky
- Formát exportu s mluvčími (`Mluvčí 1: …` vs. čistý text)

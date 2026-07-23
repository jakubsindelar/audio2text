# MEMORY.md — deník projektu audio2text

Průběžné poznámky o stavu, rozhodnutích a nápadech. Technický popis pro nové sessions je v [CLAUDE.md](CLAUDE.md), původní návrh v [PLAN.md](PLAN.md).

## Stav (10. 7. 2026)

Aplikace je funkční a nasazená lokálně přes `docker compose`. Hotové jsou kroky 1–6 plánu + řada funkcí navíc; z plánu zbývá krok 7 (multi-arch build pro x86 — zatím nebyl potřeba).

Funkce editoru nad rámec plánu: schvalování po větách (zamyká korekturu, tlačítko Odblokovat), per-věta Převzít, vynechání věty z přepisu („Nepřidávat"), rozdělení věty dialogem, panel mluvčích (pojmenování + ukázka hlasu), filtry (mluvčí / ke schválení / schválené / vynechané), export TXT odemčený až po schválení všech vět, autosave, ukazatel průběhu s ETA, zastavení přepisu, doba přepisu u záznamu, souběžné přepisy (`MAX_JOBS`).

## Klíčová rozhodnutí a proč

- **Přepis jako subprocess na job** (ne thread ve stejném procesu): jediný spolehlivý způsob okamžitého zastavení (SIGTERM) — kooperativní flagy selhaly, když se výpočet uvnitř ctranslate2 zasekl. Bonus: RAM modelů se po jobu uvolní. Cena: načtení modelu při každém jobu (~30–60 s).
- **Pauza přepisu byla odstraněna** na žádost uživatele (nefungovala spolehlivě ze stejného důvodu jako kooperativní stop).
- **Schválení = zámek korektury**; odemyká se výhradně tlačítkem Odblokovat u korektury (výslovné přání uživatele).
- **Tlačítka akcí jsou pod větou v levém sloupci** (u originálu); hromadné „Převzít vše" bylo odstraněno.
- **`beam_size=1` (greedy)** default — 2–3× rychlejší než beam 5, kvalita pro korekturní workflow stačí.
- **Jména mluvčích** se ukládají jako mapa `mluvci` (label → jméno), labely v segmentech zůstávají stabilní.
- Diarizace: faster-whisper + pyannote napřímo (ne whisperX), párování podle překryvu časů — dle plánu, funguje dobře.

## Soukromí (důležité pro uživatele!)

Vše lokálně. `HF_HUB_OFFLINE=1` je zapnuté — po jednorázovém stažení modelů (HF token, gated pyannote) aplikace nesmí nikam sahat. Token je z `.env` možné smazat; uživateli bylo doporučeno ho revokovat (byl vložen do chatu).

## Naměřený výkon (Docker 11 CPU / 17,5 GB RAM, Apple Silicon)

- large-v3 int8, greedy: ~0,9–1× realtime; 97min nahrávka trvala 3 h 9 min (stroj zřejmě nešel naplno)
- small: 20s nahrávka za ~27 s včetně načtení modelu a diarizace
- 5 souběžných jobů (small): fungovalo, CPU ~1100 %, ~10 GB RAM
- RAM na job: large-v3 ~4 GB, medium ~1,5 GB, small ~0,7 GB → `MAX_JOBS=3` pro large-v3
- Více vláken ≠ lineárně rychlejší (E-cores, VM) — 10 vláken nepřineslo čekané zrychlení proti 6

## Google přihlášení (23. 7. 2026)

Uživatel plánuje aplikaci vystavit na **veřejný internet** → přidán Google OAuth (authlib, viz CLAUDE.md). Zapíná se vyplněním GOOGLE_* v .env; bez nich vše běží postaru bez auth. Whitelist ALLOWED_EMAILS je nastavený. **Čeká se na:** uživatel musí založit OAuth klienta v Google Cloud Console a vyplnit credentials. **Před vystavením ven zbývá vyřešit HTTPS** (reverse proxy / Cloudflare tunnel) — Google vyžaduje https redirect URI mimo localhost; domluvit s uživatelem.

## Nápady do budoucna (neschválené, jen poznámky)

- **Batched inference** (`BatchedInferencePipeline`, env `WHISPER_BATCH_SIZE`) — 1,5–3× zrychlení jedné dlouhé nahrávky na CPU, žere RAM; uživatel zatím odmítl („zatím ne")
- **Nativní GPU přepis mimo Docker** (mlx-whisper / whisper.cpp + Metal) — 3–5× rychlejší large-v3; architektonická změna, zmíněno, nerozhodnuto
- Krok 7 plánu: multi-arch buildx (amd64+arm64)
- Otevřené z plánu: max. délka nahrávky (neřešeno, funguje i 97 min)

## Historie oprav (ať se neopakují)

- huggingface_hub 1.x rozbil pyannote (`use_auth_token`) → pin 0.25.2
- chybějící matplotlib (transitivní závislosti ho přestaly tahat) → přidán do requirements
- pyannote cache mimo volume → `PYANNOTE_CACHE` v config.py (jinak offline režim selže po recreate)
- `.m4a` mime `audio/mp4a-latm` → mapa na `audio/mp4` v api.py (přehrávač hlásil chybu)
- Docker Desktop restart uprostřed přepisu → auto-requeue nedokončených záznamů při startu

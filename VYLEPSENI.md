# Vylepšení audio2text — backlog

Živý seznam námětů a postřehů. **Sbíráme sem nápady; nic se nerealizuje, dokud u konkrétní položky výslovně neřekneš „pusť se do toho".** Až dáš pokyn, položku překlopíme na 🟡 a naplánujeme provedení.

## Jak s dokumentem pracovat

- Nové náměty přidávej jako novou položku `Vx` (vylepšení) nebo `Px` (postřeh/bug z provozu).
- Stav u každé položky:
  - 🔵 **Nápad** — jen zapsáno, čeká na rozhodnutí, nerealizovat
  - 🟡 **K realizaci** — odsouhlaseno, jde se do toho
  - 🟢 **Hotovo** — implementováno a ověřeno
- U položek nechávám odkazy do kódu (`soubor:řádek`), ať je realizace rychlá.

---

## Postřehy z provozu (zjištěno 18.–20. 8. 2026)

Pořízeno při prvním ostrém běhu (nahrávka „Přechod na GWS", 91 min, large-v3 + diarizace, celkem ≈ 3 h 12 min).

### P1 — Zamrzlý progress na 85 % během diarizace 🟢
**Příznak:** Během diarizace ukazatel visel na 85 % a ETA „7 min", přestože výpočet reálně běžel dál (CPU 500 %+) klidně hodinu. Působí to, jako by se aplikace zasekla — reálně se nezasekla.
**Příčina:** `_run_diarization` volá `pipeline(wav)` jako jeden neprůhledný krok bez hlášení průběhu ([backend/app/transcribe.py:292](backend/app/transcribe.py)). Progress se natvrdo nastaví na 0.85 před začátkem diarizace ([transcribe.py:162](backend/app/transcribe.py)) a do konce se nehne.
**Návrh řešení:** Přidat pyannote `ProgressHook` (vlastní hook, který dostává `(step, completed, total)` a průběžně zapisuje `progress`/`eta_s` do DB). Alespoň hrubě rozpohybovat 85 → 100 %.
**Hotovo (20. 8. 2026):** V [transcribe.py](backend/app/transcribe.py) přidán `_DiarizationHook` — mapuje kroky pyannote do 85–99 % (embedding je hlavní/nejpomalejší) a průběžně zapisuje `progress`/`eta_s`. Ukazatel se teď během diarizace reálně hýbe.

### P2 — Nereálný odhad ETA u diarizace 🟢
**Příznak:** ETA hlásila ~7 min, reálně to bylo ~1 h.
**Příčina:** `DIARIZATION_RTF = 0.08` ([transcribe.py:35](backend/app/transcribe.py)) — předpokládá, že diarizace zabere jen 8 % délky nahrávky (platí spíš pro GPU). Na CPU je to reálně ~0,5–1× délky nahrávky.
**Návrh řešení:** Změřit reálný RTF na tomto stroji a konstantu opravit; ideálně ale ETA dopočítávat z reálného průběhu (viz P1), ne z konstanty.
**Hotovo (20. 8. 2026):** `DIARIZATION_RTF` 0,08 → 0,5 (realistický prvotní odhad pro CPU); jakmile se diarizace rozběhne, ETA dopočítává `_DiarizationHook` z reálného průběhu (viz P1).

### P3 — Přepis se ukládá až po diarizaci → riziko ztráty 🟢
**Příznak/riziko:** Whisper segmenty žijí jen v paměti job-procesu a do DB se zapíšou až úplně na konci, po diarizaci ([transcribe.py:172](backend/app/transcribe.py)). Když se job přeruší během diarizace (stop, pád, restart kontejneru), **ztratí se i hotový přepis** a musí se dělat celý znovu.
**Návrh řešení:** Uložit přepis do DB hned po Whisperu (stav třeba `transcribed` bez mluvčích), a diarizaci pak jen dopsat/aktualizovat. Přerušení diarizace pak nechá přepis zachovaný.
**Hotovo (20. 8. 2026):** Přepis se ukládá do DB hned po Whisperu (`run_job` v [transcribe.py](backend/app/transcribe.py)); když se kontejner restartuje během diarizace, `run_job` uložený přepis načte a dělá **jen diarizaci** (resume, žádný 3h přepis znovu). Nové spuštění přepisu ([api.py](backend/app/api.py)) přepis nejdřív vyčistí, aby resume-logika omylem nepřeskočila Whisper.

### P4 — Colima po restartu Macu nestartuje sama 🔵
**Příznak:** Po rebootu stroje byl Docker démon dole, web nešel; nutné ručně `colima start`.
**Návrh řešení:** Buď skript `start.sh` (nahodí Colimu s 6 CPU / 10 GB + `docker compose up -d` jedním příkazem), nebo autostart Colimy po přihlášení (launchd/`brew services`). Provozní věc, netýká se kódu appky.

### P5 — Compose + `.env` timing (drobnost, spíš poznámka) 🔵
`docker compose up -d --build` si přečte `.env` na začátku `up`. Když se `.env` upraví během běžícího buildu, změna se nezachytí a je nutný `docker compose up -d --force-recreate`. Zapsáno jen pro paměť, není co „opravovat".

### P6 — Whisper repetition loop (opakující se „Ne.") 🟢
**Příznak:** V nahrávce „Nový záznam 55" (id 3) se kolem 03:07 (187–189 s) vygenerovalo **36× „Ne."** za sebou, z toho 28 mikro-segmentů s délkou < 0,05 s. Model se zacyklil.
**Příčina:** Známé selhání Whisperu (repetition/hallucination loop). Podporuje ho greedy dekódování (`WHISPER_BEAM_SIZE=1`) a hlavně defaultně zapnuté `condition_on_previous_text` — model si zacyklený výstup krmí zpět jako kontext. Naše volání `model.transcribe(...)` ([transcribe.py:228](backend/app/transcribe.py)) žádnou pojistku proti tomu nemá.
**Návrh řešení (od nejúčinnějšího):**
- **A) `condition_on_previous_text=False`** v `model.transcribe(...)` — hlavní páka proti smyčkám. Drobná daň: o něco méně kontextu mezi segmenty, ale pro tenhle problém je to standardní fix.
- **B) Post-filtr** — po přepisu sloučit/zahodit běh identických sousedních segmentů (stejný text bezprostředně za sebou → nechat jeden, spojit časy). Robustní bez ohledu na dekodér, čistí i display.
- **C) Doplňkově** `repetition_penalty` (~1,1) a/nebo `no_repeat_ngram_size=3`; případně `compression_ratio_threshold` na detekci repetitivních oken.
**Okamžitá berlička:** postižené segmenty ručně vyloučit (`excluded`) v editoru, nebo jednorázově vyčistit data konkrétního záznamu skriptem.
**Hotovo (20. 8. 2026):** Post-filtr `_collapse_repeats` (běh ≥ 3 stejných po sobě jdoucích segmentů → jeden nejdelší; legitimní 2× opakování zůstává). Pozn.: původně jsem smyčku řešil `condition_on_previous_text=False`, ale kvůli přesnosti (V6) je teď zpět `True` a zacyklení drží `repetition_penalty=1,1` + `no_repeat_ngram_size=3` + tento post-filtr. **Platí pro nově a znovu spuštěné přepisy.**

### P7 — Mizející ETA a procenta během přepisu 🟢
**Příznak:** Během fází „Připravuji audio" / „Načítám model" (a při přechodech fází) zmizela procenta i ETA — pravý údaj byl úplně prázdný.
**Příčina:** [Progress.jsx](frontend/src/Progress.jsx) ukazoval procenta jen při `pct > 0` a ETA jen když `eta_s != null`.
**Hotovo (20. 8. 2026):** Procenta se zobrazují **vždy**; když ETA zatím není a přepis běží, ukáže se **„výpočet času…"** místo prázdna.

### P8 — Nepřenositelná absolutní cesta k audiu (Docker ↔ nativní) 🟢
**Příznak:** Po přepnutí z Dockeru na nativní běh selhal přepis/přehrávání starých záznamů: `ffmpeg … Error opening input file /data/audio/….m4a` — `/data` na hostu nativně neexistuje.
**Příčina:** `audio_path` se ukládal jako **absolutní** cesta (`/data/audio/…` z Dockeru); nativně je audio v `<projekt>/data/audio/…`.
**Hotovo (20. 8. 2026):** `config.audio_path_for()` řeší audio podle **názvu souboru proti aktuálnímu `AUDIO_DIR`** → funguje v Dockeru i nativně, bez migrace. Použito v přepisu ([transcribe.py](backend/app/transcribe.py)), přehrávání i mazání ([api.py](backend/app/api.py)).

---

## Náměty na vylepšení

### V1 — Dělení přepisu do pojmenovatelných úseků 🟢
**Co:** Umožnit rozdělit přepis na úseky/kapitoly (tematické bloky) a každý pojmenovat (např. „Úvod", „Diskuze k rozpočtu", …).
**Kontext/technika:**
- Datový model segmentů je `[{start, end, speaker, text, edited_text, approved, excluded}]` (JSON ve sloupci `segmenty`, viz [CLAUDE.md] / [backend/app/models.py](backend/app/models.py)). Úsek je pravděpodobně nová vrstva nad segmenty — buď příznak „začátek úseku + název" na segmentu, nebo samostatná struktura `sekce: [{od_segmentu, nazev}]`.
- Editor: [frontend/src/RecordDetail.jsx](frontend/src/RecordDetail.jsx) — přidat akci „rozdělit zde / pojmenovat úsek".
- Export TXT: úseky by se mohly promítnout jako nadpisy (parametr jako u `?speakers=&times=`).
**Otevřené otázky:** Je úsek nezávislý na mluvčích (může přes ně přesahovat)? Ano nejspíš. Má se název úseku objevit i v exportu?
**Hotovo (20. 8. 2026):** Úsek = pole `section` na segmentu, kterým začíná (bez nového DB sloupce, jede v `segmenty` JSON — [api.py](backend/app/api.py) `SegmentIn`). V editoru tlačítko „+ Úsek" založí nadpis, edituje se v hlavičce přes celou šířku a jde zrušit (×). Export vkládá název úseku jako nadpis (volitelně — checkbox v [ExportDialog.jsx](frontend/src/ExportDialog.jsx), `?sections=`; [transcribe.py](backend/app/transcribe.py) `compose_text`). Úsek může přesahovat přes mluvčí.

**Rozšíření (21. 8. 2026) — rozbalovací úseky + posun hranic:** Úsek už není jen značka na jednom segmentu, ale **souvislý běh segmentů se stejným `section`** (každý člen úseku nese název; run = maximální souvislá skupina stejné hodnoty). Díky tomu:
- **Sbalování** — úsek jde v editoru sbalit/rozbalit (▸/▾), **výchozí = sbalený** (u dlouhých přepisů se neskroluje). Hlavička sbaleného úseku ukazuje počet vět a časový rozsah. Stav rozbalení je lokální (neukládá se), klíč = `start` prvního segmentu.
- **Posun hranic** — v hlavičce „Začátek ↑↓" a „Konec ↑↓" posouvají hranice úseku po jednom segmentu (uvolněné segmenty spadnou do sousedního úseku / mimo úsek; tlačítka se samy zakážou, aby úsek nezmizel). Dostupné jen bez filtru.
- „+ Úsek" nově vezme celý navazující nezařazený běh (nebo uvnitř úseku ho **rozdělí**); nové úseky dostávají unikátní název „Úsek N". Zrušení/přejmenování působí na celý běh.
- Export ([transcribe.py](backend/app/transcribe.py) `compose_text`): nadpis se vloží **jednou na začátku běhu** (ne u každého segmentu). Zpětně kompatibilní se starým modelem (jednosegmentová značka = run délky 1). Bez migrace (v datech zatím žádné úseky nebyly). Frontend v [RecordDetail.jsx](frontend/src/RecordDetail.jsx) (`runBounds`, `moveSectionBoundary`, `renderSectionHeader`).

**Sledování přehrávání (21. 8. 2026):** Při pohybu v přehrávači (přehrávání i posun scrubberem) se editor sám **odroluje na právě znějící segment**, zvýrazní ho (silnější `.segment.active`) i hlavičku jeho úseku (`.section-header.active`) a **rozbalí sbalený úsek**, ve kterém segment leží. Řízeno `currentIndex` (z `onTimeUpdate`) + dva efekty v [RecordDetail.jsx](frontend/src/RecordDetail.jsx): jeden přidá klíč úseku do `expanded`, druhý `scrollIntoView({block:'center',behavior:'smooth'})` na `.segment.active` (jen při skutečné změně segmentu — `lastScrolledRef`). Pozn.: automatizační (headless) prohlížeč `behavior:'smooth'` ignoruje, v reálném prohlížeči funguje.

### V2 — Změna mluvčího u segmentu / úseku 🟢
**Co:** Ručně přepsat, komu segment (nebo rozsah segmentů) patří — když diarizace přiřadí špatně. Včetně možnosti přidat nového mluvčího.
**Kontext/technika:**
- `speaker` je stabilní label („Mluvčí 1"), uživatelská jména jsou v mapě `mluvci` (JSON). Přejmenování mluvčího už panel umí; tady jde o **re-přiřazení segmentu jinému mluvčímu**.
- Většinou change ve frontendu ([RecordDetail.jsx](frontend/src/RecordDetail.jsx)) + PUT segmentů. Bacha na přepočet stavu (`edited`/`koriguje_se`) při PUT.
**Otevřené otázky:** Měnit po jednotlivých segmentech, nebo hromadně pro vybraný rozsah? (Nejspíš obojí.)
**Hotovo (20. 8. 2026):** Obojí — u každého segmentu inline výběr mluvčího (vč. „+ nový mluvčí"), a v panelu Mluvčí hromadné „přeřadit vše na…" (přesune všechny segmenty jednoho mluvčího na jiného; oprava slepené/přehozené diarizace, [SpeakerPanel.jsx](frontend/src/SpeakerPanel.jsx)). Změna mluvčího neruší korekturu ani schválení (je to jen metadata).

### V3a — Zpřesnit přiřazení mluvčích 🟢 (A+B+C) ⭐
**Co (skutečný problém):** Diarizace teď přiřazuje věty **špatnému mluvčímu** — věta je označená „Mluvčí 1", ale reálně ji říká „Mluvčí 5". Cíl: aby označení odpovídalo skutečnosti.
**Odkud chyby berou (dva nezávislé zdroje):**
1. **pyannote hádá počet mluvčích** — volá se `pipeline(wav)` bez nápovědy ([transcribe.py:292](backend/app/transcribe.py)). Když počet trefí špatně, dva lidi splynou do jednoho nebo se jeden rozpadne na dva → celé shluky sedí na špatných lidech.
2. **Přiřazení po celých větách** — `_assign_speakers` dá celé Whisper větě jednoho mluvčího podle největšího časového překryvu ([transcribe.py:312](backend/app/transcribe.py)), a jen na úrovni segmentů (ne slov). Věta přes hranici mluvčích dostane jeden (často špatný) label.
**Páky na zlepšení (od nejúčinnější):**
- **A) Zadat počet mluvčích** — `pipeline(wav, num_speakers=N)` nebo `min_speakers`/`max_speakers`. Největší jednotlivý zisk, pokud počet mluvčích víme. → UI: pole „počet mluvčích" u nahrávky.
- **B) Přiřazení po slovech** — zapnout Whisper `word_timestamps=True` a přiřazovat mluvčího po slovech (podle turnu, kam slovo spadá), pak v segmentu většinově. Výrazně přesnější hranice.
- **C) Dělit větu na hranici mluvčího** — když segment výrazně přesahuje dva turny, rozdělit ho na hranici místo vnucení jednoho mluvčího (souvisí s V1/V4).
- **Okamžitá berlička = V2** — dokud je diarizace nedokonalá, ruční přeřazení (ideálně hromadně: „přeřaď všechny segmenty Mluvčího 1 na Mluvčího 5") je nejrychlejší cesta k čistému výsledku.
**Rozhodnuto:** Počet mluvčích zpravidla dopředu **víme** → páka **A je doporučený první krok** (největší efekt, nejmíň práce). Postup: přidat k nahrávce pole „počet mluvčích" a předat ho do `pipeline(wav, num_speakers=N)`; když se pole nevyplní, nechat pyannote hádat jako dnes. Volitelně místo přesného čísla `min_speakers`/`max_speakers` pro rozsah.
**Hotovo — páka A (20. 8. 2026):** Nový sloupec `pocet_mluvcich` ([models.py](backend/app/models.py) + migrace), pole „Mluvčích" v hlavičce editoru (prázdné = auto, [RecordDetail.jsx](frontend/src/RecordDetail.jsx)), předání do `pipeline(wav, num_speakers=N)` v [transcribe.py](backend/app/transcribe.py). Projeví se při (znovu)spuštění přepisu.
**Hotovo — páka B (20. 8. 2026):** Whisper `word_timestamps=True`; mluvčí segmentu se určuje **po slovech** místo po celé větě → přesnější u vět přes hranici mluvčích. Časy slov jsou transientní (do DB se neukládají). Fallback na překryv celého segmentu, když slova nejsou (resume po restartu).
**Hotovo — páka C (20. 8. 2026):** Obsahuje-li věta slova různých mluvčích, `_assign_speakers` ji **rozdělí na hranici** na víc segmentů (každý svého mluvčího). Izolovaná přehození 1 slova se vyhladí a skupiny slov kratší než `MIN_SPLIT_GROUP_S=0,4 s` se sloučí do sousední → žádné tříštění šumem ([transcribe.py](backend/app/transcribe.py)). Projeví se při novém přepisu.

### V3b — Identifikace mluvčích podle hlasových profilů (pojmenování) 🟢
**Co (tvůj původní nápad s otisky):** Automaticky pojmenovat mluvčí podle **známých hlasových otisků** — „Mluvčí 1 → Jana" bez ručního přejmenování.
**Jak:** Po diarizaci vzít embedding každého shluku a porovnat s uloženými hlasovými profily (enrollment: pár vzorků hlasu známých osob; pyannote/speechbrain umí speaker embedding/verifikaci).
**Stav:** Bonus/výzkum, až bude V3a vyřešená (bez přesné diarizace nemá pojmenování cenu). **Soukromí:** hlasové profily jsou citlivá data — musí zůstat čistě lokálně.
**Otevřená otázka:** Kolik mluvčích se opakuje napříč nahrávkami? To rozhodne, jestli se lokální „databáze hlasů" vůbec vyplatí.
**Rozhodnuto:** Zakládání profilů **obojí** (z přepisu i z nahraného vzorku); rozpoznané jméno se **jen navrhuje** (nepřepisuje automaticky).
**Hotovo (20. 8. 2026):** Diarizace vrací `return_embeddings=True` → otisk každého shluku ([transcribe.py](backend/app/transcribe.py)); ukládá se pod uživatelský label do `mluvci_embeddings`, návrhy jmen (kosinová shoda ≥ `VOICE_MATCH_THRESHOLD=0,5`) do `mluvci_navrhy`. Nová tabulka `voice_profiles` ([models.py](backend/app/models.py)), endpointy `/api/voice-profiles` (list / from-record / from-sample / delete, [api.py](backend/app/api.py)). Frontend: v panelu Mluvčí návrh „✓ Jméno?" (klik = použít) + „💾 Profil" (uložit z přepisu); modal **Profily** (tlačítko v hlavičce) se seznamem, mazáním a nahráním vzorku ([VoiceProfiles.jsx](frontend/src/VoiceProfiles.jsx)). Profily jen lokálně (biometrická data). **Návrhy se objeví až u nahrávek přepsaných s touto verzí.**

### V4 — Slučování textových bloků 🟢
**Co:** Spojit dva (sousední) segmenty/věty do jednoho bloku — opak dnešního rozdělení věty.
**Kontext/technika:**
- Rozdělení už existuje (`SplitDialog` v [RecordDetail.jsx](frontend/src/RecordDetail.jsx)) — sloučení je zrcadlová operace: spojit texty, rozsah `start` prvního → `end` posledního, vyřešit mluvčího (když se liší) a stav schválení.
**Otevřené otázky:** Co s mluvčím a se schválením, když se slučují bloky různých mluvčích / různého stavu? (Navrhnout pravidlo — nejspíš převzít mluvčího prvního bloku a sloučené považovat za neschválené.)
**Hotovo (20. 8. 2026):** Tlačítko „Sloučit ↓" spojí segment s následujícím: text i korektura se spojí, čas `start`→`end`, převezme se mluvčí prvního bloku, schválení se ruší (sloučené = ke schválení). Zakázané při aktivním filtru (aby se neslučovalo se skrytým sousedem), u vynechaných a u posledního bloku.

### V5 — „Teplý" worker (model trvale v paměti) 🔵 ⏳ (až u produkce)
**Co:** Držet Whisper model načtený mezi joby, aby odpadlo ~10–20 s načítání ~3 GB modelu při každém spuštění přepisu.
**Kontext:** Dnes každý přepis běží jako samostatný proces (`python -m app.run_job`) a model načítá znovu — záměr: po jobu se uvolní ~4 GB RAM a job jde čistě zabít i při zaseknutí. Teplý worker by reload odstranil, ale drží ~4 GB RAM napořád a zkomplikuje rušení/hard-kill běžících přepisů.
**Stav:** Řešit **až u produkčního nasazení** (rozhodne se podle RAM a četnosti přepisů). Do té doby je ~20 s načítání přijatelné.

### V6 — Zpřesnění přepisu (kvalita textu) 🟢 (kromě initial_prompt)
**Co:** Zvýšit přesnost přepisu (faster-whisper 1.1.1, large-v3, int8). Páky od nejúčinnější:
- **beam_size 1 → 5** (`WHISPER_BEAM_SIZE`, jen `.env` + recreate) — greedy → beam search, největší jednotlivý zisk; cena ~2–3× pomalejší na CPU.
- **`condition_on_previous_text` zpět na True** + proti smyčce (P6) `repetition_penalty≈1,1` a `no_repeat_ngram_size=3` (+ stávající `_collapse_repeats`). Rychlostně skoro zdarma, vrací kontext mezi segmenty = lepší přesnost. (Pozn.: P6 jsem řešil vypnutím tohohle parametru — proto to teď může být o kousek méně přesné.)
- **`initial_prompt`** s doménovou slovní zásobou (jména, termíny z nahrávek) — zpřesní konkrétní pojmy.
- Menší: `WHISPER_COMPUTE_TYPE` int8 → int8_float32/float32 (o chlup přesnější, pomalejší, víc RAM); ladění VAD parametrů.
**Pozn.:** Nejvíc přesnosti „zadarmo" by přineslo GPU (V7) — pak je i beam_size=5 rychlostně bezbolestný.
**Hotovo (20. 8. 2026):** `WHISPER_BEAM_SIZE=1 → 5` (.env), `condition_on_previous_text=True`, `repetition_penalty=1.1`, `no_repeat_ngram_size=3` ([transcribe.py](backend/app/transcribe.py)). **Zbývá volitelně `initial_prompt`** — dodá se, až uživatel řekne typická jména/termíny z nahrávek. Cena: přepis bude ~2–3× pomalejší (beam search na CPU).

### V7 — Multiplatformní nasazení + GPU akcelerace 🟡 (V7a+V7c+V7d hotové; zbývá V7b) 🔬
**Cíl (rozhodnuto):** 4 prostředí — Docker (CPU), Docker+NVIDIA (CUDA), Debian 13 nativně, macOS nativně (M2 Metal). Na Macu chceme GPU → přidat **mlx-whisper** engine.
**Klíč:** diarizace + V3b (pyannote/torch) běží všude stejně, jen se přepne zařízení (`cuda`/`mps`/`cpu`). Vyměnit se musí jen **Whisper engine** pro Mac-Metal (CTranslate2 Metal neumí; CUDA a CPU umí).

**Matice:** Docker na Macu = Linux VM → GPU nedostupné (CPU). Docker/Debian + NVIDIA → CUDA. macOS nativně → Metal.

Dílčí úkoly:
- **V7a — Auto-detekce zařízení** 🟢 (20. 8. 2026): `DEVICE=auto|cuda|mps|cpu` ([config.py](backend/app/config.py) + `.env.example`); `_resolve_device()` v [transcribe.py](backend/app/transcribe.py) — faster-whisper `device=cuda/cpu` (mps→cpu), pyannote `pipeline.to(device)` (cuda/mps/cpu). Default `auto`; v Dockeru vyjde `cpu` (žádná změna chování). CUDA/MPS cesta otestovatelná až na cílovém železe.
- **V7b — Docker CUDA varianta**: `Dockerfile.cuda` (CUDA base + CTranslate2 CUDA build) + compose override `--gpus all`. Píše se zde, build/test na NVIDIA hostu.
- **V7c — Debian 13 nativně** 🟢 **nasazeno na Contabo VM (27. 8. 2026)** — viz paměť `contabo-deployment`. `deploy/debian/`: `setup.sh` (apt ffmpeg + venv deps, Node jen když chybí; torch **CUDA** když `nvidia-smi`, jinak **CPU-only** index; **torch 2.6.0 pro Python 3.13+**, jinak 2.5.1), `run.sh` (DEVICE=auto, `--proxy-headers` za nginx, HOST=127.0.0.1), `audio2text.service`, `README.md` (vč. Caddy/Google auth návodu). **Reálné nasazení:** Debian 13, Python 3.13 → torch/torchaudio **2.6.0+cpu**; pyannote 3.3.2 pod torch ≥ 2.6 řeší **`_patch_torch_load_for_pyannote()`** (weights_only=False) v transcribe.py — ověřeno, že se diarizační pipeline načte. Běží jako systemd služba na 127.0.0.1:8000, před ní **nginx + Let's Encrypt** na `https://umschrift.falstaff.cz`. Přidán 4 GB swap (VM má jen 5,8 GB RAM). **Chybí jen zapnout Google login** (viz níže). Použili jsme nginx (ne Caddy — na serveru už běžel).
- **V7d — macOS nativně + mlx-whisper** 🟢 kód+nástroje (20. 8. 2026): abstrakce Whisper enginu (`_resolve_engine` → `_fw_segments` | `_mlx_segments` v [transcribe.py](backend/app/transcribe.py), oba vrací stejný tvar segmenty+slova, takže V3a-B/C i P6 platí pro oba); config `TRANSCRIBE_ENGINE` + `MLX_WHISPER_MODEL`. Nativní profil v `deploy/macos/` (setup.sh, run.sh, launchd plist, README). **Docker cesta beze změny** (engine=faster-whisper). **✅ Nativní Metal test proběhl (20. 8. 2026):** `brew install python@3.12`, `setup.sh`, `run.sh` → běží nativně na Metalu (torch MPS=True, engine=mlx, MLX model `whisper-large-v3-mlx` 2,9 GB stažený), 15s vzorek přepsán za ~11 s. **Aplikace teď běží nativně, Docker+Colima zastaveny.**
**Strop RAM (20. 8. 2026):** MLX na Metalu = unified memory (sdílená s celým PC) → bez limitu spolkne skoro celou RAM. Přidán `_apply_mlx_limits()` — `set_memory_limit` (default ~70 % RAM přes run.sh) + `set_cache_limit` (512 MB, MLX vrací uvolněné buffery systému) + `clear_cache` po přepisu. Konfigurovatelné `MLX_MEMORY_LIMIT_GB` / `MLX_CACHE_LIMIT_MB`.

**Pořadí:** V7a → (V7b + V7c = jen soubory + dokumentace) → V7d.
**Pozn.:** modely mají per-engine formát (CTranslate2 vs MLX vs GGML) — offline/soukromí řešit pro každý engine; V6 `beam_size=5` bude na GPU levné.

---

## Nápady do zásoby (nezařazené)

_(sem přibývají další náměty, jak je budeš dodávat)_

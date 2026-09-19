# Nativní běh na Debianu 13 (trixie) / Ubuntu

Alternativa k Dockeru pro Linux server (VPS, domácí stroj). Whisper běží přes
**faster-whisper** (CTranslate2) — na **CPU**, nebo na **CUDA**, když je v stroji
NVIDIA karta. Diarizace přes **pyannote** (stejná jako všude).

> Bez GPU jede přepis na CPU (jako Docker). Na NVIDIA kartě je výrazně rychlejší,
> ale CUDA + cuDNN je potřeba doladit na konkrétním stroji (viz níže).

## Předpoklady

Skript si systémové balíky doinstaluje sám (`ffmpeg`, `python3-venv`,
`build-essential`, `nodejs`/`npm`). Stačí mít `sudo` a přístup k internetu pro
prvotní instalaci.

## Instalace

```bash
git clone <repo> audio2text && cd audio2text     # nebo nahraj projekt na server
deploy/debian/setup.sh
```

Skript:
- doinstaluje systémové balíky,
- vytvoří `.venv` a nainstaluje Python závislosti (torch — **CUDA** když je
  `nvidia-smi`, jinak **CPU-only** index; faster-whisper, pyannote, …),
- sestaví frontend (`frontend/dist`, servíruje ho FastAPI).

`mlx-whisper` se na Linuxu **neinstaluje** (je jen pro Apple Metal).

## Konfigurace `.env`

```bash
cp .env.example .env
```

Stejný `.env` jako u Dockeru:

- **`WHISPER_MODEL`** = `large-v3` (nejlepší čeština) / `medium` / `small`.
- **`DEVICE=auto`** — samo zvolí `cuda` (když je karta) nebo `cpu`. Vynutit jde
  `DEVICE=cpu` (užitečné, kdyby CUDA/cuDNN zlobilo).
- **`HF_TOKEN`** — jednorázově pro stažení gated pyannote modelu (diarizace).
- **`HF_HUB_OFFLINE`** — pro **první běh dej `0`** (stáhnou se modely), po prvním
  úspěšném přepisu přepni na **`1`** (zakáže veškerou komunikaci s Hugging Face —
  vše se čte jen z lokální `models/` cache).
- Volitelně `WHISPER_BEAM_SIZE=5` (přesnější, na CPU ~2–3× pomalejší).

Model se čte/stáhne do `models/` (a `models/hf`), data jsou v `data/` — obojí
zůstává v adresáři projektu.

## Test popředí

```bash
deploy/debian/run.sh          # http://127.0.0.1:8000
```

## Jako služba (systemd, autostart po rebootu)

```bash
sed -e "s#__USER__#$USER#g" -e "s#__PROJECT_DIR__#$PWD#g" \
    deploy/debian/audio2text.service | sudo tee /etc/systemd/system/audio2text.service
sudo systemctl daemon-reload
sudo systemctl enable --now audio2text

journalctl -u audio2text -f          # log
sudo systemctl restart audio2text    # restart (běžící přepisy se po startu samy zařadí do fronty)
sudo systemctl disable --now audio2text   # vypnout
```

## Přístup ze svého počítače (soukromí!)

Data (nahrávky, přepisy) jsou citlivá a aplikace ve výchozím stavu **nemá
přihlášení**. Proto `run.sh` poslouchá jen na **`127.0.0.1`** (ne veřejně).
Dvě bezpečné varianty přístupu:

**A) SSH tunel (nejjednodušší, doporučeno).** Nic nevystavuješ do internetu:

```bash
ssh -L 8000:127.0.0.1:8000 user@vm-ip
# a v prohlížeči otevři http://localhost:8000
```

**B) Veřejně přes HTTPS + Google přihlášení (pro mobil).** SSH tunel na telefonu
nefunguje, takže pro přístup z mobilu potřebuješ veřejnou HTTPS adresu chráněnou
přihlášením. Postup je v samostatné sekci níže („Veřejný přístup z mobilu").

Firewall: `sudo ufw allow OpenSSH && sudo ufw enable`. Pro variantu A žádný další
port neotvírej (jde přes SSH). Pro variantu B otevři `sudo ufw allow 80,443/tcp`
(port 8000 nech zavřený — chodí na něj jen proxy lokálně).

## Veřejný přístup z mobilu (HTTPS + Google přihlášení)

Aplikace poběží na `127.0.0.1:8000` (default), před ni dáš **reverzní proxy s TLS**
a zapneš **Google přihlášení** omezené na tvoje e-maily. Nahrávky ani přepisy se
z serveru neposílají nikam — Google zná jen *kdo se přihlásil* (e-mail), ne obsah.

### 1) Doména + DNS

Potřebuješ doménu (např. `prepis.mojedomena.cz`) a u ní **A záznam na IP té VM**.
Na holou IP HTTPS certifikát nedostaneš. Otevři porty 80 + 443 (viz ufw výše).

### 2) Reverzní proxy Caddy (automatické Let's Encrypt HTTPS)

```bash
sudo apt-get install -y caddy
```

`/etc/caddy/Caddyfile`:

```
prepis.mojedomena.cz {
    reverse_proxy 127.0.0.1:8000
}
```

```bash
sudo systemctl reload caddy      # Caddy si sám vyžádá a obnovuje TLS certifikát
```

`HOST` v `.env` nech `127.0.0.1` (proxy chodí lokálně, appku ven nevystavuješ přímo).

### 3) Google OAuth klient

1. <https://console.cloud.google.com> → nový projekt.
2. **APIs & Services → OAuth consent screen**: User type **External** → vyplň název
   a svůj e-mail → v **Test users** přidej e-maily, které se smějí přihlásit
   (klidně jen ten svůj). *Testing* stav stačí a je to další vrstva ochrany.
3. **Credentials → Create credentials → OAuth client ID → Web application**:
   - **Authorized redirect URIs**: `https://prepis.mojedomena.cz/auth/callback`
   - ulož a opiš **Client ID** a **Client secret**.

### 4) `.env`

```dotenv
GOOGLE_CLIENT_ID=…apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=…
# KDO se smí přihlásit — čárkami oddělené e-maily (jinak se nedostane NIKDO)
ALLOWED_EMAILS=vac.dvorak@gmail.com
# veřejná adresa (musí sedět na redirect URI výše)
BASE_URL=https://prepis.mojedomena.cz
```

```bash
sudo systemctl restart audio2text
```

Hotovo: na `https://prepis.mojedomena.cz` appka vyžádá přihlášení přes Google a
pustí dovnitř jen e-maily z `ALLOWED_EMAILS`. Ostatní (i s platným Gmailem) dostanou
403. Session drží podepsaná cookie; `https_only` se u `https://BASE_URL` zapne samo.

> **Pozor:** zapneš-li `GOOGLE_*` a necháš `ALLOWED_EMAILS` prázdné, nepustí to
> **nikoho**. Vždy tam měj aspoň svůj e-mail.

## GPU (CUDA) — pozn.

- `DEVICE=auto` zapne CUDA jen když `torch.cuda.is_available()`. faster-whisper
  pak jede na GPU přes CTranslate2, které potřebuje **cuDNN 9** (CUDA 12). Kdyby
  přepis na GPU padal na chybějící `libcudnn`, buď doinstaluj cuDNN, nebo dej
  `DEVICE=cpu`.
- pyannote (diarizace) na CUDA jede přes PyTorch — funguje s CUDA torch buildem.

## Soukromí / lokální zpracování

I na VPS platí požadavek „nic do cloudu třetích stran": s `HF_HUB_OFFLINE=1`
neodchází nic na Hugging Face, přepis i diarizace běží celé na tomto stroji.
Data zůstávají v `data/` na serveru — proto ten důraz na tunel/proxy s přihlášením.

## Poznámky

- **Restart služby zabije běžící přepisy** — po startu se ale samy znovu zařadí do
  fronty (`_requeue_unfinished` v `main.py`).
- Modely mají per-engine formát: CTranslate2 (faster-whisper) ≠ pyannote. S Dockerem
  (taky faster-whisper) je Whisper model sdílitelný; s macOS (MLX) ne.

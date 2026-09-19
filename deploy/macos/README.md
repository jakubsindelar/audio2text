# Nativní běh na macOS (Apple Silicon) — GPU přes Metal

Alternativa k Dockeru. Whisper běží přes **mlx-whisper** (Apple GPU / Metal),
diarizace přes **pyannote na MPS**. Rychlejší než Docker (ten na Macu jede jen na CPU).

> Jen Apple Silicon (M1/M2/M3…). Na Intel Macu spadne přepis na CPU.

## Předpoklady

```bash
brew install python@3.12 ffmpeg node
```

## Instalace

```bash
deploy/macos/setup.sh
```

Vytvoří `.venv`, nainstaluje závislosti (torch s MPS, faster-whisper, pyannote,
**mlx-whisper**) a sestaví frontend.

## Konfigurace `.env`

Stejný `.env` jako u Dockeru, s těmito rozdíly:

- **`DEVICE=mps`** a **`TRANSCRIBE_ENGINE=auto`** nastaví `run.sh` samo.
- Model Whisperu pro Metal je **`MLX_WHISPER_MODEL`** (výchozí
  `mlx-community/whisper-large-v3-mlx`), ne `WHISPER_MODEL` — ten se při mlx enginu
  ignoruje (jiný, MLX formát).
- **První běh:** nastav `HF_HUB_OFFLINE=0` — MLX model se ještě nestáhl (má vlastní
  formát/cache, nezávisle na CTranslate2 modelu z Dockeru). Po prvním úspěšném
  přepisu můžeš přepnout zpět na `HF_HUB_OFFLINE=1`.
- `HF_TOKEN` pro diarizaci je potřeba stejně jako v Dockeru.

## Spuštění

```bash
deploy/macos/run.sh          # http://localhost:8000
```

## Autostart po přihlášení (volitelné)

```bash
sed "s#__PROJECT_DIR__#$PWD#g" deploy/macos/com.audio2text.plist \
  > ~/Library/LaunchAgents/com.audio2text.plist
launchctl load ~/Library/LaunchAgents/com.audio2text.plist
# vypnout: launchctl unload ~/Library/LaunchAgents/com.audio2text.plist
```

## Ověření, že jede GPU

V logu při přepisu uvidíš `Engine přepisu: mlx` a `Výpočetní zařízení: mps`.
Přepis by měl být citelně rychlejší než v Dockeru (CPU).

## Poznámky

- **Modely mají per-engine formát:** MLX (mlx-whisper) ≠ CTranslate2 (faster-whisper)
  ≠ pyannote. Docker a nativní běh proto sdílejí jen pyannote cache, ne Whisper model.
- Data (`data/`) i modely (`models/`) zůstávají v projektu — sdílené s Dockerem.
- Vše běží lokálně; s `HF_HUB_OFFLINE=1` nic neodchází na Hugging Face.

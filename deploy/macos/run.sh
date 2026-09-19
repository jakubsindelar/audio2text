#!/usr/bin/env bash
# Spustí audio2text nativně na macOS (Apple GPU / Metal).
set -euo pipefail

cd "$(cd "$(dirname "$0")/../.." && pwd)"   # kořen projektu

if [ ! -d .venv ]; then
  echo "❌ Chybí .venv — spusť nejdřív deploy/macos/setup.sh"; exit 1
fi

# .env (WHISPER_MODEL, DIARIZATION, HF_TOKEN, …) — uvicorn ho sám nenačte, načteme ručně
if [ -f .env ]; then set -a; . ./.env; set +a; fi

# GPU přes Metal: mps zařízení + auto engine (→ mlx na Apple Silicon)
export DEVICE="${DEVICE:-mps}"
export TRANSCRIBE_ENGINE="${TRANSCRIBE_ENGINE:-auto}"
# modely a HF cache držíme v projektu (kvůli offline/soukromí)
export MODELS_DIR="${MODELS_DIR:-$PWD/models}"
export DATA_DIR="${DATA_DIR:-$PWD/data}"
export STATIC_DIR="${STATIC_DIR:-$PWD/frontend/dist}"
export HF_HOME="${HF_HOME:-$PWD/models/hf}"

# strop paměti MLX (Metal = unified memory) — default ~70 % RAM, ať přepis
# nesežere celou paměť PC; přepiš přes MLX_MEMORY_LIMIT_GB v .env
if [ -z "${MLX_MEMORY_LIMIT_GB:-}" ]; then
  TOTAL_GB=$(( $(sysctl -n hw.memsize) / 1073741824 ))
  export MLX_MEMORY_LIMIT_GB=$(( TOTAL_GB * 7 / 10 ))
fi
export MLX_CACHE_LIMIT_MB="${MLX_CACHE_LIMIT_MB:-512}"

echo "▶  http://localhost:8000  (DEVICE=$DEVICE, engine=$TRANSCRIBE_ENGINE)"
exec .venv/bin/uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000

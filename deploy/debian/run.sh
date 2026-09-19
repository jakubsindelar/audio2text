#!/usr/bin/env bash
# Spustí audio2text nativně na Debianu/Ubuntu (faster-whisper, CPU nebo CUDA).
# Používá se ručně i jako ExecStart v systemd unitě (viz README.md).
set -euo pipefail

cd "$(cd "$(dirname "$0")/../.." && pwd)"   # kořen projektu

if [ ! -d .venv ]; then
  echo "❌ Chybí .venv — spusť nejdřív deploy/debian/setup.sh"; exit 1
fi

# .env (WHISPER_MODEL, DIARIZATION, HF_TOKEN, DEVICE…) — uvicorn ho sám nenačte
if [ -f .env ]; then set -a; . ./.env; set +a; fi

# DEVICE=auto → cuda když je karta, jinak cpu (viz _resolve_device v transcribe.py).
# Engine zůstává faster-whisper (mlx je jen pro Apple Metal).
export DEVICE="${DEVICE:-auto}"
export MODELS_DIR="${MODELS_DIR:-$PWD/models}"
export DATA_DIR="${DATA_DIR:-$PWD/data}"
export STATIC_DIR="${STATIC_DIR:-$PWD/frontend/dist}"
# HF cache držíme v projektu (kvůli offline režimu / soukromí)
export HF_HOME="${HF_HOME:-$PWD/models/hf}"

# POZOR na soukromí: default 127.0.0.1 = jen lokálně (přístup přes SSH tunel nebo
# reverzní proxy s přihlášením). 0.0.0.0 by vystavilo neautentizovanou aplikaci
# do internetu — dělej to jen za proxy/firewallem, ideálně se zapnutým Google auth.
export HOST="${HOST:-127.0.0.1}"
export PORT="${PORT:-8000}"

echo "▶  http://$HOST:$PORT  (DEVICE=$DEVICE, engine=faster-whisper)"
# --proxy-headers: za nginx (reverzní proxy) věř X-Forwarded-Proto/-For z localhostu,
# ať appka i OAuth vidí správně https schéma. --forwarded-allow-ips = jen lokální proxy.
exec .venv/bin/uvicorn app.main:app --app-dir backend --host "$HOST" --port "$PORT" \
  --proxy-headers --forwarded-allow-ips 127.0.0.1

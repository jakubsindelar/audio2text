#!/usr/bin/env bash
# audio2text — nativní běh na macOS (Apple Silicon) s GPU (Metal).
# Whisper běží přes mlx-whisper (Metal), diarizace přes pyannote na MPS.
# Spusť z kořene projektu: deploy/macos/setup.sh
set -euo pipefail

cd "$(cd "$(dirname "$0")/../.." && pwd)"   # kořen projektu
echo "Projekt: $PWD"

# --- kontrola nástrojů ---
command -v ffmpeg >/dev/null || { echo "❌ Chybí ffmpeg (brew install ffmpeg)"; exit 1; }
command -v node   >/dev/null || { echo "❌ Chybí node pro build frontendu (brew install node)"; exit 1; }

# najdi Python 3.10+ (kód používá typy z 3.10+; systémový 3.9 nestačí)
PY=""
for cand in python3.12 python3.13 python3.11 python3.10 python3; do
  command -v "$cand" >/dev/null || continue
  ver=$("$cand" -c 'import sys;print(sys.version_info[0]*100+sys.version_info[1])')
  if [ "$ver" -ge 310 ]; then PY="$cand"; break; fi
done
[ -n "$PY" ] || { echo "❌ Chybí Python 3.10+ (brew install python@3.12)"; exit 1; }
echo "Python: $($PY --version)"

if [ "$(uname -m)" != "arm64" ]; then
  echo "⚠️  Nejsi na Apple Silicon (arm64) — mlx-whisper/GPU nebude fungovat, spadne to na CPU."
fi

# --- 1) venv + Python závislosti ---
[ -d .venv ] || "$PY" -m venv .venv
# shellcheck disable=SC1091
source .venv/bin/activate
pip install --upgrade pip

# torch/torchaudio z výchozího PyPI = arm64 build s podporou MPS (Metal)
pip install "torch==2.5.1" "torchaudio==2.5.1"
pip install -r backend/requirements.txt
# mlx-whisper = Whisper na Apple GPU (jen Apple Silicon)
pip install mlx-whisper

# --- 2) build frontendu (servíruje ho FastAPI ze static/dist) ---
( cd frontend && npm install && npm run build )

echo
echo "✅ Hotovo. Dál:"
echo "   1) zkontroluj .env (HF_TOKEN pro diarizaci; pro první běh HF_HUB_OFFLINE=0 kvůli stažení MLX modelu)"
echo "   2) spusť:  deploy/macos/run.sh"

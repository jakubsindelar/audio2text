#!/usr/bin/env bash
# audio2text — nativní běh na Debianu 13 (trixie) / Ubuntu.
# Whisper běží přes faster-whisper (CTranslate2): CPU, nebo CUDA když je NVIDIA karta.
# Diarizace přes pyannote (stejná jako všude). Spusť z kořene projektu:
#   deploy/debian/setup.sh
set -euo pipefail

cd "$(cd "$(dirname "$0")/../.." && pwd)"   # kořen projektu
echo "Projekt: $PWD"

# apt potřebuje root; když nejsme root, použij sudo
SUDO=""
[ "$(id -u)" -ne 0 ] && SUDO="sudo"

# --- 1) systémové balíky ---
echo "▶  Instaluji systémové balíky (ffmpeg, python venv, build tools…)…"
$SUDO apt-get update
$SUDO apt-get install -y --no-install-recommends \
  ffmpeg python3 python3-venv python3-dev build-essential ca-certificates curl
# Node instaluj z apt jen když chybí — ať nepřepíšeme novější Node z NodeSource
if ! command -v node >/dev/null 2>&1; then
  echo "▶  Node není → instaluji nodejs+npm z apt…"
  $SUDO apt-get install -y --no-install-recommends nodejs npm
fi

# najdi Python 3.10+ (kód používá typy z 3.10+, např. `str | None`)
PY=""
for cand in python3.13 python3.12 python3.11 python3.10 python3; do
  command -v "$cand" >/dev/null 2>&1 || continue
  ver=$("$cand" -c 'import sys;print(sys.version_info[0]*100+sys.version_info[1])')
  if [ "$ver" -ge 310 ]; then PY="$cand"; break; fi
done
[ -n "$PY" ] || { echo "❌ Chybí Python 3.10+ (apt install python3)"; exit 1; }
echo "Python: $($PY --version)"

# Node pro build frontendu (Vite 6 chce Node ≥ 18)
if command -v node >/dev/null 2>&1; then
  NODE_MAJ=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$NODE_MAJ" -lt 18 ]; then
    echo "⚠️  Node $(node -v) je moc starý (Vite chce ≥ 18)."
    echo "    Novější z NodeSource:  curl -fsSL https://deb.nodesource.com/setup_20.x | $SUDO -E bash - && $SUDO apt-get install -y nodejs"
    echo "    …nebo si frontend sestav jinde a nakopíruj hotový frontend/dist na server."
    exit 1
  fi
else
  echo "❌ Node se nenainstaloval — nainstaluj ho ručně (viz NodeSource) a spusť skript znovu."; exit 1
fi

# --- 2) venv + Python závislosti ---
[ -d .venv ] || "$PY" -m venv .venv
# shellcheck disable=SC1091
source .venv/bin/activate
pip install --upgrade pip

# torch/torchaudio verze podle Pythonu: 2.5.1 nemá cp313 wheel torchaudio,
# proto na Pythonu 3.13+ (Debian 13 default) sáhneme po 2.6.0. Pyannote 3.3.2
# s torch ≥ 2.6 řeší kompat shim v transcribe.py (_patch_torch_load_for_pyannote).
PYMINOR=$(python -c 'import sys;print(sys.version_info[1])')
if [ "$PYMINOR" -ge 13 ]; then TORCH=2.6.0; else TORCH=2.5.1; fi
echo "▶  torch/torchaudio $TORCH (Python 3.$PYMINOR)"
# s NVIDIA kartou CUDA build (default PyPI), jinak CPU-only index
# (jinak by se na amd64 zbytečně stáhly ~2 GB CUDA balíků)
if command -v nvidia-smi >/dev/null 2>&1; then
  echo "▶  NVIDIA GPU detekováno → torch s CUDA."
  echo "   Pozn.: faster-whisper (CTranslate2) na CUDA potřebuje cuDNN 9; kdyby přepis"
  echo "   na GPU padal, vynuť CPU přes DEVICE=cpu v .env."
  pip install "torch==$TORCH" "torchaudio==$TORCH"
else
  echo "▶  Bez NVIDIA → torch CPU-only."
  pip install "torch==$TORCH" "torchaudio==$TORCH" \
    --index-url https://download.pytorch.org/whl/cpu
fi

pip install -r backend/requirements.txt
# mlx-whisper se NEINSTALUJE — je jen pro Apple Silicon (Metal)

# --- 3) build frontendu (servíruje ho FastAPI z frontend/dist) ---
( cd frontend && npm install && npm run build )

echo
echo "✅ Hotovo. Dál:"
echo "   1) zkopíruj a uprav .env:   cp .env.example .env   (HF_TOKEN pro diarizaci,"
echo "      WHISPER_MODEL, pro první běh HF_HUB_OFFLINE=0 kvůli stažení modelů)"
echo "   2) test popředí:            deploy/debian/run.sh"
echo "   3) jako služba (autostart): viz deploy/debian/README.md (systemd)"

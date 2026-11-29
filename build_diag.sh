#!/usr/bin/env bash
# build_diag.sh - build the DIAGNOSTIC kernel (effect/traveler_diag.c) as
# files/g3xn/XXDIAG.ZD2 so it can be installed next to Traveler.  See
# notes/10-diag-kernel.md for what each tone means.  TURN THE AMP DOWN first.
#
# Same prerequisites as build.sh (./stomphacks clone + ZOOM_TI_CGT).
# The diagnostic is converted with exactly the same settings as the shipped
# Traveler build (no ELF pedal bit), so the only difference under test is the
# kernel.  Add DIAG_ELF_PEDAL=1 to also set the ELF pedal bit.

set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
SH="$REPO/stomphacks"
FX="$SH/effects/traveler"

[ -d "$SH" ] || { echo "error: ./stomphacks not found (see README)" >&2; exit 1; }
[ -n "${ZOOM_TI_CGT:-}" ] || { echo "error: ZOOM_TI_CGT is not set" >&2; exit 1; }
[ -x "$ZOOM_TI_CGT/bin/cl6x" ] || { echo "error: $ZOOM_TI_CGT/bin/cl6x not found" >&2; exit 1; }

mkdir -p "$FX"
cp "$REPO/effect/traveler_diag.c"           "$FX/traveler_diag.c"
cp "$REPO/effect/manifest.g3xn.diag.json"   "$FX/manifest.g3xn.diag.json"

PY="$SH/.venv/bin/python3"
[ -x "$PY" ] || PY=python3

echo "=== building diagnostic (manifest.g3xn.diag.json) ==="
( cd "$SH" && ZOOM_TI_CGT="$ZOOM_TI_CGT" "$PY" tools/zd2_make_effect.py effects/traveler/manifest.g3xn.diag.json )

mkdir -p "$REPO/files/g3xn"
RAW="$REPO/files/XXDIAG_raw.ZD2"
cp "$FX/build/XXDIAG.ZD2" "$RAW"
EXTRA=""
[ "${DIAG_ELF_PEDAL:-0}" = "1" ] && EXTRA="--elf-pedal-flag"

echo "=== converting to stock G3Xn layout ==="
python3 "$REPO/tools/to_g3xn_format.py" "$RAW" "$REPO/files/g3xn/XXDIAG.ZD2" --label DIAG $EXTRA
rm -f "$RAW"

echo ""
echo "Done: $REPO/files/g3xn/XXDIAG.ZD2   (install it with Effect Manager, amp turned DOWN)"
echo "Listen, then compare with the table in notes/10-diag-kernel.md"

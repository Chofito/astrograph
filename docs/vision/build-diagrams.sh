#!/usr/bin/env bash
# Pre-render Mermaid sources to SVG (light + dark). Run from repo root:
#   docs/vision/build-diagrams.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
DIAG="$ROOT/diagrams"
OUT="$DIAG/svg"
mkdir -p "$OUT"

cd "$ROOT"
npm install --no-save @mermaid-js/mermaid-cli@11.4.0 2>/dev/null || true
MMDC="$ROOT/node_modules/.bin/mmdc"

for mmd in "$DIAG"/*.mmd; do
  base="$(basename "$mmd" .mmd)"
  echo "→ $base"
  "$MMDC" -i "$mmd" -o "$OUT/${base}-light.svg" -t default -b transparent --scale 1.2
  "$MMDC" -i "$mmd" -o "$OUT/${base}-dark.svg" -t dark -b transparent --scale 1.2
done

node "$ROOT/embed-diagrams.mjs"

echo "Done. SVGs in $OUT"
#!/usr/bin/env bash
# Rebuild the Milkdown Crepe editor bundle into Kissmark/Resources/Editor/
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/_editor-build"
OUT="$ROOT/Kissmark/Resources/Editor"
npm run build --prefix "$BUILD"
echo "Wrote $OUT/editor.bundle.js and editor.bundle.css"

#!/usr/bin/env bash
# Linux desktop packages (.deb and/or AppImage) with native CoMER OCR enabled.
# Strips the duplicated model files from dist/ after verify-packaged-dist.mjs
# so the package carries models/comer/* once under usr/lib/MathScrap/models/comer/.
set -euo pipefail
cd "$(dirname "$0")/.."

os="$(uname -s)"
if [[ "$os" != "Linux" ]]; then
  echo "This machine is ${os}. Linux packages were not built here."
  echo "Build on Linux with: bash scripts/package-linux.sh [--bundles deb|appimage|all]"
  exit 3
fi

bundles="deb"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --bundles)
      [[ $# -ge 2 ]] || { echo "Missing value for --bundles" >&2; exit 2; }
      bundles="$2"
      shift 2
      ;;
    --bundles=*)
      bundles="${1#*=}"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: scripts/package-linux.sh [--bundles deb|appimage|all]" >&2
      exit 2
      ;;
  esac
done

case "$bundles" in
  deb|appimage) bundles_arg="$bundles" ;;
  all) bundles_arg="deb,appimage" ;;
  *)
    echo "Unsupported --bundles value: $bundles (expected deb, appimage, or all)" >&2
    exit 2
    ;;
esac

version="$(node -p "require('./package.json').version")"
mkdir -p packaging/out

# The native pipeline ships the models as bundle resources under
# usr/lib/MathScrap/models/comer/, so the web bundle must not carry a second
# copy: verify-packaged-dist.mjs checks the full dist first, then
# strip-dist-models.mjs removes the duplicated files before `tauri build` embeds
# it. A plain `tauri build` (no MATHSCRAP_STRIP_DIST_MODELS=1) keeps a
# self-contained web bundle.
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-4}"
export MATHSCRAP_STRIP_DIST_MODELS=1
npx tauri build --bundles "$bundles_arg" --ci --features native-ocr

release_bundle="src-tauri/target/release/bundle"
copied=0
shopt -s nullglob
for file in "$release_bundle"/deb/*.deb "$release_bundle"/appimage/*.AppImage; do
  [[ -f "$file" ]] || continue
  base="$(basename "$file")"
  dest="packaging/out/${base}"
  cp "$file" "$dest"
  echo "artifact $dest ($(du -h "$dest" | cut -f1))"
  copied=1
done
if [[ "$copied" -ne 1 ]]; then
  echo "tauri build finished for version ${version} but no .deb/.AppImage artifact was found." >&2
  exit 1
fi
node scripts/checksum-artifacts.mjs packaging/out

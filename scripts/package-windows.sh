#!/usr/bin/env bash
# Unsigned Windows NSIS installer and portable MathScrap, built on Windows.
# Optional Authenticode inputs (never printed): WINDOWS_CERTIFICATE, WINDOWS_CERTIFICATE_PASSWORD.
# When those are imported into the runner certificate store, also set WINDOWS_CERTIFICATE_THUMBPRINT.
set -euo pipefail
cd "$(dirname "$0")/.."

os="$(uname -s)"
case "$os" in
  MINGW*|MSYS*|CYGWIN*) ;;
  *)
    echo "This machine is ${os}. A Windows EXE was not built here."
    echo "Build on Windows with: npm run pack:windows"
    echo "CI job: package.yml / windows, runner windows-latest."
    echo "The installer is unsigned unless a manual run imports WINDOWS_CERTIFICATE."
    echo "WebView2 must already be on the machine (Windows 11, and Windows 10 from version 1803). This package does not download it."
    echo "Minimum Windows version is that WebView2 floor: the native-ocr build delay-loads the DirectML graphics stack (build.rs /DELAYLOAD) and the CPU inference path never loads it."
    exit 3
    ;;
esac

version="$(node -p "require('./package.json').version")"
mkdir -p packaging/out
# The native CoMER pipeline rides along by default: the Rust backend runs the
# models directly, with the model files as bundle resources (see
# tauri.windows.conf.json). ONNX Runtime itself is statically linked by ort's
# Windows prebuilt, so there is no runtime library to carry, and the DirectML
# graphics stack it links is delay-loaded (build.rs /DELAYLOAD), so startup
# resolves none of it. Without a usable install the app falls back to the
# onnxruntime-web path it has always used.
#
# Minimum Windows version for the packaged exe, verified against its normal
# import table (R4-DELAYLOAD.md): everything left there exists in Windows 10
# 1803, except MSVCP140.dll/_1 — the VC++ 2015-2022 runtime, in-box on
# Windows 11 (verified on the packaging machine) and delivered by the
# redistributable on Windows 10 (documented; a bare Windows 10 1803 install
# was not verified on real hardware).
args=(build --bundles nsis --ci --features native-ocr)
if [[ -n "${WINDOWS_CERTIFICATE_THUMBPRINT:-}" ]]; then
  args+=(--config "{\"bundle\":{\"windows\":{\"certificateThumbprint\":\"${WINDOWS_CERTIFICATE_THUMBPRINT}\",\"digestAlgorithm\":\"sha256\",\"timestampUrl\":\"http://timestamp.digicert.com\"}}}")
  label="signed"
else
  label="unsigned"
  echo "No WINDOWS_CERTIFICATE_THUMBPRINT. Building an unsigned installer. Windows SmartScreen will warn."
fi

# The native pipeline ships the models as bundle resources, so the web bundle
# must not carry a second copy: verify-packaged-dist.mjs checks the full dist
# first, then strip-dist-models.mjs removes the three duplicated files before
# `tauri build` embeds it. The frontend reads them back through
# ocr_native_model_bytes when its fetch misses. A plain `tauri build` (no
# native pipeline) skips the strip and keeps a self-contained web fallback.
export MATHSCRAP_STRIP_DIST_MODELS=1
npx tauri "${args[@]}"

release=src-tauri/target/release
copied=0
shopt -s nullglob
for file in "$release"/bundle/nsis/*-setup.exe "$release"/mathscrap.exe; do
  [[ -f "$file" ]] || continue
  base="$(basename "$file")"
  if [[ "$base" == *-setup.exe ]]; then
    dest="packaging/out/MathScrap-${version}-windows-x64-${label}-setup.exe"
    cp "$file" "$dest"
  else
    # Portable build: the model files live beside the executable, the same
    # layout the installer produces.
    dest="packaging/out/MathScrap-${version}-windows-x64-${label}.zip"
    stage="packaging/out/.portable-$version"
    rm -rf "$stage"
    mkdir -p "$stage/models/comer"
    cp "$file" "$stage/mathscrap.exe"
    cp public/models/comer/encoder_int8.onnx public/models/comer/decoder_int8.onnx public/models/comer/vocab.json public/models/comer/encoder_w8f32.onnx public/models/comer/decoder_w8f32.onnx "$stage/models/comer/"
    powershell.exe -NoProfile -Command "Compress-Archive -Force -Path '$(cygpath -w "$stage")\*' -DestinationPath '$(cygpath -w "$dest")'" > /dev/null
    rm -rf "$stage"
  fi
  echo "artifact $dest ($(du -h "$dest" | cut -f1))"
  copied=1
done
if [[ "$copied" -ne 1 ]]; then
  echo "tauri build finished but no EXE was found." >&2
  exit 1
fi
node scripts/checksum-artifacts.mjs packaging/out
echo "Windows ${label} package is in packaging/out."
echo "Installable: yes, as an unsigned desktop program, unless label is signed."
echo "Not a Store submission."

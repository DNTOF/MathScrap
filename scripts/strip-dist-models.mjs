// Windows desktop packaging (scripts/package-windows.sh sets the switch) strips
// the CoMER model files from dist before `tauri build` embeds the bundle: the
// shell already ships the very same files as bundle resources
// (src-tauri/tauri.windows.conf.json), so the installer carries the weights
// once instead of twice. The frontend reads them back through the
// `ocr_native_model_bytes` command when its fetch misses (src/ocr/comer/web.ts).
//
// The three files the native pipeline resolves are stripped, and so is the
// non-SIMD compat decoder: WebView2 always passes the SIMD probe, so the compat
// runtime loads on Windows only when someone forces `?ocr-compat=1` (or the
// localStorage override) AND keeps native off — a testing combination, not a
// user path. There the load fails cleanly through the backend whitelist
// ("unknown model file ..."), the recognizer reports no reading, nothing
// crashes. Real compat users are pre-16.4 WebKit on iOS/Android/web, whose
// packages are never stripped. The license texts stay: the weights that remain
// in the package must keep carrying them.
//
// Without the switch this is a no-op, so a plain `tauri build` keeps a
// self-contained web bundle.
import { existsSync, unlinkSync } from 'node:fs'
import path from 'node:path'

if (process.env.MATHSCRAP_STRIP_DIST_MODELS !== '1') {
  console.log('strip-dist-models: skipped (MATHSCRAP_STRIP_DIST_MODELS is not 1)')
  process.exit(0)
}

const dir = path.join(process.cwd(), 'dist', 'models', 'comer')
const files = ['encoder_int8.onnx', 'decoder_int8.onnx', 'vocab.json', 'decoder_int8_compat.onnx', 'encoder_w8f32.onnx', 'decoder_w8f32.onnx']
let removed = 0
for (const name of files) {
  const file = path.join(dir, name)
  if (!existsSync(file)) continue
  unlinkSync(file)
  removed += 1
}
console.log(`strip-dist-models: removed ${removed}/${files.length} model files from dist/models/comer`)

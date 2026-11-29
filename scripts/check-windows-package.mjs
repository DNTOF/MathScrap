// Static regression checks for the Windows packaging, plus a content check of
// the built artifacts when they exist. Keeps the round-2 packaging decisions
// from silently regressing:
//   - tauri.windows.conf.json bundles exactly the three CoMER model files
//     (the only copies in the package — the dist copy is stripped);
//   - beforeBuildCommand verifies the full dist BEFORE stripping the models,
//     so the verification is never weakened;
//   - package-windows.sh builds with --features native-ocr, sets
//     MATHSCRAP_STRIP_DIST_MODELS=1 and ships the portable build as a zip;
//   - when packaging/out holds artifacts, list them with 7-Zip: each model
//     file exactly once, mathscrap.exe present, and no onnxruntime*.dll
//     anywhere (the static link must not have grown a runtime dependency —
//     DirectML.dll presence is reported factually, see R3-PACKAGING-VERIFY.md).
//
// Runs on any OS: the artifact step is skipped when nothing was packaged.
// CI: the `checks` job runs the static part on Linux; the `windows` job runs
// it after package-windows.sh, next to scripts/check-exe-imports.mjs.

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'

const MODEL_NAMES = ['encoder_int8.onnx', 'decoder_int8.onnx', 'vocab.json', 'encoder_w8f32.onnx', 'decoder_w8f32.onnx']

let failures = 0
const ok = (message) => console.log(`ok  ${message}`)
const bad = (message) => {
  console.error(`FAIL ${message}`)
  failures += 1
}

// --- tauri.windows.conf.json ------------------------------------------------
const confPath = path.join('src-tauri', 'tauri.windows.conf.json')
if (!existsSync(confPath)) {
  bad(`${confPath} is missing`)
} else {
  const conf = JSON.parse(readFileSync(confPath, 'utf8'))
  const resources = conf.bundle?.resources
  if (!resources || typeof resources !== 'object' || Array.isArray(resources)) {
    bad('bundle.resources must map ../public/models/comer/<file> → models/comer/<file>')
  } else {
    const entries = Object.entries(resources)
    for (const name of MODEL_NAMES) {
      const declared = entries.find(([src, dest]) => src.endsWith(`/${name}`) && dest === `models/comer/${name}`)
      if (!declared) {
        bad(`bundle.resources must declare ../public/models/comer/${name} → models/comer/${name}`)
      } else if (!existsSync(path.join('public', 'models', 'comer', name))) {
        bad(`declared resource public/models/comer/${name} does not exist in the repo`)
      } else {
        ok(`bundle resource ../public/models/comer/${name} → models/comer/${name}`)
      }
    }
    for (const [src, dest] of entries) {
      if (!MODEL_NAMES.some((name) => src.endsWith(`/${name}`))) {
        bad(`unexpected extra bundle resource ${src} → ${dest}: the package carries exactly the three model files`)
      }
    }
  }
  const before = conf.build?.beforeBuildCommand ?? ''
  const build = before.indexOf('npm run build')
  const verify = before.indexOf('verify-packaged-dist.mjs')
  const strip = before.indexOf('strip-dist-models.mjs')
  if (build < 0 || verify < 0 || strip < 0) {
    bad(`beforeBuildCommand must chain npm run build, verify-packaged-dist.mjs and strip-dist-models.mjs; got "${before}"`)
  } else if (!(build < verify && verify < strip)) {
    bad(`beforeBuildCommand must verify the full dist BEFORE stripping the models; got "${before}"`)
  } else {
    ok('beforeBuildCommand: npm run build → verify-packaged-dist → strip-dist-models, in that order')
  }
}

// --- scripts/package-windows.sh ---------------------------------------------
const shPath = path.join('scripts', 'package-windows.sh')
if (!existsSync(shPath)) {
  bad(`${shPath} is missing`)
} else {
  const sh = readFileSync(shPath, 'utf8')
  if (!sh.includes('--features native-ocr')) bad('package-windows.sh must build with --features native-ocr')
  else ok('package-windows.sh builds with --features native-ocr')
  if (!sh.includes('MATHSCRAP_STRIP_DIST_MODELS=1')) bad('package-windows.sh must set MATHSCRAP_STRIP_DIST_MODELS=1 (strip the dist copy of the models)')
  else ok('package-windows.sh sets MATHSCRAP_STRIP_DIST_MODELS=1')
  if (!sh.includes('--bundles nsis')) bad('package-windows.sh must bundle NSIS')
  else ok('package-windows.sh bundles NSIS')
  if (!/Compress-Archive/.test(sh) || !/-windows-x64-\$\{label\}\.zip"/.test(sh)) bad('the portable artifact must be a zip (Compress-Archive → MathScrap-…-windows-x64-<label>.zip)')
  else ok('portable artifact is a zip (Compress-Archive)')
}

// --- artifacts, when present -------------------------------------------------
function sevenZip() {
  for (const candidate of [process.env.MATHSCRAP_SEVENZIP, '7z', path.join('C:\\Program Files\\7-Zip', '7z.exe')].filter(Boolean)) {
    try {
      execFileSync(candidate, ['i'], { stdio: 'ignore' })
      return candidate
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'EACCES') return candidate // found; non-zero exit from `i` is fine
    }
  }
  return null
}

function listArchive(archive, seven) {
  const out = execFileSync(seven, ['l', '-ba', '-slt', archive], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const entries = []
  let current = null
  for (const line of out.split(/\r?\n/)) {
    const match = /^(Path|Size|Attributes) = (.*)$/.exec(line)
    if (!match) continue
    if (match[1] === 'Path') {
      current = { path: match[2].trim().replace(/\\/g, '/'), size: null, attributes: '' }
      entries.push(current)
    } else if (current) {
      if (match[1] === 'Size') current.size = Number(match[2].trim())
      else current.attributes = match[2].trim()
    }
  }
  return entries
}

function checkArchive(archive, seven, kind) {
  const entries = listArchive(archive, seven)
  console.log(`check-windows-package: ${kind} ${archive} (${entries.length} entries)`)
  const count = (name) => entries.filter((entry) => entry.path === name).length
  for (const name of ['mathscrap.exe', ...MODEL_NAMES.map((name) => `models/comer/${name}`)]) {
    const n = count(name)
    if (n === 1) ok(`${kind}: ${name} appears exactly once`)
    else bad(`${kind}: ${name} appears ${n} time(s), expected exactly 1`)
  }
  const models = entries.filter((entry) => entry.path.startsWith('models/comer/')).map((entry) => entry.path)
  for (const unexpected of models.filter((name) => !MODEL_NAMES.map((n) => `models/comer/${n}`).includes(name))) {
    bad(`${kind}: unexpected file under models/comer/: ${unexpected}`)
  }
  for (const entry of entries) {
    const name = entry.path.split('/').pop()
    if (/^onnxruntime/i.test(name) || /^directml\.dll$/i.test(name)) {
      bad(`${kind}: runtime DLL ships in the package against the static-link + delay-load policy (R4): ${entry.path}`)
    }
  }
  const dlls = entries.filter((entry) => entry.path.toLowerCase().endsWith('.dll') && !entry.path.startsWith('$PLUGINSDIR/'))
  const installerPlugins = entries.filter((entry) => entry.path.startsWith('$PLUGINSDIR/') && entry.path.toLowerCase().endsWith('.dll'))
  if (installerPlugins.length) console.log(`note: ${kind} embeds NSIS installer plugin DLL(s) (extracted to a temp dir at install time, not into the app dir): ${installerPlugins.map((entry) => entry.path).join(', ')}`)
  if (dlls.length) console.log(`note: ${kind} payload contains DLL(s): ${dlls.map((entry) => entry.path).join(', ')} — the package should ship no runtime DLL; the graphics-stack DLLs are delay-load imports instead (R4-DELAYLOAD.md)`)
  else console.log(`note: ${kind} payload ships no DLL (static ONNX Runtime; graphics-stack DLLs delay-loaded, never on the CPU path)`)
}

const outDir = path.join('packaging', 'out')
const artifacts = existsSync(outDir) ? readdirSync(outDir) : []
const setup = artifacts.find((name) => name.endsWith('-setup.exe'))
const zip = artifacts.find((name) => /^MathScrap-.*-windows-x64-.*\.zip$/.test(name))
if (!setup && !zip) {
  console.log('note: no artifacts under packaging/out — static checks only (build with npm run pack:windows to verify package contents)')
} else {
  const seven = sevenZip()
  if (!seven) bad('artifacts exist but 7-Zip was not found (set MATHSCRAP_SEVENZIP or install 7-Zip)')
  else {
    if (zip) checkArchive(path.join(outDir, zip), seven, 'portable zip')
    if (setup) checkArchive(path.join(outDir, setup), seven, 'NSIS installer')
  }
}

if (failures) {
  console.error(`check-windows-package: ${failures} failure(s)`)
  process.exit(1)
}
console.log('check-windows-package ok')

// Static consistency check for the native OCR model resources: what
// tauri.windows.conf.json declares as bundle resources must be exactly what
// the repo carries, what package-windows.sh stages into the portable zip, and
// what build.rs stages beside the executable in dev. The Windows build order
// has to match too: verify-packaged-dist.mjs checks the full dist (model
// hashes included) before strip-dist-models.mjs removes the duplicate, and
// package-windows.sh turns the strip on. Purely file/text based — no build,
// no packaging. Run: node scripts/check-ocr-resources.mjs
// (npm run test:ocr-resources)

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const failures = [];
const check = (ok, message) => {
  if (!ok) failures.push(message);
  return ok;
};

// The declared mapping: src-tauri-relative source -> install-directory target.
const conf = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.windows.conf.json'), 'utf8'));
const resources = conf.bundle?.resources;
check(resources && !Array.isArray(resources), 'tauri.windows.conf.json bundle.resources must map source -> target');
const declared = new Map();
for (const [source, target] of Object.entries(resources ?? {})) {
  const sourceFile = join(root, 'src-tauri', source);
  check(existsSync(sourceFile), `declared resource source is missing: ${source}`);
  check(target.startsWith('models/comer/') && basename(target) === basename(source),
    `declared resource target must sit under models/comer/ with the same name: ${source} -> ${target}`);
  declared.set(basename(target), target);
}

// Every layout that has to agree on the same three names under models/comer:
// the build-script staging for dev/cargo runs and the portable zip staging.
// build.rs lists the names separately and joins them onto models/comer, the
// shell script copies public/models/comer/<name> into the zip's models/comer.
const buildRs = readFileSync(join(root, 'src-tauri/build.rs'), 'utf8');
const packageSh = readFileSync(join(root, 'scripts/package-windows.sh'), 'utf8');
check(buildRs.includes('.join("models/comer")'), 'build.rs stages into models/comer');
check(packageSh.includes('$stage/models/comer'), 'package-windows.sh stages into models/comer');
const buildStaged = new Set([...buildRs.matchAll(/for name in \[([^\]]*)\]/g).flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((q) => q[1]))]);
const zipStaged = new Set([...packageSh.matchAll(/public\/models\/comer\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]));
for (const [file, staged] of [['src-tauri/build.rs', buildStaged], ['scripts/package-windows.sh', zipStaged]]) {
  for (const name of declared.keys()) {
    check(staged.has(name), `${file} never stages ${name} into models/comer`);
  }
  for (const name of staged) {
    check(declared.has(name), `${file} stages ${name}, which tauri.windows.conf.json does not declare`);
  }
}

// Windows packaging: the full dist is verified (including model hashes)
// before the duplicated model files are stripped out of it, and the packaging
// script enables the strip. A plain `tauri build` without the packaging
// script must keep its self-contained web bundle, so the switch only lives in
// package-windows.sh.
const beforeBuild = conf.build?.beforeBuildCommand ?? '';
const verifyAt = beforeBuild.indexOf('verify-packaged-dist');
const stripAt = beforeBuild.indexOf('strip-dist-models');
check(verifyAt !== -1, 'tauri.windows.conf.json beforeBuildCommand must run verify-packaged-dist');
check(stripAt !== -1, 'tauri.windows.conf.json beforeBuildCommand must run strip-dist-models');
check(verifyAt !== -1 && stripAt !== -1 && verifyAt < stripAt,
  'tauri.windows.conf.json beforeBuildCommand must verify-packaged-dist before strip-dist-models');
check(packageSh.includes('MATHSCRAP_STRIP_DIST_MODELS=1'),
  'package-windows.sh must set MATHSCRAP_STRIP_DIST_MODELS=1');

if (failures.length > 0) {
  console.error(`ocr resources: ${failures.length} layout mismatch(es)`);
  for (const f of failures) console.error(`  - ${f}`);
  process.exit(1);
}
console.log(`ocr resources: ${declared.size} declared model files, present in the repo and staged by build.rs and package-windows.sh under models/comer; windows build verifies the full dist before stripping it and sets MATHSCRAP_STRIP_DIST_MODELS=1`);

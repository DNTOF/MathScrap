/**
 * Extended parity runner (round 4): the onnxruntime-web baseline vs the Rust
 * ort CLI over the ≥60-sample extended set.
 *
 *   npm run test:parity-extended
 *
 * 1. regenerates crates/comer-native/fixtures/fixtures-extended.json through
 *    diagnostics/baseline-extended.ts (the baseline.ts surface, wider pool);
 * 2. runs the comer-native CLI (release, ort) against that file;
 * 3. parses per-fixture results, cross-checks the non-meaningful ink both
 *    engines must skip, and reports top-1 agreement on the latex and text
 *    surfaces, including how the near-tie mismatches split by cause.
 *
 * Exit code: 0 only when every gate holds — no crash, the skip sets match,
 * no hallucinated output on blank/speck ink, and ≥95% top-1 agreement on both
 * surfaces. The fixture order and the default 13-fixture path are untouched.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { chdir } from 'node:process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

chdir(dirname(fileURLToPath(import.meta.url)) + '/..')

const FIXTURES = 'crates/comer-native/fixtures/fixtures-extended.json'

console.log('== 1. baseline capture (onnxruntime-web) ==')
const gen = spawnSync('npx', ['tsx', 'crates/comer-native/diagnostics/baseline-extended.ts'], { stdio: 'inherit', shell: true })
if (gen.status !== 0) {
  console.error(`baseline capture failed (exit ${gen.status})`)
  process.exit(1)
}

const bytes = statSync(FIXTURES).size
console.log(`\nfixtures-extended.json: ${bytes.toLocaleString('en-US')} B`)
if (bytes > 3 * 1024 * 1024) {
  console.error('extended fixtures exceed the 3 MB budget')
  process.exit(1)
}
const parsed = JSON.parse(readFileSync(FIXTURES, 'utf8')) as {
  nonMeaningful: string[]
  fixtures: { name: string; expected: { latex: string; conf: number }[]; text: { text: string; confidence: number }[] }[]
}
const allNames = parsed.fixtures.map((f) => f.name)
const nonMeaningful = new Set(parsed.nonMeaningful)
for (const name of nonMeaningful) {
  const f = parsed.fixtures.find((x) => x.name === name)!
  if (f.expected.length > 0 || f.text.length > 0) {
    console.error(`${name} is non-meaningful but the baseline produced output — hallucination on the JS side`)
    process.exit(1)
  }
}

console.log('\n== 2. Rust ort CLI ==')
const run = spawnSync(
  'cargo',
  [
    'run',
    '--manifest-path',
    'crates/comer-native/Cargo.toml',
    '--release',
    '--features',
    'ort',
    '--',
    '--models',
    'public/models/comer',
    '--fixtures',
    FIXTURES,
  ],
  { encoding: 'utf8', shell: true },
)
if (run.error) {
  console.error(`cargo run failed: ${run.error}`)
  process.exit(1)
}
const out = `${run.stdout}\n${run.stderr}`

// == 3. parse the CLI report ================================================

type Line = {
  name: string
  width: number
  latexAllBeams: 'OK' | 'FAIL'
  confDelta: number
  textTop1: 'OK' | 'FAIL'
  textDelta: number
  got?: string[]
  want?: string[]
}
const lines: Line[] = []
const skipped: string[] = []
let summary: { latexPass: number; latexFail: number; textPass: number; textFail: number; maxConfDelta: number; maxTextDelta: number } | null = null

const parseList = (raw: string) => [...raw.matchAll(/"([^"]*)" \(([\d.]+)\)/g)].map((m) => ({ latex: m[1], conf: Number(m[2]) }))
const sci = (s: string) => Number(s)

for (const rawLine of out.split(/\r?\n/)) {
  let m = /^(\S+)\s+SKIPPED/.exec(rawLine)
  if (m) {
    skipped.push(m[1])
    continue
  }
  m = /^(\S+)\s+W=(\d+)\s+parity=\S+\s+latex=(OK|FAIL)\s+confΔ=(\S+)\s+text=(OK|FAIL)\s+textΔ=(\S+)/.exec(rawLine)
  if (m) {
    lines.push({ name: m[1], width: Number(m[2]), latexAllBeams: m[3] as 'OK' | 'FAIL', confDelta: sci(m[4]), textTop1: m[5] as 'OK' | 'FAIL', textDelta: sci(m[6]) })
    continue
  }
  m = /^\s+latex got:\s+(.*)$/.exec(rawLine)
  if (m) {
    lines[lines.length - 1].got = parseList(m[1])
    continue
  }
  m = /^\s+latex want:\s+(.*)$/.exec(rawLine)
  if (m) {
    lines[lines.length - 1].want = parseList(m[1])
    continue
  }
  m = /^summary: engine=\S.* latex pass=(\d+) fail=(\d+) text top-1 pass=(\d+) fail=(\d+) maxConfΔ=(\S+) maxTextConfΔ=(\S+)/.exec(rawLine)
  if (m) {
    summary = { latexPass: Number(m[1]), latexFail: Number(m[2]), textPass: Number(m[3]), textFail: Number(m[4]), maxConfDelta: sci(m[5]), maxTextDelta: sci(m[6]) }
  }
}

if (!summary) {
  console.error('the CLI produced no summary — crash or load failure:')
  console.error(out.slice(-2000))
  process.exit(1)
}

// == 4. agreement, attribution, gates =======================================

const latexTotal = summary.latexPass + summary.latexFail
const textTotal = summary.textPass + summary.textFail
const latexAgreement = summary.latexPass / latexTotal
const textAgreement = summary.textPass / textTotal

// Only true top-1 mismatches (got[0] != want[0]) can flip; a line can show
// latex=FAIL on beam 2 alone while its top-1 already agrees.
const top1Mismatches = lines.filter((l) => l.got && l.want && l.got[0]?.latex !== l.want[0]?.latex)
const rankFixFlips: string[] = []
const rankFixStays: string[] = []
for (const line of top1Mismatches) {
  // decode.ts:93 ranks the final beams with an inconsistent comparator —
  // `b.logProb / Math.max(1, a.ids.length) - a.logProb / Math.max(1, a.ids.length)`
  // — which for two beams reduces to raw-logProb order. The intended ranking
  // (pool sort, decode.ts:88) is logProb normalized by the pre-slice length,
  // i.e. ln(conf) · n / (n+1) on the returned ids. Recompute the baseline
  // order with the intended key to see which mismatches are pure artifacts of
  // that typo.
  const keyOf = (e: { latex: string; conf: number }) => Math.log(Math.max(e.conf, 1e-12)) * e.latex.trim().split(/\s+/).length / (e.latex.trim().split(/\s+/).length + 1)
  const correctedTop = [...line.want].sort((a, b) => keyOf(b) - keyOf(a))[0]
  if (correctedTop.latex === line.got[0].latex) rankFixFlips.push(line.name)
  else rankFixStays.push(line.name)
}

const noiseFails = lines.filter((l) => l.name.startsWith('noise-') && l.got && l.want && l.got[0]?.latex !== l.want[0]?.latex)
const meaningfulNames = allNames.filter((n) => !nonMeaningful.has(n))
const noiseNames = meaningfulNames.filter((n) => n.startsWith('noise-'))

const confDeltas = lines.map((l) => l.confDelta).sort((a, b) => a - b)
const meanConfDelta = confDeltas.reduce((s, v) => s + v, 0) / Math.max(1, confDeltas.length)

console.log('\n== 3. agreement ==')
console.log(`fixtures: ${allNames.length} (${meaningfulNames.length} meaningful, ${nonMeaningful.size} skipped by design)`)
console.log(`CLI skipped: ${skipped.length} ${skipped.join(', ')}`)
const skipSetsMatch = skipped.length === nonMeaningful.size && skipped.every((s) => nonMeaningful.has(s))
console.log(`skip sets match baseline: ${skipSetsMatch ? 'yes' : 'NO'}`)
console.log(`latex top-1:  ${summary.latexPass}/${latexTotal} = ${(latexAgreement * 100).toFixed(1)}%  (all-beam order matches on ${lines.filter((l) => l.latexAllBeams === 'OK').length})`)
console.log(`text  top-1:  ${summary.textPass}/${textTotal} = ${(textAgreement * 100).toFixed(1)}%`)
console.log(`confΔ over meaningful fixtures: mean ${meanConfDelta.toExponential(2)}, max ${summary.maxConfDelta.toExponential(2)} (round-1 envelope was 4.17e-2)`)
console.log(`preprocess: maxTensorDiff ${out.match(/maxTensorDiff=(\S+)/)?.[1] ?? '?'}`)
console.log(`noise subset (${noiseNames.length} scribbles): ${noiseFails.length} latex top-1 mismatches`)
console.log(`mismatch attribution:`)
for (const line of top1Mismatches) {
  console.log(`  - ${line.name}: got "${line.got?.[0]?.latex}" (${line.got?.[0]?.conf}) vs baseline "${line.want?.[0]?.latex}" (${line.want?.[0]?.conf})`)
}
console.log(`  · would match after the decode.ts:93 ranking fix: ${rankFixFlips.length ? rankFixFlips.join(', ') : 'none'}`)
console.log(`  · remain runtime-numeric near-ties: ${rankFixStays.length ? rankFixStays.join(', ') : 'none'}`)
const textFails = lines.filter((l) => l.textTop1 === 'FAIL')
console.log(`text mismatches: ${textFails.map((l) => l.name).join(', ') || 'none'}`)

let ok = true
if (!skipSetsMatch) {
  console.error('GATE FAIL: skipped-fixture sets disagree between engines')
  ok = false
}
for (const gate of [
  ['latex top-1 ≥95%', latexAgreement],
  ['text top-1 ≥95%', textAgreement],
] as const) {
  const pass = gate[1] >= 0.95
  console.log(`gate ${gate[0]}: ${(gate[1] * 100).toFixed(1)}% → ${pass ? 'PASS' : 'FAIL'}`)
  if (!pass) ok = false
}
console.log(ok ? '\nparity-extended: ok' : '\nparity-extended: gate not met — see the attribution above and R4-CI-PARITY.md')
process.exit(ok ? 0 : 1)

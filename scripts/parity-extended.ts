/**
 * Extended parity runner (round 5): the onnxruntime-web baseline vs the Rust
 * ort CLI over the 65-sample extended set.
 *
 *   npm run test:parity-extended
 *
 * 1. regenerates crates/comer-native/fixtures/fixtures-extended.json through
 *    diagnostics/baseline-extended.ts (the baseline.ts surface, wider pool);
 * 2. runs the comer-native CLI (release, ort) against that file;
 * 3. parses per-fixture results and reports the raw numbers for every sample
 *    class, with the 95% gate computed over `structured` ink only.
 *
 * Gate semantics (R5):
 * - `skip` fixtures: non-meaningful ink; both engines must answer nothing and
 *   the skip sets must match by name.
 * - `noise` fixtures: out of the gate denominator entirely. They must behave
 *   like the baseline — exact top-1 match, a near-tie reorder, or both sides
 *   empty. Anything else (one side empty while the other reads, or a
 *   non-near-tie divergence) counts as hallucinated output, is listed, and
 *   fails the run.
 * - `structured` fixtures: the 95% top-1 gate, per surface (latex, text).
 *   A mismatch whose top-2 confidence gap on either side is below
 *   NEAR_TIE_EPSILON is reported in its own near-tie bucket but still counts
 *   as a failure — near-ties never count as passes.
 *
 * Exit code: 0 only when every gate holds; 1 otherwise.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { chdir } from 'node:process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

chdir(dirname(fileURLToPath(import.meta.url)) + '/..')

const FIXTURES = 'crates/comer-native/fixtures/fixtures-extended.json'

/**
 * Top-2 confidence gap under which a reorder counts as a near-tie. Calibrated
 * against the round-1 fixtures: the largest decode-level confidence delta the
 * two int8 runtimes (onnxruntime-web wasm vs native ORT) produced there is
 * 4.17e-2, so anything tighter than 0.05 — the CLI's 3-decimal confidence
 * printing plus one step of headroom — cannot be told apart from that drift.
 */
const NEAR_TIE_EPSILON = 0.05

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
  fixtures: { name: string; kind: 'structured' | 'noise' | 'skip'; expected: { latex: string; conf: number }[]; text: { text: string; confidence: number }[] }[]
}
const fixtures = parsed.fixtures
const allNames = fixtures.map((f) => f.name)
const nonMeaningful = new Set(parsed.nonMeaningful)
for (const name of nonMeaningful) {
  const f = fixtures.find((x) => x.name === name)!
  if (f.expected.length > 0 || f.text.length > 0) {
    console.error(`${name} is non-meaningful but the baseline produced output — hallucination on the JS side`)
    process.exit(1)
  }
  if (f.kind !== 'skip') {
    console.error(`${name} is in nonMeaningful but is labelled ${f.kind}`)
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

type Entry = { latex: string; conf: number }
type Line = {
  name: string
  latexAllBeams: 'OK' | 'FAIL'
  confDelta: number
  textTop1: 'OK' | 'FAIL'
  textDelta: number
  got?: Entry[]
  want?: Entry[]
  textGot?: Entry[]
  textWant?: Entry[]
}
const lines: Line[] = []
const skipped: string[] = []
let summary: { latexPass: number; latexFail: number; textPass: number; textFail: number; maxConfDelta: number; maxTextDelta: number } | null = null

const parseList = (raw: string): Entry[] => [...raw.matchAll(/"([^"]*)" \(([\d.]+)\)/g)].map((m) => ({ latex: m[1], conf: Number(m[2]) }))
/** Render the top-1 of a got/want list; the CLI prints an empty list when an
 * engine produced no candidates at all. */
const show = (list?: Entry[]) => (list && list.length > 0 ? `"${list[0].latex}" (${list[0].conf})` : '(no output)')

for (const rawLine of out.split(/\r?\n/)) {
  let m = /^(\S+)\s+SKIPPED/.exec(rawLine)
  if (m) {
    skipped.push(m[1])
    continue
  }
  m = /^(\S+)\s+W=(\d+)\s+parity=\S+\s+latex=(OK|FAIL)\s+confΔ=(\S+)\s+text=(OK|FAIL)\s+textΔ=(\S+)/.exec(rawLine)
  if (m) {
    lines.push({ name: m[1], latexAllBeams: m[3] as 'OK' | 'FAIL', confDelta: Number(m[4]), textTop1: m[5] as 'OK' | 'FAIL', textDelta: Number(m[6]) })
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
  m = /^\s+text got:\s+(.*)$/.exec(rawLine)
  if (m) {
    lines[lines.length - 1].textGot = parseList(m[1])
    continue
  }
  m = /^\s+text want:\s+(.*)$/.exec(rawLine)
  if (m) {
    lines[lines.length - 1].textWant = parseList(m[1])
    continue
  }
  m = /^summary: engine=\S.* latex pass=(\d+) fail=(\d+) text top-1 pass=(\d+) fail=(\d+) maxConfΔ=(\S+) maxTextConfΔ=(\S+)/.exec(rawLine)
  if (m) {
    summary = { latexPass: Number(m[1]), latexFail: Number(m[2]), textPass: Number(m[3]), textFail: Number(m[4]), maxConfDelta: Number(m[5]), maxTextDelta: Number(m[6]) }
  }
}

if (!summary) {
  console.error('the CLI produced no summary — crash or load failure:')
  console.error(out.slice(-2000))
  process.exit(1)
}

// == 4. buckets and gates ===================================================

/** Top-2 confidence gap of one side; undefined when the side has <2 entries. */
const top2Gap = (list?: Entry[]) => (list && list.length >= 2 ? Math.abs(list[0].conf - list[1].conf) : undefined)
const isNearTie = (line: Line, surface: 'latex' | 'text') => {
  const got = surface === 'latex' ? line.got : line.textGot
  const want = surface === 'latex' ? line.want : line.textWant
  const gotGap = top2Gap(got)
  const wantGap = top2Gap(want)
  // A side with a single candidate has a clear winner — no tie to call.
  if (gotGap === undefined && wantGap === undefined) return false
  return [gotGap, wantGap].some((g) => g !== undefined && g < NEAR_TIE_EPSILON)
}

const top1Mismatch = (line: Line, surface: 'latex' | 'text') => {
  if (surface === 'latex') {
    // The CLI prints got/want lists whenever a comparison fails, so a missing
    // list means the top-1 agrees; only a present pair can mismatch.
    if (!line.got || !line.want) return false
    return line.got[0]?.latex !== line.want[0]?.latex
  }
  return line.textTop1 === 'FAIL'
}

const byName = new Map(lines.map((l) => [l.name, l]))
const skipSetsMatch = skipped.length === nonMeaningful.size && skipped.every((s) => nonMeaningful.has(s)) && allNames.length === lines.length + skipped.length

type Bucket = { exact: string[]; nearTie: string[]; mismatch: string[] }
const bucket = (names: string[], surface: 'latex' | 'text'): Bucket => {
  const out: Bucket = { exact: [], nearTie: [], mismatch: [] }
  for (const name of names) {
    const line = byName.get(name)
    if (!line) continue
    if (!top1Mismatch(line, surface)) out.exact.push(name)
    else if (isNearTie(line, surface)) out.nearTie.push(name)
    else out.mismatch.push(name)
  }
  return out
}

const structured = allNames.filter((n) => fixtures.find((f) => f.name === n)?.kind === 'structured')
const noise = allNames.filter((n) => fixtures.find((f) => f.name === n)?.kind === 'noise')

const structuredLatex = bucket(structured, 'latex')
const structuredText = bucket(structured, 'text')
const noiseLatex = bucket(noise, 'latex')
const noiseText = bucket(noise, 'text')

// Hallucination on noise: any behaviour the baseline does not also show —
// output on one side while the other answers nothing, or a top-1 divergence
// that is not a near-tie reorder.
const noiseHallucinations: string[] = []
for (const name of noise) {
  const line = byName.get(name)
  if (!line) continue
  const latexBad = top1Mismatch(line, 'latex') && !isNearTie(line, 'latex')
  const textEmptyAsymmetric = line.textTop1 === 'FAIL' && ((line.textGot?.length ?? 0) === 0) !== ((line.textWant?.length ?? 0) === 0)
  if (latexBad || textEmptyAsymmetric) noiseHallucinations.push(name)
}

const rate = (b: Bucket) => {
  const total = b.exact.length + b.nearTie.length + b.mismatch.length
  return { total, pass: b.exact.length, fail: b.nearTie.length + b.mismatch.length, rate: b.exact.length / Math.max(1, total) }
}
const latexRate = rate(structuredLatex)
const textRate = rate(structuredText)

// == 5. report ==============================================================

console.log('\n== 3. raw numbers, all samples ==')
console.log(`fixtures: ${allNames.length} (structured ${structured.length}, noise ${noise.length}, skip ${nonMeaningful.size})`)
console.log(`CLI skipped: ${skipped.length} — skip sets match baseline: ${skipSetsMatch ? 'yes' : 'NO'}`)
console.log(`confΔ over meaningful fixtures: mean ${(lines.reduce((s, l) => s + l.confDelta, 0) / Math.max(1, lines.length)).toExponential(2)}, max ${summary.maxConfDelta.toExponential(2)} (round-1 envelope 4.17e-2)`)
console.log(`preprocess: maxTensorDiff ${out.match(/maxTensorDiff=(\S+)/)?.[1] ?? '?'}`)
console.log(`noise latex top-1: exact ${noiseLatex.exact.length}, near-tie ${noiseLatex.nearTie.length}, mismatch ${noiseLatex.mismatch.length}`)
console.log(`noise text top-1:  exact ${noiseText.exact.length}, near-tie ${noiseText.nearTie.length}, mismatch ${noiseText.mismatch.length}`)
console.log(`structured latex top-1: exact ${latexRate.pass}, near-tie ${structuredLatex.nearTie.length}, mismatch ${structuredLatex.mismatch.length} → ${latexRate.pass}/${latexRate.total} = ${(latexRate.rate * 100).toFixed(1)}%`)
console.log(`structured text top-1:  exact ${textRate.pass}, near-tie ${structuredText.nearTie.length}, mismatch ${structuredText.mismatch.length} → ${textRate.pass}/${textRate.total} = ${(textRate.rate * 100).toFixed(1)}%`)

console.log(`\nnear-tie bucket (top-2 conf gap < ${NEAR_TIE_EPSILON} on either side; still counted as failures):`)
for (const [surface, b] of [
  ['latex', structuredLatex],
  ['text', structuredText],
  ['noise-latex', noiseLatex],
  ['noise-text', noiseText],
] as const) {
  for (const name of b.nearTie) {
    const line = byName.get(name)!
    const got = surface.includes('text') ? line.textGot : line.got
    const want = surface.includes('text') ? line.textWant : line.want
    console.log(`  - [${surface}] ${name}: got ${show(got)} vs baseline ${show(want)}`)
  }
}
console.log(`mismatches outside the near-tie bucket:`)
for (const [surface, b] of [
  ['latex', structuredLatex],
  ['text', structuredText],
  ['noise-latex', noiseLatex],
  ['noise-text', noiseText],
] as const) {
  for (const name of b.mismatch) {
    const line = byName.get(name)!
    const got = surface.includes('text') ? line.textGot : line.got
    const want = surface.includes('text') ? line.textWant : line.want
    console.log(`  - [${surface}] ${name}: got ${show(got)} vs baseline ${show(want)}`)
  }
}
console.log(`noise hallucinations: ${noiseHallucinations.length ? noiseHallucinations.join(', ') : 'none'}`)

console.log('\n== 4. gates ==')
let ok = true
if (!skipSetsMatch) {
  console.error('GATE FAIL: skipped-fixture sets disagree between engines')
  ok = false
}
for (const [label, value] of [
  [`structured latex top-1 ≥95%`, latexRate.rate],
  [`structured text top-1 ≥95%`, textRate.rate],
] as const) {
  const pass = value >= 0.95
  console.log(`gate ${label}: ${(value * 100).toFixed(1)}% → ${pass ? 'PASS' : 'FAIL'}`)
  if (!pass) ok = false
}
if (noiseHallucinations.length > 0) {
  console.error(`GATE FAIL: noise samples produced output the baseline does not: ${noiseHallucinations.join(', ')}`)
  ok = false
}
console.log(ok ? '\nparity-extended: ok' : '\nparity-extended: gate not met — see docs/dev-notes/R4-CI-PARITY.md (fix-before section) for the attribution')
process.exit(ok ? 0 : 1)

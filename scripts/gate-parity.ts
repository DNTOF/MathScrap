/**
 * JS↔Rust parity corpus for the ink gate (`classifyInk`).
 *
 * Classifies a fixed corpus of stroke sets with the TS gate and writes it to
 * crates/comer-native/gate-fixtures/classify-cases.json; the Rust port
 * (crates/comer-native/src/gate.rs) replays the same file and must produce the
 * same role and cue list for every case. Corpus sources: the repo's synthetic
 * ink library (src/ocr/comer/samples.ts — the same strokes ocr-real-smoke and
 * ocr:live use), the 13 CoMER parity fixtures, and ≥200 deterministic
 * boundary cases from a seeded PRNG (degenerate, threshold-adjacent, shape
 * templates, random fuzz).
 *
 *   npm run test:gate-parity   (generate + verify, then run the Rust comparison)
 *
 * Regeneration is byte-stable: everything derives from SEED, no wall-clock or
 * Math.random. Coordinates are rounded to 3 decimals before classification so
 * the JSON stays compact and JS/Rust parse identical f64s.
 */
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { classifyInk, mathCues } from '../src/ocr/gate.ts'
import { arrowLetter, bowlU, closedZero, forkY, inkFixtures, isolatedSigma, pointPair, proseNote, proseParagraph, proseWord, sigmaHook, sigmaLoop, sumBar, sumGlyph } from '../src/ocr/comer/samples.ts'
import type { InkStroke, StrokePoint } from '../src/ocr/comer/preprocess.ts'

const SEED = 20261129
const OUT = 'crates/comer-native/gate-fixtures/classify-cases.json'
const SIZE_BUDGET = 950_000

/** mulberry32: tiny, deterministic, no dependencies. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const rand = mulberry32(SEED)
const between = (lo: number, hi: number) => lo + rand() * (hi - lo)
const r3 = (v: number) => Math.round(v * 1000) / 1000

function stroke(pts: [number, number][], width = 3): InkStroke {
  const points: StrokePoint[] = pts.map(([x, y]) => ({ x: r3(x), y: r3(y) }))
  return { points, lineWidth: width }
}

interface Case {
  name: string
  strokes: InkStroke[]
  expected: { role: string; cues: string[] }
}

const cases: Case[] = []
function add(name: string, strokes: InkStroke[]) {
  cases.push({ name, strokes, expected: { role: classifyInk(strokes), cues: mathCues(strokes) } })
}

// ── degenerate ─────────────────────────────────────────────────────────────
add('degenerate/empty', [])
add('degenerate/single-point', [stroke([[12, 34]])])
add('degenerate/three-single-points', [stroke([[0, 0]]), stroke([[20, 0]]), stroke([[40, 0]])])
add('degenerate/four-single-points', [stroke([[0, 0]]), stroke([[20, 0]]), stroke([[40, 0]]), stroke([[60, 0]])])
add('degenerate/one-two-point-line', [stroke([[0, 0], [40, 2]])])
add('degenerate/two-point-vertical', [stroke([[10, 0], [10, 40]])])
add('degenerate/mixed-point-and-line', [stroke([[0, 0]]), stroke([[10, 0], [50, 2]])])

// ── equals pairs: near-threshold gaps and overlaps ─────────────────────────
add('equals/pass', [stroke([[0, 0], [30, 0]]), stroke([[0, 10], [30, 10]])])
add('equals/pass-narrow-gap', [stroke([[0, 0], [30, 0]]), stroke([[0, 4], [30, 4]])])
add('equals/fail-gap-too-large', [stroke([[0, 0], [30, 0]]), stroke([[0, 50], [30, 50]])])
add('equals/fail-gap-too-small', [stroke([[0, 0], [30, 0]]), stroke([[0, 1], [30, 1]])])
add('equals/fail-overlap-small', [stroke([[0, 0], [20, 0]]), stroke([[15, 10], [40, 10]])])
add('equals/fail-flat-widths-differ', [stroke([[0, 0], [8, 0]]), stroke([[20, 10], [60, 10]])])
add('equals/three-flats', [stroke([[0, 0], [30, 0]]), stroke([[0, 10], [30, 10]]), stroke([[0, 20], [30, 20]])])
add('equals/flat-plus-tall', [stroke([[0, 0], [30, 0]]), stroke([[0, 10], [30, 10]]), stroke([[40, 0], [44, 30], [48, 20]])])

// ── fraction bars ──────────────────────────────────────────────────────────
add('fraction/pass', [stroke([[0, -20], [20, -14], [10, -8]]), stroke([[0, 0], [40, 0]]), stroke([[0, 20], [12, 34], [26, 30]])])
add('fraction/fail-nothing-below', [stroke([[0, -20], [20, -14], [10, -8]]), stroke([[0, 0], [40, 0]])])
add('fraction/fail-nothing-above', [stroke([[0, 0], [40, 0]]), stroke([[0, 20], [12, 34], [26, 30]])])
add('fraction/fail-bar-too-short', [stroke([[0, -20], [20, -14], [10, -8]]), stroke([[0, 0], [8, 0]]), stroke([[0, 20], [12, 34], [26, 30]])])
add('fraction/fail-bar-too-tall', [stroke([[0, -20], [20, -14], [10, -8]]), stroke([[0, 0], [40, 12]]), stroke([[0, 20], [12, 34], [26, 30]])])
add('fraction/fail-others-too-few-points', [stroke([[0, -20]]), stroke([[0, 0], [40, 0]]), stroke([[0, 20]])])

// ── superscripts ───────────────────────────────────────────────────────────
add('superscript/pass', [stroke([[0, 0], [4, 30], [10, 34], [16, 20]]), stroke([[22, 0], [26, 5]])])
add('superscript/fail-low', [stroke([[0, 0], [4, 30], [10, 34], [16, 20]]), stroke([[22, 24], [26, 29]])])
add('superscript/fail-too-tall', [stroke([[0, 0], [4, 30], [10, 34], [16, 20]]), stroke([[22, 8], [26, 28]])])
add('superscript/fail-left', [stroke([[0, 0], [4, 30], [10, 34], [16, 20]]), stroke([[-10, 0], [-6, 5]])])
add('superscript/two-bases-two-marks', [stroke([[0, 0], [4, 30], [10, 34], [16, 20]]), stroke([[22, 0], [26, 5]]), stroke([[40, 0], [44, 30], [50, 34], [56, 20]]), stroke([[62, 0], [66, 5]])])

// ── parens ─────────────────────────────────────────────────────────────────
add('paren/left-bulge', [stroke([[10, 0], [2, 14], [4, 30], [12, 44]])])
add('paren/right-bulge', [stroke([[0, 0], [8, 14], [6, 30], [-2, 44]])])
add('paren/shallow-fails-height', [stroke([[0, 0], [10, 3], [20, 0]])])
add('paren/small-fails', [stroke([[0, 0], [2, 3], [1, 6], [3, 9]])])
add('paren/straight-vertical-fails', [stroke([[5, 0], [5, 15], [5, 30], [5, 44]])])
add('paren/three-points-fail', [stroke([[10, 0], [2, 20], [10, 40]])])
add('paren/with-letter', [stroke([[10, 0], [2, 14], [4, 30], [12, 44]]), stroke([[30, 10], [34, 30]])])

// ── sum-like: one tall zigzag ──────────────────────────────────────────────
const zigzag = (h: number, w: number): InkStroke => {
  const pts: [number, number][] = []
  for (let i = 0; i <= 6; i++) pts.push([i % 2 === 0 ? 0 : w, (i / 6) * h])
  return stroke(pts)
}
add('sum-like/zigzag-alone', [zigzag(63, 18)])
add('sum-like/zigzag-too-short', [zigzag(27, 18)])
add('sum-like/zigzag-too-wide', [zigzag(30, 30)])
add('sum-like/zigzag-plus-unrelated-left', [zigzag(63, 18), stroke([[-60, 0], [-54, 20]])])
add('sum-like/zigzag-plus-limit-above', [zigzag(63, 18), stroke([[8, -20], [26, -16]])])
add('sum-like/zigzag-plus-limit-below', [zigzag(63, 18), stroke([[8, 80], [26, 84]])])
add('sum-like/zigzag-plus-far-right-limit', [zigzag(63, 18), stroke([[90, -20], [110, -16]])])
add('sum-like/two-zigzags', [zigzag(63, 18), zigzag(50, 14)])

// ── sum bars: flat top, body, flat bottom ──────────────────────────────────
add('sum-bars/pass', [stroke([[0, 0], [40, 0]]), stroke([[8, 14], [30, 22], [10, 30], [26, 36]]), stroke([[0, 50], [40, 50]])])
add('sum-bars/fail-one-flat', [stroke([[0, 0], [40, 0]]), stroke([[8, 14], [30, 22], [10, 30], [26, 36]])])
add('sum-bars/fail-bars-too-close', [stroke([[0, 0], [40, 0]]), stroke([[8, 4], [30, 8], [10, 12], [26, 14]]), stroke([[0, 16], [40, 16]])])
add('sum-bars/fail-no-body', [stroke([[0, 0], [40, 0]]), stroke([[0, 50], [40, 50]])])
add('sum-bars/fail-body-short', [stroke([[0, 0], [40, 0]]), stroke([[16, 20], [24, 30]]), stroke([[0, 50], [40, 50]])])
add('sum-bars/pass-shifted', [stroke([[100, 100], [140, 100]]), stroke([[108, 114], [130, 122], [110, 130], [126, 136]]), stroke([[100, 150], [140, 150]])])

// ── isolated sigma / near-misses ───────────────────────────────────────────
add('sigma/isolated-pass', isolatedSigma())
add('sigma/loop-near-miss', sigmaLoop())
add('sigma/hook-near-miss', sigmaHook())
add('sigma/closed-zero-fails', closedZero())
add('sigma/bowl-u-fails', bowlU())
add('sigma/fork-y-fails', forkY())
add('sigma/sum-glyph', sumGlyph())
add('sigma/sum-bar', sumBar())
add('sigma/five-points-fail', [stroke([[14, 0], [24, 6], [12, 24], [0, 18], [20, 1]])])

// ── prose layouts ──────────────────────────────────────────────────────────
add('prose/note', proseNote())
add('prose/word', proseWord())
add('prose/paragraph', proseParagraph())
add('prose/three-diagonals', [
  stroke([[0, 0], [6, 20]]),
  stroke([[30, 2], [36, 22]]),
  stroke([[60, 0], [66, 20]]),
])
add('prose/four-marks', [
  stroke([[0, 0], [5, 18], [9, 4]]),
  stroke([[28, 1], [33, 19], [37, 5]]),
  stroke([[56, 0], [61, 18], [65, 4]]),
  stroke([[84, 1], [89, 19]]),
])
add('prose/two-rows', [
  stroke([[0, 0], [5, 18], [9, 4]]),
  stroke([[28, 1], [33, 19], [37, 5]]),
  stroke([[56, 0], [61, 18], [65, 4]]),
  stroke([[0, 40], [5, 58], [9, 44]]),
  stroke([[28, 41], [33, 59], [37, 45]]),
  stroke([[56, 40], [61, 58], [65, 44]]),
])
add('prose/too-small-marks-fail', [
  stroke([[0, 0], [2, 6]]),
  stroke([[10, 0], [12, 6]]),
  stroke([[20, 0], [22, 6]]),
])
add('prose/two-boxes-fail', [
  stroke([[0, 0], [5, 18], [9, 4]]),
  stroke([[28, 1], [33, 19], [37, 5]]),
])
add('prose/dissimilar-heights-fail', [
  stroke([[0, 0], [5, 30], [9, 4]]),
  stroke([[28, 1], [33, 8], [37, 5]]),
  stroke([[56, 0], [61, 18], [65, 4]]),
])
add('prose/stepped-fail-not-stepped', [
  stroke([[60, 0], [65, 18], [69, 4]]),
  stroke([[28, 1], [33, 19], [37, 5]]),
  stroke([[0, 0], [5, 18], [9, 4]]),
])
add('prose/span-too-small-fail', [
  stroke([[0, 0], [5, 18], [9, 4]]),
  stroke([[16, 1], [21, 19], [25, 5]]),
  stroke([[32, 0], [37, 18], [41, 4]]),
])

// ── prose + each cue flips back to formula ─────────────────────────────────
const proseBase = proseNote()
add('prose-plus/arrow', [...proseBase, ...arrowLetter()])
add('prose-plus/equals', [...proseBase, stroke([[150, 0], [180, 0]]), stroke([[150, 10], [180, 10]])])
add('prose-plus/fraction', [...proseBase, stroke([[150, -20], [170, -14], [160, -8]]), stroke([[150, 0], [190, 0]]), stroke([[150, 20], [162, 34], [176, 30]])])
add('prose-plus/superscript', [...proseBase, stroke([[150, 0], [154, 30], [160, 34], [166, 20]]), stroke([[172, 0], [176, 5]])])
add('prose-plus/paren', [...proseBase, stroke([[160, 0], [152, 14], [154, 30], [162, 44]])])
add('prose-plus/sum', [...proseBase, ...sumGlyph()])
add('prose-plus/sigma', [...proseBase, ...isolatedSigma()])

// ── repo sample library (the strokes ocr-real-smoke / ocr:live exercise) ───
for (const sample of inkFixtures(3)) add(`sample/${sample.name}`, sample.strokes)
add('sample/point-pair', pointPair())
add('sample/arrow-letter', arrowLetter())

// ── CoMER parity fixtures (the 13 stroke sets the engines already match on) ─
const fixturesPath = 'crates/comer-native/fixtures/fixtures.json'
const fixtures = JSON.parse(readFileSync(fixturesPath, 'utf8')) as { fixtures: { name: string; strokes: InkStroke[] }[] }
for (const f of fixtures.fixtures) add(`fixture/${f.name}`, f.strokes)

// ── seeded fuzz: random mark groups at several scales ──────────────────────
const scales: [number, number][] = [
  [0, 15], // tiny: mostly below the prose height bar
  [0, 120], // normal writing scale
  [0, 600], // large layout
]
const mark = (scale: [number, number]): InkStroke => {
  const n = 1 + Math.floor(rand() * 6)
  const x0 = between(scale[0], scale[1] - 30)
  const y0 = between(scale[0], scale[1])
  const pts: [number, number][] = [[x0, y0]]
  for (let i = 1; i < n; i++) pts.push([x0 + between(-14, 14), y0 + between(-14, 14)])
  return stroke(pts)
}
for (let i = 0; i < 130; i++) {
  const scale = scales[i % scales.length]
  const count = 1 + Math.floor(rand() * 8)
  const strokes: InkStroke[] = []
  for (let k = 0; k < count; k++) strokes.push(mark(scale))
  add(`fuzz/${String(i).padStart(3, '0')}-scale${scale[1]}`, strokes)
}

// ── JS-side sanity: the corpus must contain the known verdicts ─────────────
function expect(name: string, role: string, cues: string[]) {
  const c = cases.find((x) => x.name === name)
  if (!c) throw new Error(`missing parity case: ${name}`)
  if (c.expected.role !== role) throw new Error(`${name}: TS gate says ${c.expected.role}, wanted ${role}`)
  if (JSON.stringify(c.expected.cues) !== JSON.stringify(cues)) throw new Error(`${name}: cues ${JSON.stringify(c.expected.cues)} != ${JSON.stringify(cues)}`)
}
// Verdicts below are the TS gate's own answers (the port's ground truth);
// several cue lists are compound on purpose — a tall stroke is both a paren
// and a Σ candidate, so 'paren' cases carry 'sum' too.
expect('degenerate/empty', 'formula', [])
expect('prose/word', 'text', [])
expect('prose/paragraph', 'text', [])
expect('equals/pass', 'formula', ['equals'])
expect('fraction/pass', 'formula', ['fraction'])
expect('superscript/pass', 'formula', ['superscript', 'sum'])
expect('paren/left-bulge', 'formula', ['paren', 'sum'])
expect('sum-like/zigzag-alone', 'formula', ['paren', 'sum'])
expect('sigma/isolated-pass', 'formula', ['sigma'])
expect('sample/y-eq-2', 'formula', ['equals'])
expect('sample/y-eq-x', 'formula', ['equals', 'sum'])
expect('fixture/frac-w3', 'formula', ['fraction', 'sum'])
expect('fixture/sigma-w3', 'formula', ['sigma'])

mkdirSync(path.dirname(OUT), { recursive: true })
const json = JSON.stringify({ seed: SEED, cases }, null, 1)
const bytes = Buffer.byteLength(json)
if (bytes > SIZE_BUDGET) throw new Error(`classify-cases.json is ${bytes} bytes, over the ${SIZE_BUDGET} budget; trim the corpus`)
writeFileSync(OUT, json)
console.log(`gate parity: ${cases.length} cases, ${bytes} bytes -> ${OUT}`)

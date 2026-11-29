/**
 * Extended baseline capture for the comer-native Rust port (round 4 parity).
 *
 *   npx tsx crates/comer-native/diagnostics/baseline-extended.ts
 *
 * Same baseline surface as baseline.ts (onnxruntime-web wasm SIMD,
 * numThreads=1, decode beam 2 / maxSteps 40, plus the full recognizeStrokes
 * pipeline) over a wider sample pool: the round-1 shapes transformed through
 * scale, stroke-width and slant sweeps, whitespace-rich layouts, prose-like
 * ink, the sigma discrimination glyphs, composed long formulas, seeded
 * scribble noise, and blank/speck ink that both engines skip (recorded as
 * empty answers).
 *
 * Output: crates/comer-native/fixtures/fixtures-extended.json — same fixture
 * schema baseline.ts writes, plus a `nonMeaningful` name list the parity
 * runner cross-checks against the Rust CLI's SKIPPED lines.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ComerTensor } from '../../../src/ocr/comer/decode.ts'
import { decodeRobust, fastOnly, ROBUST_DEFAULTS } from '../../../src/ocr/comer/robust.ts'
import { recognizeStrokes } from '../../../src/ocr/comer/engine.ts'
import { isInkMeaningful, preprocessStrokes, type InkStroke } from '../../../src/ocr/comer/preprocess.ts'
import {
  arrowLetter,
  bowlU,
  closedZero,
  forkY,
  inkFixtures,
  isolatedSigma,
  pointPair,
  proseNote,
  proseParagraph,
  proseWord,
  shiftInk,
  sigmaHook,
  sigmaLoop,
  sumBar,
  sumGlyph,
} from '../../../src/ocr/comer/samples.ts'
import { decodeTokens, vocabFromJson, type Vocab } from '../../../src/ocr/comer/source.ts'

const ort = await import('onnxruntime-web/wasm')
ort.env.wasm.numThreads = 1
ort.env.wasm.simd = true
ort.env.wasm.wasmPaths = pathToFileURL(`${path.resolve('node_modules/onnxruntime-web/dist')}/`)
console.log(`extended baseline runtime: onnxruntime-web ${ort.env.versions?.web ?? '?'}, wasm SIMD, numThreads=1`)

const vocab: Vocab = vocabFromJson(JSON.parse(readFileSync('public/models/comer/vocab.json', 'utf8')))
const opts = { executionProviders: ['wasm' as const] }

function copyData(data: ArrayBufferView): Float32Array | Uint8Array | BigInt64Array {
  if (data instanceof Float32Array) return Float32Array.from(data)
  if (data instanceof BigInt64Array) return BigInt64Array.from(data)
  if (data instanceof Uint8Array) return Uint8Array.from(data)
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
}

function wrap(session: { run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: ArrayBufferView; dims: readonly number[]; dispose?: () => void }>> }) {
  return {
    async run(feeds: Record<string, ComerTensor>) {
      const mapped: Record<string, unknown> = {}
      for (const [name, tensor] of Object.entries(feeds)) mapped[name] = new ort.Tensor(tensor.type, tensor.data as never, tensor.dims)
      const out = await session.run(mapped)
      for (const value of Object.values(mapped)) (value as { dispose?: () => void }).dispose?.()
      const result: Record<string, ComerTensor> = {}
      for (const [name, tensor] of Object.entries(out)) {
        const data = copyData(tensor.data)
        result[name] = {
          type: data instanceof Float32Array ? 'float32' : data instanceof BigInt64Array ? 'int64' : 'bool',
          data,
          dims: [...tensor.dims],
          dispose: () => tensor.dispose?.(),
        }
      }
      return result
    },
  }
}

/**
 * Decode policy, shared with the Rust CLI through COMER_POLICY: `int8` = the
 * pre-fallback engine, `beam` = low-confidence re-decode on the INT8 pair,
 * `auto` (default) = re-decode on the w8f32 pair, `precise` = the w8f32 pair
 * for every read, no re-decode.
 */
const POLICY = process.env.COMER_POLICY ?? 'auto'
if (!['int8', 'beam', 'auto', 'precise'].includes(POLICY)) throw new Error(`unknown COMER_POLICY ${POLICY}`)
const session = async (file: string) => wrap(await ort.InferenceSession.create(readFileSync(`public/models/comer/${file}`), opts))
const encoder = await session(POLICY === 'precise' ? 'encoder_w8f32.onnx' : 'encoder_int8.onnx')
const decoder = await session(POLICY === 'precise' ? 'decoder_w8f32.onnx' : 'decoder_int8.onnx')
const precisePair = POLICY === 'auto' ? { encoder: await session('encoder_w8f32.onnx'), decoder: await session('decoder_w8f32.onnx') } : null
const precise = precisePair ? () => Promise.resolve(precisePair) : undefined
const robust = POLICY === 'int8' || POLICY === 'precise' ? fastOnly(2) : ROBUST_DEFAULTS
console.log(`policy: ${POLICY} (re-decode ${robust.enabled ? 'on' : 'off'}${precise ? ', w8f32 pair' : ''})`)
let fallbacks = 0

// --- geometry helpers -------------------------------------------------------

/** Seeded PRNG so the noise samples are identical on every run. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Transform = { scale?: number; shear?: number; width?: number }

/** Scale about the origin, then slant (x leans with y). */
function transform(strokes: InkStroke[], t: Transform): InkStroke[] {
  const scale = t.scale ?? 1
  const shear = t.shear ?? 0
  return strokes.map((s) => ({
    points: s.points.map((p) => ({ x: p.x * scale + shear * p.y * scale, y: p.y * scale })),
    lineWidth: t.width ?? s.lineWidth,
  }))
}

function bboxOf(strokes: InkStroke[]) {
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const s of strokes)
    for (const p of s.points) {
      minX = Math.min(minX, p.x)
      minY = Math.min(minY, p.y)
      maxX = Math.max(maxX, p.x)
      maxY = Math.max(maxY, p.y)
    }
  return { minX, minY, maxX, maxY, w: maxX - minX, h: maxY - minY }
}

/** Move the ink's bbox so its top-left corner sits at (x, y). */
function place(strokes: InkStroke[], x: number, y = 0): InkStroke[] {
  const bb = bboxOf(strokes)
  return shiftInk(strokes, x - bb.minX, y - bb.minY)
}

/** Lay glyphs left-to-right; `w` overrides a part's advance (large values
 * leave a wide blank stretch on the canvas — a whitespace sample). */
function compose(parts: { ink: InkStroke[]; w?: number; t?: Transform }[]): InkStroke[] {
  let x = 10
  const out: InkStroke[] = []
  for (const part of parts) {
    const ink = transform(part.ink, part.t ?? {})
    const bb = bboxOf(ink)
    out.push(...place(ink, x, 10))
    x += (part.w ?? bb.w) + 24
  }
  return out
}

function line(pts: number[][], lineWidth: number): InkStroke {
  return { points: pts.map(([x, y]) => ({ x, y })), lineWidth }
}

function through(corners: number[][], lineWidth: number): InkStroke {
  const points = []
  for (let i = 1; i < corners.length; i++) {
    const [x0, y0] = corners[i - 1]
    const [x1, y1] = corners[i]
    const n = Math.max(6, Math.ceil(Math.hypot(x1 - x0, y1 - y0) / 3))
    for (let k = 0; k < n; k++) {
      const t = k / n
      points.push({ x: x0 + (x1 - x0) * t, y: y0 + (y1 - y0) * t })
    }
  }
  const last = corners[corners.length - 1]
  points.push({ x: last[0], y: last[1] })
  return { points, lineWidth }
}

function plus(width: number): InkStroke[] {
  return [line([[14, 36], [58, 36]], width), line([[36, 14], [36, 58]], width)]
}

function three(width: number): InkStroke[] {
  return [through([[14, 12], [42, 8], [54, 24], [36, 38], [56, 50], [46, 70], [14, 68]], width)]
}

function four(width: number): InkStroke[] {
  return [through([[34, 10], [10, 46], [48, 46]], width), through([[30, 20], [36, 66]], width)]
}

function five(width: number): InkStroke[] {
  return [through([[42, 10], [16, 12], [14, 34], [36, 38], [46, 54], [34, 68], [12, 66]], width)]
}

/** Random-walk scribbles: meaningful ink with no formula content. */
function scribble(seed: number, w: number, h: number, count: number, width = 3): InkStroke[] {
  const rand = mulberry32(seed)
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
  const out: InkStroke[] = []
  for (let s = 0; s < count; s++) {
    const pts = []
    let x = rand() * w
    let y = rand() * h
    pts.push({ x, y })
    const n = 8 + Math.floor(rand() * 14)
    for (let i = 0; i < n; i++) {
      x = clamp(x + (rand() - 0.5) * w * 0.4, 0, w)
      y = clamp(y + (rand() - 0.5) * h * 0.5, 0, h)
      pts.push({ x, y })
    }
    out.push({ points: pts, lineWidth: width })
  }
  return out
}

// --- sample pool ------------------------------------------------------------

const fx3 = inkFixtures(3)
const y2 = fx3.find((f) => f.name === 'y-eq-2')!.strokes
const yx = fx3.find((f) => f.name === 'y-eq-x')!.strokes
const a2 = fx3.find((f) => f.name === 'a2-eq-b')!.strokes
const frac = fx3.find((f) => f.name === 'frac')!.strokes
// Slice indices follow samples.ts: y-eq-2 = [y, y, eq, eq, two];
// y-eq-x = [y, y, eq, eq, x, x]; a2-eq-b = [a, a, sup, eq, eq, b, b];
// frac = [one, bar, twoSmall].
const glyphY = y2.slice(0, 2)
const glyphEq = y2.slice(2, 4)
const glyphTwo = y2.slice(4)
const glyphX = yx.slice(4, 6)
const glyphA = a2.slice(0, 2)
const glyphB = a2.slice(5, 7)

const samples: { name: string; strokes: InkStroke[] }[] = [
  // font-size sweep on y = 2
  { name: 'y2-s06', strokes: transform(y2, { scale: 0.6 }) },
  { name: 'y2-s08', strokes: transform(y2, { scale: 0.8 }) },
  { name: 'y2-s12', strokes: transform(y2, { scale: 1.2 }) },
  { name: 'y2-s16', strokes: transform(y2, { scale: 1.6 }) },
  { name: 'y2-w5', strokes: transform(y2, { width: 5 }) },
  // stroke-width sweep on y = x
  { name: 'yx-w2', strokes: transform(yx, { width: 2 }) },
  { name: 'yx-w5', strokes: transform(yx, { width: 5 }) },
  { name: 'yx-w7', strokes: transform(yx, { width: 7 }) },
  // slant sweep on a^2 = b
  { name: 'a2-shl20', strokes: transform(a2, { shear: -0.2 }) },
  { name: 'a2-shl10', strokes: transform(a2, { shear: -0.1 }) },
  { name: 'a2-shr10', strokes: transform(a2, { shear: 0.1 }) },
  { name: 'a2-shr20', strokes: transform(a2, { shear: 0.2 }) },
  // whitespace-rich layouts: wide blank stretches the canvas must keep
  { name: 'frac-gap-y', strokes: compose([{ ink: frac }, { ink: glyphY, w: 300 }]) },
  { name: 'y2-gap-frac', strokes: compose([{ ink: y2 }, { ink: frac, w: 340 }]) },
  // combined transforms
  { name: 'y2-combo', strokes: transform(y2, { scale: 1.4, shear: 0.15, width: 4 }) },
  { name: 'yx-combo', strokes: transform(yx, { scale: 0.75, shear: -0.12, width: 2 }) },
  { name: 'yx-combo2', strokes: transform(yx, { scale: 1.3, shear: 0.18, width: 5 }) },
  // prose-like ink (the app's gate routes these away from formulas; here both
  // engines read them anyway — agreement is the gate, not accuracy)
  { name: 'prose-note-w2', strokes: proseNote(2) },
  { name: 'prose-note-w5', strokes: proseNote(5) },
  { name: 'prose-word', strokes: proseWord() },
  { name: 'prose-para', strokes: proseParagraph() },
  { name: 'prose-para-s13', strokes: transform(proseParagraph(), { scale: 1.3 }) },
  { name: 'prose-note-shr02', strokes: transform(proseNote(), { shear: 0.2 }) },
  // sigma discrimination glyphs, two widths each
  { name: 'sigma-loop-w3', strokes: sigmaLoop(3) },
  { name: 'sigma-loop-w5', strokes: sigmaLoop(5) },
  { name: 'sigma-hook-w3', strokes: sigmaHook(3) },
  { name: 'sigma-hook-w5', strokes: sigmaHook(5) },
  { name: 'closed-zero-w3', strokes: closedZero(3) },
  { name: 'closed-zero-w5', strokes: closedZero(5) },
  { name: 'bowl-u-w3', strokes: bowlU(3) },
  { name: 'bowl-u-w5', strokes: bowlU(5) },
  { name: 'fork-y-w3', strokes: forkY(3) },
  { name: 'fork-y-w5', strokes: forkY(5) },
  // round-1 shapes at other sizes/widths
  { name: 'point-pair-s08', strokes: transform(pointPair(), { scale: 0.8 }) },
  { name: 'point-pair-s12', strokes: transform(pointPair(), { scale: 1.2 }) },
  { name: 'point-pair-w5', strokes: transform(pointPair(), { width: 5 }) },
  { name: 'arrow-s15', strokes: transform(arrowLetter(), { scale: 1.5 }) },
  { name: 'arrow-w2', strokes: transform(arrowLetter(), { width: 2 }) },
  { name: 'sum-s07', strokes: transform(sumGlyph(), { scale: 0.7 }) },
  { name: 'sum-s14', strokes: transform(sumGlyph(), { scale: 1.4 }) },
  { name: 'sum-bar-shr015', strokes: transform(sumBar(), { shear: 0.15 }) },
  { name: 'sum-bar-w5', strokes: transform(sumBar(), { width: 5 }) },
  { name: 'sigma-s08', strokes: transform(isolatedSigma(), { scale: 0.8 }) },
  { name: 'sigma-w5', strokes: transform(isolatedSigma(), { width: 5 }) },
  { name: 'frac-w5', strokes: transform(frac, { width: 5 }) },
  // long composed formulas
  { name: 'wide-y2-yx', strokes: compose([{ ink: y2 }, { ink: yx }]) },
  { name: 'long-yx-a2', strokes: compose([{ ink: yx }, { ink: a2 }]) },
  { name: 'long-y-plus-2', strokes: compose([{ ink: yx }, { ink: plus(3) }, { ink: glyphTwo }]) },
  {
    name: 'long-yax-plus-b',
    strokes: compose([{ ink: glyphY }, { ink: glyphEq }, { ink: glyphA }, { ink: glyphX }, { ink: plus(3) }, { ink: glyphB }]),
  },
  {
    name: 'long-two-plus-three-eq-five',
    strokes: compose([{ ink: glyphTwo }, { ink: plus(3) }, { ink: three(3) }, { ink: glyphEq }, { ink: five(3) }]),
  },
  {
    name: 'long-two-plus-four-eq-five',
    strokes: compose([{ ink: glyphTwo }, { ink: plus(3) }, { ink: four(3) }, { ink: glyphEq }, { ink: five(3) }]),
  },
  { name: 'long-frac-plus-frac', strokes: compose([{ ink: frac }, { ink: plus(3) }, { ink: frac }]) },
  { name: 'long-frac-eq-y', strokes: compose([{ ink: frac }, { ink: glyphEq }, { ink: glyphY }]) },
  { name: 'long-a2-then-frac', strokes: compose([{ ink: a2 }, { ink: frac }]) },
  {
    name: 'stack-y2-yx',
    strokes: [...place(transform(y2, { scale: 0.9 }), 10, 0), ...place(transform(yx, { scale: 0.9 }), 220, 130)],
  },
  // seeded scribble noise — meaningful ink with no formula content
  { name: 'noise-s1-small', strokes: scribble(101, 90, 60, 3) },
  { name: 'noise-s2-mid', strokes: scribble(202, 220, 120, 4) },
  { name: 'noise-s3-wide', strokes: scribble(303, 620, 160, 5) },
  { name: 'noise-dense', strokes: scribble(404, 200, 120, 9) },
  { name: 'noise-w5', strokes: scribble(505, 160, 100, 4, 5) },
  { name: 'noise-tilted', strokes: transform(scribble(606, 220, 120, 4), { shear: 0.25 }) },
  // non-meaningful ink: both engines must produce nothing
  { name: 'blank-empty', strokes: [] },
  { name: 'speck-dot', strokes: [line([[10, 10], [12, 11]], 3)] },
  {
    name: 'speck-ring',
    strokes: [line(Array.from({ length: 12 }, (_, i) => [16 + 3 * Math.cos((i / 11) * 2 * Math.PI), 16 + 3 * Math.sin((i / 11) * 2 * Math.PI)]), 3)],
  },
  { name: 'speck-one-point', strokes: [{ points: [{ x: 20, y: 20 }], lineWidth: 3 }] },
]

// Sample classes for the parity gates: `structured` ink (formulas, glyphs,
// prose-like marks) counts toward the 95% top-1 agreement gate; `noise`
// scribbles are only required to behave like the baseline (no hallucinated
// output) and stay out of the gate denominator; `skip` ink is
// non-meaningful, both engines answer nothing.
const NOISE_NAMES = new Set(['noise-s1-small', 'noise-s2-mid', 'noise-s3-wide', 'noise-dense', 'noise-w5', 'noise-tilted'])
type SampleKind = 'structured' | 'noise' | 'skip'

const fixtures: unknown[] = []
const nonMeaningful: string[] = []

for (const sample of samples) {
  const meaningful = isInkMeaningful(sample.strokes)
  const image = preprocessStrokes(sample.strokes)
  let maskSum = 0
  for (let i = 0; i < image.mask.length; i++) maskSum += image.mask[i]
  let sum = 0
  let absSum = 0
  for (let i = 0; i < image.tensor.length; i++) {
    sum += image.tensor[i]
    absSum += Math.abs(image.tensor[i])
  }

  const kind: SampleKind = !meaningful ? 'skip' : NOISE_NAMES.has(sample.name) ? 'noise' : 'structured'
  const fixture: Record<string, unknown> = {
    name: sample.name,
    kind,
    strokes: sample.strokes,
    dims: { height: image.height, width: image.width },
    tensorSum: sum,
    tensorAbsSum: absSum,
    maskSum,
    expected: [],
    text: [],
  }

  if (!meaningful) {
    // No inference on either side: the JS engine answers [] for
    // non-meaningful ink, the Rust CLI prints SKIPPED. Record the empty
    // answer plus the preprocess sums the CLI still computes.
    nonMeaningful.push(sample.name)
    fixtures.push(fixture)
    console.log(`${sample.name.padEnd(30)} non-meaningful → recorded as empty answer`)
    continue
  }

  const { hits, trace } = await decodeRobust(
    encoder,
    decoder,
    { type: 'float32', data: image.tensor, dims: [1, 1, image.height, image.width] },
    { type: 'bool', data: image.mask, dims: [1, image.maskHeight, image.maskWidth] },
    vocab,
    robust,
    precise,
  )
  if (trace.fallback) fallbacks++
  fixture.expected = hits.map((h) => ({
    latex: decodeTokens(h.ids, vocab).join(' '),
    conf: Math.exp(h.logProb / Math.max(1, h.ids.length)),
  }))
  const cands = await recognizeStrokes(sample.strokes, encoder, decoder, vocab, 2, { options: robust, precise })
  fixture.text = cands.map((c) => ({ text: c.text, confidence: c.confidence }))
  const top = fixture.expected[0] as { latex: string; conf: number } | undefined
  console.log(
    `${sample.name.padEnd(30)} dims=${image.width}x${image.height}`,
    `latex="${top?.latex ?? ''}" (${top?.conf?.toFixed(3) ?? '-'})`,
    `text="${(fixture.text[0] as { text: string })?.text ?? ''}"`,
    trace.fallback ? `fb=${trace.reason}${trace.precise ? '+w8f32' : ''}` : '',
  )
  fixtures.push(fixture)
}

mkdirSync('crates/comer-native/fixtures', { recursive: true })
const outFile = 'crates/comer-native/fixtures/fixtures-extended.json'
writeFileSync(
  outFile,
  JSON.stringify({ runtime: `onnxruntime-web ${ort.env.versions?.web ?? '?'}`, vocabSize: vocab.vocab_size, nonMeaningful, fixtures }, null, 1),
)
const meaningfulCount = fixtures.length - nonMeaningful.length
console.log(`baseline re-decoded ${fallbacks}/${fixtures.length - nonMeaningful.length} meaningful samples (policy ${POLICY})`)
console.log(`wrote ${fixtures.length} fixtures (${meaningfulCount} meaningful + ${nonMeaningful.length} skipped by design) → ${outFile}`)

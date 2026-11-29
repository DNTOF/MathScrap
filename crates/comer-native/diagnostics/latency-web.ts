/**
 * onnxruntime-web (wasm SIMD, 1 thread) decode latency per policy over the
 * extended fixtures — the web-side counterpart of the CLI's
 * `decode latency` line.
 *
 *   npx tsx crates/comer-native/diagnostics/latency-web.ts [repeat=3]
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ComerSession, ComerTensor } from '../../../src/ocr/comer/decode.ts'
import { isInkMeaningful, preprocessStrokes, type InkStroke } from '../../../src/ocr/comer/preprocess.ts'
import { decodeRobust, fastOnly, ROBUST_DEFAULTS } from '../../../src/ocr/comer/robust.ts'
import { vocabFromJson } from '../../../src/ocr/comer/source.ts'

const ort = await import('onnxruntime-web/wasm')
ort.env.wasm.numThreads = 1
ort.env.wasm.simd = true
ort.env.wasm.wasmPaths = pathToFileURL(`${path.resolve('node_modules/onnxruntime-web/dist')}/`)
const repeat = Number(process.argv[2] ?? 3)
const vocab = vocabFromJson(JSON.parse(readFileSync('public/models/comer/vocab.json', 'utf8')))
const opts = { executionProviders: ['wasm' as const] }

function wrap(session: { run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: ArrayBufferView; dims: readonly number[] }>> }): ComerSession {
  return {
    async run(feeds) {
      const mapped: Record<string, unknown> = {}
      for (const [name, t] of Object.entries(feeds)) mapped[name] = new ort.Tensor(t.type, t.data as never, t.dims)
      const out = await session.run(mapped)
      const result: Record<string, ComerTensor> = {}
      for (const [name, t] of Object.entries(out)) {
        const d = t.data
        const data = d instanceof Float32Array ? Float32Array.from(d) : d instanceof BigInt64Array ? BigInt64Array.from(d) : Uint8Array.from(d as Uint8Array)
        result[name] = { type: data instanceof Float32Array ? 'float32' : data instanceof BigInt64Array ? 'int64' : 'bool', data, dims: [...t.dims] }
      }
      return result
    },
  }
}
const session = async (file: string) => wrap((await ort.InferenceSession.create(readFileSync(`public/models/comer/${file}`), opts)) as never)
const int8 = { encoder: await session('encoder_int8.onnx'), decoder: await session('decoder_int8.onnx') }
const w8f32 = { encoder: await session('encoder_w8f32.onnx'), decoder: await session('decoder_w8f32.onnx') }

const fixtures = (JSON.parse(readFileSync('crates/comer-native/fixtures/fixtures-extended.json', 'utf8')) as { fixtures: { strokes: InkStroke[] }[] }).fixtures.filter((f) => isInkMeaningful(f.strokes))
const policies = {
  int8: { pair: int8, robust: fastOnly(2), precise: undefined },
  auto: { pair: int8, robust: ROBUST_DEFAULTS, precise: () => Promise.resolve(w8f32) },
  precise: { pair: w8f32, robust: fastOnly(2), precise: undefined },
}
for (const [name, p] of Object.entries(policies)) {
  const times: number[] = []
  let fallbacks = 0
  for (const f of fixtures) {
    const image = preprocessStrokes(f.strokes)
    const pixel: ComerTensor = { type: 'float32', data: image.tensor, dims: [1, 1, image.height, image.width] }
    const mask: ComerTensor = { type: 'bool', data: image.mask, dims: [1, image.maskHeight, image.maskWidth] }
    let best = Infinity
    for (let r = 0; r < repeat; r++) {
      const t = performance.now()
      const { trace } = await decodeRobust(p.pair.encoder, p.pair.decoder, pixel, mask, vocab, p.robust, p.precise)
      best = Math.min(best, performance.now() - t)
      if (r === 0 && trace.fallback) fallbacks++
    }
    times.push(best)
  }
  times.sort((a, b) => a - b)
  const pct = (q: number) => times[Math.min(times.length, Math.max(1, Math.ceil(q * times.length))) - 1]
  console.log(`[web ${name}] n=${times.length} median=${pct(0.5).toFixed(1)}ms p95=${pct(0.95).toFixed(1)}ms max=${times[times.length - 1].toFixed(1)}ms fallback=${fallbacks}/${times.length}`)
}
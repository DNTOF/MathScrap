import type { Stroke } from '../../board/types.ts'
import { classifyInk } from '../gate.ts'
import { recognizeStrokes, type OcrCandidate } from './engine.ts'
import type { ComerSession, ComerTensor } from './decode.ts'
import { ROBUST_DEFAULTS, type PreciseSessions } from './robust.ts'
import { vocabFromJson, type Vocab } from './source.ts'
import type { InkStroke } from './preprocess.ts'
import { assetUrl } from '../../lib/asset.ts'
import { t } from '../../i18n/locale.ts'
import { ocrRuntime } from '../support.ts'
import { nativeClassify, nativeModelBytes, nativePreferred, noteNativeFailure, recognizeNative } from './native.ts'

const COMER_DIR = 'models/comer'
const ENC_FILE = 'encoder_int8.onnx'
const DEC_FILE = 'decoder_int8.onnx'
// onnxruntime-web 1.18 (non-SIMD fallback) has no Trilu kernel; same weights, Trilu-free causal mask.
const DEC_COMPAT_FILE = 'decoder_int8_compat.onnx'
const VOCAB_FILE = 'vocab.json'
// Higher-precision pair for the low-confidence re-decode (robust.ts): same
// uint8 weights, float activations. Fetched only when a weak read needs it.
const PRECISE_ENC_FILE = 'encoder_w8f32.onnx'
const PRECISE_DEC_FILE = 'decoder_w8f32.onnx'
const ENC = assetUrl(`${COMER_DIR}/${ENC_FILE}`)
const DEC = assetUrl(`${COMER_DIR}/${DEC_FILE}`)
const DEC_COMPAT = assetUrl(`${COMER_DIR}/${DEC_COMPAT_FILE}`)
const VOCAB_URL = assetUrl(`${COMER_DIR}/${VOCAB_FILE}`)
const PRECISE_ENC = assetUrl(`${COMER_DIR}/${PRECISE_ENC_FILE}`)
const PRECISE_DEC = assetUrl(`${COMER_DIR}/${PRECISE_DEC_FILE}`)

let pending: Promise<{ encoder: ComerSession; decoder: ComerSession; vocab: Vocab; precise?: PreciseSessions }> | null = null
let chain: Promise<unknown> = Promise.resolve()

/**
 * Browser session. A layout gate runs first: ordinary writing never reaches CoMER.
 * Formula-like ink is fetched into the on-device model. Weights stay on this device.
 *
 * Native path: inside a Tauri shell that ships the Rust pipeline (Windows desktop)
 * recognition runs there first; a missing runtime library, missing models or one
 * failed run silently falls back to this onnxruntime-web path — the same result
 * the user always saw, on the same request.
 */
export function recognizeMath(strokes: Stroke[]): Promise<OcrCandidate[]> {
  const ink = toInk(strokes)
  if (!ink.length) return Promise.resolve([])
  const run = () => load().then((ready) => recognizeStrokes(ink, ready.encoder, ready.decoder, ready.vocab, 2, { options: ROBUST_DEFAULTS, precise: ready.precise }))
  const job = chain.then(async () => {
    if (!(await gateAccepts(ink))) return []
    if (await nativePreferred()) {
      try {
        return await recognizeNative(strokes)
      } catch {
        // half-installed shell or a failed run: keep the sheet reading, quietly
        noteNativeFailure()
        return run()
      }
    }
    return run()
  })
  chain = job.then(
    () => undefined,
    () => undefined,
  )
  return job
}

/**
 * The ink gate decides whether this cluster reaches CoMER at all. Inside a
 * native-capable shell it runs in Rust (`ocr_classify_ink`), so the whole
 * pre-model path stays native; everything else — the web build, mobile shells,
 * a missing or once-failed gate command — uses the TS gate below. Both answer
 * the same classification (parity-checked by scripts/gate-parity.ts and the
 * comer-native fixture test), so the switch is invisible to the user.
 */
async function gateAccepts(ink: InkStroke[]): Promise<boolean> {
  if (await nativePreferred()) {
    try {
      return (await nativeClassify(ink)).role === 'formula'
    } catch {
      // half-built shell or one failed call: the TS gate keeps answering
    }
  }
  return classifyInk(ink) !== 'text'
}

function load() {
  pending ??= loadSessions().catch((err) => {
    pending = null
    throw err
  })
  return pending
}

type Ort = typeof import('onnxruntime-web/wasm')

async function loadRuntime(): Promise<{ ort: Ort; decoder: { url: string; file: string }; sequential: boolean }> {
  const runtime = ocrRuntime()
  if (runtime === 'none') throw new Error(t('ocrUnsupported'))
  if (runtime === 'compat') {
    // WebKit before iOS / iPadOS 16.4: no WASM SIMD. Same models on the plain `ort-wasm.wasm`.
    const ort: Ort = await import('onnxruntime-web-nosimd/wasm')
    ort.env.wasm.numThreads = 1
    ort.env.wasm.simd = false
    ort.env.wasm.proxy = false
    ort.env.wasm.wasmPaths = assetUrl('ort-compat/')
    return { ort, decoder: { url: DEC_COMPAT, file: DEC_COMPAT_FILE }, sequential: true }
  }
  const ort = await import('onnxruntime-web/wasm')
  ort.env.wasm.numThreads = 1
  ort.env.wasm.simd = true
  ort.env.wasm.wasmPaths = assetUrl('ort/')
  return { ort, decoder: { url: DEC, file: DEC_FILE }, sequential: false }
}

/**
 * Bytes of one CoMER model file. The web bundle is the primary source; the
 * Windows desktop shell strips this duplicate (scripts/strip-dist-models.mjs)
 * because the Tauri resources already carry the same files — there the fetch
 * misses and the backend command serves the bundle resource instead. With no
 * backend to ask (plain web / mobile), the message is the one the page has
 * always shown; a backend failure carries its own reason (file, path).
 */
export async function loadModelBytes(url: string, file: string): Promise<ArrayBuffer> {
  const res = await fetch(url).catch(() => null)
  if (res?.ok) return res.arrayBuffer()
  const bytes = await nativeModelBytes(file)
  if (bytes) return bytes
  throw new Error(t('modelFiles'))
}

async function loadSessions() {
  const { ort, decoder, sequential } = await loadRuntime()
  const [vocabBytes, encBytes, decBytes] = await Promise.all([
    loadModelBytes(VOCAB_URL, VOCAB_FILE),
    loadModelBytes(ENC, ENC_FILE),
    loadModelBytes(decoder.url, decoder.file),
  ])
  const vocab = vocabFromJson(JSON.parse(new TextDecoder().decode(vocabBytes)))
  const opts = { executionProviders: ['wasm' as const] }
  // compat: one at a time, so the 1.18 runtime initialises its WASM once and peak memory stays low
  const [encoder, decoderSession] = sequential
    ? [await ort.InferenceSession.create(encBytes, opts), await ort.InferenceSession.create(decBytes, opts)]
    : await Promise.all([ort.InferenceSession.create(encBytes, opts), ort.InferenceSession.create(decBytes, opts)])
  // The compat runtime (1.18, no Trilu) cannot run the w8f32 decoder: its
  // re-decode stays on the INT8 pair (wider beam + rerank only).
  const precise = sequential ? undefined : lazyPrecise(ort, opts)
  return { encoder: wrap(ort, encoder as never), decoder: wrap(ort, decoderSession as never), vocab, precise }
}

/** w8f32 pair, created on the first weak read; a failed load is remembered as "none". */
function lazyPrecise(ort: Ort, opts: { executionProviders: 'wasm'[] }): PreciseSessions {
  let pair: Promise<{ encoder: ComerSession; decoder: ComerSession } | null> | null = null
  return () =>
    (pair ??= Promise.all([loadModelBytes(PRECISE_ENC, PRECISE_ENC_FILE), loadModelBytes(PRECISE_DEC, PRECISE_DEC_FILE)])
      .then(([encBytes, decBytes]) => Promise.all([ort.InferenceSession.create(encBytes, opts), ort.InferenceSession.create(decBytes, opts)]))
      .then(([enc, dec]) => ({ encoder: wrap(ort, enc as never), decoder: wrap(ort, dec as never) }))
      .catch(() => null))
}

function wrap(ort: Ort, session: { run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: ArrayBufferView; dims: readonly number[]; dispose?: () => void }>> }): ComerSession {
  return {
    async run(feeds) {
      // tensors must come from the same runtime as the session
      const mapped: Record<string, unknown> = {}
      for (const [name, tensor] of Object.entries(feeds)) {
        mapped[name] = new ort.Tensor(tensor.type, tensor.data as never, tensor.dims)
      }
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

function copyData(data: ArrayBufferView): Float32Array | Uint8Array | BigInt64Array {
  if (data instanceof Float32Array) return Float32Array.from(data)
  if (data instanceof BigInt64Array) return BigInt64Array.from(data)
  if (data instanceof Uint8Array) return Uint8Array.from(data)
  return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
}

export function toInk(strokes: Stroke[]): InkStroke[] {
  const out: InkStroke[] = []
  for (const stroke of strokes) {
    if (stroke.style === 'marker' || stroke.pts.length < 6) continue
    const points = []
    for (let i = 0; i + 1 < stroke.pts.length; i += 3) points.push({ x: stroke.pts[i], y: stroke.pts[i + 1] })
    if (points.length >= 2) out.push({ points, lineWidth: Math.max(2, stroke.width || 3) })
  }
  return out
}

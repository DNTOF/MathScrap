/// Unit tests for the low-confidence re-decode (robust.ts). Run:
///   npx tsx --test src/ocr/comer/robust.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ComerSession, ComerTensor } from './decode.ts'
import { decodeRobust, fastOnly, latexValid, lowConfidenceReason, rerankValid, ROBUST_DEFAULTS } from './robust.ts'
import type { Vocab } from './source.ts'

const WORDS = ['<sos>', '<eos>', '<pad>', 'x', '{', '}', 'y', '^']
const V = WORDS.length
const vocab: Vocab = {
  word2idx: Object.fromEntries(WORDS.map((w, i) => [w, i])),
  idx2word: Object.fromEntries(WORDS.map((w, i) => [String(i), w])),
  special_tokens: { sos: 0, eos: 1, pad: 2 },
  vocab_size: V,
}
const id = (w: string) => WORDS.indexOf(w)
const toks = (s: string) => s.split(' ').filter(Boolean)

const feat: ComerTensor = { type: 'float32', data: new Float32Array(4), dims: [1, 1], dispose() {} }
const encMask: ComerTensor = { type: 'bool', data: new Uint8Array(1), dims: [1, 1], dispose() {} }
const pixel: ComerTensor = { type: 'float32', data: new Float32Array(4), dims: [1, 1, 2, 2] }
const mask: ComerTensor = { type: 'bool', data: new Uint8Array(1), dims: [1, 1, 1, 1] }

/** Encoder + decoder pair answering `read` (one token, then eos) with first-step logit `strength` for it. */
function pair(read: string[], strength: number, calls: { n: number }): { encoder: ComerSession; decoder: ComerSession } {
  return {
    encoder: {
      async run() {
        calls.n++
        return { encoder_features: feat, encoder_mask: encMask }
      },
    },
    decoder: {
      async run(feeds) {
        const ids = Array.from(feeds.input_ids!.data as BigInt64Array).map(Number)
        const step = ids.length - 1
        const row = new Array<number>(V).fill(-8)
        if (step < read.length) {
          row[id(read[step])] = step === 0 ? strength : 6
          row[id('x')] = Math.max(row[id('x')], step === 0 ? 0 : -8)
        } else row[id('<eos>')] = 6
        const data = new Float32Array(ids.length * V)
        for (let p = 0; p < ids.length; p++) data.set(row, p * V)
        return { logits: { type: 'float32', data, dims: [1, ids.length, V], dispose() {} } }
      },
    },
  }
}

test('latexValid accepts well-formed and rejects malformed token runs', () => {
  for (const s of ['y = 2 ^ { y } = x', '\\frac { 1 } { 2 } + x', '\\frac 1 2', '\\sqrt { x }', '\\sqrt [ 3 ] { x }', 'x _ 1', '\\left ( x \\right )']) assert.ok(latexValid(toks(s)), s)
  for (const s of ['', 'y = 2 } y = x', '{ x', '\\frac { 1 }', '\\sqrt', '\\sqrt [ 3', 'x ^', 'x _ }', '\\right ) x \\left (', '\\left ( x']) assert.ok(!latexValid(toks(s)), s)
})

test('a confident read stays on the fast path and never asks for the precise pair', async () => {
  const calls = { n: 0 }
  const fast = pair(['y'], 12, calls)
  let asked = 0
  const { hits, trace } = await decodeRobust(fast.encoder, fast.decoder, pixel, mask, vocab, ROBUST_DEFAULTS, async () => {
    asked++
    return null
  })
  assert.deepEqual(trace, { fallback: false, precise: false, reason: null })
  assert.equal(asked, 0)
  assert.equal(calls.n, 1)
  assert.deepEqual(hits[0].ids, [id('y')])
})

test('a weak read is re-decoded on the precise pair', async () => {
  const fastCalls = { n: 0 }
  const preciseCalls = { n: 0 }
  const fast = pair(['y'], 0.2, fastCalls)
  const precise = pair(['y'], 12, preciseCalls)
  const { hits, trace } = await decodeRobust(fast.encoder, fast.decoder, pixel, mask, vocab, ROBUST_DEFAULTS, async () => precise)
  assert.equal(trace.fallback, true)
  assert.equal(trace.precise, true)
  assert.ok(trace.reason === 'low' || trace.reason === 'tie')
  assert.equal(preciseCalls.n, 1)
  assert.deepEqual(hits[0].ids, [id('y')])
  assert.ok(hits.length <= ROBUST_DEFAULTS.beamWidth)
})

test('without a precise pair (or when it fails to load) the re-decode stays on the INT8 pair', async () => {
  const calls = { n: 0 }
  const fast = pair(['y'], 0.2, calls)
  const none = await decodeRobust(fast.encoder, fast.decoder, pixel, mask, vocab, ROBUST_DEFAULTS)
  assert.equal(none.trace.fallback, true)
  assert.equal(none.trace.precise, false)
  const broken = await decodeRobust(fast.encoder, fast.decoder, pixel, mask, vocab, ROBUST_DEFAULTS, () => Promise.reject(new Error('missing')))
  assert.equal(broken.trace.precise, false)
  assert.equal(calls.n, 4)
})

test('fastOnly is the pre-fallback engine: one decode, no trace', async () => {
  const calls = { n: 0 }
  const fast = pair(['y'], 0.2, calls)
  const { trace } = await decodeRobust(fast.encoder, fast.decoder, pixel, mask, vocab, fastOnly(2), async () => {
    throw new Error('must not be asked')
  })
  assert.equal(trace.fallback, false)
  assert.equal(calls.n, 1)
})

test('malformed top-1 triggers the re-decode and rerank puts valid candidates first, stably', () => {
  const invalid = { ids: [id('x'), id('}')], logProb: -0.01 }
  const valid1 = { ids: [id('x')], logProb: -0.5 }
  const valid2 = { ids: [id('y')], logProb: -0.6 }
  assert.equal(lowConfidenceReason([invalid], vocab, ROBUST_DEFAULTS), 'invalid')
  assert.equal(lowConfidenceReason([valid1, valid2], vocab, { ...ROBUST_DEFAULTS, lowConfidence: 0.5, minGap: 0.01 }), null)
  assert.deepEqual(rerankValid([invalid, valid1, valid2], vocab), [valid1, valid2, invalid])
})
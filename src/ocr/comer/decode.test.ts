/// Unit tests for the beam-search final ranking. Run:
///   npx tsx --test src/ocr/comer/decode.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeComer, rankFinalBeams, type ComerSession, type ComerTensor } from './decode.ts'

/**
 * `rankFinalBeams` must rank by logProb normalized with each candidate's OWN
 * length. The regression: the comparator used to divide both sides by
 * a.ids.length, which collapsed it to a raw logProb sort — wrong whenever two
 * candidates of different lengths disagree between raw and normalized order.
 * These beams are built so the two orders disagree:
 *   LONG  ids [0,2,3,4]  (4 tokens) raw −2.0, normalized −2.0/5 = −0.4
 *   SHORT ids [0,2]      (1 token)  raw −1.5, normalized −1.5/2 = −0.75
 * Normalized, LONG ranks first; raw, SHORT would rank first.
 */
interface Beam {
  ids: number[]
  logProb: number
  finished: boolean
}

function beam(ids: number[], logProb: number, finished = true): Beam {
  return { ids, logProb, finished }
}

test('final ranking normalizes by each candidate’s own length', () => {
  const long = beam([0, 2, 3, 4], -2.0)
  const short = beam([0, 2], -1.5)
  const hits = rankFinalBeams([long, short], 2)
  assert.deepEqual(hits.map((h) => h.ids), [[2, 3, 4], [2]], 'LONG first: −0.4 beats −0.75 normalized')
  // the inversion signature: the top hit has the *worse* raw logProb — a raw
  // sort (what the old comparator collapsed into) returns the reverse
  assert.ok(hits[0].logProb < hits[1].logProb, `raw ${hits[0].logProb} must sit below ${hits[1].logProb}`)
  const norm = (h: (typeof hits)[number]) => h.logProb / Math.max(1, h.ids.length + 1)
  assert.ok(norm(hits[0]) > norm(hits[1]), `normalized ${norm(hits[0])} must beat ${norm(hits[1])}`)
  assert.equal(hits[0].logProb, -2.0, 'logProb passes through unnormalized')
})

test('finished candidates win over unfinished ones', () => {
  const finishedShort = beam([0, 2], -1.5)
  const activeLong = beam([0, 2, 3, 4, 5], -0.1, false)
  const hits = rankFinalBeams([activeLong, finishedShort], 2)
  // done-first: the active beam is dropped entirely once anything finished,
  // exactly like the Rust `if done.is_empty() { beams } else { done }`
  assert.deepEqual(hits.map((h) => h.ids), [[2]], 'only the finished candidate is returned')
})

test('without finished candidates the plain beams are ranked', () => {
  const a = beam([0, 2, 3], -3.0, false)
  const b = beam([0, 2], -1.0, false)
  const hits = rankFinalBeams([a, b], 2)
  assert.deepEqual(hits.map((h) => h.ids), [[2], [2, 3]], 'raw order agrees here: normalization keeps it')
})

test('results truncate to the beam width and strip the leading sos', () => {
  const beams = [beam([0, 2, 3, 4], -2.0), beam([0, 2], -1.5), beam([0, 5], -3.0)]
  const hits = rankFinalBeams(beams, 2)
  assert.equal(hits.length, 2, 'width truncates the ranked list')
  assert.ok(hits.every((h) => h.ids[0] !== 0), 'the leading sos never reaches the caller')
})

test('equal normalized logProb keeps the incoming order (stable sort)', () => {
  //  −2/4 = −1/2 = −0.5: the pair is tied after normalization
  const first = beam([0, 2, 3, 4], -2.0)
  const second = beam([0, 2], -1.0)
  const hits = rankFinalBeams([first, second], 2)
  assert.deepEqual(hits.map((h) => h.ids), [[2, 3, 4], [2]], 'ties keep the input order, like the Rust stable sort')
})

test('greedy decoding follows the argmax path and stops at eos', async () => {
  const V = 6
  const ROWS: Record<string, number[]> = {
    '0':            [-60, -0.6, 0.0, -60, -60, -60],
    '0,2':          [-60, -0.6, -60, 0.0, -60, -60],
    '0,2,3':        [-60, -60, -60, -60, 0.0, -60],
    '0,2,3,4':      [-60, -60, -60, -60, -60, 0.0],
    '0,2,3,4,5':    [-60, 0.0, -60, -60, -60, -60],
  }
  const feat: ComerTensor = { type: 'float32', data: new Float32Array(4), dims: [1, 1], dispose() {} }
  const mask: ComerTensor = { type: 'bool', data: new Uint8Array(1), dims: [1, 1], dispose() {} }
  const encoder: ComerSession = { async run() { return { encoder_features: feat, encoder_mask: mask } } }
  const decoder: ComerSession = {
    async run(feeds) {
      const ids = feeds.input_ids!.data as BigInt64Array
      const row = ROWS[Array.from(ids).map(Number).join(',')] ?? new Array<number>(V).fill(-60)
      const data = new Float32Array(12 * V)
      for (let p = 0; p < 12; p++) data.set(row, p * V)
      return { logits: { type: 'float32', data, dims: [1, ids.length, V], dispose() {} } }
    },
  }
  const pixel: ComerTensor = { type: 'float32', data: new Float32Array(4), dims: [1, 1, 2, 2] }
  const m: ComerTensor = { type: 'bool', data: new Uint8Array(1), dims: [1, 1, 1, 1] }
  const hits = await decodeComer(encoder, decoder, pixel, m, { sos: 0, eos: 1, vocabSize: V, beamWidth: 1, maxSteps: 12 })
  assert.equal(hits.length, 1)
  assert.deepEqual(hits[0].ids, [2, 3, 4, 5])
})

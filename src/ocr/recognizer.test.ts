/// App-level OCR entry tests (round 8): the two entries in App.tsx — manual
/// recognize and the auto pass — share one pipeline, `clusterStrokes(pool)` →
/// `mockRecognizer.recognize(cluster)` → the `OCR_ACCEPT` gate. React itself
/// has no test setup here, so these exercise that exact pipeline with a mocked
/// Tauri backend and a stubbed fetch, asserting the native-first dispatch and
/// the fallback behaviour the sheet relies on. No production code changes.
/// Run: npx tsx --test src/ocr/recognizer.test.ts
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { clusterStrokes, mockRecognizer, OCR_ACCEPT } from './recognizer.ts'
import { _resetNativeRuntimeForTests } from './comer/native.ts'
import type { Stroke } from '../board/types.ts'

const w = globalThis as Record<string, unknown>

function setTauri(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  w.__TAURI__ = invoke ? { core: { invoke } } : undefined
}

const realFetch = globalThis.fetch
function stubFetch(handler: () => Promise<Response>) {
  ;(globalThis as { fetch: typeof fetch }).fetch = handler
}

const formulaInk: Stroke[] = [
  { id: 's1', pts: [8, 10, 0.5, 20, 34, 0.5, 32, 12, 0.5, 34, 48, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 0 },
  { id: 's2', pts: [50, 30, 0.5, 90, 32, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 1 },
  { id: 's3', pts: [50, 45, 0.5, 90, 43, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 2 },
]

afterEach(() => {
  delete w.__TAURI__
  ;(globalThis as { fetch: typeof fetch }).fetch = realFetch
  _resetNativeRuntimeForTests()
})

test('app entry, native available: clustered ink is answered by the native command', async () => {
  const cmds: string[] = []
  setTauri(async (cmd) => {
    cmds.push(cmd)
    if (cmd === 'ocr_native_available') return { available: true }
    if (cmd === 'ocr_classify_ink') return { role: 'formula', cues: ['equals'] }
    if (cmd === 'ocr_native_recognize') return [{ text: 'y = 2', confidence: 0.97, latex: 'y = 2' }]
    throw new Error(`unexpected command ${cmd}`)
  })
  // the manual entry clusters the pool first; the auto pass feeds clusters too
  const clusters = clusterStrokes(formulaInk)
  assert.equal(clusters.length, 1, 'the sample ink forms one formula cluster')
  for (const cl of clusters) {
    const cands = await mockRecognizer.recognize(cl)
    assert.equal(cands[0]?.text, 'y = 2')
    assert.ok(cands[0]!.confidence >= OCR_ACCEPT, 'the App write gate (OCR_ACCEPT) lets this reading through')
  }
  assert.deepEqual(cmds, ['ocr_native_available', 'ocr_classify_ink', 'ocr_native_recognize'], 'native-first, no WASM runtime touched')
})

test('app entry, native unavailable: the facade falls back to the WASM path and answers nothing', async () => {
  const cmds: string[] = []
  setTauri(async (cmd) => {
    cmds.push(cmd)
    if (cmd === 'ocr_native_available') return { available: false }
    // a stripped bundle with no served model copy and no backend files: the
    // WASM path fails with the long-standing message, the facade swallows it
    throw new Error(`models/comer: ${cmd} has nothing to serve`)
  })
  stubFetch(async () => {
    throw new TypeError('fetch failed')
  })
  const cands = await mockRecognizer.recognize(clusterStrokes(formulaInk)[0]!)
  assert.deepEqual(cands, [], 'the App entry shows "not recognized" instead of a made-up formula')
  assert.ok(cmds.includes('ocr_native_available'), 'the probe ran once')
  assert.ok(!cmds.includes('ocr_native_recognize'), 'unavailable native never recognized anything')
})

test('app entry, native error: the first pass falls back, later passes stay on the fallback', async () => {
  const cmds: string[] = []
  setTauri(async (cmd) => {
    cmds.push(cmd)
    if (cmd === 'ocr_native_available') return { available: true }
    if (cmd === 'ocr_classify_ink') return { role: 'formula', cues: ['equals'] }
    if (cmd === 'ocr_native_recognize') throw new Error('native boom')
    throw new Error(`models/comer: ${cmd} has nothing to serve`)
  })
  stubFetch(async () => {
    throw new TypeError('fetch failed')
  })
  const cl = clusterStrokes(formulaInk)[0]!
  // the entry pipeline never rejects: a broken backend reads as "not recognized"
  assert.deepEqual(await mockRecognizer.recognize(cl), [])
  assert.equal(cmds.filter((c) => c === 'ocr_native_recognize').length, 1, 'native ran once')
  // the next entry (the auto pass on new ink) must not retry the broken native path
  assert.deepEqual(await mockRecognizer.recognize(cl), [])
  assert.equal(cmds.filter((c) => c === 'ocr_native_recognize').length, 1, 'the session stays on the fallback')
})

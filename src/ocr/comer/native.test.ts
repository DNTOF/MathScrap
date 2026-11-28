/// Frontend unit tests for the native OCR switch (default-first inside Tauri).
/// Run: npx tsx --test src/ocr/comer/native.test.ts
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  _nativeOverride,
  _resetNativeRuntimeForTests,
  nativePreferred,
  noteNativeFailure,
  recognizeNative,
  OCR_NATIVE_PARAM,
  OCR_NATIVE_STORAGE_KEY,
} from './native.ts'
import { recognizeMath } from './web.ts'
import type { Stroke } from '../../board/types.ts'

const w = globalThis as Record<string, unknown>

function setTauri(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  w.__TAURI__ = invoke ? { core: { invoke } } : undefined
}
function setBrowser(search: string | null, stored: string | null) {
  w.location = search === null ? undefined : { search }
  w.localStorage = stored === null ? undefined : { getItem: (k: string) => (k === OCR_NATIVE_STORAGE_KEY ? stored : null) }
}

const formulaInk: Stroke[] = [
  { id: 's1', pts: [8, 10, 0.5, 20, 34, 0.5, 32, 12, 0.5, 34, 48, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 0 },
  { id: 's2', pts: [50, 30, 0.5, 90, 32, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 1 },
  { id: 's3', pts: [50, 45, 0.5, 90, 43, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 2 },
]

afterEach(() => {
  delete w.__TAURI__
  delete w.location
  delete w.localStorage
  _resetNativeRuntimeForTests()
})

test('override parsing: URL wins over localStorage; 0/false/off forces the web path', () => {
  assert.equal(_nativeOverride('?ocr-native=1', '0'), 'native', 'URL wins')
  assert.equal(_nativeOverride('?ocr-native=0', '1'), 'web', 'explicit off wins')
  assert.equal(_nativeOverride('', '1'), 'native', 'localStorage forces native')
  assert.equal(_nativeOverride('', '0'), 'web')
  assert.equal(_nativeOverride('', 'false'), 'web')
  assert.equal(_nativeOverride('', 'off'), 'web')
  assert.equal(_nativeOverride('', null), 'auto', 'no override probes the backend')
  assert.equal(_nativeOverride('?ocr-native=false', '1'), 'web')
  assert.equal(OCR_NATIVE_PARAM, 'ocr-native')
  assert.equal(OCR_NATIVE_STORAGE_KEY, 'mathscrap.ocr-native')
})

test('non-Tauri environment: native never runs, even when forced', async () => {
  setBrowser('?ocr-native=1', null)
  setTauri(undefined)
  assert.equal(await nativePreferred(), false)
  await assert.rejects(recognizeNative([]), /not running inside Tauri/)
})

test('probe says no: native is skipped and the web runtime answers', async () => {
  setBrowser('', null)
  let recognizeCalls = 0
  setTauri(async (cmd) => {
    if (cmd === 'ocr_native_available') return { available: false }
    recognizeCalls += 1
    return []
  })
  assert.equal(await nativePreferred(), false)
  assert.deepEqual(await recognizeMath([]), [])
  assert.equal(recognizeCalls, 0)
})

test('probe says yes: the native command is invoked and candidates returned', async () => {
  setBrowser('', null)
  const seen: { cmd: string; args?: Record<string, unknown> }[] = []
  setTauri(async (cmd, args) => {
    seen.push({ cmd, args })
    if (cmd === 'ocr_native_available') return { available: true }
    return [{ text: 'y = 2', confidence: 0.97, latex: 'y = 2' }]
  })
  assert.equal(await nativePreferred(), true)
  const out = await recognizeNative([{ id: 's1', pts: [0, 0, 0.5, 10, 10, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 0 }])
  assert.equal(seen[1].cmd, 'ocr_native_recognize')
  assert.ok(seen[1].args!.strokes, 'strokes passed through')
  assert.deepEqual(out, [{ text: 'y = 2', confidence: 0.97, latex: 'y = 2' }])
})

test('probe is asked once, then cached for the session', async () => {
  setBrowser('', null)
  let probes = 0
  setTauri(async (cmd) => {
    if (cmd === 'ocr_native_available') {
      probes += 1
      return { available: true }
    }
    return []
  })
  await nativePreferred()
  await nativePreferred()
  assert.equal(probes, 1)
})

test('native failure falls back to the web runtime and stays there', async () => {
  setBrowser('', null)
  let recognizeCalls = 0
  setTauri(async (cmd) => {
    if (cmd === 'ocr_native_available') return { available: true }
    recognizeCalls += 1
    throw new Error('native boom')
  })
  await assert.rejects(
    recognizeMath(formulaInk),
    (e: Error) => !e.message.includes('native boom'),
    'the rejection must come from the web fallback attempt, not the native error',
  )
  assert.equal(recognizeCalls, 1, 'the native command ran once')
  // the session gave up on native: the next stroke never reaches the command
  await assert.rejects(recognizeMath(formulaInk), (e: Error) => !e.message.includes('native boom'))
  assert.equal(recognizeCalls, 1)
})

test('an explicit opt-in retries native even after a failure', async () => {
  setBrowser('', null)
  noteNativeFailure()
  setTauri(async (cmd) => (cmd === 'ocr_native_available' ? { available: true } : []))
  assert.equal(await nativePreferred(), false, 'auto mode steps aside after a failure')
  setBrowser('?ocr-native=1', null)
  assert.equal(await nativePreferred(), true, 'forced mode honours the override')
  setBrowser('', '1')
  assert.equal(await nativePreferred(), true, 'the stored override forces it too')
})

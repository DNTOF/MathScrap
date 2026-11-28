/// Frontend unit tests for the native OCR switch (default-first inside Tauri).
/// Run: npx tsx --test src/ocr/comer/native.test.ts
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  _nativeOverride,
  _resetNativeRuntimeForTests,
  nativeClassify,
  nativeModelBytes,
  nativePreferred,
  noteNativeFailure,
  recognizeNative,
  OCR_NATIVE_PARAM,
  OCR_NATIVE_STORAGE_KEY,
} from './native.ts'
import { loadModelBytes, recognizeMath } from './web.ts'
import { mockRecognizer } from '../recognizer.ts'
import { OCR_COMPAT_STORAGE_KEY } from '../support.ts'
import type { Stroke } from '../../board/types.ts'

const w = globalThis as Record<string, unknown>

function setTauri(invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>) {
  w.__TAURI__ = invoke ? { core: { invoke } } : undefined
}
function setBrowser(search: string | null, stored: string | null) {
  w.location = search === null ? undefined : { search }
  w.localStorage = stored === null ? undefined : { getItem: (k: string) => (k === OCR_NATIVE_STORAGE_KEY ? stored : null) }
}

// loadModelBytes talks to the network first; these tests decide per case what
// the "web bundle" answers with.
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
  delete w.location
  delete w.localStorage
  ;(globalThis as { fetch: typeof fetch }).fetch = realFetch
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
    if (cmd === 'ocr_classify_ink') return { role: 'formula', cues: ['equals'] }
    if (cmd === 'ocr_native_model_bytes') throw new Error('models/comer/encoder_int8.onnx: missing')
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

test('nativeModelBytes: backend serves the resource, null without a shell, backend reason on failure', async () => {
  const payload = new ArrayBuffer(8)
  setTauri(async (cmd, args) => {
    assert.equal(cmd, 'ocr_native_model_bytes')
    assert.deepEqual(args, { file: 'vocab.json' })
    return payload
  })
  assert.equal(await nativeModelBytes('vocab.json'), payload)

  setTauri(undefined)
  assert.equal(await nativeModelBytes('vocab.json'), null, 'no backend: the web bundle stays in charge')

  setTauri(async () => {
    throw new Error('models/comer/vocab.json: not found')
  })
  await assert.rejects(nativeModelBytes('vocab.json'), /models\/comer\/vocab\.json: not found/, 'the backend reason comes through')

  setTauri(async () => 'not bytes')
  await assert.rejects(nativeModelBytes('vocab.json'), /did not come back as raw bytes/)
})

test('web fallback model bytes: a working bundle fetch wins without touching the backend', async () => {
  stubFetch(async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }))
  let invoked = 0
  setTauri(async () => {
    invoked += 1
    return new ArrayBuffer(9)
  })
  const bytes = await loadModelBytes('http://bundle.invalid/models/comer/vocab.json', 'vocab.json')
  assert.equal(bytes.byteLength, 3)
  assert.equal(invoked, 0)
})

test('web fallback model bytes: a stripped bundle (404) reads the Tauri resource', async () => {
  stubFetch(async () => new Response(null, { status: 404 }))
  setTauri(async () => new ArrayBuffer(11))
  const bytes = await loadModelBytes('http://bundle.invalid/models/comer/encoder_int8.onnx', 'encoder_int8.onnx')
  assert.equal(bytes.byteLength, 11)
})

test('web fallback model bytes: a network error also falls through to the backend', async () => {
  stubFetch(async () => {
    throw new TypeError('fetch failed')
  })
  setTauri(async () => new ArrayBuffer(11))
  const bytes = await loadModelBytes('http://bundle.invalid/models/comer/vocab.json', 'vocab.json')
  assert.equal(bytes.byteLength, 11)
})

test('web fallback model bytes: no backend keeps the long-standing message', async () => {
  stubFetch(async () => new Response(null, { status: 404 }))
  setTauri(undefined)
  await assert.rejects(loadModelBytes('http://bundle.invalid/models/comer/vocab.json', 'vocab.json'), /model files are missing/)
})

test('web fallback model bytes: a backend failure names the missing path', async () => {
  stubFetch(async () => new Response(null, { status: 404 }))
  setTauri(async () => {
    throw new Error('models/comer/encoder_int8.onnx: not found in the bundle')
  })
  await assert.rejects(
    loadModelBytes('http://bundle.invalid/models/comer/encoder_int8.onnx', 'encoder_int8.onnx'),
    /models\/comer\/encoder_int8\.onnx: not found in the bundle/,
  )
})

// The mock invoke answers only the native commands: if the dispatcher ever
// drifted onto the WASM runtime, loadSessions would hit `ocr_native_model_bytes`
// (or an unstubbed fetch) and the test would fail instead of quietly passing.
function healthyNativeShell(): string[] {
  const cmds: string[] = []
  setTauri(async (cmd) => {
    cmds.push(cmd)
    if (cmd === 'ocr_native_available') return { available: true }
    if (cmd === 'ocr_classify_ink') return { role: 'formula', cues: ['equals'] }
    if (cmd === 'ocr_native_recognize') return [{ text: 'y = 2', confidence: 0.97, latex: 'y = 2' }]
    throw new Error(`unexpected command ${cmd}`)
  })
  return cmds
}

test('recognizeMath on a healthy shell runs the native command, never the WASM runtime', async () => {
  setBrowser('', null)
  const cmds = healthyNativeShell()
  const out = await recognizeMath(formulaInk)
  assert.deepEqual(out, [{ text: 'y = 2', confidence: 0.97, latex: 'y = 2' }])
  assert.deepEqual(cmds, ['ocr_native_available', 'ocr_classify_ink', 'ocr_native_recognize'])
})

test('a forced compat runtime (ocr-compat override) does not bypass the native dispatcher', async () => {
  setBrowser('', null)
  w.localStorage = { getItem: (k: string) => (k === OCR_COMPAT_STORAGE_KEY ? '1' : null) }
  const cmds = healthyNativeShell()
  const out = await recognizeMath(formulaInk)
  assert.equal(out[0]?.text, 'y = 2')
  assert.ok(cmds.includes('ocr_native_recognize'), 'native ran even though the WASM runtime is compat')
})

test('the sheet recognizer facade routes healthy-shell ink to the native command', async () => {
  // the only Recognizer the app hands ink to (manual recognize and the auto pass)
  setBrowser('', null)
  const cmds = healthyNativeShell()
  const out = await mockRecognizer.recognize(formulaInk)
  assert.equal(out[0]?.text, 'y = 2')
  assert.equal(out[0]?.confidence, 0.97)
  assert.ok(cmds.includes('ocr_native_recognize'), 'the facade reached the native command')
})

test('the native gate can reject ink without any model call', async () => {
  setBrowser('', null)
  const cmds: string[] = []
  setTauri(async (cmd) => {
    cmds.push(cmd)
    if (cmd === 'ocr_native_available') return { available: true }
    if (cmd === 'ocr_classify_ink') return { role: 'text', cues: [] }
    throw new Error(`unexpected command ${cmd}`)
  })
  assert.deepEqual(await recognizeMath(formulaInk), [])
  assert.deepEqual(cmds, ['ocr_native_available', 'ocr_classify_ink'], 'recognize never ran for rejected ink')
})

test('a failed native gate falls back to the TS gate; recognition still goes native', async () => {
  setBrowser('', null)
  const cmds: string[] = []
  setTauri(async (cmd) => {
    cmds.push(cmd)
    if (cmd === 'ocr_native_available') return { available: true }
    if (cmd === 'ocr_classify_ink') throw new Error('gate boom')
    if (cmd === 'ocr_native_recognize') return [{ text: 'y = 2', confidence: 0.97, latex: 'y = 2' }]
    throw new Error(`unexpected command ${cmd}`)
  })
  // the TS gate classifies formulaInk as formula, so recognition proceeds
  const out = await recognizeMath(formulaInk)
  assert.equal(out[0]?.text, 'y = 2')
  // the session stops asking the broken gate: the second request skips it
  await recognizeMath(formulaInk)
  const gateCalls = cmds.filter((c) => c === 'ocr_classify_ink').length
  assert.equal(gateCalls, 1, 'the gate command is asked once, then the TS gate takes over')
  assert.ok(cmds.includes('ocr_native_recognize'), 'recognition was not poisoned by the gate failure')
})

test('non-Tauri environments never invoke the gate command', async () => {
  setBrowser('?ocr-native=1', null)
  setTauri(undefined)
  await assert.rejects(nativeClassify([]), /not running inside Tauri/)
  // prose-like ink is rejected by the TS gate with no backend involved at all
  const prose: Stroke[] = [
    { id: 'a', pts: [0, 0, 0.5, 6, 20, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 0 },
    { id: 'b', pts: [30, 2, 0.5, 36, 22, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 1 },
    { id: 'c', pts: [60, 0, 0.5, 66, 20, 0.5], color: '#000', width: 3, style: 'ink', createdAt: 2 },
  ]
  assert.deepEqual(await recognizeMath(prose), [])
})

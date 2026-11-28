/**
 * Native OCR runtime (Tauri backend).
 *
 * The Windows desktop shell ships the Rust pipeline, so inside Tauri ink is
 * offered to the native command first. Anything else — the web build, mobile
 * shells, a missing ONNX Runtime library or model file, one failed recognition —
 * falls back to the unchanged onnxruntime-web path without a word to the user;
 * after a native failure the session stays on the web path. `?ocr-native=0`
 * (URL) or `localStorage mathscrap.ocr-native` = `0` forces the web path,
 * `1` forces a native attempt; with no override the backend is probed once.
 */
import type { Stroke } from '../../board/types.ts'
import type { InkStroke } from './preprocess.ts'
import type { OcrCandidate } from './engine.ts'
import { toInk } from './web.ts'

export const OCR_NATIVE_PARAM = 'ocr-native'
export const OCR_NATIVE_STORAGE_KEY = 'mathscrap.ocr-native'

const truthy = (v: string | null | undefined) => v != null && v !== '' && !(v === '0' || v === 'false' || v === 'off')

export type NativeOverride = 'native' | 'web' | 'auto'

/** Pure: user override. URL wins over localStorage; absent means probe the backend. */
export function nativeOverride(search: string | null, stored: string | null): NativeOverride {
  if (search != null) {
    const param = new URLSearchParams(search).get(OCR_NATIVE_PARAM)
    if (param != null) return truthy(param) ? 'native' : 'web'
  }
  if (stored != null) return truthy(stored) ? 'native' : 'web'
  return 'auto'
}

type TauriInvoke = (cmd: string, args?: Record<string, unknown>) => Promise<unknown>

function tauriInvoke(): TauriInvoke | null {
  const w = globalThis as { __TAURI__?: { core?: { invoke?: TauriInvoke }; invoke?: TauriInvoke } }
  return w.__TAURI__?.core?.invoke ?? w.__TAURI__?.invoke ?? null
}

// read through globalThis, never the bare globals: this module is also compiled
// into the node tsconfig (scripts/ocr-smoke.ts), where they do not exist
function locationSearch(): string | null {
  return (globalThis as { location?: { search?: string } }).location?.search ?? null
}

function storedOverride(): string | null {
  return (globalThis as { localStorage?: { getItem: (key: string) => string | null } }).localStorage?.getItem(OCR_NATIVE_STORAGE_KEY) ?? null
}

let probed: Promise<boolean> | null = null

/** Ask the backend once whether the native pipeline (runtime library + models) is usable. */
function nativeAvailable(): Promise<boolean> {
  probed ??= (async () => {
    const invoke = tauriInvoke()
    if (!invoke) return false
    try {
      const status = (await invoke('ocr_native_available')) as { available?: boolean }
      return status?.available === true
    } catch {
      return false // command missing: shell built without the native pipeline
    }
  })()
  return probed
}

let failed = false // native broke once: stop offering it this session

/**
 * Whether the next recognition should try the native command first. An explicit
 * override is honoured even after a failure; only the automatic probe steps aside.
 */
export async function nativePreferred(): Promise<boolean> {
  const override = nativeOverride(locationSearch(), storedOverride())
  if (override === 'web') return false
  if (!tauriInvoke()) return false
  if (override === 'native') return true
  if (failed) return false
  return nativeAvailable()
}

/** Native candidates through the Tauri command. Throws when unavailable/failed. */
export async function recognizeNative(strokes: Stroke[]): Promise<OcrCandidate[]> {
  const invoke = tauriInvoke()
  if (!invoke) throw new Error('native OCR: not running inside Tauri')
  const ink = toInk(strokes)
  if (!ink.length) return []
  const out = await invoke('ocr_native_recognize', { strokes: ink })
  return out as OcrCandidate[]
}

/**
 * One web-fallback model file, read from the shell's bundle resources by the
 * `ocr_native_model_bytes` command — the very bytes the native pipeline loads.
 * The Windows desktop build strips the web bundle's own copy of these files
 * (scripts/strip-dist-models.mjs), so onnxruntime-web picks them up here when
 * its fetch misses, and the package carries the weights once. Resolves null
 * when there is no Tauri backend to ask; rejects with the backend's reason
 * (which file, which path) when it cannot serve the request.
 */
export async function nativeModelBytes(file: string): Promise<ArrayBuffer | null> {
  const invoke = tauriInvoke()
  if (!invoke) return null
  const raw = await invoke('ocr_native_model_bytes', { file })
  if (!(raw instanceof ArrayBuffer)) throw new Error(`native OCR: ${file} did not come back as raw bytes`)
  return raw
}

/** A native failure was handled by falling back; later strokes skip the native attempt. */
export function noteNativeFailure(): void {
  if (!failed) {
    failed = true
    console.info('native OCR unavailable; staying on the onnxruntime-web path')
  }
}

export interface NativeGateResult {
  role: 'formula' | 'text'
  cues: string[]
}

let gateBroken = false // the gate command failed once: the TS gate answers this session

/**
 * The classifyInk gate through the Rust backend (`ocr_classify_ink`) — the same
 * decision the TS gate makes, computed before any model loads. Throws when
 * there is no shell, the command is missing, or the call failed once already;
 * every caller falls back to the TS gate, so none of these paths are visible
 * to the user. Recognition keeps working even when the gate command does not.
 */
export async function nativeClassify(ink: InkStroke[]): Promise<NativeGateResult> {
  const invoke = tauriInvoke()
  if (!invoke) throw new Error('native OCR: not running inside Tauri')
  if (gateBroken) throw new Error('native gate: failed earlier this session')
  try {
    const out = (await invoke('ocr_classify_ink', { strokes: ink })) as { role?: string; cues?: string[] }
    if (out?.role !== 'formula' && out?.role !== 'text') throw new Error('native gate: unexpected answer')
    return { role: out.role, cues: out.cues ?? [] }
  } catch (err) {
    gateBroken = true
    throw err
  }
}

// test hooks: pure override check, and a reset for the session caches
export { nativeOverride as _nativeOverride }
export function _resetNativeRuntimeForTests(): void {
  probed = null
  failed = false
  gateBroken = false
}

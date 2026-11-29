/**
 * Low-confidence re-decode: precision fallback + wider beam with LaTeX
 * validity reranking. Mirror of `crates/comer-native/src/robust.rs`; the
 * extended parity runner checks both sides under the same policy.
 *
 * Fast path: the INT8 pair decodes at the normal beam width. Only when that
 * read is weak (top-1 confidence under `lowConfidence`), a near tie (top-1
 * minus top-2 under `minGap`) or not well-formed LaTeX, the same image is
 * decoded again with a wider beam on the higher-precision pair (weight-only
 * INT8 with float activations: `*_w8f32.onnx`, scripts/make-w8f32-models.py)
 * when one is available, otherwise on the INT8 pair. The wide hits are
 * reranked valid-first (stable) and truncated back to the normal width.
 */
import { decodeComer, type ComerSession, type ComerTensor, type DecodeHit } from './decode.ts'
import { decodeTokens, type Vocab } from './source.ts'

export interface RobustOptions {
  /** fast-path beam width (the shipped engine has always used 2) */
  beamWidth: number
  /** beam width of the low-confidence re-decode */
  fallbackBeamWidth: number
  /** top-1 length-normalized confidence under this re-decodes */
  lowConfidence: number
  /** top-1 minus top-2 confidence under this re-decodes */
  minGap: number
  /** false = the plain fast path, exactly the pre-fallback engine */
  enabled: boolean
}

/**
 * 0.62 is the sheet's accept line; 0.12 sits above the largest decode-level
 * confidence drift measured between the two INT8 runtimes (1.04e-1), so a pair
 * that drifts apart is re-decoded on both sides.
 */
export const ROBUST_DEFAULTS: Readonly<RobustOptions> = { beamWidth: 2, fallbackBeamWidth: 4, lowConfidence: 0.62, minGap: 0.12, enabled: true }

export function fastOnly(beamWidth: number): RobustOptions {
  return { ...ROBUST_DEFAULTS, beamWidth, enabled: false }
}

export type FallbackReason = 'low' | 'tie' | 'invalid'

export interface DecodeTrace {
  /** the low-confidence re-decode ran */
  fallback: boolean
  /** ...and it ran on the higher-precision pair */
  precise: boolean
  reason: FallbackReason | null
}

/** Higher-precision pair, asked only when a read needs it (lazy load); null = not available. */
export type PreciseSessions = () => Promise<{ encoder: ComerSession; decoder: ComerSession } | null>

export const NO_TRACE: Readonly<DecodeTrace> = { fallback: false, precise: false, reason: null }

export function hitConfidence(hit: DecodeHit): number {
  return Math.exp(hit.logProb / Math.max(1, hit.ids.length))
}

/** Index just past the argument at `i` (a balanced `{…}` group or one token); -1 when none. */
function argEnd(tokens: readonly string[], i: number): number {
  if (i >= tokens.length) return -1
  const t = tokens[i]
  if (t === '{') {
    let depth = 0
    for (let j = i; j < tokens.length; j++) {
      if (tokens[j] === '{') depth++
      else if (tokens[j] === '}' && --depth === 0) return j + 1
    }
    return -1
  }
  if (t === '}' || t === '^' || t === '_') return -1
  return i + 1
}

/**
 * Structural LaTeX check on decoded tokens: balanced braces and
 * `\left`/`\right`, two arguments after `\frac`, an argument (after an
 * optional `[…]`) after `\sqrt`, an argument after `^` / `_`. Empty is not valid.
 */
export function latexValid(tokens: readonly string[]): boolean {
  if (tokens.length === 0) return false
  let depth = 0
  let lr = 0
  for (const t of tokens) {
    if (t === '{') depth++
    else if (t === '}') {
      if (--depth < 0) return false
    } else if (t === '\\left') lr++
    else if (t === '\\right') {
      if (--lr < 0) return false
    }
  }
  if (depth !== 0 || lr !== 0) return false
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '\\frac') {
      const a = argEnd(tokens, i + 1)
      if (a < 0 || argEnd(tokens, a) < 0) return false
    } else if (t === '\\sqrt') {
      let j = i + 1
      if (tokens[j] === '[') {
        while (j < tokens.length && tokens[j] !== ']') j++
        if (j >= tokens.length) return false
        j++
      }
      if (argEnd(tokens, j) < 0) return false
    } else if (t === '^' || t === '_') {
      if (argEnd(tokens, i + 1) < 0) return false
    }
  }
  return true
}

/** Does this fast-path read need the re-decode? */
export function lowConfidenceReason(hits: readonly DecodeHit[], vocab: Vocab, opts: RobustOptions): FallbackReason | null {
  const top = hits[0]
  if (!top) return null
  const c = hitConfidence(top)
  if (c < opts.lowConfidence) return 'low'
  const second = hits[1]
  if (second && c - hitConfidence(second) < opts.minGap) return 'tie'
  if (!latexValid(decodeTokens(top.ids, vocab))) return 'invalid'
  return null
}

/** Valid-first, stable: model order holds inside the valid and invalid groups. */
export function rerankValid(hits: readonly DecodeHit[], vocab: Vocab): DecodeHit[] {
  const keyed = hits.map((hit) => ({ hit, valid: latexValid(decodeTokens(hit.ids, vocab)) }))
  return [...keyed.filter((k) => k.valid), ...keyed.filter((k) => !k.valid)].map((k) => k.hit)
}

/** Fast path, then the low-confidence re-decode when the read asks for it. */
export async function decodeRobust(
  encoder: ComerSession,
  decoder: ComerSession,
  pixel: ComerTensor,
  mask: ComerTensor,
  vocab: Vocab,
  opts: RobustOptions = ROBUST_DEFAULTS,
  precise?: PreciseSessions,
): Promise<{ hits: DecodeHit[]; trace: DecodeTrace }> {
  const base = { sos: vocab.special_tokens.sos, eos: vocab.special_tokens.eos, vocabSize: vocab.vocab_size, maxSteps: 40 }
  const hits = await decodeComer(encoder, decoder, pixel, mask, { ...base, beamWidth: opts.beamWidth })
  if (!opts.enabled) return { hits, trace: { ...NO_TRACE } }
  const reason = lowConfidenceReason(hits, vocab, opts)
  if (!reason) return { hits, trace: { ...NO_TRACE } }
  // a pair that cannot load (missing file, old runtime) leaves the INT8 pair to it
  const pair = precise ? await precise().catch(() => null) : null
  const wide = await decodeComer(pair?.encoder ?? encoder, pair?.decoder ?? decoder, pixel, mask, {
    ...base,
    beamWidth: Math.max(opts.fallbackBeamWidth, opts.beamWidth),
  })
  return { hits: rerankValid(wide, vocab).slice(0, Math.max(1, opts.beamWidth)), trace: { fallback: true, precise: pair != null, reason } }
}
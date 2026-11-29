import { bindInk, findOverArrow } from './bind.ts'
import type { ComerSession, ComerTensor } from './decode.ts'
import { decodeRobust, fastOnly, type DecodeTrace, type PreciseSessions, type RobustOptions } from './robust.ts'
import { looksLikeIsolatedSigma } from '../gate.ts'
import { isInkMeaningful, preprocessStrokes, type InkStroke } from './preprocess.ts'
import { repairIsolatedSigma } from './sigma.ts'
import { decodeTokens, tokensToSource, type Vocab } from './source.ts'

export interface OcrCandidate {
  text: string
  confidence: number
  latex: string
}

/**
 * The live over-arrow sample scores about 0.48, under the sheet's 0.62 write
 * line. A read at or above this, when the ink agrees, is lifted. Weaker than
 * this stays ink.
 */
const AGREE_AT = 0.42
/**
 * A compact σ often ranks under a dropped letter at about 0.29. Shape agreement
 * can lift that. Weaker than this stays ink.
 */
const SIGMA_AT = 0.26
/** Above the sheet accept threshold (0.62), below the 0.97 cap. */
const AGREED = 0.78

/**
 * Raise confidence only when the decoder and the ink describe the same thing:
 * an over-arrow letter, a summation / integral, or a bare Greek name the sheet
 * already parses. An isolated σ can sit a little under the usual line when the
 * curl matches. Ordinary formulas (`y = 2`) and faint reads are unchanged.
 */
export function agreeConfidence(strokes: InkStroke[], text: string, model: number): number {
  if (!Number.isFinite(model) || model < 0) return 0
  const capped = Math.min(0.97, model)
  const t = text.trim()
  const isolated = t === 'sigma' && model >= SIGMA_AT && looksLikeIsolatedSigma(strokes)
  if (model < AGREE_AT && !isolated) return capped
  const arrow = /^\\vec\{[a-z]\} = \(/.test(t) && findOverArrow(strokes) != null
  const sum = /^(?:y\s*=\s*)?\\(?:sum|int)(?![A-Za-z])/.test(t)
  const greek = /^(?:sigma|pi|theta|alpha|beta|gamma|lambda|mu|phi)$/.test(t)
  if (arrow || sum || greek || isolated) return Math.max(capped, AGREED)
  return capped
}

/**
 * Low-confidence re-decode for {@link recognizeStrokes} (see robust.ts):
 * `options` defaults to the plain fast path, `precise` lazily supplies the
 * higher-precision pair, `onTrace` reports whether the re-decode ran.
 */
export interface RobustRecognize {
  options?: RobustOptions
  precise?: PreciseSessions
  onTrace?: (trace: DecodeTrace) => void
}

/**
 * Stroke points → LaTeX candidates.
 * `encoder` / `decoder` are the CoMER INT8 sessions. The web demo builds them
 * with onnxruntime-web; a native app builds them with ONNX Runtime and calls
 * this same function. Without `robust` this is the plain beam-`beamWidth`
 * fast path; with it, weak reads are re-decoded (robust.ts).
 */
export async function recognizeStrokes(
  strokes: InkStroke[],
  encoder: ComerSession,
  decoder: ComerSession,
  vocab: Vocab,
  beamWidth = 2,
  robust?: RobustRecognize,
): Promise<OcrCandidate[]> {
  if (!isInkMeaningful(strokes)) return []
  const image = preprocessStrokes(strokes)
  const pixel: ComerTensor = { type: 'float32', data: image.tensor, dims: [1, 1, image.height, image.width] }
  const mask: ComerTensor = { type: 'bool', data: image.mask, dims: [1, image.maskHeight, image.maskWidth] }
  const options = robust?.options ?? fastOnly(beamWidth)
  const { hits, trace } = await decodeRobust(encoder, decoder, pixel, mask, vocab, options, robust?.precise)
  robust?.onTrace?.(trace)
  const out: OcrCandidate[] = []
  const seen = new Set<string>()
  for (const hit of hits) {
    const decoded = decodeTokens(hit.ids, vocab)
    const latex = decoded.join(' ')
    const source = tokensToSource(decoded)
    const n = Math.max(1, hit.ids.length)
    const mean = hit.logProb / n
    const model = Math.exp(mean)
    if (!Number.isFinite(model) || model < 0.2) continue
    // A mid-or-better read of 0 / Y / u is σ only when the ink has that glyph.
    // Fainter than AGREE_AT stays the model's text, so a weak guess is not promoted.
    const repaired = model >= AGREE_AT ? repairIsolatedSigma(strokes, source) : null
    const text = repaired ?? bindInk(strokes, source)
    if (!text || seen.has(text)) continue
    seen.add(text)
    out.push({ text, confidence: agreeConfidence(strokes, text, model), latex })
  }
  out.sort((a, b) => b.confidence - a.confidence || a.text.localeCompare(b.text))
  const best = out[0]?.confidence ?? 0
  return out.filter((c, i) => i === 0 || c.confidence >= best - 0.22).slice(0, 3)
}

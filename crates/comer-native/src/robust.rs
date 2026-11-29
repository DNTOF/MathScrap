//! Low-confidence re-decode: precision fallback + wider beam with LaTeX
//! validity reranking. Port-for-port mirror of `src/ocr/comer/robust.ts`; the
//! parity runner checks both sides with the same policy.
//!
//! Fast path: the INT8 pair decodes at the normal beam width. Only when that
//! read is weak (top-1 confidence under `low_confidence`), a near tie (top-1
//! minus top-2 under `min_gap`) or not well-formed LaTeX, the same image is
//! decoded again with a wider beam on the higher-precision pair (weight-only
//! INT8, float activations: `*_w8f32.onnx`, see scripts/make-w8f32-models.py)
//! when it is available, otherwise on the INT8 pair. The wide hits are
//! reranked valid-first (stable, so model order holds inside each group) and
//! truncated back to the normal width — callers see the same shape as before.

use crate::decode::{decode_comer, DecodeHit, DecodeOptions, Session, Tensor};
use crate::source::Vocab;
use std::error::Error;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RobustOptions {
    /// fast-path beam width (the shipped engine has always used 2)
    pub beam_width: usize,
    /// beam width of the low-confidence re-decode
    pub fallback_beam_width: usize,
    /// top-1 length-normalized confidence under this re-decodes
    pub low_confidence: f64,
    /// top-1 minus top-2 confidence under this re-decodes
    pub min_gap: f64,
    /// false = the plain fast path, exactly the pre-fallback engine
    pub enabled: bool,
}

impl Default for RobustOptions {
    fn default() -> Self {
        // 0.62 is the sheet's accept line; 0.12 sits above the largest
        // decode-level confidence drift measured between the two INT8 runtimes
        // (1.04e-1), so a pair that drifts apart is re-decoded on both sides.
        RobustOptions { beam_width: 2, fallback_beam_width: 4, low_confidence: 0.62, min_gap: 0.12, enabled: true }
    }
}

impl RobustOptions {
    /// The pre-fallback engine: beam `beam_width`, never re-decodes.
    pub fn fast_only(beam_width: usize) -> Self {
        RobustOptions { beam_width, enabled: false, ..Default::default() }
    }
}

/// Why a read was re-decoded.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FallbackReason {
    Low,
    Tie,
    Invalid,
}

impl FallbackReason {
    pub fn as_str(self) -> &'static str {
        match self {
            FallbackReason::Low => "low",
            FallbackReason::Tie => "tie",
            FallbackReason::Invalid => "invalid",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
pub struct DecodeTrace {
    /// the low-confidence re-decode ran
    pub fallback: bool,
    /// ...and it ran on the higher-precision pair
    pub precise: bool,
    pub reason: Option<FallbackReason>,
}

/// Source of the higher-precision encoder/decoder pair, asked only when a read
/// needs it so an app can load the pair lazily. `None` = not available here;
/// the re-decode then runs on the INT8 pair (wider beam + rerank only).
pub trait PreciseSessions {
    fn sessions(&mut self) -> Option<(&mut dyn Session, &mut dyn Session)>;
}

/// No higher-precision pair.
pub struct NoPrecise;

impl PreciseSessions for NoPrecise {
    fn sessions(&mut self) -> Option<(&mut dyn Session, &mut dyn Session)> {
        None
    }
}

/// An already-loaded pair.
pub struct LoadedPrecise {
    pub encoder: Box<dyn Session>,
    pub decoder: Box<dyn Session>,
}

impl PreciseSessions for LoadedPrecise {
    fn sessions(&mut self) -> Option<(&mut dyn Session, &mut dyn Session)> {
        Some((self.encoder.as_mut(), self.decoder.as_mut()))
    }
}

pub fn hit_confidence(hit: &DecodeHit) -> f64 {
    (hit.log_prob / 1f64.max(hit.ids.len() as f64)).exp()
}

/// Index just past the argument starting at `i`: a balanced `{…}` group or one
/// plain token. `None` when there is no argument there.
fn arg_end(tokens: &[String], i: usize) -> Option<usize> {
    let t = tokens.get(i)?;
    match t.as_str() {
        "{" => {
            let mut depth = 0i32;
            for (j, tok) in tokens.iter().enumerate().skip(i) {
                if tok == "{" {
                    depth += 1;
                } else if tok == "}" {
                    depth -= 1;
                    if depth == 0 {
                        return Some(j + 1);
                    }
                }
            }
            None
        }
        "}" | "^" | "_" => None,
        _ => Some(i + 1),
    }
}

/// Structural LaTeX check on decoded tokens: balanced braces and
/// `\left`/`\right`, two arguments after `\frac`, an argument (after an
/// optional `[…]`) after `\sqrt`, an argument after `^` / `_`. Empty is not
/// valid.
pub fn latex_valid(tokens: &[String]) -> bool {
    if tokens.is_empty() {
        return false;
    }
    let mut depth = 0i32;
    let mut lr = 0i32;
    for t in tokens {
        match t.as_str() {
            "{" => depth += 1,
            "}" => {
                depth -= 1;
                if depth < 0 {
                    return false;
                }
            }
            "\\left" => lr += 1,
            "\\right" => {
                lr -= 1;
                if lr < 0 {
                    return false;
                }
            }
            _ => {}
        }
    }
    if depth != 0 || lr != 0 {
        return false;
    }
    for (i, t) in tokens.iter().enumerate() {
        match t.as_str() {
            "\\frac" => match arg_end(tokens, i + 1) {
                Some(a) if arg_end(tokens, a).is_some() => {}
                _ => return false,
            },
            "\\sqrt" => {
                let mut j = i + 1;
                if tokens.get(j).map(String::as_str) == Some("[") {
                    while j < tokens.len() && tokens[j] != "]" {
                        j += 1;
                    }
                    if j >= tokens.len() {
                        return false;
                    }
                    j += 1;
                }
                if arg_end(tokens, j).is_none() {
                    return false;
                }
            }
            "^" | "_" => {
                if arg_end(tokens, i + 1).is_none() {
                    return false;
                }
            }
            _ => {}
        }
    }
    true
}

/// Does this fast-path read need the re-decode?
pub fn low_confidence_reason(hits: &[DecodeHit], vocab: &Vocab, opts: &RobustOptions) -> Option<FallbackReason> {
    let top = hits.first()?;
    let c = hit_confidence(top);
    if c < opts.low_confidence {
        return Some(FallbackReason::Low);
    }
    if let Some(second) = hits.get(1) {
        if c - hit_confidence(second) < opts.min_gap {
            return Some(FallbackReason::Tie);
        }
    }
    if !latex_valid(&vocab.decode_tokens(&top.ids)) {
        return Some(FallbackReason::Invalid);
    }
    None
}

/// Valid-first, stable: model order holds inside the valid and invalid groups.
pub fn rerank_valid(hits: Vec<DecodeHit>, vocab: &Vocab) -> Vec<DecodeHit> {
    let mut keyed: Vec<(bool, DecodeHit)> = hits.into_iter().map(|h| (latex_valid(&vocab.decode_tokens(&h.ids)), h)).collect();
    keyed.sort_by_key(|(valid, _)| !*valid);
    keyed.into_iter().map(|(_, h)| h).collect()
}

/// Fast path, then the low-confidence re-decode when the read asks for it.
#[allow(clippy::too_many_arguments)]
pub fn decode_robust(
    encoder: &mut dyn Session,
    decoder: &mut dyn Session,
    precise: &mut dyn PreciseSessions,
    pixel: &Tensor,
    mask: &Tensor,
    vocab: &Vocab,
    opts: &RobustOptions,
) -> Result<(Vec<DecodeHit>, DecodeTrace), Box<dyn Error>> {
    let base = DecodeOptions { sos: vocab.special_tokens.sos, eos: vocab.special_tokens.eos, vocab_size: vocab.vocab_size, beam_width: opts.beam_width, max_steps: 40 };
    let hits = decode_comer(encoder, decoder, pixel, mask, base)?;
    if !opts.enabled {
        return Ok((hits, DecodeTrace::default()));
    }
    let Some(reason) = low_confidence_reason(&hits, vocab, opts) else {
        return Ok((hits, DecodeTrace::default()));
    };
    let wide_opts = DecodeOptions { beam_width: opts.fallback_beam_width.max(opts.beam_width), ..base };
    let (wide, on_precise) = match precise.sessions() {
        Some((enc, dec)) => (decode_comer(enc, dec, pixel, mask, wide_opts)?, true),
        None => (decode_comer(encoder, decoder, pixel, mask, wide_opts)?, false),
    };
    let mut ranked = rerank_valid(wide, vocab);
    ranked.truncate(opts.beam_width.max(1));
    Ok((ranked, DecodeTrace { fallback: true, precise: on_precise, reason: Some(reason) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn toks(s: &str) -> Vec<String> {
        s.split_whitespace().map(String::from).collect()
    }

    #[test]
    fn validity_accepts_well_formed() {
        for s in ["y = 2 ^ { y } = x", "\\frac { 1 } { 2 } + x", "\\frac 1 2", "\\sqrt { x }", "\\sqrt [ 3 ] { x }", "\\sum \\limits _ { E } \\leq 2", "x _ 1", "\\left ( x \\right )"] {
            assert!(latex_valid(&toks(s)), "{s}");
        }
    }

    #[test]
    fn validity_rejects_malformed() {
        for s in ["", "y = 2 } y = x", "{ x", "\\frac { 1 }", "\\sqrt", "\\sqrt [ 3", "x ^", "x _ }", "\\right ) x \\left (", "\\left ( x"] {
            assert!(!latex_valid(&toks(s)), "{s:?}");
        }
    }
}

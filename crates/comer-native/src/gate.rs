//! Line-for-line port of `src/ocr/gate.ts`: `classifyInk` and every helper it
//! needs (`mathCues`, `looksLikeProse`, the five cue detectors, `bounds`), so
//! the native shell can run the ink gate in Rust instead of the page. The
//! pipeline-internal `looksLikeIsolatedSigma` was already here; the rest of the
//! gate joins it unchanged.
//!
//! Parity notes (JS → Rust):
//! - JS numbers are f64 doubles; every threshold here is f64 arithmetic in the
//!   same order, so results match bit-for-bit except where noted.
//! - `Math.hypot` is implementation-approximated in ECMAScript and Rust's
//!   `f64::hypot` is too; the two can differ by an ulp or two. Only exact
//!   threshold ties could flip a branch, which fixed-seed parity inputs do not
//!   produce. (`f64::hypot` is also what the existing engine port uses.)
//! - `Math.sign(x)` returns 0 for x = ±0; Rust's `signum` does not. The one
//!   call site is guarded by `|dx| >= 1.5`, but the port keeps a JS-shaped
//!   `js_sign` so the translation cannot regress if reused elsewhere.
//! - JS comparators return a number and treat `0`, `-0` and `NaN` as falsy,
//!   falling through to the next term. The gate's two sorts replicate that in
//!   `sort_y1_then_x0` / `sort_x0`; Rust comparators must return an `Ordering`,
//!   so the fallthrough is spelled out. Coordinates are finite in every caller
//!   (JSON cannot carry NaN/Infinity), so NaN here is theoretical.
//! - JS object identity (`x !== sigma`, `big !== small`) maps to index
//!   comparisons: the elements are distinct by construction.

use crate::bind::{find_over_arrow, looks_like_sum_bars};
use crate::preprocess::{Point, Stroke};

/// `'formula' | 'text'`, the two `InkRole`s of the TS gate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum InkRole {
    Formula,
    Text,
}

impl InkRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Formula => "formula",
            Self::Text => "text",
        }
    }
}

/**
 * Round 1, before CoMER. This is a stroke-structure gate, not a reader of
 * Chinese or English. A line of letter-sized marks with no math cue stays
 * text and is not sent to the formula model. Equals, fractions, powers,
 * roots-as-superscripts, parentheses, sums, sigmas, and arrows stay formulas.
 */
pub fn classify_ink(strokes: &[Stroke]) -> InkRole {
    if looks_like_prose(strokes) {
        InkRole::Text
    } else {
        InkRole::Formula
    }
}

/// Operators and layout that mean "this is math", not a sentence.
pub fn math_cues(strokes: &[Stroke]) -> Vec<&'static str> {
    let mut cues = Vec::new();
    if find_over_arrow(strokes).is_some() {
        cues.push("arrow");
    }
    if has_equals(strokes) {
        cues.push("equals");
    }
    if has_fraction_bar(strokes) {
        cues.push("fraction");
    }
    if has_superscript(strokes) {
        cues.push("superscript");
    }
    if has_paren(strokes) {
        cues.push("paren");
    }
    if has_sum_like(strokes) || looks_like_sum_bars(strokes) {
        cues.push("sum");
    }
    if looks_like_isolated_sigma(strokes) {
        cues.push("sigma");
    }
    cues
}

/**
 * One or more lines of letter-sized marks, and none of the math cues.
 * Three marks on a baseline are enough for a short word. A second line
 * does not turn the note into a formula. This does not read the language.
 */
pub fn looks_like_prose(strokes: &[Stroke]) -> bool {
    if !math_cues(strokes).is_empty() {
        return false;
    }
    let mut boxes: Vec<Bounds> = strokes
        .iter()
        .filter(|s| s.points.len() >= 2)
        .map(|s| bounds(&s.points))
        .collect();
    boxes.sort_by(sort_y1_then_x0);
    if boxes.len() < 3 {
        return false;
    }
    let mut heights: Vec<f64> = boxes.iter().map(|b| b.h).collect();
    heights.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let med = heights[heights.len() / 2];
    if med < 8.0 {
        return false;
    }
    let mut lines: Vec<Vec<Bounds>> = Vec::new();
    for b in &boxes {
        match lines.iter_mut().find(|items| (items[0].y1 - b.y1).abs() < med * 0.55) {
            Some(row) => row.push(*b),
            None => lines.push(vec![*b]),
        }
    }
    lines.iter().any(|line| {
        let mut row = line.clone();
        row.sort_by(sort_x0);
        if row.len() < 3 {
            return false;
        }
        let similar = row.iter().all(|b| b.h > med * 0.45 && b.h < med * 2.4 && b.w < med * 2.8);
        let stepped = row.iter().enumerate().all(|(i, b)| i == 0 || b.cx > row[i - 1].cx + med * 0.15);
        let span = row[row.len() - 1].x1 - row[0].x0;
        similar && stepped && span > med * 2.0
    })
}

/**
 * Tall Σ-shaped stroke with optional limit ticks: treat as math even without "=".
 * A single tall bowl with small marks above and below on the right is the usual handwritten sum.
 * Σ alone, or Σ with at least one limit, counts as a formula cue.
 */
fn has_sum_like(strokes: &[Stroke]) -> bool {
    let boxes: Vec<Bounds> = strokes.iter().filter(|s| s.points.len() >= 4).map(|s| bounds(&s.points)).collect();
    let sigma_idx = boxes.iter().position(|b| b.h > 28f64.max(b.w * 1.35) && b.h / 1f64.max(b.w) > 1.2);
    let Some(sigma_idx) = sigma_idx else {
        return false;
    };
    let sigma = &boxes[sigma_idx];
    let others: Vec<&Bounds> = boxes.iter().enumerate().filter(|(i, _)| *i != sigma_idx).map(|(_, b)| b).collect();
    let top_right = others.iter().any(|b| b.cy < sigma.y0 + sigma.h * 0.35 && b.cx > sigma.cx - 4.0 && b.h < sigma.h * 0.55);
    let bot_right = others.iter().any(|b| b.cy > sigma.y0 + sigma.h * 0.55 && b.cx > sigma.cx - 4.0 && b.h < sigma.h * 0.55);
    others.is_empty() || top_right || bot_right
}

/**
 * One open curl whose rightmost point is an endpoint and whose leftmost point
 * sits in the bowl. That is a lowercase σ, not a tall Σ (several horizontal
 * reversals) and not a closed θ / o. Native code can read this without a DOM.
 */
pub fn looks_like_isolated_sigma(strokes: &[Stroke]) -> bool {
    let drawn: Vec<&Stroke> = strokes.iter().filter(|s| s.points.len() >= 2).collect();
    if drawn.len() != 1 {
        return false;
    }
    let pts = &drawn[0].points;
    if pts.len() < 6 {
        return false;
    }
    let b = bounds(pts);
    if b.w < 12.0 || b.h < 12.0 {
        return false;
    }
    if b.h > b.w * 1.35 && b.h > 28.0 {
        return false;
    }
    if b.w > b.h * 2.4 {
        return false;
    }
    let start = &pts[0];
    let end = &pts[pts.len() - 1];
    let chord = (end.x - start.x).hypot(end.y - start.y);
    let mut path = 0f64;
    let mut flips = 0i32;
    let mut prev = 0i32;
    for i in 1..pts.len() {
        let dx = pts[i].x - pts[i - 1].x;
        let dy = pts[i].y - pts[i - 1].y;
        path += dx.hypot(dy);
        if dx.abs() < 1.5 {
            continue;
        }
        let sign = js_sign(dx);
        if prev != 0 && sign != prev {
            flips += 1;
        }
        prev = sign;
    }
    // Σ zigzags more than once. A sigma turns from the bowl back toward its tail once.
    if flips != 1 {
        return false;
    }
    if chord < 8f64.max(b.w.min(b.h) * 0.28) {
        return false;
    }
    if path < chord * 1.55 {
        return false;
    }
    let mut right = &pts[0];
    let mut left = &pts[0];
    for p in pts {
        if p.x > right.x {
            right = p;
        }
        if p.x < left.x {
            left = p;
        }
    }
    let near = |a: &Point, c: &Point| (a.x - c.x).hypot(a.y - c.y) < 6f64.max(b.w * 0.2);
    if !near(right, start) && !near(right, end) {
        return false;
    }
    if near(left, start) || near(left, end) {
        return false;
    }
    true
}

/// `Math.sign`: 0 for ±0 and NaN, ±1 otherwise (Rust's `signum` differs on 0).
fn js_sign(x: f64) -> i32 {
    if x > 0.0 {
        1
    } else if x < 0.0 {
        -1
    } else {
        0
    }
}

fn has_equals(strokes: &[Stroke]) -> bool {
    let flats: Vec<&Stroke> = strokes
        .iter()
        .filter(|s| {
            let b = bounds(&s.points);
            b.w > 10.0 && b.h < b.w * 0.4
        })
        .collect();
    for i in 0..flats.len() {
        for j in i + 1..flats.len() {
            let a = bounds(&flats[i].points);
            let b = bounds(&flats[j].points);
            let (top, bot) = if a.cy < b.cy { (a, b) } else { (b, a) };
            let overlap = top.x1.min(bot.x1) - top.x0.max(bot.x0);
            let gap = bot.y0 - top.y1;
            let width = (top.w + bot.w) / 2.0;
            if overlap > width * 0.55 && gap > width * 0.04 && gap < width * 1.1 {
                return true;
            }
        }
    }
    false
}

fn has_fraction_bar(strokes: &[Stroke]) -> bool {
    let all_points: Vec<Point> = strokes.iter().flat_map(|s| s.points.iter().copied()).collect();
    let all = bounds(&all_points);
    strokes.iter().enumerate().any(|(i, s)| {
        let b = bounds(&s.points);
        if b.w < all.w * 0.35 || b.h > b.w * 0.35 {
            return false;
        }
        let others: Vec<Point> = strokes
            .iter()
            .enumerate()
            .filter(|(j, _)| *j != i)
            .flat_map(|(_, o)| o.points.iter().copied())
            .collect();
        if others.len() < 4 {
            return false;
        }
        let above = others.iter().any(|p| p.y < b.y0 - 4.0);
        let below = others.iter().any(|p| p.y > b.y1 + 4.0);
        above && below
    })
}

fn has_superscript(strokes: &[Stroke]) -> bool {
    let boxes: Vec<Bounds> = strokes
        .iter()
        .filter(|s| s.points.len() >= 2)
        .map(|s| bounds(&s.points))
        .collect();
    boxes.iter().enumerate().any(|(i, small)| {
        boxes.iter().enumerate().any(|(j, big)| {
            j != i && small.h < big.h * 0.62 && small.w < big.w * 0.7 && small.cy < big.y0 + big.h * 0.35 && small.cx > big.cx
        })
    })
}

fn has_paren(strokes: &[Stroke]) -> bool {
    strokes.iter().any(|s| {
        let pts = &s.points;
        if pts.len() < 4 {
            return false;
        }
        let b = bounds(pts);
        if b.h < 14f64.max(b.w * 1.5) {
            return false;
        }
        let mid = &pts[pts.len() / 2];
        let chord = (pts[0].x + pts[pts.len() - 1].x) / 2.0;
        (mid.x - chord).abs() > 3f64.max(b.w * 0.25)
    })
}

/// JS comparator `(a, b) => a.y1 - b.y1 || a.x0 - b.x0`: the first term wins
/// unless it is falsy (0, -0, NaN), then the second decides.
fn sort_y1_then_x0(a: &Bounds, b: &Bounds) -> std::cmp::Ordering {
    js_two_term(a.y1 - b.y1, a.x0 - b.x0)
}

/// JS comparator `(a, b) => a.x0 - b.x0`.
fn sort_x0(a: &Bounds, b: &Bounds) -> std::cmp::Ordering {
    (a.x0 - b.x0).partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
}

fn js_two_term(first: f64, second: f64) -> std::cmp::Ordering {
    let d = if first != 0.0 && !first.is_nan() {
        first
    } else {
        second
    };
    d.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
}

#[derive(Clone, Copy)]
struct Bounds {
    x0: f64,
    y0: f64,
    x1: f64,
    y1: f64,
    w: f64,
    h: f64,
    cx: f64,
    cy: f64,
}

/// gate.ts `bounds`: an empty point list yields the fixed 1×1 box at the
/// origin with the centre at (0, 0) — note cx/cy disagree with x0/x1 there on
/// purpose, the TS code does the same. (bind.ts has its own bounds without
/// this special case; the two must not be merged.)
fn bounds(pts: &[Point]) -> Bounds {
    let mut x0 = f64::INFINITY;
    let mut y0 = f64::INFINITY;
    let mut x1 = f64::NEG_INFINITY;
    let mut y1 = f64::NEG_INFINITY;
    for p in pts {
        x0 = x0.min(p.x);
        y0 = y0.min(p.y);
        x1 = x1.max(p.x);
        y1 = y1.max(p.y);
    }
    if !x0.is_finite() {
        return Bounds { x0: 0.0, y0: 0.0, x1: 1.0, y1: 1.0, w: 1.0, h: 1.0, cx: 0.0, cy: 0.0 };
    }
    Bounds { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2.0, cy: (y0 + y1) / 2.0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stroke(points: &[(f64, f64)]) -> Stroke {
        Stroke { points: points.iter().map(|(x, y)| Point { x: *x, y: *y }).collect(), line_width: 3.0 }
    }

    fn role(strokes: &[Stroke]) -> &'static str {
        classify_ink(strokes).as_str()
    }

    fn cues(strokes: &[Stroke]) -> Vec<&'static str> {
        math_cues(strokes)
    }

    #[test]
    fn empty_and_degenerate_ink_is_formula_like_the_ts_gate() {
        // classifyInk([]) is 'formula'; the dispatcher rejects empty ink before
        // asking the gate, but the pure function must match the TS answer.
        assert_eq!(role(&[]), "formula");
        assert!(cues(&[]).is_empty());
        assert_eq!(role(&[stroke(&[(3.0, 4.0)])]), "formula");
        assert_eq!(role(&[stroke(&[(0.0, 0.0), (40.0, 2.0)])]), "formula");
    }

    #[test]
    fn two_flat_lines_are_an_equals_cue() {
        let eq = [stroke(&[(0.0, 0.0), (30.0, 0.0)]), stroke(&[(0.0, 10.0), (30.0, 10.0)])];
        assert_eq!(cues(&eq), vec!["equals"]);
        assert_eq!(role(&eq), "formula");
    }

    #[test]
    fn three_letter_marks_on_a_line_are_prose() {
        let prose = [
            stroke(&[(0.0, 0.0), (6.0, 20.0)]),
            stroke(&[(30.0, 2.0), (36.0, 22.0)]),
            stroke(&[(60.0, 0.0), (66.0, 20.0)]),
        ];
        assert_eq!(cues(&prose), Vec::<&str>::new());
        assert_eq!(role(&prose), "text");
        // one math cue anywhere turns the same layout back into a formula
        let with_eq = [
            prose[0].clone(),
            prose[1].clone(),
            prose[2].clone(),
            stroke(&[(90.0, 40.0), (120.0, 40.0)]),
            stroke(&[(90.0, 50.0), (120.0, 50.0)]),
        ];
        assert_eq!(role(&with_eq), "formula");
    }

    #[test]
    fn fraction_bar_needs_ink_above_and_below() {
        let frac = [
            stroke(&[(0.0, -20.0), (20.0, -14.0), (10.0, -8.0)]),
            stroke(&[(0.0, 0.0), (40.0, 0.0)]),
            stroke(&[(0.0, 20.0), (12.0, 34.0), (26.0, 30.0)]),
        ];
        assert!(cues(&frac).contains(&"fraction"));
        assert_eq!(role(&frac), "formula");
        // the same bar with nothing below is no fraction
        let no_below = [frac[0].clone(), frac[1].clone()];
        assert!(!cues(&no_below).contains(&"fraction"));
    }

    #[test]
    fn small_high_right_mark_is_a_superscript() {
        let pow = [stroke(&[(0.0, 0.0), (4.0, 30.0), (10.0, 34.0), (16.0, 20.0)]), stroke(&[(22.0, 0.0), (26.0, 5.0)])];
        assert!(cues(&pow).contains(&"superscript"));
        assert_eq!(role(&pow), "formula");
    }

    #[test]
    fn a_tall_open_curve_is_a_paren() {
        let paren = stroke(&[(10.0, 0.0), (2.0, 14.0), (4.0, 30.0), (12.0, 44.0)]);
        assert!(cues(&[paren.clone()]).contains(&"paren"));
        // a shallow version falls under the height rule
        let flat = stroke(&[(0.0, 0.0), (10.0, 3.0), (20.0, 0.0)]);
        assert!(!cues(&[flat]).contains(&"paren"));
    }

    #[test]
    fn a_tall_zigzag_alone_counts_as_sum() {
        let mut pts = Vec::new();
        for i in 0..7 {
            let x = if i % 2 == 0 { 0.0 } else { 18.0 };
            pts.push((x, i as f64 * 9.0));
        }
        let zigzag = stroke(&pts);
        assert!(cues(&[zigzag]).contains(&"sum"));
    }

    #[test]
    fn an_open_curl_is_sigma_when_the_ts_gate_says_so() {
        // bowl sweeps left from the top-right mouth and the tail exits at the
        // bottom-right: the rightmost point is an endpoint, the leftmost is
        // not, and the pen turns horizontally exactly once
        let sigma = stroke(&[(16.0, 0.0), (8.0, 3.0), (0.0, 10.0), (1.0, 16.0), (2.0, 22.0), (10.0, 25.0), (18.0, 26.0)]);
        assert!(cues(&[sigma.clone()]).contains(&"sigma"));
        assert_eq!(role(&[sigma]), "formula");
    }

    #[test]
    fn bounds_empty_input_yields_the_ts_sentinel_box() {
        let b = bounds(&[]);
        assert_eq!((b.x0, b.y0, b.x1, b.y1, b.w, b.h, b.cx, b.cy), (0.0, 0.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0));
    }

    #[test]
    fn parity_with_the_ts_gate_over_the_generated_fixture_set() {
        // scripts/gate-parity.ts classifies a fixed corpus with the TS gate and
        // writes it next to this file; every case must classify identically.
        let path = concat!(env!("CARGO_MANIFEST_DIR"), "/gate-fixtures/classify-cases.json");
        let raw = std::fs::read_to_string(path).expect("classify-cases.json readable");
        #[derive(serde::Deserialize)]
        struct Expected {
            role: InkRole,
            cues: Vec<String>,
        }
        #[derive(serde::Deserialize)]
        struct Case {
            name: String,
            strokes: Vec<Stroke>,
            expected: Expected,
        }
        #[derive(serde::Deserialize)]
        struct File {
            cases: Vec<Case>,
        }
        let file: File = serde_json::from_str(&raw).expect("classify-cases.json parses");
        assert!(file.cases.len() >= 200, "expected at least 200 parity cases, got {}", file.cases.len());
        let mut mismatches = Vec::new();
        for case in &file.cases {
            let role = classify_ink(&case.strokes);
            let cues = math_cues(&case.strokes);
            let cues_match = cues.iter().map(|s| *s).collect::<Vec<_>>() == case.expected.cues;
            if role != case.expected.role || !cues_match {
                mismatches.push(format!(
                    "{}: rust=({:?}, {:?}) ts=({:?}, {:?})",
                    case.name, role, cues, case.expected.role, case.expected.cues
                ));
            }
        }
        assert!(mismatches.is_empty(), "gate parity mismatches:\n{}", mismatches.join("\n"));
    }
}

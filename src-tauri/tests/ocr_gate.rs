//! Integration test: drive the `ocr_classify_ink` command core over the same
//! shapes the TS gate classifies. Full JS↔Rust parity lives in comer-native
//! (gate-fixtures/classify-cases.json, 223 cases); this locks the command
//! surface the dispatcher talks to.

#![cfg(feature = "native-ocr")]

use comer_native::preprocess::{Point, Stroke};
use mathscrap_lib::ocr_gate::classify_at;

fn stroke(points: &[(f64, f64)]) -> Stroke {
    Stroke { points: points.iter().map(|(x, y)| Point { x: *x, y: *y }).collect(), line_width: 3.0 }
}

#[test]
fn gate_serves_the_same_verdict_the_page_expects() {
    let equals = [stroke(&[(0.0, 0.0), (30.0, 0.0)]), stroke(&[(0.0, 10.0), (30.0, 10.0)])];
    let out = classify_at(&equals);
    assert_eq!(out.role.as_str(), "formula");
    assert_eq!(out.cues, vec!["equals"]);

    let prose = [
        stroke(&[(0.0, 0.0), (6.0, 20.0)]),
        stroke(&[(30.0, 2.0), (36.0, 22.0)]),
        stroke(&[(60.0, 0.0), (66.0, 20.0)]),
    ];
    let out = classify_at(&prose);
    assert_eq!(out.role.as_str(), "text");
    assert!(out.cues.is_empty());
}

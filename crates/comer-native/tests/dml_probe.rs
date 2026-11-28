//! The DirectML fallback contract, as tests: the probe reflects this host,
//! the test switch forces the missing-DLL outcome, and — with DirectML forced
//! missing — session building still logs its CPU fallback and recognition
//! still matches the CPU baseline from the parity fixtures.
//!
//! Run: cargo test --manifest-path crates/comer-native/Cargo.toml --features ort --test dml_probe

use comer_native::dml_probe::{DirectMlProbe, FORCE_MISSING_ENV};
#[cfg(feature = "ort")]
use comer_native::dml_probe::execution_provider_log_line;

#[test]
fn probe_matches_this_host() {
    let probe = DirectMlProbe::detect_with(false);
    #[cfg(windows)]
    {
        // This host is Windows 11 with the in-box graphics stack in System32.
        assert!(probe.available(), "expected the graphics stack on this host: {probe:?}");
        assert_eq!(probe.unavailable_reason(), None);
    }
    #[cfg(not(windows))]
    {
        assert!(!probe.available(), "non-Windows has no DirectML stack: {probe:?}");
    }
}

#[test]
fn forced_missing_probe_is_unavailable() {
    let probe = DirectMlProbe::detect_with(true);
    assert!(!probe.available());
    assert!(probe.forced_missing);
    let reason = probe.unavailable_reason().expect("forced missing must give a reason");
    assert!(reason.contains(FORCE_MISSING_ENV), "reason names the switch: {reason}");
}

/// One test owns the environment switch, so nothing here races on it: every
/// other test in this file goes through `detect_with` and never reads the
/// variable, and the cached decision line is only derived in this test.
#[cfg(feature = "ort")]
#[test]
fn forced_missing_env_falls_back_to_cpu_and_recognition_matches_baseline() {
    std::env::set_var(FORCE_MISSING_ENV, "1");
    assert!(DirectMlProbe::detect().forced_missing, "the switch must force the missing-DLL outcome");

    // Session building logs the decision exactly once, naming the CPU
    // fallback and its reason — no panic, no dialog, recognition untouched.
    let line = execution_provider_log_line();
    assert!(line.contains("using CPU EP"), "log line must state the fallback: {line}");
    assert!(line.contains(FORCE_MISSING_ENV), "log line names the reason: {line}");

    // Recognition on the CPU path is unaffected: the first three parity
    // fixtures must match the top-1 baseline recorded in fixtures.json (the
    // same baseline the ort parity run checks 13/13).
    use comer_native::engine::recognize_strokes;
    use comer_native::ort_engine::OrtSession;
    use comer_native::preprocess::{Point, Stroke};
    use comer_native::source::Vocab;
    use serde::Deserialize;

    #[derive(Deserialize)]
    struct Fixture {
        name: String,
        strokes: Vec<StrokeJson>,
        text: Vec<TextCand>,
    }
    #[derive(Deserialize)]
    struct TextCand {
        text: String,
    }
    #[derive(Deserialize)]
    struct StrokeJson {
        points: Vec<PointJson>,
        #[serde(rename = "lineWidth")]
        line_width: f64,
    }
    #[derive(Deserialize)]
    struct PointJson {
        x: f64,
        y: f64,
    }
    #[derive(Deserialize)]
    struct Fixtures {
        fixtures: Vec<Fixture>,
    }

    let manifest = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let models = manifest
        .parent()
        .expect("crate lives under crates/")
        .parent()
        .expect("crates lives in the repo root")
        .join("public/models/comer");
    let fixtures: Fixtures = serde_json::from_str(
        &std::fs::read_to_string(manifest.join("fixtures/fixtures.json")).expect("fixtures.json readable"),
    )
    .expect("fixtures parse");
    assert!(fixtures.fixtures.len() >= 3, "expected the parity fixtures");

    let mut encoder = OrtSession::load(&models.join("encoder_int8.onnx")).expect("encoder session");
    let mut decoder = OrtSession::load(&models.join("decoder_int8.onnx")).expect("decoder session");
    let vocab = Vocab::load(&models.join("vocab.json")).expect("vocab");

    for fixture in fixtures.fixtures.iter().take(3) {
        let strokes: Vec<Stroke> = fixture
            .strokes
            .iter()
            .map(|s| Stroke {
                points: s.points.iter().map(|p| Point { x: p.x, y: p.y }).collect(),
                line_width: s.line_width,
            })
            .collect();
        let expected = fixture.text.first().map(|t| t.text.clone()).unwrap_or_default();
        let out = recognize_strokes(&strokes, &mut encoder, &mut decoder, &vocab, 2)
            .expect("recognition succeeds with DirectML forced missing");
        let got = out.first().map(|c| c.text.clone()).unwrap_or_default();
        assert_eq!(got, expected, "fixture '{}' top-1 must match the CPU baseline", fixture.name);
    }
}

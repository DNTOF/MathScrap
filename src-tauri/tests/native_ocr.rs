//! Integration test: drive the real `recognize_at` core of the
//! `ocr_native_recognize` Tauri command over the 13 parity fixtures, and report
//! first-call latency (model load included), steady-state latency, and process
//! peak memory. The model files come from the repo (`public/models/comer`, the
//! same bytes the bundle ships); ONNX Runtime is statically linked, so there is
//! no runtime library to locate.
//!
//! Run: cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr --test native_ocr -- --nocapture
//!
//! This exercises the same command function the Tauri IPC layer dispatches to;
//! the window/IPC hop itself is not simulated (no dev server needed).

#![cfg(feature = "native-ocr")]

use mathscrap_lib::ocr_native::{model_bytes_at, recognize_at, NativePoint, NativeStroke};
use mathscrap_lib::ocr_paths::{status_at, NativeOcrPaths};
use serde::Deserialize;
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
struct TextCand {
    #[allow(dead_code)]
    text: String,
    #[allow(dead_code)]
    confidence: f64,
}

#[derive(Deserialize)]
struct Fixture {
    name: String,
    strokes: Vec<StrokeJson>,
    #[allow(dead_code)]
    text: Vec<TextCand>,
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
struct FixtureFile {
    #[allow(dead_code)]
    runtime: String,
    fixtures: Vec<Fixture>,
}

fn to_native(strokes: &[StrokeJson]) -> Vec<NativeStroke> {
    strokes
        .iter()
        .map(|s| NativeStroke {
            points: s.points.iter().map(|p| NativePoint { x: p.x, y: p.y }).collect(),
            line_width: s.line_width,
        })
        .collect()
}

/// The repo's model directory — the same files tauri.windows.conf.json ships as
/// bundle resources.
fn paths() -> Result<NativeOcrPaths, String> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let models = manifest.parent().expect("manifest has a parent").join("public/models/comer");
    Ok(NativeOcrPaths { models_dir: models })
}

#[cfg(windows)]
fn peak_working_set_mb() -> f64 {
    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::Threading::GetCurrentProcess;
    unsafe {
        let handle: HANDLE = GetCurrentProcess();
        let mut pmc: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        pmc.cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        let ok = GetProcessMemoryInfo(handle, &mut pmc, std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32);
        if ok == 0 {
            return -1.0;
        }
        pmc.PeakWorkingSetSize as f64 / (1024.0 * 1024.0)
    }
}

#[cfg(target_os = "linux")]
fn peak_working_set_mb() -> f64 {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return -1.0;
    };
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("VmHWM:") {
            let kb: f64 = rest.split_whitespace().next().and_then(|v| v.parse().ok()).unwrap_or(-1.0);
            return if kb >= 0.0 { kb / 1024.0 } else { -1.0 };
        }
    }
    -1.0
}

#[cfg(not(any(windows, target_os = "linux")))]
fn peak_working_set_mb() -> f64 {
    -1.0 // not measured on this host
}

#[test]
fn status_reports_a_usable_install() {
    let ok = status_at(paths());
    assert!(ok.available, "expected available, reason {:?}", ok.reason);
    assert!(ok.reason.is_none());

    let broken = status_at(Ok(NativeOcrPaths { models_dir: PathBuf::from("definitely/missing") }));
    assert!(!broken.available);
    assert!(broken.reason.is_some());
}

/// The web fallback reads the bundle resources through `ocr_native_model_bytes`
/// when the packaged dist carries no model copy of its own (Windows builds
/// strip the duplicate). The command must hand out exactly the bundled files.
#[test]
fn model_bytes_serve_the_bundled_files() {
    for name in ["encoder_int8.onnx", "decoder_int8.onnx", "vocab.json"] {
        let bytes = model_bytes_at(paths(), name).unwrap_or_else(|e| panic!("{name}: {e}"));
        let on_disk = std::fs::read(paths().expect("repo models dir").models_dir.join(name)).expect("repo file readable");
        assert!(!bytes.is_empty(), "{name} came back empty");
        assert_eq!(bytes.len(), on_disk.len(), "{name} must be the repo bytes");
    }
    let vocab = model_bytes_at(paths(), "vocab.json").expect("vocab readable");
    let text = String::from_utf8(vocab).expect("vocab.json is utf8");
    assert!(text.trim_start().starts_with('{'), "vocab.json should parse as JSON");
}

#[test]
fn model_bytes_reject_unknown_names_and_missing_directories() {
    let unknown = model_bytes_at(paths(), "decoder_int8_compat.onnx").expect_err("not a bundle resource");
    assert!(unknown.contains("unknown model file"), "clear reason: {unknown}");
    let traversal = model_bytes_at(paths(), "../Cargo.toml").expect_err("path traversal is not served");
    assert!(traversal.contains("unknown model file"), "clear reason: {traversal}");
    let missing = model_bytes_at(
        Ok(NativeOcrPaths {
            models_dir: PathBuf::from("definitely/missing"),
        }),
        "vocab.json",
    )
    .expect_err("the directory does not exist");
    assert!(missing.contains("models/comer/vocab.json"), "names the missing path: {missing}");
}

#[test]
fn all_fixtures_match_the_web_baseline() {
    let manifest = env!("CARGO_MANIFEST_DIR");
    let fixtures_path = format!("{manifest}/../crates/comer-native/fixtures/fixtures.json");
    let raw = std::fs::read_to_string(&fixtures_path).expect("fixtures.json readable");
    let file: FixtureFile = serde_json::from_str(&raw).expect("fixtures parse");
    assert_eq!(file.fixtures.len(), 13, "expected the 13 parity fixtures");

    let mut first_call: Option<Duration> = None;
    let mut per_fixture: Vec<(String, Duration)> = Vec::new();
    let mut top1_mismatch: Vec<String> = Vec::new();

    for fixture in &file.fixtures {
        let strokes = to_native(&fixture.strokes);
        let expected = fixture.text.first().map(|t| t.text.clone()).unwrap_or_default();
        let t0 = Instant::now();
        let out = recognize_at(paths(), strokes).expect("command succeeds");
        let elapsed = t0.elapsed();
        if first_call.is_none() {
            first_call = Some(elapsed); // includes one-time model load + ORT init
        }
        let got = out.first().map(|c| c.text.clone()).unwrap_or_default();
        if got != expected {
            top1_mismatch.push(format!("{}: got '{got}' want '{expected}'", fixture.name));
        }
        per_fixture.push((fixture.name.clone(), elapsed));
        assert!(
            out.iter().all(|c| !c.text.is_empty() && c.confidence.is_finite()),
            "{} produced an empty/NaN candidate",
            fixture.name
        );
    }

    assert!(top1_mismatch.is_empty(), "top-1 text diverged: {:?}", top1_mismatch);

    // steady-state: second pass over the same fixtures (sessions warm)
    let mut warm: Vec<Duration> = Vec::new();
    for fixture in &file.fixtures {
        let strokes = to_native(&fixture.strokes);
        let t0 = Instant::now();
        let _ = recognize_at(paths(), strokes).expect("warm call succeeds");
        warm.push(t0.elapsed());
    }

    let load_estimate = first_call.unwrap().as_secs_f64() * 1000.0 - warm.iter().map(|d| d.as_secs_f64() * 1000.0).sum::<f64>() / warm.len() as f64;
    let warm_min = warm.iter().min().unwrap().as_secs_f64() * 1000.0;
    let warm_avg = warm.iter().map(|d| d.as_secs_f64() * 1000.0).sum::<f64>() / warm.len() as f64;
    println!("\nnative ocr_native_recognize over {} fixtures:", file.fixtures.len());
    println!("  first call (model load + recognize): {:.1} ms", first_call.unwrap().as_secs_f64() * 1000.0);
    println!("  derived one-time load ≈ {load_estimate:.1} ms (first − warm avg)");
    println!("  warm calls: min {warm_min:.1} ms / avg {warm_avg:.1} ms");
    for (name, d) in &per_fixture {
        println!("    {name:<14} first {:.1} ms", d.as_secs_f64() * 1000.0);
    }
    let peak = peak_working_set_mb();
    if peak >= 0.0 {
        println!("  process peak working set: {peak:.1} MB");
    } else {
        println!("  process peak working set: not measured on this host");
    }
    assert!(first_call.unwrap().as_millis() < 10_000, "first call should stay well under 10 s");
}

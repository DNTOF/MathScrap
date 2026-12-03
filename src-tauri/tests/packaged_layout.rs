//! Windowless probe for a packaged Windows (or, since R6, Linux .deb) layout: point `MATHSCRAP_PACKAGED_DIR`
//! at a directory holding an extracted NSIS install or portable zip
//! (`mathscrap.exe` beside `models/comer/`), and this probe verifies the real
//! bundle-resource resolution plus a real fixture recognition inside it —
//! no installer run, no registry writes, no window.
//!
//! How the resolution is exercised for real: on Windows tauri's
//! `resource_dir()` is the directory of the running executable, so the probe
//! copies its own binary into the layout root and re-executes it there under
//! tauri's mock runtime (tauri "test" feature, dev-dependency only). The inner
//! run then goes through the same `NativeOcrPaths::resolve` the Tauri commands
//! use, and from there through `status_at`, `model_bytes_at` and one real
//! `recognize_at` fixture against the extracted model bytes.
//!
//! Run:
//!   cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr --test packaged_layout
//! with MATHSCRAP_PACKAGED_DIR set; without it the probe prints how to use it
//! and exits 0.

#[cfg(not(feature = "native-ocr"))]
fn main() {
    println!("packaged-layout probe: built without native-ocr; nothing to probe");
}

#[cfg(feature = "native-ocr")]
fn main() {
    probe::run()
}

#[cfg(feature = "native-ocr")]
mod probe {
    use mathscrap_lib::ocr_native::{model_bytes_at, recognize_at, NativePoint, NativeStroke};
    use mathscrap_lib::ocr_paths::{status_at, NativeOcrPaths};
    use serde::Deserialize;
    use std::path::{Path, PathBuf};
    use std::process::Command;

    const ROOT_ENV: &str = "MATHSCRAP_PACKAGED_DIR";
    const INNER_ENV: &str = "MATHSCRAP_LAYOUT_PROBE_INNER";
    const MODEL_FILES: [&str; 5] = ["encoder_int8.onnx", "decoder_int8.onnx", "vocab.json", "encoder_w8f32.onnx", "decoder_w8f32.onnx"];

    pub fn run() {
        let root = match std::env::var_os(ROOT_ENV) {
            Some(value) => PathBuf::from(value),
            None => {
                println!("packaged-layout probe skipped: {ROOT_ENV} is not set.");
                println!("  extract a package (7-Zip handles both the NSIS setup.exe and the portable zip)");
                println!("  and point {ROOT_ENV} at the extracted root, then run:");
                println!("    cargo test --manifest-path src-tauri/Cargo.toml --features native-ocr --test packaged_layout");
                return;
            }
        };
        if !root.is_dir() {
            eprintln!("packaged-layout probe FAILED: {ROOT_ENV}={root:?} is not a directory");
            std::process::exit(1);
        }
        // Compare like with like: tauri resolves resource_dir from the
        // canonicalized exe path (`\\?\C:\…`), while the env var may arrive as
        // an MSYS-style `C:/Users/…` short path.
        let root = std::fs::canonicalize(&root).unwrap_or(root);

        if std::env::var_os(INNER_ENV).is_some() {
            std::process::exit(probe_inside(&root));
        }

        // Outer run: stage this probe binary where the running app would sit and
        // re-execute it there. On Windows that is the layout root (it is both
        // `resource_dir()` and the exe-dir fallback). On Linux a .deb keeps the
        // executable in `usr/bin` and resolves resources through
        // `../lib/<productName>`; tauri's mock runtime names the package `test`,
        // so a throw-away `usr/lib/test -> MathScrap` link stands in for it and
        // is removed again afterwards. Extract the .deb with `dpkg-deb -x`.
        let self_exe = std::env::current_exe().expect("probe binary path");
        let exe_name = format!("ocr-layout-probe{}", std::env::consts::EXE_SUFFIX);
        #[cfg(target_os = "linux")]
        let (staged, link) = {
            let bin_dir = root.join("usr/bin");
            let lib_dir = root.join("usr/lib");
            if !bin_dir.is_dir() || !lib_dir.join("MathScrap").is_dir() {
                eprintln!("packaged-layout probe FAILED: {root:?} is not an extracted .deb (need usr/bin and usr/lib/MathScrap)");
                std::process::exit(1);
            }
            let link = lib_dir.join("test");
            if !link.exists() {
                std::os::unix::fs::symlink("MathScrap", &link).expect("creating the mock-runtime resource link");
            }
            (bin_dir.join(&exe_name), link)
        };
        #[cfg(not(target_os = "linux"))]
        let staged = root.join(&exe_name);
        std::fs::copy(&self_exe, &staged).unwrap_or_else(|e| panic!("staging the probe into the layout: {e}"));
        let output = Command::new(&staged).env(INNER_ENV, "1").env(ROOT_ENV, &root).output().expect("running the staged probe");
        let _ = std::fs::remove_file(&staged);
        #[cfg(target_os = "linux")]
        let _ = std::fs::remove_file(&link);
        print!("{}", String::from_utf8_lossy(&output.stdout));
        eprint!("{}", String::from_utf8_lossy(&output.stderr));
        if !output.status.success() {
            eprintln!("packaged-layout probe FAILED inside the layout (exit {:?})", output.status.code());
            std::process::exit(1);
        }
        println!("packaged-layout probe ok: real resolve + status + model bytes + fixture recognition inside the extracted layout");
    }

    /// Inner run: this binary now sits in the layout root, exactly where the
    /// portable zip puts `mathscrap.exe`.
    fn probe_inside(root: &Path) -> i32 {
        let app = tauri::test::mock_app();
        let paths = match NativeOcrPaths::resolve(app.handle()) {
            Ok(paths) => paths,
            Err(e) => {
                eprintln!("resolve FAILED: {e}");
                return 1;
            }
        };
        if !paths.models_dir.starts_with(root) {
            eprintln!("resolve FAILED: {:?} is outside the layout root {:?}", paths.models_dir, root);
            return 1;
        }
        println!("resolved models dir: {}", paths.models_dir.display());

        let status = status_at(Ok(NativeOcrPaths { models_dir: paths.models_dir.clone() }));
        if !status.available {
            eprintln!("status FAILED: {:?}", status.reason);
            return 1;
        }
        println!("status: available (all model files found in the layout)");

        for name in MODEL_FILES {
            let served = match model_bytes_at(Ok(NativeOcrPaths { models_dir: paths.models_dir.clone() }), name) {
                Ok(bytes) => bytes,
                Err(e) => {
                    eprintln!("model_bytes({name}) FAILED: {e}");
                    return 1;
                }
            };
            let on_disk = std::fs::read(paths.models_dir.join(name)).expect("extracted model file readable");
            if served != on_disk {
                eprintln!("model_bytes({name}) FAILED: bytes differ from the extracted file");
                return 1;
            }
        }
        println!("model_bytes: all five files round-trip byte-for-byte from the extracted resources");
        if model_bytes_at(Ok(NativeOcrPaths { models_dir: paths.models_dir.clone() }), "decoder_int8_compat.onnx").is_ok() {
            eprintln!("model_bytes FAILED: a non-bundle name was served (allowlist broken)");
            return 1;
        }

        let fixtures_path = format!("{}/../crates/comer-native/fixtures/fixtures.json", env!("CARGO_MANIFEST_DIR"));
        let raw = std::fs::read_to_string(&fixtures_path).expect("fixtures.json readable");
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
        struct FixtureFile {
            fixtures: Vec<Fixture>,
        }
        let file: FixtureFile = serde_json::from_str(&raw).expect("fixtures parse");
        let fixture = file.fixtures.first().expect("at least one fixture");
        let strokes: Vec<NativeStroke> = fixture
            .strokes
            .iter()
            .map(|s| NativeStroke {
                points: s.points.iter().map(|p| NativePoint { x: p.x, y: p.y }).collect(),
                line_width: s.line_width,
            })
            .collect();
        let expected = fixture.text.first().map(|t| t.text.clone()).unwrap_or_default();
        let got = match recognize_at(Ok(NativeOcrPaths { models_dir: paths.models_dir.clone() }), strokes) {
            Ok(candidates) => candidates.first().map(|c| c.text.clone()).unwrap_or_default(),
            Err(e) => {
                eprintln!("recognize FAILED on fixture '{}': {e}", fixture.name);
                return 1;
            }
        };
        if got != expected {
            eprintln!("recognize FAILED on fixture '{}': got '{got}', want '{expected}'", fixture.name);
            return 1;
        }
        println!("recognize: fixture '{}' → '{got}' — real inference on the extracted model bytes", fixture.name);
        0
    }
}

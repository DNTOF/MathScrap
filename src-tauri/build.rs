fn main() {
    stage_native_ocr();
    tauri_build::build();
}

/// `native-ocr` shells: the INT8 model files are staged next to the compiled
/// binaries, so `tauri dev`, plain cargo runs and the integration tests find
/// them by executable-relative lookup — the same layout the installed bundle
/// uses (declared in tauri.windows.conf.json; the ONNX Runtime itself is
/// statically linked by ort's Windows prebuilt, so there is no runtime library
/// to ship). Builds without the feature are untouched, which keeps iOS, Android
/// and the web bundle as they were.
fn stage_native_ocr() {
    if std::env::var("CARGO_FEATURE_NATIVE_OCR").is_err() {
        return;
    }
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    // .../target/<profile>/build/mathscrap-<hash>/out → .../target/<profile>
    let profile_dir = out_dir
        .ancestors()
        .nth(3)
        .expect("OUT_DIR sits under the profile directory")
        .to_path_buf();

    let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let src = manifest.parent().expect("manifest has a parent").join("public/models/comer");
    let dest = profile_dir.join("models/comer");
    for name in ["encoder_int8.onnx", "decoder_int8.onnx", "vocab.json"] {
        println!("cargo:rerun-if-changed={}", src.join(name).display());
        stale_copy(&src.join(name), &dest.join(name)).unwrap_or_else(|e| panic!("staging models/comer/{name}: {e}"));
    }
}

/// Copy only when the destination is missing or changed size, so local
/// rebuilds stay incremental.
fn stale_copy(from: &std::path::Path, to: &std::path::Path) -> std::io::Result<()> {
    let needs_copy = match std::fs::metadata(to) {
        Ok(dest) => dest.len() != std::fs::metadata(from)?.len(),
        Err(_) => true,
    };
    if needs_copy {
        if let Some(parent) = to.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(from, to)?;
    }
    Ok(())
}

fn main() {
    stage_native_ocr();
    align_android_pages();
    embed_test_manifest();
    delay_load_graphics_stack();
    tauri_build::build();
}

/// `native-ocr` shells: the INT8 model files are staged next to the compiled
/// binaries, so `tauri dev`, plain cargo runs and the integration tests find
/// them by executable-relative lookup — the same layout the installed bundle
/// uses (declared in `tauri.{windows,linux,macos}.conf.json`; ONNX Runtime is
/// statically linked by ort's desktop prebuilts, so there is no runtime library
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
    for name in ["encoder_int8.onnx", "decoder_int8.onnx", "vocab.json", "encoder_w8f32.onnx", "decoder_w8f32.onnx"] {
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

/// Tauri embeds the application manifest (comctl32 v6 dependency) into the
/// packaged binaries only — tauri_winres compiles it into the main .exe's
/// resources. Integration tests link the same tauri/muda windowing code, and
/// muda binds comctl32!TaskDialogIndirect statically; the in-box comctl32.dll
/// is v5.82 and does not export it, so a test binary without the v6 activation
/// context dies at load with STATUS_ENTRYPOINT_NOT_FOUND (found by the
/// packaged-layout probe, tests/packaged_layout.rs). Embedding the same
/// dependency into test targets keeps them loadable; packaged binaries are
/// untouched.
fn embed_test_manifest() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc")
    {
        return;
    }
    const MANIFEST: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <dependency>
    <dependentAssembly>
      <assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*" />
    </dependentAssembly>
  </dependency>
</assembly>
"#;
    let out_dir = std::path::PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    let path = out_dir.join("test-comctl32-v6.manifest");
    std::fs::write(&path, MANIFEST).expect("write test manifest");
    println!("cargo:rustc-link-arg-tests=/MANIFEST:EMBED");
    println!("cargo:rustc-link-arg-tests=/MANIFESTINPUT:{}", path.display());
}

/// ort's Windows static prebuilt compiles the DirectML execution provider into
/// the binary, so mathscrap.exe imports DirectML.dll — plus d3d12.dll, dxgi.dll
/// and dxcore.dll from the provider's graphics stack — as NORMAL imports: the
/// loader resolves them at process start, and a machine where any of them is
/// missing or exports different ordinals dies with STATUS_ENTRYPOINT_NOT_FOUND
/// before main() (found by the R3 round; the package ships none of them).
/// Inference here is CPU-only — no execution provider is ever registered
/// (crates/comer-native/src/ort_engine.rs builds sessions with ort's default
/// builder) — so none of those DLLs is ever called at runtime. Make the loader
/// agree: /DELAYLOAD turns their imports into delay-load thunks resolved on
/// first use, which the CPU path never reaches. Bin targets only, so the
/// comer-native CLI and the test binaries keep their own linking; the mcp
/// sidecar bin gets the flags too and is unaffected (it has no such imports).
fn delay_load_graphics_stack() {
    if std::env::var("CARGO_FEATURE_NATIVE_OCR").is_err() {
        return;
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows")
        || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc")
    {
        return;
    }
    // Spellings match the import table exactly — /DELAYLOAD matches by the
    // name recorded there.
    for dll in ["DirectML.dll", "d3d12.dll", "dxgi.dll", "dxcore.dll"] {
        println!("cargo:rustc-link-arg-bins=/DELAYLOAD:{dll}");
    }
    // delayimp.lib supplies the delay-load helper the thunks call; found via
    // the LIB path rustc sets up for the Windows SDK.
    println!("cargo:rustc-link-arg-bins=delayimp.lib");
}

/// Android 15+ devices may run with 16 KB memory pages, and Google Play requires
/// 16 KB-aligned native libraries for apps targeting Android 15+. NDK r27's
/// linker still defaults to 4 KB segment alignment (r28+ defaults to 16 KB), so
/// ask for it explicitly; the cdylib (`libmathscrap_lib.so`) is the only native
/// library of ours that ends up in the APK. A no-op on every other target.
fn align_android_pages() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-cdylib-link-arg=-Wl,-z,max-page-size=16384");
    }
}

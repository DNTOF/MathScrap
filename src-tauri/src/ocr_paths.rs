//! Resource layout of the native CoMER pipeline: where `models/comer` is
//! looked up and whether an install can run it.
//!
//! Deliberately free of the `native-ocr` feature and of the Tauri runtime:
//! these resolution rules are what the installed bundle (bundle resources),
//! the portable zip (files beside the executable) and `tauri dev` (a
//! build-script staged copy beside the executable) must all agree on, so they
//! compile and are tested in every configuration — `cargo test` with and
//! without the feature, against temporary directories, never loading a real
//! model.

use serde::Serialize;
use std::path::PathBuf;

pub(crate) const ENCODER_ONNX: &str = "encoder_int8.onnx";
pub(crate) const DECODER_ONNX: &str = "decoder_int8.onnx";
pub(crate) const VOCAB_JSON: &str = "vocab.json";
/// Higher-precision pair for the low-confidence re-decode (weight-only INT8,
/// float activations; scripts/make-w8f32-models.py). Optional: without them
/// the re-decode runs on the INT8 pair.
#[cfg_attr(not(feature = "native-ocr"), allow(dead_code))]
pub(crate) const PRECISE_ENCODER_ONNX: &str = "encoder_w8f32.onnx";
#[cfg_attr(not(feature = "native-ocr"), allow(dead_code))]
pub(crate) const PRECISE_DECODER_ONNX: &str = "decoder_w8f32.onnx";

pub(crate) const MODEL_DIR: &str = "models/comer";
/// Matches `productName` in `tauri.conf.json`, used by Linux deb/AppImage
/// resource paths (`usr/lib/<productName>`).
pub const PRODUCT_NAME: &str = "MathScrap";

/// The three files the native pipeline cannot start without.
pub(crate) const REQUIRED_FILES: [&str; 3] = [ENCODER_ONNX, DECODER_ONNX, VOCAB_JSON];

/// Everything `tauri.{windows,linux,macos}.conf.json` ships as bundle
/// resources — the required three plus the optional higher-precision pair —
/// and all the model-bytes command is allowed to serve.
#[cfg_attr(not(feature = "native-ocr"), allow(dead_code))]
pub(crate) const MODEL_FILES: [&str; 5] = [ENCODER_ONNX, DECODER_ONNX, VOCAB_JSON, PRECISE_ENCODER_ONNX, PRECISE_DECODER_ONNX];

/// Runtime target OS used to expand platform-specific bundle resource roots.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TargetPlatform {
    Windows,
    Linux,
    MacOS,
    Android,
    Ios,
}

impl TargetPlatform {
    pub const fn current() -> Self {
        if cfg!(target_os = "windows") {
            Self::Windows
        } else if cfg!(target_os = "macos") {
            Self::MacOS
        } else if cfg!(target_os = "android") {
            Self::Android
        } else if cfg!(target_os = "ios") {
            Self::Ios
        } else {
            Self::Linux
        }
    }
}

/// Command answer for `ocr_native_available`: `available` mirrors whether the
/// pipeline could start from here, `reason` names the missing piece when it
/// could not.
#[derive(Serialize)]
pub struct NativeOcrStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Where the model files live for this run.
#[derive(Debug)]
pub struct NativeOcrPaths {
    pub models_dir: PathBuf,
}

/// Pure core of `NativeOcrPaths::resolve`: the first probe root holding a
/// `models/comer` directory wins; none of them reads as `models/comer not
/// found in the bundle`, the reason `ocr_native_available` reports for a
/// broken install.
pub fn resolve_roots(dirs: &[PathBuf]) -> Result<NativeOcrPaths, String> {
    let models_dir = find_dir(dirs, MODEL_DIR).ok_or_else(|| format!("{MODEL_DIR} not found in the bundle"))?;
    Ok(NativeOcrPaths { models_dir })
}

/// Probe roots in resolve order: bundle resources first (installed app), then
/// the directory holding the executable — `tauri dev` and plain cargo runs get
/// the same files staged there by the build script. `None` roots are dropped,
/// so a shell without one of them still probes the other side.
pub fn candidate_roots(resource_dir: Option<PathBuf>, exe_dir: Option<PathBuf>) -> Vec<PathBuf> {
    [resource_dir, exe_dir].into_iter().flatten().collect()
}

fn push_unique(out: &mut Vec<PathBuf>, candidate: Option<PathBuf>) {
    if let Some(path) = candidate {
        if !out.contains(&path) {
            out.push(path);
        }
    }
}

/// Platform-aware probe roots in priority order (deduplicated):
/// - All platforms try Tauri's `resource_dir()` first (installed bundle or
///   dev/test target dir; Android/iOS resource dirs land here).
/// - Linux adds AppImage (`$APPDIR/usr/lib/MathScrap`), deb/rpm relative to the
///   executable (`<exe>/../lib/MathScrap` and `/usr/lib/MathScrap`), then `exe_dir`.
/// - macOS adds `<exe>/../Resources` (`.app/Contents/Resources`) then `exe_dir`.
/// - iOS adds `<exe>/assets` then `exe_dir`.
/// - Windows and Android keep `resource_dir` then `exe_dir`.
pub fn candidate_roots_for(
    platform: TargetPlatform,
    resource_dir: Option<PathBuf>,
    exe_dir: Option<PathBuf>,
    appdir: Option<PathBuf>,
) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    push_unique(&mut roots, resource_dir);
    match platform {
        TargetPlatform::Linux => {
            push_unique(&mut roots, appdir.map(|d| d.join("usr/lib").join(PRODUCT_NAME)));
            push_unique(
                &mut roots,
                exe_dir.as_ref().and_then(|d| d.parent()).map(|p| p.join("lib").join(PRODUCT_NAME)),
            );
            push_unique(&mut roots, Some(PathBuf::from("/usr/lib").join(PRODUCT_NAME)));
            push_unique(&mut roots, exe_dir);
        }
        TargetPlatform::MacOS => {
            push_unique(&mut roots, exe_dir.as_ref().and_then(|d| d.parent()).map(|p| p.join("Resources")));
            push_unique(&mut roots, exe_dir);
        }
        TargetPlatform::Ios => {
            push_unique(&mut roots, exe_dir.as_ref().map(|d| d.join("assets")));
            push_unique(&mut roots, exe_dir);
        }
        TargetPlatform::Windows | TargetPlatform::Android => {
            push_unique(&mut roots, exe_dir);
        }
    }
    roots
}

fn find_dir(dirs: &[PathBuf], rel: &str) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(rel)).find(|p| p.is_dir())
}

fn missing_piece(paths: &NativeOcrPaths) -> Option<String> {
    for name in REQUIRED_FILES {
        if !paths.models_dir.join(name).is_file() {
            return Some(format!("{MODEL_DIR}/{name} not found"));
        }
    }
    None
}

/// Core of the `ocr_native_available` command: does this lookup end in a
/// directory holding all three model files? A file check only — no pipeline is
/// built here, so an unusable install costs one cheap call, never a session.
pub fn status_at(paths: Result<NativeOcrPaths, String>) -> NativeOcrStatus {
    let unavailable = |reason: String| NativeOcrStatus { available: false, reason: Some(reason) };
    let paths = match paths {
        Ok(p) => p,
        Err(e) => return unavailable(e),
    };
    match missing_piece(&paths) {
        Some(m) => unavailable(m),
        None => NativeOcrStatus { available: true, reason: None },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use std::time::{SystemTime, UNIX_EPOCH};

    const ALL: [&str; 3] = [ENCODER_ONNX, DECODER_ONNX, VOCAB_JSON];

    /// A fresh scratch directory; the name carries the caller's tag, the
    /// process id and a timestamp so parallel tests and re-runs never collide.
    fn scratch(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock set").as_nanos();
        let dir = std::env::temp_dir().join(format!("mathscrap-ocr-paths-{tag}-{}-{nanos}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir created");
        dir
    }

    /// Lay out `<root>/models/comer` with the named files; placeholder bytes —
    /// resolution is a file-existence check, never a model load.
    fn stage_models(root: &Path, names: &[&str]) -> PathBuf {
        let dir = root.join(MODEL_DIR);
        std::fs::create_dir_all(&dir).expect("models/comer created");
        for name in names {
            std::fs::write(dir.join(name), "placeholder").expect("model placeholder written");
        }
        dir
    }

    /// (a) Installed layout: `<resource_dir>/models/comer` with all three
    /// files resolves and reads available.
    #[test]
    fn installed_layout_resolves_through_bundle_resources() {
        let root = scratch("installed");
        let models = stage_models(&root, &ALL);
        let paths = resolve_roots(&candidate_roots(Some(root.clone()), None)).expect("resource side resolves");
        assert_eq!(paths.models_dir, models);
        let ok = status_at(Ok(paths));
        assert!(ok.available, "expected available, reason {:?}", ok.reason);
        assert!(ok.reason.is_none());
        let _ = std::fs::remove_dir_all(&root);
    }

    /// (b) Portable zip layout: `models/comer` beside the executable resolves.
    #[test]
    fn portable_layout_resolves_beside_the_executable() {
        let root = scratch("portable");
        let models = stage_models(&root, &ALL);
        let paths = resolve_roots(&candidate_roots(None, Some(root.clone()))).expect("executable side resolves");
        assert_eq!(paths.models_dir, models);
        assert!(status_at(Ok(paths)).available);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// (c) Both roots staged: the bundle-resource side wins, because the probe
    /// order is resources first, executable second.
    #[test]
    fn bundle_resources_win_over_the_executable_dir() {
        let resource = scratch("installed-both");
        let exe = scratch("portable-both");
        let expected = stage_models(&resource, &ALL);
        stage_models(&exe, &ALL);
        assert_eq!(
            candidate_roots(Some(resource.clone()), Some(exe.clone())),
            [resource.clone(), exe.clone()],
            "probe order is resources first, executable second"
        );
        let paths = resolve_roots(&candidate_roots(Some(resource.clone()), Some(exe.clone()))).expect("resource side wins");
        assert_eq!(paths.models_dir, expected);
        let _ = std::fs::remove_dir_all(&resource);
        let _ = std::fs::remove_dir_all(&exe);
    }

    /// (d) Any one of the three files missing reads unavailable, with a reason
    /// naming the piece that is gone.
    #[test]
    fn a_missing_model_file_reads_unavailable_and_names_it() {
        for name in ALL {
            let root = scratch("missing-file");
            let present: Vec<&str> = ALL.into_iter().filter(|n| *n != name).collect();
            let models = stage_models(&root, &present);
            let status = status_at(Ok(NativeOcrPaths { models_dir: models }));
            assert!(!status.available, "{name} missing should read unavailable");
            let reason = status.reason.expect("reason names the missing piece");
            assert!(reason.contains(name), "reason should name {name}, got: {reason}");
            assert!(reason.contains(MODEL_DIR), "reason should name {MODEL_DIR}, got: {reason}");
            let _ = std::fs::remove_dir_all(&root);
        }
    }

    /// (d) Nothing in the directory at all: the first checked file is named.
    #[test]
    fn an_empty_model_dir_names_the_first_missing_file() {
        let root = scratch("empty-dir");
        let models = stage_models(&root, &[]);
        let status = status_at(Ok(NativeOcrPaths { models_dir: models }));
        assert!(!status.available);
        assert!(status.reason.expect("reason present").contains(ENCODER_ONNX));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// (e) Chinese characters and spaces along the path: resolution and the
    /// missing-file reason still work.
    #[test]
    fn paths_with_unicode_and_spaces_resolve() {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock set").as_nanos();
        let root = std::env::temp_dir().join(format!("MathScrap 测试 目录 {nanos}"));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("unicode scratch dir created");
        let models = stage_models(&root, &ALL);
        let paths = resolve_roots(&candidate_roots(Some(root.clone()), None)).expect("unicode path resolves");
        assert_eq!(paths.models_dir, models);
        std::fs::remove_file(models.join(DECODER_ONNX)).expect("decoder placeholder removed");
        let status = status_at(Ok(paths));
        assert!(!status.available);
        assert!(status.reason.expect("reason present").contains(DECODER_ONNX));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// (f) No candidate holds a `models/comer` directory: the bundle reason is
    /// returned and surfaced through `status_at` unchanged.
    #[test]
    fn a_missing_model_dir_reads_the_bundle_reason() {
        let nowhere = std::env::temp_dir().join("mathscrap-ocr-paths-nowhere-does-not-exist");
        let cases: [&[PathBuf]; 2] = [&[], &[nowhere]];
        for dirs in cases {
            let err = resolve_roots(dirs).expect_err("no models/comer anywhere");
            assert_eq!(err, format!("{MODEL_DIR} not found in the bundle"));
            let status = status_at(resolve_roots(dirs));
            assert!(!status.available);
            assert_eq!(status.reason.as_deref(), Some("models/comer not found in the bundle"));
        }
    }

    /// (f) A `models/comer` that is a file, not a directory, is not a model
    /// directory — and the probe falls through to the executable side, also
    /// when the resource root merely lacks the directory.
    #[test]
    fn a_resource_root_without_models_falls_through() {
        let broken = scratch("comer-is-file");
        std::fs::create_dir_all(broken.join("models")).expect("models dir created");
        std::fs::write(broken.join("models").join("comer"), "not a directory").expect("comer file written");
        assert!(
            resolve_roots(&candidate_roots(Some(broken.clone()), None)).is_err(),
            "a file is not a models/comer directory"
        );
        let empty = scratch("resource-empty");
        let exe = scratch("fallthrough");
        let expected = stage_models(&exe, &ALL);
        for resource in [&broken, &empty] {
            let paths = resolve_roots(&candidate_roots(Some(resource.clone()), Some(exe.clone())))
                .expect("falls through to the executable side");
            assert_eq!(paths.models_dir, expected);
        }
        let _ = std::fs::remove_dir_all(&broken);
        let _ = std::fs::remove_dir_all(&empty);
        let _ = std::fs::remove_dir_all(&exe);
    }

    #[test]
    fn linux_deb_layout_resolves_lib_dir_with_and_without_resource_dir() {
        let root = scratch("linux-deb");
        let bin_dir = root.join("usr/bin");
        let lib_dir = root.join("usr/lib").join(PRODUCT_NAME);
        std::fs::create_dir_all(&bin_dir).unwrap();
        let expected = stage_models(&lib_dir, &ALL);

        let via_resource = candidate_roots_for(TargetPlatform::Linux, Some(lib_dir.clone()), Some(bin_dir.clone()), None);
        assert_eq!(via_resource.first(), Some(&lib_dir));
        assert_eq!(resolve_roots(&via_resource).unwrap().models_dir, expected);

        // Even if resource_dir() was absent, <exe>/../lib/MathScrap resolves.
        let via_exe_parent = candidate_roots_for(TargetPlatform::Linux, None, Some(bin_dir), None);
        assert_eq!(resolve_roots(&via_exe_parent).unwrap().models_dir, expected);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn linux_appimage_layout_resolves_via_appdir() {
        let appdir = scratch("linux-appimage");
        let lib_dir = appdir.join("usr/lib").join(PRODUCT_NAME);
        let expected = stage_models(&lib_dir, &ALL);

        let roots = candidate_roots_for(TargetPlatform::Linux, None, None, Some(appdir.clone()));
        assert_eq!(roots.first(), Some(&lib_dir));
        assert_eq!(resolve_roots(&roots).unwrap().models_dir, expected);
        let _ = std::fs::remove_dir_all(&appdir);
    }

    #[test]
    fn macos_app_bundle_resolves_contents_resources() {
        let bundle = scratch("macos-app");
        let macos_bin = bundle.join("MathScrap.app/Contents/MacOS");
        let resources = bundle.join("MathScrap.app/Contents/Resources");
        std::fs::create_dir_all(&macos_bin).unwrap();
        let expected = stage_models(&resources, &ALL);

        // Both via explicit resource_dir and via <exe>/../Resources fallback.
        let roots_direct = candidate_roots_for(TargetPlatform::MacOS, Some(resources.clone()), Some(macos_bin.clone()), None);
        assert_eq!(roots_direct, vec![resources, macos_bin.clone()]);
        assert_eq!(resolve_roots(&roots_direct).unwrap().models_dir, expected);

        let roots_fallback = candidate_roots_for(TargetPlatform::MacOS, None, Some(macos_bin), None);
        assert_eq!(resolve_roots(&roots_fallback).unwrap().models_dir, expected);
        let _ = std::fs::remove_dir_all(&bundle);
    }

    #[test]
    fn ios_bundle_resolves_resource_dir_and_assets_fallback() {
        let bundle = scratch("ios-app");
        let assets = bundle.join("assets");
        let expected = stage_models(&assets, &ALL);

        let via_resource = candidate_roots_for(TargetPlatform::Ios, Some(assets.clone()), Some(bundle.clone()), None);
        assert_eq!(resolve_roots(&via_resource).unwrap().models_dir, expected);

        let via_exe = candidate_roots_for(TargetPlatform::Ios, None, Some(bundle.clone()), None);
        assert_eq!(resolve_roots(&via_exe).unwrap().models_dir, expected);
        let _ = std::fs::remove_dir_all(&bundle);
    }

    #[test]
    fn android_resolves_resource_dir_and_skips_asset_uri() {
        let root = scratch("android-res");
        let res_dir = root.join("resources");
        let expected = stage_models(&res_dir, &ALL);

        let roots = candidate_roots_for(TargetPlatform::Android, Some(res_dir), None, None);
        assert_eq!(resolve_roots(&roots).unwrap().models_dir, expected);

        // Non-filesystem asset URI must safely fall through / report missing without panic.
        let uri_only = candidate_roots_for(TargetPlatform::Android, Some(PathBuf::from("asset://localhost")), None, None);
        assert!(resolve_roots(&uri_only).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn candidate_roots_for_deduplicates_preserving_priority() {
        let appdir = PathBuf::from("/tmp/mathscrap-appdir");
        let res = appdir.join("usr/lib").join(PRODUCT_NAME);
        let bin = appdir.join("usr/bin");
        let roots = candidate_roots_for(TargetPlatform::Linux, Some(res.clone()), Some(bin.clone()), Some(appdir));
        assert_eq!(
            roots,
            vec![res, PathBuf::from("/usr/lib").join(PRODUCT_NAME), bin]
        );
    }
}

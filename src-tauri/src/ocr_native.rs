//! Native OCR command for the Tauri shell.
//!
//! Compiled only with the `native-ocr` cargo feature (Windows packaging turns
//! it on). On desktop (Windows, Linux, macOS) ONNX Runtime is statically linked
//! by ort's prebuilt (`download-binaries`); mobile targets use either the
//! official Android AAR `libonnxruntime.so` (`load-dynamic`) or iOS static
//! `onnxruntime-objc` xcframework (`ORT_LIB_LOCATION`). The INT8/w8f32 models
//! are bundle resources resolved by path at first use, and anything missing
//! means `ocr_native_available` answers false and the frontend quietly stays on
//! onnxruntime-web; the command never brings the app down.

use crate::ocr_paths::{candidate_roots_for, resolve_roots, status_at, NativeOcrPaths, NativeOcrStatus, TargetPlatform, DECODER_ONNX, ENCODER_ONNX, MODEL_DIR, MODEL_FILES, PRECISE_DECODER_ONNX, PRECISE_ENCODER_ONNX, VOCAB_JSON};
use comer_native::decode::Session;
use comer_native::engine::{recognize_strokes_robust, OcrCandidate};
use comer_native::robust::{PreciseSessions, RobustOptions};
use comer_native::preprocess::{Point, Stroke};
use comer_native::source::Vocab;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

#[derive(Deserialize)]
pub struct NativePoint {
    pub x: f64,
    pub y: f64,
}

#[derive(Deserialize)]
pub struct NativeStroke {
    pub points: Vec<NativePoint>,
    #[serde(rename = "lineWidth")]
    pub line_width: f64,
}

impl From<&NativeStroke> for Stroke {
    fn from(s: &NativeStroke) -> Stroke {
        Stroke {
            points: s.points.iter().map(|p| Point { x: p.x, y: p.y }).collect(),
            line_width: s.line_width,
        }
    }
}

#[derive(Serialize)]
pub struct NativeCandidate {
    pub text: String,
    pub confidence: f64,
    pub latex: String,
}

impl NativeOcrPaths {
    /// Bundle resources first (installed app), then the directory holding the
    /// executable — `tauri dev` and plain cargo runs get the same files staged
    /// there by the build script. On Android, `resource_dir()` is
    /// `asset://localhost`, so if no filesystem candidate holds `models/comer`,
    /// extract the bundled model assets into `<app_local_data>/models/comer`.
    /// The lookup rules themselves live in [`crate::ocr_paths`], pure and
    /// tested without a Tauri runtime. Generic over the runtime so the
    /// packaged-layout probe can drive it with tauri's mock runtime.
    pub fn resolve<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<NativeOcrPaths, String> {
        let appdir = std::env::var_os("APPDIR").filter(|v| !v.is_empty()).map(PathBuf::from);
        let resolved = resolve_roots(&candidate_roots_for(
            TargetPlatform::current(),
            app.path().resource_dir().ok(),
            current_exe_dir(),
            appdir,
        ));
        #[cfg(target_os = "android")]
        if let Err(bundle_err) = resolved {
            return resolve_android_extracted(app).or(Err(bundle_err));
        }
        resolved
    }
}

#[cfg(target_os = "android")]
struct TauriAndroidAssetSource<'a, R: tauri::Runtime> {
    app: &'a tauri::AppHandle<R>,
    resource_dir: Option<PathBuf>,
}

#[cfg(target_os = "android")]
impl<R: tauri::Runtime> crate::ocr_extract::ModelAssetSource for TauriAndroidAssetSource<'_, R> {
    fn read_asset(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        use std::io::Read;

        let valid = crate::ocr_extract::validate_model_filename(name)?;
        let rel = format!("{MODEL_DIR}/{valid}");

        // Primary: APK assets under `bundle.resources` (`asset://localhost/models/comer/<name>`),
        // read through tauri-plugin-fs's Android AssetManager bridge.
        if let Some(res_dir) = self.resource_dir.as_ref() {
            if let Some(fs) = self.app.try_state::<tauri_plugin_fs::Fs<R>>() {
                let mut opts = tauri_plugin_fs::OpenOptions::new();
                opts.read(true);
                if let Ok(mut file) = fs.open(res_dir.join(&rel), opts) {
                    let mut bytes = Vec::new();
                    if file.read_to_end(&mut bytes).is_ok() && !bytes.is_empty() {
                        return Ok(Some(bytes));
                    }
                }
            }
        }

        // Fallback: embedded frontendDist (`dist/models/comer/<name>`).
        if let Some(asset) = self.app.asset_resolver().get(rel) {
            // `get` falls back to index.html for unknown paths; never treat that as a model.
            if !asset.bytes.is_empty() && !crate::ocr_extract::looks_like_html_fallback(&asset.mime_type, &asset.bytes) {
                return Ok(Some(asset.bytes));
            }
        }

        Ok(None)
    }
}

#[cfg(target_os = "android")]
fn resolve_android_extracted<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<NativeOcrPaths, String> {
    static EXTRACT_LOCK: Mutex<()> = Mutex::new(());
    let _guard = EXTRACT_LOCK.lock().unwrap_or_else(|e| e.into_inner());

    let data_dir = app
        .path()
        .app_local_data_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|e| format!("app data dir: {e}"))?;
    let dest_dir = data_dir.join(MODEL_DIR);
    let source = TauriAndroidAssetSource {
        app,
        resource_dir: app.path().resource_dir().ok(),
    };
    let report = crate::ocr_extract::sync_models_to_dir(&source, &dest_dir, Some(env!("CARGO_PKG_VERSION")))?;
    Ok(NativeOcrPaths { models_dir: report.dest_dir })
}

fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
}

struct Pipeline {
    encoder: Box<dyn Session>,
    decoder: Box<dyn Session>,
    vocab: Vocab,
    precise: LazyPrecise,
    robust: RobustOptions,
}

/// Decode precision policy, `MATHSCRAP_OCR_PRECISION`:
/// - `auto` (default): INT8 fast path; weak / near-tie / malformed reads are
///   re-decoded with a wider, validity-reranked beam on the w8f32 pair
///   (loaded on first need; the INT8 pair when it is missing);
/// - `beam`: the same re-decode, INT8 pair only;
/// - `precise`: the w8f32 pair for every read (INT8 when missing), no re-decode;
/// - `int8`: the pre-fallback engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Precision {
    Auto,
    Beam,
    Precise,
    Int8,
}

impl Precision {
    pub fn parse(raw: Option<&str>) -> Precision {
        match raw.map(str::trim) {
            Some("beam") => Precision::Beam,
            Some("precise") => Precision::Precise,
            Some("int8") => Precision::Int8,
            _ => Precision::Auto,
        }
    }

    fn from_env() -> Precision {
        Precision::parse(std::env::var("MATHSCRAP_OCR_PRECISION").ok().as_deref())
    }
}

/// The w8f32 pair, loaded at the first read that needs it. A missing or
/// unloadable pair is remembered: the re-decode then stays on the INT8 pair
/// and nothing is retried per read.
struct LazyPrecise {
    dir: Option<std::path::PathBuf>,
    loaded: Option<(Box<dyn Session>, Box<dyn Session>)>,
}

impl LazyPrecise {
    fn load(dir: &Path) -> Option<(Box<dyn Session>, Box<dyn Session>)> {
        let enc = dir.join(PRECISE_ENCODER_ONNX);
        let dec = dir.join(PRECISE_DECODER_ONNX);
        if !enc.is_file() || !dec.is_file() {
            return None;
        }
        let encoder = comer_native::ort_engine::OrtSession::load(&enc).ok()?;
        let decoder = comer_native::ort_engine::OrtSession::load(&dec).ok()?;
        Some((Box::new(encoder), Box::new(decoder)))
    }
}

impl PreciseSessions for LazyPrecise {
    fn sessions(&mut self) -> Option<(&mut dyn Session, &mut dyn Session)> {
        if let Some(dir) = self.dir.take() {
            self.loaded = LazyPrecise::load(&dir);
        }
        self.loaded.as_mut().map(|(e, d)| (e.as_mut() as &mut dyn Session, d.as_mut() as &mut dyn Session))
    }
}

fn pipeline(paths: &NativeOcrPaths) -> Result<&'static Mutex<Pipeline>, String> {
    static PIPELINE: OnceLock<Result<Mutex<Pipeline>, String>> = OnceLock::new();
    PIPELINE
        .get_or_init(|| init_pipeline(paths))
        .as_ref()
        .map_err(|e| e.clone())
}

fn init_pipeline(paths: &NativeOcrPaths) -> Result<Mutex<Pipeline>, String> {
    comer_native::ort_engine::ensure_runtime_loaded(&[paths.models_dir.clone()]);
    let precision = Precision::from_env();
    let dir = &paths.models_dir;
    let precise_primary = precision == Precision::Precise && dir.join(PRECISE_ENCODER_ONNX).is_file() && dir.join(PRECISE_DECODER_ONNX).is_file();
    let (enc_file, dec_file) = if precise_primary { (PRECISE_ENCODER_ONNX, PRECISE_DECODER_ONNX) } else { (ENCODER_ONNX, DECODER_ONNX) };
    let encoder = comer_native::ort_engine::OrtSession::load(&dir.join(enc_file)).map_err(|e| format!("encoder load: {e}"))?;
    let decoder = comer_native::ort_engine::OrtSession::load(&dir.join(dec_file)).map_err(|e| format!("decoder load: {e}"))?;
    let raw = std::fs::read_to_string(paths.models_dir.join(VOCAB_JSON)).map_err(|e| format!("vocab: {e}"))?;
    let vocab = Vocab::from_json_str(&raw).map_err(|e| format!("vocab: {e}"))?;
    let robust = match precision {
        Precision::Auto | Precision::Beam => RobustOptions::default(),
        Precision::Precise | Precision::Int8 => RobustOptions::fast_only(2),
    };
    let precise = LazyPrecise { dir: (precision == Precision::Auto).then(|| dir.clone()), loaded: None };
    Ok(Mutex::new(Pipeline { encoder: Box::new(encoder), decoder: Box::new(decoder), vocab, precise, robust }))
}

/// Core of the command, shared with the integration test: explicit paths, no
/// Tauri runtime needed.
pub fn recognize_at(paths: Result<NativeOcrPaths, String>, strokes: Vec<NativeStroke>) -> Result<Vec<NativeCandidate>, String> {
    let guard = pipeline(&paths?)?;
    let mut pipeline = guard.lock().map_err(|_| "pipeline poisoned")?;
    let ink: Vec<Stroke> = strokes.iter().map(|s| Stroke::from(s)).collect();
    let Pipeline { encoder, decoder, vocab, precise, robust } = &mut *pipeline;
    let (cands, _trace): (Vec<OcrCandidate>, _) =
        recognize_strokes_robust(&ink, encoder.as_mut(), decoder.as_mut(), precise, vocab, robust).map_err(|e| format!("recognize: {e}"))?;
    Ok(cands
        .into_iter()
        .map(|c| NativeCandidate { text: c.text, confidence: c.confidence, latex: c.latex })
        .collect())
}

/// Tauri command: strokes → `{text, confidence, latex}` candidates. Identical
/// surface to `recognizeStrokes` on the web side (post-processing included).
#[tauri::command]
pub fn ocr_native_recognize(app: tauri::AppHandle, strokes: Vec<NativeStroke>) -> Result<Vec<NativeCandidate>, String> {
    recognize_at(NativeOcrPaths::resolve(&app), strokes)
}

/// Tauri command: can this shell run the native pipeline right now? A file
/// check only — the pipeline itself is not built, so an unusable install costs
/// one cheap call, never a session.
#[tauri::command]
pub fn ocr_native_available(app: tauri::AppHandle) -> NativeOcrStatus {
    status_at(NativeOcrPaths::resolve(&app))
}

/// Core of the model-bytes command, shared with the integration test: explicit
/// paths, no Tauri runtime needed. The allowlist keeps the command to the files
/// tauri.windows.conf.json actually ships — no traversal, no arbitrary reads.
pub fn model_bytes_at(paths: Result<NativeOcrPaths, String>, file: &str) -> Result<Vec<u8>, String> {
    let paths = paths?;
    let name = match file {
        f if MODEL_FILES.contains(&f) => f,
        _ => return Err(format!("unknown model file '{file}'; this command serves only the bundle resources {MODEL_FILES:?}")),
    };
    std::fs::read(paths.models_dir.join(name)).map_err(|e| format!("{MODEL_DIR}/{name}: {e}"))
}

/// Tauri command: the raw bytes of one bundled model file for the
/// onnxruntime-web fallback. The Windows build strips the web bundle's own copy
/// of these files (scripts/strip-dist-models.mjs) — there the fallback reads
/// them from the very resources the native pipeline uses, so the package
/// carries the weights once. Raw IPC: `Vec<u8>` as a JSON array would triple
/// the payload; `ipc::Response` delivers the ArrayBuffer as-is.
#[tauri::command]
pub fn ocr_native_model_bytes(app: tauri::AppHandle, file: String) -> Result<tauri::ipc::Response, String> {
    model_bytes_at(NativeOcrPaths::resolve(&app), &file).map(tauri::ipc::Response::new)
}

#[cfg(test)]
mod tests {
    use super::Precision;

    #[test]
    fn precision_policy_parses_with_auto_default() {
        assert_eq!(Precision::parse(None), Precision::Auto);
        assert_eq!(Precision::parse(Some("")), Precision::Auto);
        assert_eq!(Precision::parse(Some("bogus")), Precision::Auto);
        assert_eq!(Precision::parse(Some("int8")), Precision::Int8);
        assert_eq!(Precision::parse(Some(" beam ")), Precision::Beam);
        assert_eq!(Precision::parse(Some("precise")), Precision::Precise);
    }
}

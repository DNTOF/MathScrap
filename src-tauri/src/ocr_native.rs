//! Native OCR command for the Tauri shell.
//!
//! Compiled only with the `native-ocr` cargo feature (Windows packaging turns
//! it on). ONNX Runtime is statically linked by ort's Windows prebuilt — there
//! is no runtime library to ship or go missing. The INT8 models are bundle
//! resources resolved by path at first use, and anything missing means
//! `ocr_native_available` answers false and the frontend quietly stays on
//! onnxruntime-web; the command never brings the app down.

use comer_native::engine::{recognize_strokes, OcrCandidate};
use comer_native::preprocess::{Point, Stroke};
use comer_native::source::Vocab;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use tauri::Manager;

const MODEL_DIR: &str = "models/comer";
const ENCODER_ONNX: &str = "encoder_int8.onnx";
const DECODER_ONNX: &str = "decoder_int8.onnx";
const VOCAB_JSON: &str = "vocab.json";
/// The three files tauri.windows.conf.json ships as bundle resources — what the
/// native pipeline needs and all the model-bytes command is allowed to serve.
const MODEL_FILES: [&str; 3] = [ENCODER_ONNX, DECODER_ONNX, VOCAB_JSON];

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

#[derive(Serialize)]
pub struct NativeOcrStatus {
    pub available: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

/// Where the model files live for this run.
pub struct NativeOcrPaths {
    pub models_dir: PathBuf,
}

impl NativeOcrPaths {
    /// Bundle resources first (installed app), then the directory holding the
    /// executable — `tauri dev` and plain cargo runs get the same files staged
    /// there by the build script. Generic over the runtime so the packaged-
    /// layout probe can drive it with tauri's mock runtime.
    pub fn resolve<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<NativeOcrPaths, String> {
        let dirs: Vec<PathBuf> = [app.path().resource_dir().ok(), current_exe_dir()].into_iter().flatten().collect();
        let models_dir = find_dir(&dirs, MODEL_DIR).ok_or_else(|| format!("{MODEL_DIR} not found in the bundle"))?;
        Ok(NativeOcrPaths { models_dir })
    }
}

fn current_exe_dir() -> Option<PathBuf> {
    std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf))
}

fn find_dir(dirs: &[PathBuf], rel: &str) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(rel)).find(|p| p.is_dir())
}

fn missing_piece(paths: &NativeOcrPaths) -> Option<String> {
    for name in MODEL_FILES {
        if !paths.models_dir.join(name).is_file() {
            return Some(format!("{MODEL_DIR}/{name} not found"));
        }
    }
    None
}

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

struct Pipeline {
    encoder: Box<dyn comer_native::decode::Session>,
    decoder: Box<dyn comer_native::decode::Session>,
    vocab: Vocab,
}

fn pipeline(paths: &NativeOcrPaths) -> Result<&'static Mutex<Pipeline>, String> {
    static PIPELINE: OnceLock<Result<Mutex<Pipeline>, String>> = OnceLock::new();
    PIPELINE
        .get_or_init(|| init_pipeline(paths))
        .as_ref()
        .map_err(|e| e.clone())
}

fn init_pipeline(paths: &NativeOcrPaths) -> Result<Mutex<Pipeline>, String> {
    let encoder = comer_native::ort_engine::OrtSession::load(&paths.models_dir.join(ENCODER_ONNX)).map_err(|e| format!("encoder load: {e}"))?;
    let decoder = comer_native::ort_engine::OrtSession::load(&paths.models_dir.join(DECODER_ONNX)).map_err(|e| format!("decoder load: {e}"))?;
    let raw = std::fs::read_to_string(paths.models_dir.join(VOCAB_JSON)).map_err(|e| format!("vocab: {e}"))?;
    let vocab = Vocab::from_json_str(&raw).map_err(|e| format!("vocab: {e}"))?;
    Ok(Mutex::new(Pipeline { encoder: Box::new(encoder), decoder: Box::new(decoder), vocab }))
}

/// Core of the command, shared with the integration test: explicit paths, no
/// Tauri runtime needed.
pub fn recognize_at(paths: Result<NativeOcrPaths, String>, strokes: Vec<NativeStroke>) -> Result<Vec<NativeCandidate>, String> {
    let guard = pipeline(&paths?)?;
    let mut pipeline = guard.lock().map_err(|_| "pipeline poisoned")?;
    let ink: Vec<Stroke> = strokes.iter().map(|s| Stroke::from(s)).collect();
    let Pipeline { encoder, decoder, vocab } = &mut *pipeline;
    let cands: Vec<OcrCandidate> = recognize_strokes(&ink, encoder.as_mut(), decoder.as_mut(), vocab, 2).map_err(|e| format!("recognize: {e}"))?;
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

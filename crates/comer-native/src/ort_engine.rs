//! ort (ONNX Runtime native, pyke bindings) backend.
//!
//! ORT implements every op the INT8 models need (ConvInteger, MatMulInteger,
//! DynamicQuantizeLinear, Trilu) — this is the expected-feasible engine. Feeds
//! the decoder the real growing `input_ids` length, exactly like the TS loop.
//! Feed names are fixed per model, so `ort::inputs!` is used with the two
//! known arities (encoder: pixel_values+pixel_mask, decoder: 3 tensors).

use crate::decode::{Session, Tensor, TensorData};
use std::error::Error;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// Environment override for `load-dynamic` mode (matches `ort`'s own env key).
pub const ORT_DYLIB_ENV: &str = "ORT_DYLIB_PATH";

/// Expected ONNX Runtime shared library file name for a given `target_os`.
pub fn ort_dylib_filename(target_os: &str) -> &'static str {
    match target_os {
        "windows" => "onnxruntime.dll",
        "macos" | "ios" => "libonnxruntime.dylib",
        _ => "libonnxruntime.so",
    }
}

/// Resolve an explicit ONNX Runtime shared library path for `load-dynamic`
/// builds: `env_override` (if pointing to an existing file) wins, followed by
/// the first `<dir>/<ort_dylib_filename(target_os)>` found in `search_dirs`.
pub fn resolve_ort_dylib(env_override: Option<&Path>, search_dirs: &[PathBuf], target_os: &str) -> Option<PathBuf> {
    if let Some(p) = env_override {
        if p.is_file() {
            return Some(p.to_path_buf());
        }
    }
    let name = ort_dylib_filename(target_os);
    search_dirs.iter().map(|d| d.join(name)).find(|p| p.is_file())
}

fn note_platform_execution_provider() {
    #[cfg(windows)]
    {
        crate::dml_probe::note_execution_provider();
    }
    #[cfg(not(windows))]
    {
        static LOGGED: OnceLock<()> = OnceLock::new();
        LOGGED.get_or_init(|| {
            #[cfg(all(target_vendor = "apple", feature = "coreml"))]
            eprintln!("Execution provider: CoreML EP requested (CPU EP fallback)");
            #[cfg(not(all(target_vendor = "apple", feature = "coreml")))]
            eprintln!("Execution provider: CPU EP");
        });
    }
}

pub struct OrtSession {
    inner: ort::session::Session,
}

fn build_session_builder() -> Result<ort::session::builder::SessionBuilder, Box<dyn Error>> {
    let builder = ort::session::Session::builder()?
        .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3)?;
    // On Linux x86_64 CPUs with Intel AMX, ORT 1.22.0's multi-threaded
    // MlasGemmQuantThreaded (`QgemmU8S8KernelAmx`) leaks AMX tile state across
    // worker threads and corrupts INT8 inference non-deterministically. Pinning
    // one intra/inter-op thread keeps execution deterministic without hurting
    // single-image latency on small CoMER tensors.
    #[cfg(target_os = "linux")]
    let builder = builder.with_intra_threads(1)?.with_inter_threads(1)?;
    #[cfg(all(target_vendor = "apple", feature = "coreml"))]
    let builder = builder.with_execution_providers([ort::execution_providers::CoreMLExecutionProvider::default().build()])?;
    Ok(builder)
}

impl OrtSession {
    pub fn load(path: &Path) -> Result<OrtSession, Box<dyn Error>> {
        note_platform_execution_provider();
        let inner = build_session_builder()?.commit_from_file(path)?;
        Ok(OrtSession { inner })
    }

    /// Build a session from embedded model bytes (Tauri shell).
    pub fn from_memory(bytes: &[u8]) -> Result<OrtSession, Box<dyn Error>> {
        note_platform_execution_provider();
        let inner = build_session_builder()?.commit_from_memory(bytes)?;
        Ok(OrtSession { inner })
    }
}

/// Pin the ONNX Runtime library the shell ships (bundle resource or the copy
/// staged next to the executable) before the first session is built. Must run
/// before any other ort API; later calls cannot change the library any more.
/// `load-dynamic` ort itself panics when the library cannot load, so callers
/// verify the path first and only call this once the file is known good.
#[cfg(feature = "load-dynamic")]
pub fn init_dylib(path: &Path) {
    let _ = ort::init_from(path.to_string_lossy()).commit();
}

/// Initialize the dynamic ONNX Runtime library once before session creation
/// when built with `load-dynamic` (no-op for static desktop/iOS builds).
///
/// Resolution order:
/// 1. `ORT_DYLIB_PATH` environment override (when it points to a file),
/// 2. `<dir>/<ort_dylib_filename>` in `search_dirs` (staged beside executable or
///    bundle resource directory),
/// 3. On Android, falls back to bare `"libonnxruntime.so"` so `dlopen` resolves
///    the AAR's `jni/<abi>/libonnxruntime.so` from the APK `nativeLibraryDir`.
pub fn ensure_runtime_loaded(search_dirs: &[PathBuf]) {
    #[cfg(feature = "load-dynamic")]
    {
        static INIT: OnceLock<()> = OnceLock::new();
        INIT.get_or_init(|| {
            let env_path = std::env::var_os(ORT_DYLIB_ENV).filter(|v| !v.is_empty()).map(PathBuf::from);
            if let Some(found) = resolve_ort_dylib(env_path.as_deref(), search_dirs, std::env::consts::OS) {
                init_dylib(&found);
            } else {
                #[cfg(target_os = "android")]
                {
                    let _ = ort::init_from(ort_dylib_filename("android")).commit();
                }
            }
        });
    }
    #[cfg(not(feature = "load-dynamic"))]
    {
        let _ = search_dirs;
    }
}

fn to_ort_value(t: &Tensor) -> Result<ort::value::Value, Box<dyn Error>> {
    let dims: Vec<i64> = t.dims.iter().map(|&d| d as i64).collect();
    match &t.data {
        TensorData::F32(v) => Ok(ort::value::Tensor::from_array((dims, v.clone()))?.into_dyn()),
        TensorData::U8(v) => {
            let bools: Vec<bool> = v.iter().map(|&b| b != 0).collect();
            Ok(ort::value::Tensor::from_array((dims, bools))?.into_dyn())
        }
        TensorData::I64(v) => Ok(ort::value::Tensor::from_array((dims, v.clone()))?.into_dyn()),
    }
}

fn tensor_from_out(value: &ort::value::Value) -> Result<Tensor, Box<dyn Error>> {
    if let Ok((shape, data)) = value.try_extract_tensor::<f32>() {
        return Ok(Tensor {
            dims: shape.iter().map(|&d| d as usize).collect(),
            data: TensorData::F32(data.to_vec()),
        });
    }
    if let Ok((shape, data)) = value.try_extract_tensor::<i64>() {
        return Ok(Tensor {
            dims: shape.iter().map(|&d| d as usize).collect(),
            data: TensorData::I64(data.to_vec()),
        });
    }
    if let Ok((shape, data)) = value.try_extract_tensor::<bool>() {
        return Ok(Tensor {
            dims: shape.iter().map(|&d| d as usize).collect(),
            data: TensorData::U8(data.iter().map(|&b| u8::from(b)).collect()),
        });
    }
    Err("output dtype not in {f32, i64, bool}".into())
}

impl Session for OrtSession {
    fn run(&mut self, feeds: Vec<(&'static str, Tensor)>) -> Result<Vec<(String, Tensor)>, Box<dyn Error>> {
        let names: Vec<&str> = feeds.iter().map(|f| f.0).collect();
        match names.as_slice() {
            ["pixel_values", "pixel_mask"] => {
                let outputs = self.inner.run(ort::inputs![
                    "pixel_values" => to_ort_value(&feeds[0].1)?,
                    "pixel_mask" => to_ort_value(&feeds[1].1)?,
                ])?;
                collect(&outputs)
            }
            ["encoder_features", "encoder_mask", "input_ids"] => {
                let outputs = self.inner.run(ort::inputs![
                    "encoder_features" => to_ort_value(&feeds[0].1)?,
                    "encoder_mask" => to_ort_value(&feeds[1].1)?,
                    "input_ids" => to_ort_value(&feeds[2].1)?,
                ])?;
                collect(&outputs)
            }
            other => Err(format!("unsupported feed set {other:?}").into()),
        }
    }
}

fn collect(outputs: &ort::session::SessionOutputs<'_>) -> Result<Vec<(String, Tensor)>, Box<dyn Error>> {
    let mut out = Vec::new();
    for (name, value) in outputs.iter() {
        out.push((name.to_string(), tensor_from_out(&value)?));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock set").as_nanos();
        let dir = std::env::temp_dir().join(format!("comer-ort-dylib-{tag}-{}-{nanos}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir created");
        dir
    }

    #[test]
    fn ort_dylib_filename_matches_each_target_os() {
        assert_eq!(ort_dylib_filename("windows"), "onnxruntime.dll");
        assert_eq!(ort_dylib_filename("linux"), "libonnxruntime.so");
        assert_eq!(ort_dylib_filename("android"), "libonnxruntime.so");
        assert_eq!(ort_dylib_filename("macos"), "libonnxruntime.dylib");
        assert_eq!(ort_dylib_filename("ios"), "libonnxruntime.dylib");
    }

    #[test]
    fn resolve_ort_dylib_prefers_env_override_then_search_dirs() {
        let root = scratch("resolve");
        let dir_a = root.join("a");
        let dir_b = root.join("b");
        std::fs::create_dir_all(&dir_a).unwrap();
        std::fs::create_dir_all(&dir_b).unwrap();

        let in_b = dir_b.join("libonnxruntime.so");
        std::fs::write(&in_b, b"so").unwrap();
        assert_eq!(resolve_ort_dylib(None, &[dir_a.clone(), dir_b.clone()], "android"), Some(in_b.clone()));

        let override_so = root.join("custom.so");
        std::fs::write(&override_so, b"override").unwrap();
        assert_eq!(
            resolve_ort_dylib(Some(&override_so), &[dir_a.clone(), dir_b.clone()], "android"),
            Some(override_so)
        );

        let missing_override = root.join("missing.so");
        assert_eq!(
            resolve_ort_dylib(Some(&missing_override), &[dir_a.clone(), dir_b.clone()], "android"),
            Some(in_b)
        );
        assert_eq!(resolve_ort_dylib(None, &[dir_a], "android"), None);

        let _ = std::fs::remove_dir_all(&root);
    }
}

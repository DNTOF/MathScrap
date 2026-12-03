//! Idempotent extraction/sync of bundled CoMER model files into a writable
//! app-local directory (used on Android where Tauri's `resource_dir()` is
//! `asset://localhost`, not a filesystem path).
//!
//! Kept free of Tauri runtime and `native-ocr` dependencies so the sync,
//! validation, and repair logic is unit-tested on Linux in every cargo
//! configuration.

use crate::ocr_paths::{MODEL_DIR, MODEL_FILES, OPTIONAL_FILES, REQUIRED_FILES};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Component, Path, PathBuf};

const MANIFEST_FILE: &str = ".comer-models-manifest.json";

/// Validate that `name` is a single normal filename in [`MODEL_FILES`],
/// rejecting path traversal (`..`, `/`, `\`, empty, unknown names).
pub fn validate_model_filename(name: &str) -> Result<&str, String> {
    if name.is_empty() || name.contains('/') || name.contains('\\') {
        return Err(format!("invalid model filename '{name}'"));
    }
    let mut comps = Path::new(name).components();
    match (comps.next(), comps.next()) {
        (Some(Component::Normal(_)), None) if MODEL_FILES.contains(&name) => Ok(name),
        _ => Err(format!("unknown or unsafe model filename '{name}'")),
    }
}

/// Tauri's embedded-asset lookup never reports "missing": an unknown path falls
/// back to `<path>.html`, `<path>/index.html` and finally `index.html` (the SPA
/// fallback). A model read from the embedded `frontendDist` — the Android
/// fallback source when the APK has no `assets/models/comer` — must therefore
/// not be taken at face value: if the files were stripped from `dist`, the
/// resolver would hand back the app's `index.html`, which must never be written
/// out as `encoder_int8.onnx`. Model files are never HTML.
pub fn looks_like_html_fallback(mime_type: &str, bytes: &[u8]) -> bool {
    if mime_type.trim().to_ascii_lowercase().starts_with("text/html") {
        return true;
    }
    let head: Vec<u8> = bytes.iter().take(64).copied().collect();
    let head = String::from_utf8_lossy(&head).trim_start().to_ascii_lowercase();
    head.starts_with("<!doctype html") || head.starts_with("<html")
}

/// Abstract asset reader for bundled `models/comer/*` files.
pub trait ModelAssetSource {
    /// Optional expected byte length for fast idempotency checks without
    /// reading the full payload into memory.
    fn expected_size(&self, _name: &str) -> Option<u64> {
        None
    }

    /// Read the raw bytes of `name` (`Ok(None)` if not present in the bundle).
    fn read_asset(&self, name: &str) -> Result<Option<Vec<u8>>, String>;
}

/// Filesystem-backed [`ModelAssetSource`] for tests and directory staging.
pub struct DirAssetSource {
    pub root: PathBuf,
}

impl ModelAssetSource for DirAssetSource {
    fn expected_size(&self, name: &str) -> Option<u64> {
        let valid = validate_model_filename(name).ok()?;
        let meta = std::fs::metadata(self.root.join(valid)).ok()?;
        meta.is_file().then_some(meta.len())
    }

    fn read_asset(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        let valid = validate_model_filename(name)?;
        match std::fs::read(self.root.join(valid)) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(format!("reading {MODEL_DIR}/{valid}: {e}")),
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct ExtractManifest {
    tag: Option<String>,
    files: BTreeMap<String, u64>,
}

/// Summary of a [`sync_models_to_dir`] run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyncReport {
    pub dest_dir: PathBuf,
    pub copied: Vec<String>,
    pub skipped: Vec<String>,
}

fn load_manifest(dest_dir: &Path) -> Option<ExtractManifest> {
    let raw = std::fs::read(dest_dir.join(MANIFEST_FILE)).ok()?;
    serde_json::from_slice(&raw).ok()
}

fn file_len(path: &Path) -> Option<u64> {
    let meta = std::fs::metadata(path).ok()?;
    (meta.is_file() && meta.len() > 0).then_some(meta.len())
}

fn matches_expected(source: &dyn ModelAssetSource, name: &str, disk_len: u64) -> bool {
    match source.expected_size(name) {
        Some(expected) => expected == disk_len,
        None => true,
    }
}

fn is_already_complete(
    source: &dyn ModelAssetSource,
    dest_dir: &Path,
    tag: Option<&str>,
    manifest: &ExtractManifest,
) -> Option<Vec<String>> {
    if manifest.tag.as_deref() != tag {
        return None;
    }
    let mut present = Vec::new();
    for name in REQUIRED_FILES {
        let recorded = *manifest.files.get(name)?;
        let disk_len = file_len(&dest_dir.join(name))?;
        if recorded == 0 || disk_len != recorded || !matches_expected(source, name, disk_len) {
            return None;
        }
        present.push(name.to_string());
    }
    for name in OPTIONAL_FILES {
        match manifest.files.get(name) {
            Some(&recorded) => {
                let disk_len = file_len(&dest_dir.join(name))?;
                if recorded == 0 || disk_len != recorded || !matches_expected(source, name, disk_len) {
                    return None;
                }
                present.push(name.to_string());
            }
            None => {
                if matches!(source.expected_size(name), Some(len) if len > 0) {
                    return None;
                }
            }
        }
    }
    Some(present)
}

fn cleanup_stale_tmp(dest_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dest_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) == Some("tmp") {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn write_atomic(dest_dir: &Path, filename: &str, bytes: &[u8]) -> Result<(), String> {
    let target = dest_dir.join(filename);
    let tmp = dest_dir.join(format!(".{filename}.tmp"));
    let write_res = (|| -> std::io::Result<()> {
        let mut f = std::fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.flush()?;
        drop(f);
        std::fs::rename(&tmp, &target)?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("writing {}: {e}", target.display()));
    }
    Ok(())
}

fn valid_on_disk(
    source: &dyn ModelAssetSource,
    dest_dir: &Path,
    name: &str,
    existing_manifest: Option<&ExtractManifest>,
) -> Option<u64> {
    let disk_len = file_len(&dest_dir.join(name))?;
    if let Some(expected) = source.expected_size(name) {
        return (disk_len == expected).then_some(disk_len);
    }
    if let Some(manifest) = existing_manifest {
        if manifest.files.get(name) == Some(&disk_len) {
            return Some(disk_len);
        }
    }
    None
}

/// Idempotently copy required (`encoder_int8.onnx`, `decoder_int8.onnx`,
/// `vocab.json`) and optional (`encoder_w8f32.onnx`, `decoder_w8f32.onnx`) model
/// files from `source` into `dest_dir`.
///
/// Reuses existing complete files when `tag` and recorded/expected sizes match;
/// repairs missing or truncated files via atomic `.tmp` + rename writes.
pub fn sync_models_to_dir(
    source: &dyn ModelAssetSource,
    dest_dir: &Path,
    tag: Option<&str>,
) -> Result<SyncReport, String> {
    let existing_manifest = load_manifest(dest_dir);
    if let Some(manifest) = existing_manifest.as_ref() {
        if let Some(skipped) = is_already_complete(source, dest_dir, tag, manifest) {
            return Ok(SyncReport {
                dest_dir: dest_dir.to_path_buf(),
                copied: Vec::new(),
                skipped,
            });
        }
    }

    std::fs::create_dir_all(dest_dir)
        .map_err(|e| format!("creating {}: {e}", dest_dir.display()))?;
    cleanup_stale_tmp(dest_dir);

    let tag_changed = existing_manifest
        .as_ref()
        .is_some_and(|m| m.tag.as_deref() != tag);
    let trusted_manifest = existing_manifest
        .as_ref()
        .filter(|m| m.tag.as_deref() == tag);

    let mut copied = Vec::new();
    let mut skipped = Vec::new();
    let mut new_manifest = ExtractManifest {
        tag: tag.map(str::to_string),
        files: BTreeMap::new(),
    };

    for name in REQUIRED_FILES {
        let valid = validate_model_filename(name)?;
        if !tag_changed {
            if let Some(len) = valid_on_disk(source, dest_dir, valid, trusted_manifest) {
                skipped.push(valid.to_string());
                new_manifest.files.insert(valid.to_string(), len);
                continue;
            }
        }
        let bytes = source
            .read_asset(valid)?
            .filter(|b| !b.is_empty())
            .ok_or_else(|| format!("{MODEL_DIR}/{valid} missing or empty in assets"))?;
        let len = bytes.len() as u64;
        write_atomic(dest_dir, valid, &bytes)?;
        copied.push(valid.to_string());
        new_manifest.files.insert(valid.to_string(), len);
    }

    for name in OPTIONAL_FILES {
        let valid = validate_model_filename(name)?;
        if !tag_changed {
            if let Some(len) = valid_on_disk(source, dest_dir, valid, trusted_manifest) {
                skipped.push(valid.to_string());
                new_manifest.files.insert(valid.to_string(), len);
                continue;
            }
        }
        if let Ok(Some(bytes)) = source.read_asset(valid) {
            if !bytes.is_empty() {
                let len = bytes.len() as u64;
                write_atomic(dest_dir, valid, &bytes)?;
                copied.push(valid.to_string());
                new_manifest.files.insert(valid.to_string(), len);
            }
        }
    }

    let manifest_bytes = serde_json::to_vec(&new_manifest)
        .map_err(|e| format!("serializing manifest: {e}"))?;
    write_atomic(dest_dir, MANIFEST_FILE, &manifest_bytes)?;

    Ok(SyncReport {
        dest_dir: dest_dir.to_path_buf(),
        copied,
        skipped,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ocr_paths::{status_at, NativeOcrPaths, DECODER_ONNX, ENCODER_ONNX, PRECISE_DECODER_ONNX, PRECISE_ENCODER_ONNX, VOCAB_JSON};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn html_fallback_is_detected_and_models_are_not() {
        assert!(looks_like_html_fallback("text/html", b"anything"));
        assert!(looks_like_html_fallback("Text/HTML; charset=utf-8", b""));
        assert!(looks_like_html_fallback("application/octet-stream", b"\n  <!DOCTYPE html><html></html>"));
        assert!(looks_like_html_fallback("", b"<html lang=\"en\">"));
        assert!(!looks_like_html_fallback("application/octet-stream", b"\x08\x07\x12\x04onnx"));
        assert!(!looks_like_html_fallback("application/json", b"{\"<s>\": 0}"));
        assert!(!looks_like_html_fallback("application/octet-stream", &[]));
    }

    fn scratch(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).expect("clock set").as_nanos();
        let dir = std::env::temp_dir().join(format!("mathscrap-ocr-extract-{tag}-{}-{nanos}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir created");
        dir
    }

    fn populate_source(dir: &Path, names: &[&str]) {
        std::fs::create_dir_all(dir).unwrap();
        for name in names {
            std::fs::write(dir.join(name), format!("payload-{name}")).unwrap();
        }
    }

    struct CountingSource {
        inner: DirAssetSource,
        reads: AtomicUsize,
        expose_expected_size: bool,
    }

    impl ModelAssetSource for CountingSource {
        fn expected_size(&self, name: &str) -> Option<u64> {
            self.expose_expected_size.then(|| self.inner.expected_size(name)).flatten()
        }

        fn read_asset(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            self.inner.read_asset(name)
        }
    }

    #[test]
    fn first_copy_extracts_required_and_optional_ignoring_unrelated() {
        let root = scratch("first-all");
        let src = root.join("src");
        let dest = root.join("dest");
        populate_source(&src, &MODEL_FILES);
        std::fs::write(src.join("README.md"), "ignore").unwrap();
        std::fs::write(src.join("decoder_int8_compat.onnx"), "ignore-compat").unwrap();
        std::fs::create_dir_all(src.join("sub")).unwrap();
        std::fs::write(src.join("sub/junk.bin"), "ignore-nested").unwrap();

        let source = DirAssetSource { root: src.clone() };
        let report = sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();
        assert_eq!(report.copied.len(), 5);
        assert!(report.skipped.is_empty());

        for name in MODEL_FILES {
            assert_eq!(std::fs::read(dest.join(name)).unwrap(), std::fs::read(src.join(name)).unwrap());
        }
        assert!(!dest.join("README.md").exists());
        assert!(!dest.join("decoder_int8_compat.onnx").exists());
        assert!(!dest.join("sub").exists());
        assert!(status_at(Ok(NativeOcrPaths { models_dir: dest })).available);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn first_copy_succeeds_without_optional_w8f32_files() {
        let root = scratch("req-only");
        let src = root.join("src");
        let dest = root.join("dest");
        populate_source(&src, &REQUIRED_FILES);

        let source = DirAssetSource { root: src };
        let report = sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();
        assert_eq!(report.copied, REQUIRED_FILES.iter().map(|s| s.to_string()).collect::<Vec<_>>());
        assert!(!dest.join(PRECISE_ENCODER_ONNX).exists());
        assert!(!dest.join(PRECISE_DECODER_ONNX).exists());
        assert!(status_at(Ok(NativeOcrPaths { models_dir: dest })).available);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn second_run_skips_recopy_when_complete() {
        let root = scratch("idempotent");
        let src = root.join("src");
        let dest = root.join("dest");
        populate_source(&src, &REQUIRED_FILES);

        // Also verify fast-path when source does NOT provide expected_size (e.g., AssetManager).
        let source = CountingSource {
            inner: DirAssetSource { root: src },
            reads: AtomicUsize::new(0),
            expose_expected_size: false,
        };

        let first = sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();
        assert_eq!(first.copied.len(), 3);
        let reads_after_first = source.reads.load(Ordering::SeqCst);
        assert_eq!(reads_after_first, MODEL_FILES.len());

        let second = sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();
        assert!(second.copied.is_empty());
        assert_eq!(second.skipped.len(), 3);
        assert_eq!(
            source.reads.load(Ordering::SeqCst),
            reads_after_first,
            "second run must not re-read assets"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn repairs_missing_or_truncated_dest_and_cleans_stale_tmp() {
        let root = scratch("repair");
        let src = root.join("src");
        let dest = root.join("dest");
        populate_source(&src, &REQUIRED_FILES);

        let source = DirAssetSource { root: src.clone() };
        sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();

        std::fs::remove_file(dest.join(DECODER_ONNX)).unwrap();
        std::fs::write(dest.join(ENCODER_ONNX), b"xx").unwrap();
        std::fs::write(dest.join(".encoder_int8.onnx.tmp"), b"stale").unwrap();

        let repaired = sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();
        assert_eq!(repaired.skipped, vec![VOCAB_JSON.to_string()]);
        assert_eq!(repaired.copied, vec![ENCODER_ONNX.to_string(), DECODER_ONNX.to_string()]);
        assert!(!dest.join(".encoder_int8.onnx.tmp").exists());
        assert_eq!(
            std::fs::read(dest.join(ENCODER_ONNX)).unwrap(),
            std::fs::read(src.join(ENCODER_ONNX)).unwrap()
        );
        assert_eq!(
            std::fs::read(dest.join(DECODER_ONNX)).unwrap(),
            std::fs::read(src.join(DECODER_ONNX)).unwrap()
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn tag_change_reextracts_updated_models() {
        let root = scratch("tag-change");
        let src = root.join("src");
        let dest = root.join("dest");
        populate_source(&src, &REQUIRED_FILES);

        let source = DirAssetSource { root: src.clone() };
        sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap();

        std::fs::write(src.join(VOCAB_JSON), b"updated-vocab-payload").unwrap();
        let report = sync_models_to_dir(&source, &dest, Some("0.0.3")).unwrap();
        assert_eq!(report.copied.len(), 3);
        assert_eq!(std::fs::read(dest.join(VOCAB_JSON)).unwrap(), b"updated-vocab-payload");

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn missing_required_file_returns_err_without_manifest() {
        let root = scratch("missing-req");
        let src = root.join("src");
        let dest = root.join("dest");
        populate_source(&src, &[ENCODER_ONNX, DECODER_ONNX]);

        let source = DirAssetSource { root: src };
        let err = sync_models_to_dir(&source, &dest, Some("0.0.2")).unwrap_err();
        assert!(err.contains(VOCAB_JSON), "error should name missing file: {err}");
        assert!(!dest.join(MANIFEST_FILE).exists());

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_path_traversal_and_unknown_names() {
        let root = scratch("traversal");
        let source = DirAssetSource { root: root.clone() };
        for bad in [
            "",
            ".",
            "..",
            "../Cargo.toml",
            "sub/vocab.json",
            "sub\\vocab.json",
            "decoder_int8_compat.onnx",
        ] {
            assert!(validate_model_filename(bad).is_err(), "{bad:?} should be rejected");
            assert!(source.read_asset(bad).is_err(), "read_asset({bad:?}) should error");
        }
        let _ = std::fs::remove_dir_all(&root);
    }
}

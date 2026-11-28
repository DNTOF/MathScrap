//! Native ink-gate classification for the Tauri shell.
//!
//! The `classifyInk` gate decides whether an ink cluster reaches the CoMER
//! model at all. In shells with the `native-ocr` feature it runs here (one IPC
//! call per recognition request), so the whole pre-model path is Rust; the
//! page keeps its TS gate (src/ocr/gate.ts) for the web and mobile builds and
//! as the fallback when this command is missing or fails. Both sides are
//! line-for-line ports of each other and are held together by the parity
//! fixtures in crates/comer-native/gate-fixtures (scripts/gate-parity.ts
//! generates them; a comer-native test compares every case).

use comer_native::gate::{self, InkRole};
use comer_native::preprocess::Stroke;
use serde::Serialize;

#[derive(Serialize)]
pub struct GateOutcome {
    pub role: InkRole,
    pub cues: Vec<&'static str>,
}

/// Core of the command, shared with the integration test: explicit strokes, no
/// Tauri runtime needed. Infallible — the gate is pure geometry.
pub fn classify_at(strokes: &[Stroke]) -> GateOutcome {
    GateOutcome { role: gate::classify_ink(strokes), cues: gate::math_cues(strokes) }
}

/// Tauri command: ink strokes → `{role, cues}`. Errors only if the runtime
/// itself fails, never on input; the frontend falls back to its TS gate on any
/// rejection.
#[tauri::command]
pub fn ocr_classify_ink(strokes: Vec<Stroke>) -> Result<GateOutcome, String> {
    Ok(classify_at(&strokes))
}

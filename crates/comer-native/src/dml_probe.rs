//! Probe the DirectML graphics stack before anything may register the
//! DirectML execution provider. ort's Windows static prebuilt compiles the
//! provider into every binary that links it, so build.rs turns DirectML.dll
//! and its d3d12/dxgi/dxcore dependencies into delay-load imports
//! (`/DELAYLOAD` + delayimp.lib): the loader never resolves them at process
//! start, and they are loaded only when a call goes through the thunks.
//! Nothing on the CPU path calls them.
//!
//! This module is the single decision point for execution-provider selection:
//! whoever registers a DirectML EP in the future must consult
//! [`DirectMlProbe`] first, so a machine without the graphics stack falls back
//! to the CPU provider with one log line instead of dying with
//! STATUS_ENTRYPOINT_NOT_FOUND at a session-creation site. Today's pipeline
//! registers no provider at all — sessions run on ort's default CPU EP — and
//! the probe exists to keep that fallback provable and to guard the future
//! path. `MATHSCRAP_FORCE_NO_DIRECTML=1` forces the missing-DLL outcome for
//! tests without touching real files.
//!
//! `LoadLibraryExW(..., LOAD_LIBRARY_SEARCH_SYSTEM32)` deliberately searches
//! System32 only: the in-box copy is the one we care about, and a DLL planted
//! beside the executable must not flip the decision.

use std::sync::OnceLock;

/// Test switch: set to `1` to pretend every graphics-stack DLL is missing.
pub const FORCE_MISSING_ENV: &str = "MATHSCRAP_FORCE_NO_DIRECTML";

/// The DLLs the DirectML provider's imports resolve against, spelled exactly
/// as the import table names them (build.rs /DELAYLOAD matches the same).
const DLLS: [&str; 4] = ["DirectML.dll", "d3d12.dll", "dxgi.dll", "dxcore.dll"];

/// Outcome of probing the graphics stack, DLL by DLL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirectMlProbe {
    pub directml: bool,
    pub d3d12: bool,
    pub dxgi: bool,
    pub dxcore: bool,
    /// Set by the test switch: the DLLs may exist but are treated as absent.
    pub forced_missing: bool,
}

impl DirectMlProbe {
    /// Probe with the test switch honored.
    pub fn detect() -> DirectMlProbe {
        let forced_missing = matches!(std::env::var(FORCE_MISSING_ENV).as_deref(), Ok("1"));
        Self::detect_with(forced_missing)
    }

    /// Probe with the test switch decided explicitly, so tests can avoid
    /// touching the process environment.
    pub fn detect_with(forced_missing: bool) -> DirectMlProbe {
        if forced_missing {
            return DirectMlProbe { directml: false, d3d12: false, dxgi: false, dxcore: false, forced_missing: true };
        }
        #[cfg(windows)]
        {
            let [directml, d3d12, dxgi, dxcore] = DLLS.map(system_dll_present);
            DirectMlProbe { directml, d3d12, dxgi, dxcore, forced_missing: false }
        }
        #[cfg(not(windows))]
        {
            DirectMlProbe { directml: false, d3d12: false, dxgi: false, dxcore: false, forced_missing: false }
        }
    }

    /// Names of the graphics-stack DLLs reported absent by this probe.
    pub fn missing_dlls(&self) -> Vec<&'static str> {
        DLLS.iter()
            .zip([self.directml, self.d3d12, self.dxgi, self.dxcore])
            .filter(|(_, present)| !present)
            .map(|(name, _)| *name)
            .collect()
    }

    /// May the DirectML execution provider be registered on this machine?
    pub fn available(&self) -> bool {
        self.directml && self.d3d12 && self.dxgi && self.dxcore
    }

    /// Why the provider must stay off, for the fallback log line.
    pub fn unavailable_reason(&self) -> Option<String> {
        if self.available() {
            return None;
        }
        let reason = if self.forced_missing {
            format!("forced by {FORCE_MISSING_ENV}=1")
        } else {
            #[cfg(windows)]
            {
                format!("not found in System32: {}", self.missing_dlls().join(", "))
            }
            #[cfg(not(windows))]
            {
                "not Windows".to_string()
            }
        };
        Some(reason)
    }
}

/// The one line startup logs about execution-provider selection, cached so the
/// probe (and its message) happens exactly once per process. `OrtSession`
/// prints it before the first session is built; a future DirectML registration
/// must go through [`DirectMlProbe`] rather than re-deriving this.
pub fn execution_provider_log_line() -> &'static str {
    static LINE: OnceLock<&'static str> = OnceLock::new();
    *LINE.get_or_init(|| {
        let probe = DirectMlProbe::detect();
        let line = match probe.unavailable_reason() {
            None => "DirectML graphics stack available; sessions run on the CPU EP (no provider registered)".to_string(),
            Some(reason) => format!("DirectML unavailable, using CPU EP: {reason}"),
        };
        Box::leak(line.into_boxed_str())
    })
}

/// Print the decision, before the first session is built. One line, no panic,
/// no dialog — the CPU path is unaffected either way.
pub fn note_execution_provider() {
    eprintln!("{}", execution_provider_log_line());
}

#[cfg(windows)]
fn system_dll_present(name: &str) -> bool {
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;

    // kernel32 is on the plain import table, so calling it is safe by
    // construction. No windows-sys dependency needed for two functions.
    #[link(name = "kernel32")]
    extern "system" {
        fn LoadLibraryExW(lp_lib_file_name: *const u16, h_file: *mut c_void, dw_flags: u32) -> *mut c_void;
        fn FreeLibrary(h_lib_module: *mut c_void) -> i32;
    }
    const LOAD_LIBRARY_SEARCH_SYSTEM32: u32 = 0x0000_0800;

    let wide: Vec<u16> = std::ffi::OsStr::new(name).encode_wide().chain([0]).collect();
    let handle = unsafe { LoadLibraryExW(wide.as_ptr(), std::ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32) };
    if handle.is_null() {
        return false;
    }
    unsafe { FreeLibrary(handle) };
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forced_missing_reports_all_dlls_absent() {
        let probe = DirectMlProbe::detect_with(true);
        assert!(!probe.available());
        assert!(probe.forced_missing);
        let reason = probe.unavailable_reason().expect("forced missing must give a reason");
        assert!(reason.contains(FORCE_MISSING_ENV), "reason names the switch: {reason}");
    }

    #[test]
    fn available_probe_has_no_reason() {
        let probe = DirectMlProbe {
            directml: true,
            d3d12: true,
            dxgi: true,
            dxcore: true,
            forced_missing: false,
        };
        assert!(probe.available());
        assert_eq!(probe.unavailable_reason(), None);
    }

    #[test]
    fn partially_missing_stack_names_the_missing_dll() {
        let probe = DirectMlProbe {
            directml: true,
            d3d12: false,
            dxgi: true,
            dxcore: false,
            forced_missing: false,
        };
        assert!(!probe.available());
        assert_eq!(probe.missing_dlls(), vec!["d3d12.dll", "dxcore.dll"]);
        let reason = probe.unavailable_reason().expect("must give a reason");
        #[cfg(windows)]
        {
            assert!(reason.contains("d3d12.dll") && reason.contains("dxcore.dll"), "reason: {reason}");
            assert!(!reason.contains("DirectML.dll"), "present dll is not named: {reason}");
        }
        #[cfg(not(windows))]
        {
            assert_eq!(reason, "not Windows");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn non_windows_detect_reports_not_windows() {
        let probe = DirectMlProbe::detect_with(false);
        assert!(!probe.available());
        assert!(!probe.forced_missing);
        assert_eq!(probe.unavailable_reason().as_deref(), Some("not Windows"));
    }

    #[test]
    fn log_line_names_the_cpu_fallback_for_a_forced_probe() {
        let line = match DirectMlProbe::detect_with(true).unavailable_reason() {
            Some(reason) => format!("DirectML unavailable, using CPU EP: {reason}"),
            None => unreachable!(),
        };
        assert!(line.contains("using CPU EP"), "{line}");
    }
}

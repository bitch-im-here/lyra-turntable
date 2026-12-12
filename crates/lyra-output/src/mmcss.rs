//! MMCSS scheduling for the audio threads.
//!
//! Two threads register with the Multimedia Class Scheduler Service so Windows gives
//! them glitch-resistant priority (S04 / PLAN §5):
//!
//! * The **feeder** (render) thread joins the **"Pro Audio"** task — the highest
//!   audio class, for the sub-10 ms exclusive render loop.
//! * The **decode worker** joins the plain **"Audio"** task (ADR-017 fix 4): it is
//!   not a render thread, so it must stay *below* the feeder, but above normal so a
//!   CPU-stress load cannot starve the expensive DSD→PCM first fill. Measured effect
//!   is in `docs/benchmarks/2026-12-12-underrun-fix.md`.
//!
//! The registration is undone when the guard drops.

use windows::core::{w, PCWSTR};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::System::Threading::{
    AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW,
};

/// RAII guard that keeps the current thread registered with an MMCSS task for its
/// lifetime. Build one with [`MmcssGuard::pro_audio`] (feeder) or
/// [`MmcssGuard::audio`] (decode worker).
pub struct MmcssGuard {
    handle: HANDLE,
}

impl MmcssGuard {
    /// Join `task` (a static MMCSS task name) on the calling thread.
    ///
    /// Returns `None` if the OS declined (e.g. MMCSS unavailable); the caller then
    /// runs at normal priority rather than failing.
    fn enter(task: PCWSTR) -> Option<Self> {
        let mut task_index: u32 = 0;
        // SAFETY: `task` is a static, NUL-terminated wide string, and `task_index` is
        // a valid, writable out-param for the duration of the call.
        let result = unsafe { AvSetMmThreadCharacteristicsW(task, &mut task_index) };
        match result {
            Ok(handle) if !handle.is_invalid() => Some(Self { handle }),
            _ => None,
        }
    }

    /// Join the "Pro Audio" MMCSS task (the feeder / render thread).
    #[must_use]
    pub fn pro_audio() -> Option<Self> {
        Self::enter(w!("Pro Audio"))
    }

    /// Join the "Audio" MMCSS task (the decode worker — above normal, below the
    /// feeder's "Pro Audio").
    #[must_use]
    pub fn audio() -> Option<Self> {
        Self::enter(w!("Audio"))
    }
}

impl Drop for MmcssGuard {
    fn drop(&mut self) {
        if !self.handle.is_invalid() {
            // SAFETY: `handle` was returned by AvSetMmThreadCharacteristicsW on this
            // thread and has not been reverted yet.
            unsafe {
                let _ = AvRevertMmThreadCharacteristics(self.handle);
            }
        }
    }
}

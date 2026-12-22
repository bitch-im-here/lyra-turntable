//! Engine construction: spawn the control and worker threads and wire the channels.

use std::time::Duration;

use crossbeam_channel::Receiver;
use lyra_core::{EngineEvent, Result};
use lyra_output::OutputOptions;

use crate::config::EngineConfig;
use crate::control::{self, ControlMsg};
use crate::dsp::DspConfig;
use crate::handle::EngineHandle;
use crate::sink::{offline_sink_factory, wasapi_sink_factory, SinkFactory};
use crate::source::{real_source, SourceBox};
use crate::worker::{self, WorkerCmd, WorkerEvt};

/// The entry point to the playback engine.
///
/// [`Engine::new`] starts the engine and hands back an [`EngineHandle`] (to send
/// commands and shut down) and a [`Receiver`] of [`EngineEvent`] (state, position,
/// track, format, underruns, errors). The engine is otherwise opaque: all control
/// is through the handle, all observation through the event receiver.
pub struct Engine {
    _private: (),
}

impl Engine {
    /// Start the engine with the given configuration.
    ///
    /// Spawns the control and decode-worker threads. The output device is **not**
    /// opened until a track plays, so construction succeeds even with no endpoint
    /// available (opening then surfaces as an [`EngineEvent::Error`]).
    ///
    /// # Errors
    /// Currently infallible for the real backend, but returns [`Result`] so future
    /// eager validation (e.g. device selection) can report a failure here.
    // The `(handle, receiver)` return is the S05 contract, not `Self`.
    #[allow(clippy::new_ret_no_self)]
    pub fn new(config: EngineConfig) -> Result<(EngineHandle, Receiver<EngineEvent>)> {
        // Initialise opt-in diagnostics (LYRA_DIAG) up front so ENABLED is latched
        // before the worker processes any command — otherwise the first engine-side
        // `mark` calls (DSD probes during the first load, before the device opens)
        // would short-circuit on a still-false `enabled()` and be lost.
        lyra_output::diag::init();
        applog::applog!(
            info,
            CRT_ENG,
            2,
            "engine created",
            P2("device", format!("{:?}", config.device)),
            P2("mode", format!("{:?}", config.mode))
        );
        let opts = OutputOptions {
            tap_path: config.tap_path.clone(),
            allow_poll_fallback: config.allow_poll_fallback,
        };
        let dsp = DspConfig {
            eq: config.eq.clone(),
            crossfeed: config.crossfeed,
            gain_db: config.gain_db,
        };
        let source = real_source(
            config.device.clone(),
            config.mode,
            config.force_dop,
            config.force_pcm,
            dsp.is_active(),
        );
        let sink = match &config.offline {
            Some(path) => offline_sink_factory(path.clone())?,
            None => wasapi_sink_factory(config.device.clone(), config.mode, opts),
        };
        Ok(Self::spawn(source, sink, config.gapless_preroll, dsp))
    }

    /// Construct with injected source/sink factories (used by tests to drive the
    /// transport against in-memory fakes, no audio and no hardware).
    #[cfg(test)]
    pub(crate) fn with_factories(
        source: SourceBox,
        sink: SinkFactory,
        preroll: Duration,
    ) -> (EngineHandle, Receiver<EngineEvent>) {
        Self::spawn(source, sink, preroll, DspConfig::default())
    }

    /// Shared spawn path: create the channels and the two threads.
    fn spawn(
        source: SourceBox,
        sink: SinkFactory,
        preroll: Duration,
        dsp: DspConfig,
    ) -> (EngineHandle, Receiver<EngineEvent>) {
        let (event_tx, event_rx) = crossbeam_channel::unbounded::<EngineEvent>();
        let (control_tx, control_rx) = crossbeam_channel::unbounded::<ControlMsg>();
        let (wcmd_tx, wcmd_rx) = crossbeam_channel::unbounded::<WorkerCmd>();
        let (wevt_tx, wevt_rx) = crossbeam_channel::unbounded::<WorkerEvt>();

        let worker_join = std::thread::Builder::new()
            .name("lyra-decode-worker".into())
            .spawn(move || worker::run(wevt_tx, wcmd_rx, sink, source, preroll, dsp))
            .expect("spawn decode worker");

        let control_join = std::thread::Builder::new()
            .name("lyra-control".into())
            .spawn(move || control::run(control_rx, wevt_rx, wcmd_tx, event_tx, worker_join))
            .expect("spawn control thread");

        (EngineHandle::new(control_tx, control_join), event_rx)
    }
}

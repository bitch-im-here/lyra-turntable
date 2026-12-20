// Lyra Turntable: Tauri application shell, command registration, and lifecycle wiring.
use std::thread;

use tauri::{AppHandle, Emitter, Manager, RunEvent};

// Native playback engine surface (P4): engine control + events, device
// enumeration, app settings, and the playlist/tag/artwork commands.
mod albums;
mod audio_files;
mod crossfeed;
mod devicewatch;
mod dop_restore;
mod dsd_test;
mod engine;
mod eq;
mod file_dialog;
mod foobar;
mod library;
mod logging;
mod paths;
mod quality;
mod replaygain;
mod settings;
mod signalpath;
#[cfg(feature = "soulseek")]
mod soulseek;
mod uilog;
mod volume;
mod window_aspect;

/// Defense-in-depth renderer-crash recovery (controller Round 1 #1). If the WebView2
/// render process dies (OOM, GPU-driver crash, …) the page would otherwise go blank;
/// this logs the `ProcessFailedKind` and reloads the page so the app recovers instead
/// of showing a dead window. (The `chrome-error://` seen under the test harness was a
/// *different* thing — a `cargo` build loads the dev-server URL, which 404s without
/// Vite running; a real installed build embeds the frontend and never hits that.)
#[cfg(windows)]
fn install_webview_crash_recovery(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.with_webview(|wv| {
        use webview2_com::ProcessFailedEventHandler;
        // SAFETY: with_webview runs this on the webview's own (UI) thread.
        unsafe {
            let controller = wv.controller();
            let core = match controller.CoreWebView2() {
                Ok(c) => c,
                Err(_) => return,
            };
            let core_for_reload = core.clone();
            let handler = ProcessFailedEventHandler::create(Box::new(move |_sender, args| {
                let kind = args.as_ref().and_then(|a| {
                    let mut k = Default::default();
                    a.ProcessFailedKind(&mut k).ok().map(|_| k)
                });
                applog::applog!(
                    error,
                    APP_MAIN,
                    5,
                    "webview process failed, reloading",
                    P2("kind", format!("{kind:?}"))
                );
                let _ = core_for_reload.Reload();
                Ok(())
            }));
            let mut token = Default::default();
            let _ = core.add_ProcessFailed(&handler, &mut token);
        }
    });
}

#[cfg(not(windows))]
fn install_webview_crash_recovery(_app: &AppHandle) {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Absolutize before logging::init() moves the working directory (Open with can pass relative paths).
    let args = logging::absolutize_args(
        std::env::args().skip(1),
        &std::env::current_dir().unwrap_or_default(),
    );
    logging::init();
    applog::applog!(
        info,
        APP_MAIN,
        1,
        "=== START ===",
        P2("version", env!("CARGO_PKG_VERSION")),
        P2(
            "config_dir",
            std::env::current_dir()
                .unwrap_or_default()
                .display()
                .to_string()
        ),
        P2("args", args.len())
    );
    foobar::set_pending(foobar::files_from(args));

    let app = tauri::Builder::default()
        // must be the first plugin: a second launch (e.g. Open with) hands its files to this window
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            // The second process's own cwd decides what a relative path means.
            let files = foobar::files_from(logging::absolutize_args(
                argv.into_iter().skip(1),
                std::path::Path::new(&cwd),
            ));
            applog::applog!(
                info,
                APP_MAIN,
                2,
                "second launch handed over",
                P2("files", files.len())
            );
            if !files.is_empty() {
                let _ = app.emit("open-files", files);
            }
            foobar::show_main(app);
        }))
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(engine::EngineState::default())
        .manage(library::LibraryState::default())
        .manage(quality::QualityState::default())
        .manage(replaygain::ReplayGainState::default())
        .manage(albums::AlbumsState::default())
        .manage(devicewatch::DeviceWatchSeam::default())
        .manage({
            #[cfg(feature = "soulseek")]
            {
                soulseek::SoulseekState::default()
            }
            #[cfg(not(feature = "soulseek"))]
            {
                ()
            }
        })
        .invoke_handler(tauri::generate_handler![
            // foobar2000 backend (unchanged)
            foobar::fb_add,
            foobar::fb_command,
            foobar::take_pending,
            foobar::quit_app,
            // native engine control + events
            volume::endpoint_volume_get,
            volume::endpoint_volume_set,
            volume::endpoint_meter_get,
            engine::engine_start,
            engine::engine_send,
            engine::engine_shutdown,
            engine::engine_running,
            engine::engine_status,
            engine::devices,
            // per-device DSD Test DoP flow (feat-ui-002)
            dsd_test::dsd_test_play,
            dsd_test::dsd_test_stop,
            // R20: crash-safe endpoint-volume restore around Test DoP
            dop_restore::dsd_test_arm_restore,
            dop_restore::dsd_test_disarm_restore,
            // app settings
            settings::settings_get,
            settings::settings_set,
            settings::default_touched_get,
            settings::default_touched_set,
            // equalizer (ADR-018)
            eq::eq_get,
            eq::eq_set,
            eq::eq_read_text,
            // playlist / tag / artwork (P4.2 wiring pending)
            library::playlists_list,
            library::playlists_create,
            library::playlists_items,
            library::playlists_queue,
            library::playlists_add,
            library::playlists_remove,
            library::playlists_reorder,
            library::playlists_reorder_list,
            library::playlists_set_loop,
            library::playlists_delete,
            library::playlists_clear,
            library::playlists_import_m3u,
            library::playlists_export_m3u,
            library::tags_read,
            library::artwork_read,
            // audio-quality analysis (ADR-019)
            quality::quality_analyze_track,
            quality::quality_scan_library,
            quality::quality_cancel,
            quality::quality_scanning,
            quality::quality_cached_results,
            devicewatch::devicewatch_inject,
            // crossfeed (ADR-020)
            crossfeed::crossfeed_get,
            crossfeed::crossfeed_set,
            // ReplayGain (ADR-021)
            replaygain::replaygain_get,
            replaygain::replaygain_set,
            replaygain::replaygain_resolve,
            replaygain::replaygain_apply,
            replaygain::replaygain_scan,
            replaygain::replaygain_cancel,
            replaygain::replaygain_scanning,
            replaygain::replaygain_write_tags,
            // signal path (ADR-022)
            signalpath::signal_path_get,
            // album library (ADR-023)
            albums::albums_build,
            albums::albums_query,
            albums::albums_facets,
            albums::albums_detail,
            albums::album_cover,
            // Soulseek plugin (S10 / ADR-014); excluded in Store builds (--no-default-features).
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_status,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_enable,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_disable,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_set_credentials,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_search,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_set_search_filters,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_download,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_cancel,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_clear_finished,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_transfers,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_imports,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_open_folder,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_library_roots,
            #[cfg(feature = "soulseek")]
            soulseek::soulseek_test_emit_search,
            window_aspect::window_set_aspect,
            uilog::ui_log,
        ])
        .on_window_event(|window, event| match event {
            // The window is fixed-size, so any of these is worth a line when "resize" misbehaves.
            tauri::WindowEvent::Resized(size) => {
                applog::applog!(
                    info,
                    APP_WIN,
                    1,
                    "window resized",
                    P2("label", window.label()),
                    P2("width", size.width),
                    P2("height", size.height)
                );
            }
            tauri::WindowEvent::ScaleFactorChanged {
                scale_factor,
                new_inner_size,
                ..
            } => {
                applog::applog!(
                    info,
                    APP_WIN,
                    2,
                    "window scale factor changed",
                    P2("label", window.label()),
                    P2("scale", scale_factor),
                    P2("width", new_inner_size.width),
                    P2("height", new_inner_size.height)
                );
            }
            tauri::WindowEvent::Moved(pos) => {
                applog::applog!(
                    debug,
                    APP_WIN,
                    3,
                    "window moved",
                    P2("x", pos.x),
                    P2("y", pos.y)
                );
            }
            tauri::WindowEvent::Focused(on) => {
                applog::applog!(debug, APP_WIN, 4, "window focus", P2("focused", on));
            }
            _ => {}
        })
        .setup(|app| {
            // Under the real-app test harness (LYRA_E2E=1) skip the HKCU "Open with"
            // registration so the suite never modifies the real machine's file
            // associations. Everything else runs as normal (temp profiles isolate settings).
            if std::env::var_os("LYRA_E2E").is_none() {
                thread::spawn(foobar::register_open_with);
            }
            // R20: if a previous run was closed/crashed mid Test-DoP, the DAC may be
            // left turned down. Honor any armed restore now (and clear it).
            dop_restore::restore_if_armed(app.handle());
            // Watch for the saved output device being unplugged / replugged (hot-plug)
            // so playback pauses with a friendly message and switches back when it
            // returns — without ever changing a Windows audio setting.
            devicewatch::start(app.handle().clone());
            // Recover automatically if the WebView2 render process ever crashes.
            install_webview_crash_recovery(app.handle());
            // Keep manual OS resize drags strictly proportional to the UI stage aspect.
            window_aspect::install(app.handle());
            // If the user left the Soulseek plugin ON with stored credentials, start
            // the slskd sidecar in the background now (fix-slsk R61) — never blocks
            // launch, and does nothing when it was off or has no credentials.
            #[cfg(feature = "soulseek")]
            soulseek::autostart(app.handle());
            // Open-with registration is backend-agnostic (it just launches Lyra). The
            // native engine is the default and only path a fresh user ever lands on
            // (P8.4): Lyra never starts or requires foobar2000. foobar2000 is launched
            // ONLY when the hidden legacy backend is explicitly selected AND it is
            // actually installed — never on the default/native path, and never two
            // players at once.
            let native = settings::load(app.handle()).backend == "native";
            foobar::launch_if_legacy(native);
            foobar::build_tray(app, native)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building the app");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            // Stop any DoP test stream before raising the endpoint volume.
            engine::shutdown_on_exit(app);
            dop_restore::restore_if_armed(app);
            // Stop the Soulseek sidecar + its poll threads (kill only what we started).
            #[cfg(feature = "soulseek")]
            soulseek::shutdown_on_exit(&app.state::<soulseek::SoulseekState>());
            foobar::shutdown_on_exit();
            applog::applog!(info, APP_MAIN, 3, "=== END ===");
        }
    });
}

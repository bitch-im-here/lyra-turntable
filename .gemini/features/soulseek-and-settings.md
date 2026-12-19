# Flow: Soulseek Plugin & Settings / DSD Delivery

## Key Files
- Soulseek frontend: `src/features/soulseek/{SoulseekPanel.tsx,SlskSearch.tsx,SlskResultsList.tsx,SlskDownloads.tsx,SlskSettings.tsx,SlskSetup.tsx,useSoulseek.ts,filter.ts,io.ts,types.ts,soulseek.css}`
- Soulseek backend: `src-tauri/src/soulseek/{mod.rs,models.rs,pollers.rs}`, `crates/lyra-soulseek/`
- Settings & DSD: `src/features/settings/{SettingsPanel.tsx,DsdDelivery.tsx,appearance.ts,settingsPrefs.ts,settings.css}`, `src-tauri/src/{settings.rs,dsd_test.rs,dop_restore.rs,volume.rs}`

## Soulseek Sidecar Flow
1. **Off by default:** `Soulseek` does not launch `slskd` until the user saves credentials (stored in Windows Credential Manager) and enables the plugin (`soulseek_enable`, downloading/SHA-256 verifying `slskd` on first use).
2. **Search & Quality Filters:** Live search results emit on `soulseek://search/<id>`, pre-filtered server-side before emit cap and coalesced client-side (`<= 4/s`) across user → folder → file rows (`SlskResultsList`). `SlskSearch.tsx` reads `onToast` via `onToastRef` so parent playback re-renders never re-push backend filter updates.
3. **Downloads, Resolved Imports & Open Folder:**
   - Default downloads dir is `…\Music\Lyra Soulseek`.
   - When a transfer finishes (`soulseek_transfers` / `soulseek_imports`), `SlskDownloads` resolves known local file paths via `imports[transfer.id]` or fallback path matching so finished downloads immediately show **Play** and **Show in Library** instead of getting stuck on `"Importing…"`.
   - **Open folder** button triggers `soulseek_open_folder` (using `explorer /select,<path>` on Windows) to reveal the downloaded track (or downloads root) directly in File Explorer.
   - Completed files are imported into Default Playlist via `usePlaylistManager.importDownloadedFile` and never touch shared read-only library folders.

## Settings Persistence & DSD `Test DoP`
- **Atomic Patch Updates (`SettingsPanel.tsx` & `settings.rs`):**
  - Pending draft edits track dirty state (`unsavedLabel`) until clicking **Apply**.
  - **Apply** builds a diff-only `SettingsPatch` and awaits `settings_set`; `settings::update` locks a file writer, reads current `settings.json`, applies only modified fields, and writes atomically via temp file + rename so concurrent writers (e.g. `set_soulseek_downloads_dir` or `default_touched_set`) never overwrite each other.
  - Legacy `asio` entries in persisted settings normalize safely to `exclusive` + `auto`.
- **Crash-Safe `Test DoP` (`DsdDelivery.tsx` & `dop_restore.rs`):**
  - Before lowering endpoint volume for the 5-second DSD64 DoP verification signal, `dsd_test_arm_restore` persists recovery level on disk; if the app exits/crashes or volume restore fails, `dop_restore::restore_if_armed` retries recovery on next start/exit and keeps the record armed if the endpoint is disconnected (`dsdRestorePending`).

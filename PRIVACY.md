# Privacy Policy — Lyra - Hi-Res Music Player

Last updated: 2026-12-23

Lyra - Hi-Res Music Player ("Lyra") is a local-first desktop audio player. We do **not** collect, sell, rent, or transmit personal analytics, telemetry, or usage tracking data to the developers or any third party.

## 1. Local Data Stored on Your Device
All application preferences and caches stay locally on your PC inside `%APPDATA%\com.hoai.turntable`:
- Playback settings, audio output device preferences, EQ/Crossfeed/ReplayGain presets, and UI theme preferences (`settings.json`).
- User playlists, track metadata, and audio quality scan results (`playlists.sqlite`).
- Local diagnostic application logs (`logs/app.*.log`).

None of this data leaves your computer unless you manually export or share a file.

## 2. Local Audio Files & Folders
When you open files or select music folders for playback, playlist management, ReplayGain scanning, or lossless quality verification, Lyra reads those audio files strictly locally on your device.

## 3. Edition Differences (Microsoft Store vs. GitHub Standalone)
- **Microsoft Store Edition:** Distributed strictly as an offline/local Hi-Res music player (plus optional loopback connection to a local `foobar2000` Beefweb server on `127.0.0.1:8880` if manually enabled in Advanced settings). The Microsoft Store edition **does not include** the Soulseek P2P plugin, does **not** download third-party executables, and does **not** store any P2P credentials.
- **GitHub Standalone Edition (Optional Soulseek Plugin, Off by Default):** If you install the standalone GitHub release and explicitly choose to enable the Soulseek plugin in Settings, Lyra downloads the official `slskd` binary from `github.com/slskd/slskd` (verifying its SHA-256 hash), stores your Soulseek username/password locally in Windows Credential Manager, and connects only to the Soulseek peer-to-peer network to perform searches, transfers, and folder shares initiated by you.

### What the Soulseek plugin sends, and how to turn it off
The plugin is in the GitHub edition only, and it is **off** until you turn it on in Settings. When it is on:
- On first use, Lyra downloads `slskd` from `github.com`. GitHub sees your IP address, as with any download.
- `slskd` signs in to the Soulseek server with your Soulseek username and password.
- Your search terms go to the Soulseek network. Other Soulseek users see your username and your IP address
  when you download from them, and they can browse the folders you choose to share. Nothing is shared
  unless you pick folders.
- Lyra's developers receive none of this data.

To stop all of this, turn the plugin off in Settings. Lyra then stops `slskd` and sends nothing to the Soulseek network.

## 4. Runtime & Contact
Lyra uses the system Microsoft Edge WebView2 runtime on Windows to render its interface. No advertising SDKs or analytics trackers are bundled.

Questions? Open an issue at:
https://github.com/bitch-im-here/lyra-turntable/issues

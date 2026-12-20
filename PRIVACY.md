# Privacy Policy — Lyra - Hi-Res Music Player

Last updated: 2026-12-20

Lyra - Hi-Res Music Player ("Lyra") is a local-first desktop audio player. We respect your privacy and do **not** collect, sell, rent, or transmit personal analytics, telemetry, or usage tracking data.

## 1. Local Data Stored on Your Device
All application state is stored locally on your PC inside your Windows user configuration folder (`%APPDATA%\com.hoai.turntable`) and Windows Credential/Registry storage where applicable:
- Playback settings, audio output device preferences, EQ/Crossfeed/ReplayGain presets, and UI theme preferences (`settings.json`).
- User playlists, track metadata, and audio quality scan verdicts (`playlists.sqlite` / quality cache).
- Diagnostic application logs (`logs/app.*.log`), stored locally on your machine only.

This data never leaves your computer unless you manually share a log or backup file.

## 2. Local Audio Files & Folders
When you open files or select music folders for playback, playlist creation, ReplayGain scanning, or lossless quality verification, Lyra reads those audio files strictly locally on your device. No file lists, tags, or audio samples are uploaded to any external server.

## 3. Optional Network & Integration Features
- **Legacy foobar2000 Mode (Optional):** If enabled in Settings, Lyra communicates solely with the local Beefweb server on your own machine (`http://127.0.0.1:8880` / `http://localhost:8880`).
- **Soulseek P2P Integration (Optional, Off by Default):** If you explicitly enable the Soulseek plugin in Settings and enter your own Soulseek account credentials, Lyra connects to the Soulseek network via the `slskd` sidecar using those credentials solely to perform searches and file transfers you initiate. Your Soulseek credentials are stored locally and never sent to the Lyra developers.

## 4. Third-Party Services
Lyra uses the system Microsoft Edge WebView2 runtime on Windows to render its interface. No third-party advertising SDKs, crash-reporting clouds, or analytics trackers are bundled.

## 5. Contact & Questions
If you have any questions about this Privacy Policy, please open an issue at:
https://github.com/bitch-im-here/lyra-turntable/issues

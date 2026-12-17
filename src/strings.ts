// Single string table for the app's UI strings (polish backlog item 3: keep an
// English/Vietnamese toggle possible). The app UI is Vietnamese today, so `S`
// points at the Vietnamese table; an English mirror lives alongside it so a
// future language switch is a one-line change (set `lang` and re-export `S`).
//
// New UI strings must be added here, not inlined, so the toggle stays feasible.

export type Lang = "vi" | "en";

// Soulseek plugin screen (slsk-ui). English-first; spread into both tables so the
// two language tables keep identical keys. A later pass can localise these.
const slsk = {
  slskDockLabel: "Soulseek",
  slskKicker: "Soulseek",
  slskOn: "On",
  slskOff: "Off",

  // Tabs
  slskTabSearch: "Search",
  slskTabDownloads: "Downloads",
  slskTabSettings: "Settings",

  // First-run setup
  slskSetupKicker: "Soulseek · First run",
  slskSetupTitle: "Find music on the Soulseek network",
  slskPoint1: "Search the Soulseek peer-to-peer network and download music other members share.",
  slskPoint2: "The first time you enable it, Lyra downloads the slskd engine (~55 MB) and starts it.",
  slskPoint3: "Soulseek is a sharing community — members are expected to share some folders back (you choose which, later).",
  slskPoint4: "It's off by default; nothing runs in the background until you turn it on.",
  slskUsernameLabel: "Soulseek username",
  slskPasswordLabel: "Password",
  slskPasswordHint: "Saved in the Windows Credential Manager, never on disk. Once saved, the password is never shown again.",
  slskEnableBtn: "Enable Soulseek",
  slskEnableSub: "~55 MB one-time download of the slskd engine",
  slskAgplNote: "slskd is an open-source Soulseek client (AGPL-3.0). Lyra bundles no account — you sign in with your own Soulseek login, and your downloaded files are the only thing added to your library.",

  // Enable progress phases
  slskPhaseDownloading: "Downloading slskd",
  slskPhaseVerifying: "Verifying…",
  slskPhaseStarting: "Starting…",
  slskEnabling: "Enabling Soulseek…",

  // Enable errors
  slskErrAuth: "Sign-in failed — check your username and password.",
  slskErrPort: "A port was busy — Lyra switched automatically. Try again.",
  slskErrDownload: "Couldn't download slskd (network error).",
  slskErrOther: "Couldn't enable Soulseek.",
  slskRetry: "Retry",

  // Status line
  slskConnected: "Connected",
  slskLoggedInAs: "logged in as",
  slskNotLoggedIn: "Signed in to slskd; not logged in to Soulseek yet.",
  slskSignedInStored: "Saved · turn the plugin on to connect",

  // Search
  slskSearchTitle: "Search the network",
  slskSearchPlaceholder: "Artist, album or track…",
  slskSearchBtn: "Search",
  slskFilterFlac: "FLAC",
  slskFilterDsd: "DSD · dsf/dff",
  slskFilterLossless: "Lossless only",
  slskFilterBitDepth: "bit-depth",
  slskFilterSampleRate: "sample-rate",
  slskSearching: "Searching…",
  slskFiles: "files",
  slskUsers: "users",
  slskLive: "live",
  slskSearchComplete: "search complete",
  slskFound: "Found",
  slskFreeSlot: "free slot",
  slskQueued: "queued",
  slskQueue: "queue",
  slskDownloadFolder: "Download folder",
  slskDownloadFile: "Download",
  slskSearchEmptyTitle: "Search the Soulseek network",
  slskSearchEmptyBody: "Type an artist, album or track. Add FLAC / DSD / bit-depth filters to narrow it.",
  slskNoResultsTitle: "No files matched",
  slskNoResultsBody: "Nothing matched your search with these filters. Loosen a filter or try another spelling.",
  slskNoResultsFor: "No results for “{q}”",
  slskNoResultsHint: "Check the spelling, try fewer words, or turn off the quality filters.",
  slskNoMatchTitle: "No files match these filters",
  slskNoMatchBody: "Results came back, but none match the quality filters. Turn a filter off to see them.",
  slskClearFilters: "Clear filters",
  slskSearchingTitle: "Searching the network…",
  slskSearchingBody: "Looking for “{q}” across Soulseek users. Results appear as peers answer.",
  slskSearchErrorTitle: "Search failed",
  slskSearchErrorBody: "Couldn't run the search. The Soulseek engine may be reconnecting — try again in a moment.",
  slskMatch: "match",
  slskOf: "of",
  slskShowMore: "Show more results",
  slskTruncated: "showing the first {n} — refine your search to narrow it",
  slskTruncatedMatch: "showing {shown} of {total} matching files — refine your search to narrow it",
  slskNotRunningTitle: "The Soulseek engine isn't running.",
  slskStartIt: "Start it",
  slskNotRunningBody: "Enable Soulseek to search.",

  // Downloads
  slskDownloadsTitle: "Downloads",
  slskTransfers: "transfers",
  slskActive: "active",
  slskClearFinished: "Clear finished",
  slskDownloading: "Downloading",
  slskQueuedLine: "Queued",
  slskInLine: "in line",
  slskAddedToLibrary: "Added to library",
  slskPlay: "Play",
  slskShowInLibrary: "Show in Library",
  // Shown on a succeeded row while the local path is still unknown (the import
  // event hasn't landed yet): a plain status chip, NOT a faded Play button (task 4).
  slskImporting: "Importing…",
  slskFailed: "Failed",
  slskCancel: "Cancel",
  slskClear: "Clear",
  slskFrom: "from",
  slskTotal: "total",
  slskDownloadsEmptyTitle: "No downloads yet",
  slskDownloadsEmptyBody: "Files you download from Search show up here.",

  // Settings tab
  slskSettingsTitle: "Settings",
  slskSetEngine: "Engine",
  slskSetPlugin: "Soulseek plugin",
  slskRunning: "Running",
  slskStoppedState: "Stopped",
  slskSetAccount: "Account",
  slskChangeBtn: "Change…",
  slskAccountHint: "Password saved in Windows Credential Manager · never shown",
  slskSetDownloadsFolder: "Downloads folder",
  slskBrowseBtn: "Browse…",
  slskSetShares: "Shared folders",
  slskSharesIntro: "Soulseek is a sharing community — members are expected to share some music back. Default: nothing is shared. Add read-only shares from your library roots.",
  slskReadOnly: "read-only",
  slskAddShare: "+ Add a folder to share…",
  slskSharesWarn: "Default is no shared folders. Library roots are offered as read-only shares — Lyra never writes to your music files.",
  slskPorts: "Ports",
  slskWebPort: "Web port",
  slskListenPort: "Listen port",
  slskWebPortAuto: "auto",
  slskPortsHint: "Web is loopback only (127.0.0.1); if 5030 is busy Lyra bumps it automatically.",
  slskUploads: "Uploads",
  slskComingSoon: "Coming soon",
  slskUploadSlots: "Upload slots",
  slskSpeedLimit: "Speed limit",
  slskUnlimited: "Unlimited",
  slskRestarting: "Restarting…",
  slskChangeAccountTitle: "Change Soulseek account",
  slskApplyRestartNote: "Changing ports, downloads folder or shares restarts the Soulseek engine.",
  slskCancelBtn: "Cancel",
  slskSaveBtn: "Save",
} as const;

const vi = {
  // Settings panel. "Cài đặt" = Settings.
  settingsTitle: "Cài đặt",
  settingsBtn: "Cài đặt",
  close: "Đóng",

  // "Bộ máy phát" = Player backend.
  backendLabel: "Bộ máy phát",
  backendFoobar: "foobar2000 (cần cài foobar2000)", // legacy path, requires foobar2000
  backendNative: "Lyra (bit-perfect)", // the new native engine, default
  // Lyra is the standalone default; foobar2000 is a legacy fallback.
  backendHint: "Lyra là bộ máy bit-perfect mặc định; không cần foobar2000.",
  // "Nâng cao / cũ" = Advanced / Legacy.
  backendLegacyLabel: "Nâng cao / cũ",
  backendLegacyHint: "Chỉ dùng foobar2000 nếu bạn thực sự cần đường cũ; cần cài sẵn foobar2000.",

  // "Thiết bị ra" = Output device.
  deviceLabel: "Thiết bị ra",
  deviceSystemDefault: "Mặc định hệ thống", // System default
  deviceDefaultTag: "(mặc định)", // (default)
  playingOn: "Đang phát trên:", // Playing on:
  maxRate: "tối đa", // "max" (as in max exclusive rate)

  // "Chế độ" = Mode.
  modeLabel: "Chế độ",
  modeExclusive: "WASAPI độc quyền (bit-perfect)", // exclusive
  modeShared: "WASAPI chia sẻ (không bit-perfect)", // shared, not bit-perfect
  modeAsio: "ASIO",
  // "Chế độ chia sẻ không bit-perfect (Windows có thể trộn/đổi tần số)."
  modeHint: "Chế độ chia sẻ không bit-perfect: Windows có thể trộn và đổi tần số.",

  // DSD routing.
  dsdLabel: "DSD",
  dsdAuto: "Tự động", // auto
  dsdDop: "DoP",
  dsdNative: "Native (ASIO)",
  dsdPcm: "PCM (chuyển đổi)", // convert to PCM
  // "DoP/Native cần DAC hỗ trợ (ADR-009); trên laptop này PCM là đường chạy được."
  dsdHint: "DoP và Native cần DAC hỗ trợ (ADR-009). Trên laptop này, PCM là đường chạy được.",

  // "Sẽ áp dụng khi app chuyển sang máy phát Lyra." Changing the backend only
  // persists the choice now; P4.5 wires it to the running engine.
  applyNote: "Lựa chọn được lưu lại và sẽ áp dụng khi app chuyển sang máy phát Lyra.",

  // Volume knob locked in bit-perfect mode (Turntable).
  // "Bit-perfect: âm lượng khóa ở 0 dB; chỉnh ở DAC/amply."
  volumeLockedTip: "Bit-perfect: âm lượng khóa ở 0 dB; chỉnh ở DAC/amply",

  // Bit-perfect badge.
  badgeTitleBitPerfect: "Bit-perfect: phát nguyên vẹn tới DAC", // bit-perfect passthrough
  badgeTitleProcessed: "Không bit-perfect: tín hiệu bị xử lý", // processed / not bit-perfect

  // P4.5 backend switching.
  engineStarting: "Đang khởi động Lyra…", // native engine warming up (title fallback)
  backendNotReady: "Chưa sẵn sàng bộ máy phát", // the active backend is not connected yet
  savePlaylistTitle: "Lưu playlist", // native m3u export save-dialog title
  playlistSaved: "Đã lưu playlist", // toast after a native m3u export

  // Equalizer (ADR-018).
  eqTitle: "Bộ chỉnh âm",
  eqParametricTitle: "Chỉnh âm tham số",
  eqButtonTitle: "Mở bộ chỉnh âm",
  eqEnable: "Bật EQ",
  eqOn: "EQ BẬT",
  eqOff: "EQ TẮT",
  eqBypassHint: "Tắt EQ để quay lại bit-perfect",
  eqAb: "So sánh A / B",
  eqAbHint: "Giữ để nghe tín hiệu phẳng (B)",
  eqGraphic: "Đồ thị",
  eqParametric: "Tham số",
  eqCurveAria: "Đường đáp tuyến EQ",
  eqType: "Kiểu",
  eqFreq: "Tần số",
  eqGain: "Mức",
  eqOnCol: "Bật",
  eqRemoveFilter: "Xoá bộ lọc",
  eqNoFilters: "Chưa có bộ lọc — đường phẳng",
  eqAddFilter: "Thêm bộ lọc",
  eqAutoEqTitle: "Hồ sơ tai nghe (AutoEQ)",
  eqImportAutoEq: "Nhập ParametricEq.txt…",
  eqAutoEqHint: "Nhập hồ sơ AutoEQ của bạn (không kèm sẵn vì lý do bản quyền).",
  eqAutoEqError: "Không đọc được hồ sơ",
  eqAutoEqFilters: "bộ lọc",
  eqPreamp: "Tiền khuếch đại",
  eqAutoHeadroom: "Tự chừa headroom",
  eqNoClip: "không clip",
  eqPeak: "đỉnh",
  eqNoBoost: "không tăng",
  eqPreset: "Cài sẵn",
  eqSaveAs: "Lưu thành…",
  eqSaveAsPrompt: "Tên cài sẵn",
  eqCustom: "Tuỳ chỉnh",
  eqSettingsLabel: "Bộ chỉnh âm (EQ)",
  eqSettingsOpen: "Mở bộ chỉnh âm…",

  // Left column: VU meters + Now playing card (feat-ui-002).
  nowPlayingLabel: "Đang phát",
  nowPlayingSeek: "Tua trong bài",
  upNextNone: "Up next · —",
  vuMetersLabel: "Đồng hồ VU",
  vuMetersHint: "Kim VU theo mức phát thực; chỉ đọc mẫu, không ảnh hưởng bit-perfect.",
  vuOn: "Bật",
  vuOff: "Tắt",

  // Per-device DSD delivery (feat-ui-002, design-003).
  dsdDeliveryLabel: "Cách truyền DSD",
  dsdDeliveryPcm: "Chuyển sang PCM",
  dsdDeliveryPcmTag: "(an toàn, mặc định)",
  dsdDeliveryPcmHint: "Luôn phát được. DSD64 → PCM 176.4 kHz.",
  dsdDeliveryDop: "DoP",
  dsdDeliveryDopTag: "(DSD gốc qua USB)",
  dsdDeliveryDopHint: "DSD bit-perfect tới DAC hỗ trợ DoP.",
  dsdDeliveryNeedsTest: "cần kiểm tra trước",
  dsdDeliveryAsio: "Native ASIO",
  dsdDeliveryAsioTag: "(sẽ có sau, đang tắt)",
  dsdDeliveryRemembered: "Ghi nhớ cho thiết bị này",
  dsdTestButton: "Kiểm tra DoP…",
  dsdTestButtonHint: "Xác nhận DAC hiểu DoP trước khi bật.",
  dsdTestTitle: "Kiểm tra DoP trên thiết bị này",
  dsdTestWhy: "Vì sao cần kiểm tra?",
  dsdTestWhyBody: "Windows không biết DAC có nhận DoP hay không. Nếu không, luồng DoP sẽ phát ra nhiễu số rất to. Bài kiểm tra bảo vệ tai bạn:",
  dsdTestStep1: "Hạ âm lượng xuống mức an toàn",
  dsdTestStep2: "Phát ~5 giây tín hiệu DSD64 gần như im lặng",
  dsdTestStep3: "Bạn xác nhận DAC hiển thị “DSD”",
  dsdTestAmpHint: "Hãy vặn nhỏ amply trước khi kiểm tra.",
  dsdTestPlaying: "Đang phát tín hiệu kiểm tra",
  dsdTestVolumeHeld: "Âm lượng giữ ở mức thấp khi kiểm tra",
  dsdTestQuestion: "DAC có hiển thị DSD không — không phải PCM hay nhiễu?",
  dsdTestYes: "Có — bật DoP",
  dsdTestNo: "Không — giữ PCM",
  dsdTestCancel: "Huỷ",
  dsdTestKeepPcm: "Lyra giữ PCM đến khi bạn chọn Có. Bạn có thể đổi bất cứ lúc nào và kiểm tra lại sau khi đổi DAC hoặc driver.",
  dsdTestStart: "Bắt đầu kiểm tra",
  dsdTestUnplugged: "Thiết bị bị rút — huỷ kiểm tra, không đổi cài đặt.",
  dsdTestFailed: "DAC không báo DSD — giữ PCM.",
  dsdTestError: "Không thể chạy kiểm tra DoP. Hãy kiểm tra thiết bị và âm lượng.",
  dsdRestorePending: "Chưa khôi phục xong âm lượng. Hãy kiểm tra thiết bị trước khi phát nhạc.",
  dsdTestPassed: "Đã bật DoP — huy hiệu chuyển xanh.",
  dsdRetestPrompt: "DAC hoặc driver đã đổi — hãy kiểm tra DoP lại.",
  dsdRetestButton: "Kiểm tra lại",
  dsdBadgeDop: "Native DSD · DSD64 via DoP ✓",
  dsdBadgePcm: "DSD64 → PCM 176.4 kHz",
  dsdNoDevice: "Chọn một thiết bị ra cụ thể để đặt cách truyền DSD.",
  dsdFellBackToPcm: "DoP mở không được trên thiết bị này — đã quay lại PCM.",

  // Feature menu + Settings panel Apply flow (menu-001, R14).
  featuresLabel: "Tính năng",
  comingSoonTitle: "Sắp có",
  comingSoonBody: "Tính năng này đang được xây dựng ở phần máy (feat-engine-002). Nó sẽ xuất hiện ở đây khi sẵn sàng.",
  applyBtn: "Áp dụng",
  resetBtn: "Hoàn tác",
  unsavedLabel: "Có thay đổi chưa lưu",
  settingsAllSaved: "Đã lưu mọi thay đổi",
  settingsApplied: "Đã áp dụng cài đặt",
  discardTitle: "Bỏ thay đổi chưa lưu?",
  discardBody: "Bạn có thay đổi cài đặt chưa áp dụng. Bỏ chúng?",
  discardConfirm: "Bỏ thay đổi",
  discardCancel: "Ở lại",

  // Appearance (applied instantly).
  appearanceLabel: "Giao diện",
  appearanceInstant: "Áp dụng ngay — không cần khởi động lại.",
  trackChartLabel: "Biểu đồ mỗi bài",
  chartA1: "Phổ thời gian (spectrogram)",
  chartA2: "Đường phổ trung bình",
  chartA3: "Thước tần số + bit",
  libChartLabel: "Biểu đồ thư viện",
  chartB1: "Vòng kết luận",
  chartB2: "Phân tán khai báo–thực",
  chartB3: "Danh sách tệ nhất trước",

  // Player style (ui-007) — cosmetic skin for the left column, applied with Apply/Cancel.
  playerLabel: "Trình phát",
  playerStyleLabel: "Kiểu trình phát",
  playerTurntable: "Mâm đĩa",
  playerCassette: "Băng cassette",
  playerColourLabel: "Màu (cassette)",
  playerColourOrange: "Cam",
  playerColourBlack: "Đen + đỏ",
  playerMetersLabel: "Đồng hồ",
  playerMetersVu: "Kim VU",
  playerMetersLed: "LED thanh",
  playerHint: "Chỉ là lớp vỏ ngoài — không ảnh hưởng đường âm thanh hay bit-perfect.",

  // Soulseek plugin (slsk-ui). The vi table carries the English copy for now — the
  // Soulseek screen shipped English-first; a later pass can translate these.
  ...slsk,
};

const en: typeof vi = {
  settingsTitle: "Settings",
  settingsBtn: "Settings",
  close: "Close",

  backendLabel: "Player backend",
  backendFoobar: "foobar2000 (requires foobar2000)",
  backendNative: "Lyra (bit-perfect)",
  backendHint: "Lyra is the bit-perfect engine and the default; foobar2000 is not required.",
  backendLegacyLabel: "Advanced / Legacy",
  backendLegacyHint: "Use foobar2000 only if you specifically need the legacy path; it requires foobar2000 to be installed.",

  deviceLabel: "Output device",
  deviceSystemDefault: "System default",
  deviceDefaultTag: "(default)",
  playingOn: "Playing on:",
  maxRate: "max",

  modeLabel: "Mode",
  modeExclusive: "WASAPI exclusive (bit-perfect)",
  modeShared: "WASAPI shared (not bit-perfect)",
  modeAsio: "ASIO",
  modeHint: "Shared mode is not bit-perfect: Windows may mix and resample.",

  dsdLabel: "DSD",
  dsdAuto: "Auto",
  dsdDop: "DoP",
  dsdNative: "Native (ASIO)",
  dsdPcm: "PCM (convert)",
  dsdHint: "DoP and Native need a capable DAC (ADR-009). On this laptop PCM is the working path.",

  applyNote: "Your choice is saved and takes effect when the app switches to the Lyra backend.",

  volumeLockedTip: "Bit-perfect: volume locked at 0 dB; adjust on the DAC/amp",

  badgeTitleBitPerfect: "Bit-perfect: untouched passthrough to the DAC",
  badgeTitleProcessed: "Not bit-perfect: the signal is processed",

  engineStarting: "Starting Lyra…",
  backendNotReady: "Player backend not ready",
  savePlaylistTitle: "Save playlist",
  playlistSaved: "Playlist saved",

  eqTitle: "Equalizer",
  eqParametricTitle: "Parametric EQ",
  eqButtonTitle: "Open the equalizer",
  eqEnable: "Enable EQ",
  eqOn: "EQ ON",
  eqOff: "EQ OFF",
  eqBypassHint: "Bypass puts the signal back to bit-perfect",
  eqAb: "A / B compare",
  eqAbHint: "Hold to hear the flat signal (B)",
  eqGraphic: "Graphic",
  eqParametric: "Parametric",
  eqCurveAria: "EQ response curve",
  eqType: "Type",
  eqFreq: "Freq",
  eqGain: "Gain",
  eqOnCol: "On",
  eqRemoveFilter: "Remove filter",
  eqNoFilters: "No filters yet — curve is flat",
  eqAddFilter: "Add filter",
  eqAutoEqTitle: "Headphone profile (AutoEQ)",
  eqImportAutoEq: "Import ParametricEq.txt…",
  eqAutoEqHint: "Import your own AutoEQ profile (none bundled, for licence reasons).",
  eqAutoEqError: "Could not read that profile",
  eqAutoEqFilters: "filters",
  eqPreamp: "Preamp",
  eqAutoHeadroom: "Auto headroom",
  eqNoClip: "no clipping",
  eqPeak: "peak",
  eqNoBoost: "no boost",
  eqPreset: "Preset",
  eqSaveAs: "Save as…",
  eqSaveAsPrompt: "Preset name",
  eqCustom: "Custom",
  eqSettingsLabel: "Equalizer (EQ)",
  eqSettingsOpen: "Open the equalizer…",

  nowPlayingLabel: "Now playing",
  nowPlayingSeek: "Seek within track",
  upNextNone: "Up next · —",
  vuMetersLabel: "VU meters",
  vuMetersHint: "Needles follow the real playback level; metering only reads samples, so the path stays bit-perfect.",
  vuOn: "On",
  vuOff: "Off",

  dsdDeliveryLabel: "DSD delivery",
  dsdDeliveryPcm: "Convert to PCM",
  dsdDeliveryPcmTag: "(safe, default)",
  dsdDeliveryPcmHint: "Always plays. DSD64 → PCM 176.4 kHz.",
  dsdDeliveryDop: "DoP",
  dsdDeliveryDopTag: "(native DSD over USB)",
  dsdDeliveryDopHint: "Bit-perfect DSD to a DoP-capable DAC.",
  dsdDeliveryNeedsTest: "needs test first",
  dsdDeliveryAsio: "Native ASIO",
  dsdDeliveryAsioTag: "(coming later, disabled)",
  dsdDeliveryRemembered: "Remembered for this device",
  dsdTestButton: "Test DoP…",
  dsdTestButtonHint: "Confirms the DAC understands DoP before enabling it.",
  dsdTestTitle: "Test DoP on this device",
  dsdTestWhy: "Why a test?",
  dsdTestWhyBody: "Windows can't tell whether a DAC accepts DoP. If this one doesn't, the DoP stream plays as loud digital noise. The test protects your ears:",
  dsdTestStep1: "Volume lowered to a safe level",
  dsdTestStep2: "Plays ~5 s of near-silent DSD64 signal",
  dsdTestStep3: "You confirm the DAC shows “DSD”",
  dsdTestAmpHint: "Turn your amp down before testing.",
  dsdTestPlaying: "Playing test signal",
  dsdTestVolumeHeld: "Volume held low for the test",
  dsdTestQuestion: "Did your DAC show DSD — not PCM or noise?",
  dsdTestYes: "Yes — enable DoP",
  dsdTestNo: "No — keep PCM",
  dsdTestCancel: "Cancel",
  dsdTestKeepPcm: "Lyra keeps PCM until you choose Yes. You can change it anytime, and re-test after a DAC or driver change.",
  dsdTestStart: "Start the test",
  dsdTestUnplugged: "Device unplugged — test cancelled, setting unchanged.",
  dsdTestFailed: "DAC did not report DSD — kept PCM.",
  dsdTestError: "Could not run the DoP test. Check the device and volume.",
  dsdRestorePending: "Volume recovery is pending. Check the device before playback.",
  dsdTestPassed: "DoP enabled — badge now green.",
  dsdRetestPrompt: "The DAC or driver changed — please test DoP again.",
  dsdRetestButton: "Re-test",
  dsdBadgeDop: "Native DSD · DSD64 via DoP ✓",
  dsdBadgePcm: "DSD64 → PCM 176.4 kHz",
  dsdNoDevice: "Pick a specific output device to set its DSD delivery.",
  dsdFellBackToPcm: "DoP could not open on this device — fell back to PCM.",

  featuresLabel: "Features",
  comingSoonTitle: "Coming soon",
  comingSoonBody: "This feature's engine is being built (feat-engine-002). It will appear here once it lands.",
  applyBtn: "Apply",
  resetBtn: "Reset",
  unsavedLabel: "Unsaved changes",
  settingsAllSaved: "All changes saved",
  settingsApplied: "Settings applied",
  discardTitle: "Discard unsaved changes?",
  discardBody: "You have settings you haven't applied. Discard them?",
  discardConfirm: "Discard",
  discardCancel: "Stay",

  appearanceLabel: "Appearance",
  appearanceInstant: "Applied instantly — no restart needed.",
  trackChartLabel: "Per-track chart",
  chartA1: "Spectrogram",
  chartA2: "Average spectrum",
  chartA3: "Frequency + bit ruler",
  libChartLabel: "Library chart",
  chartB1: "Verdict donut",
  chartB2: "Declared-vs-real scatter",
  chartB3: "Worst-first list",

  // Player style (ui-007).
  playerLabel: "Player",
  playerStyleLabel: "Player style",
  playerTurntable: "Turntable",
  playerCassette: "Cassette",
  playerColourLabel: "Colour (cassette)",
  playerColourOrange: "Orange",
  playerColourBlack: "Black + red",
  playerMetersLabel: "Meters",
  playerMetersVu: "Needle VU",
  playerMetersLed: "Segmented LED",
  playerHint: "A cosmetic skin — the audio path and the bit-perfect badge are unchanged.",

  // Soulseek plugin (slsk-ui).
  ...slsk,
};

const tables = { vi, en };

// Active language. Vietnamese today; flip this (and re-import `S`) for English.
export const lang: Lang = "en";
export const S = tables[lang];

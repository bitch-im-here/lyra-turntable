// Single string table for the app's UI strings (polish backlog item 3: keep an
// English/Vietnamese toggle possible). The app UI is Vietnamese today, so `S`
// points at the Vietnamese table; an English mirror lives alongside it so a
// future language switch is a one-line change (set `lang` and re-export `S`).
//
// New UI strings must be added here, not inlined, so the toggle stays feasible.

export type Lang = "vi" | "en";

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
  menuStyleLabel: "Kiểu menu",
  menuM1: "Thanh biểu tượng trên đầu",
  menuM2: "Thanh dưới",
  menuM3: "Thanh cạnh bên",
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
  menuStyleLabel: "Menu style",
  menuM1: "Header icon bar",
  menuM2: "Bottom dock",
  menuM3: "Side rail",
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
};

const tables = { vi, en };

// Active language. Vietnamese today; flip this (and re-import `S`) for English.
export const lang: Lang = "en";
export const S = tables[lang];

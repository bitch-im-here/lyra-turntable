import { slsk } from "./slsk";

export const vi = {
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
  modeHint: "Chế độ chia sẻ không bit-perfect: Windows có thể trộn và đổi tần số.",

  // DSD routing.
  dsdLabel: "DSD",
  dsdAuto: "Tự động", // auto
  dsdDop: "DoP",
  dsdNative: "Native (ASIO)",
  dsdPcm: "PCM (chuyển đổi)", // convert to PCM
  dsdHint: "DoP và Native cần DAC hỗ trợ (ADR-009). Trên laptop này, PCM là đường chạy được.",

  applyNote: "Lựa chọn được lưu lại và sẽ áp dụng khi app chuyển sang máy phát Lyra.",

  // Volume knob locked in bit-perfect mode (Turntable).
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
  themeLabel: "Chủ đề màu",
  themeLight: "Kem sáng",
  themeDark: "Óc chó tối",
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
  playerColourBlack: "Đỏ đô + trắng sữa",
  turntableColourLabel: "Màu (mâm đĩa)",
  turntableWalnut: "Gỗ óc chó & Đồng",
  turntableObsidian: "Đen nhám & Bạc",
  playerMetersLabel: "Đồng hồ",
  playerMetersVu: "Kim VU",
  playerMetersLed: "LED thanh",
  playerHint: "Chỉ là lớp vỏ ngoài — không ảnh hưởng đường âm thanh hay bit-perfect.",

  // Soulseek plugin (slsk-ui). The vi table carries the English copy for now — the
  // Soulseek screen shipped English-first; a later pass can translate these.
  ...slsk,
};

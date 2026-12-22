; NSIS installer hooks for Lyra Turntable (tauri.conf.json: bundle.windows.nsis.installerHooks).
; Tauri !includes this file near the top of its installer script, before any page or section.
;
; Repeatable installer builds (docs/benchmarks/2026-12-20-repeatable-build.md): by default the
; NSIS `File` command stores each packed file's last-write time, i.e. the time lyra.exe was
; built and the time the NSIS toolchain was unpacked (MUI wizard bitmap). Two builds of the
; same commit then give different installers. `SetDateSave off` is an NSIS compiler flag that
; applies to every `File` command below it: no file times are stored, and installed files get
; the install time as their modified date instead. Nothing else changes.
SetDateSave off

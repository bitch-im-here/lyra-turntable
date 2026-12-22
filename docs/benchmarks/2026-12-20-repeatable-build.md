# Repeatable build: lyra.exe and the NSIS installer (silver-001, 2026-12-20)

OpenSSF criterion `build_repeatable`: building the same commit again must give the same bytes.

**Result: reached.** After two build fixes, two clean builds of the same commit give a bit-for-bit
identical `lyra.exe` **and** NSIS installer. This holds across different target folders, different build
times, and a different Cargo home (crates downloaded to another path, as for another user), with the
same toolchain. Not shown: a build on another machine or a GitHub runner. That would also need the same
rustc, MSVC linker, Node packages and NSIS version (see "Limits").

Raw data: `target/cc-runs/silver-001/repro/<build>/{info.txt,build.log,lyra.exe,setup.exe}` (not committed).
Script: `tools/repro/build-clean.sh <target-dir> <out-dir>` builds exactly like the CI "Build installer" step:
`npx tauri build --ci --config {"version":"1.1.7"} -- --locked`, with the CI path remap.
Toolchain: rustc 1.100.0 (0ef1bc386 2026-11-09), tauri-cli 2.12.6, NSIS from Tauri's cache, Windows 11, 16 cores.

## Builds and hashes (SHA-256, first 16 hex)

| Build | Commit | What changed | Target folder | `lyra.exe` | `setup.exe` |
|---|---|---|---|---|---|
| a | f51a02e | nothing (before the fixes) | `target\repro\a` | `cdcaf074550a245c` | `c64eb9b0cb7df418` |
| b | f51a02e | nothing | `target\repro\b` | `6a4693ebb2e13c5e` | `fe8f02b12f53dda7` |
| a2 | f51a02e | nothing, same folder as a | `target\repro\a` | `666f350070ac9cc3` | `295a02ccc5969351` |
| brepro-a | 87c25ea | + `/Brepro` | `target\repro\a` | `1b0fc03727c52999` | `67a54933a145a128` |
| brepro-b | 87c25ea | + `/Brepro` | `target\repro\b` | `1b0fc03727c52999` | `0bd37c065401cb46` |
| fix-a | 9c44089 | + NSIS `SetDateSave off` | `target\repro\a` | `1b0fc03727c52999` | `4c9a39283cc7a912` |
| fix-b | 9c44089 | + NSIS `SetDateSave off` | `target\repro\b` | `1b0fc03727c52999` | `4c9a39283cc7a912` |
| remap-home1 | 9c44089 | + path remap, Cargo home `%USERPROFILE%\.cargo` | `target\repro\a` | `4e30ff1734baf228` | `4ebeb4d071a91c22` |
| remap-home2 | 9c44089 | + path remap, Cargo home `target\repro\cargo-home-2` (fresh download) | `target\repro\b` | `4e30ff1734baf228` | `4ebeb4d071a91c22` |

Each build started from an empty target folder (`rm -rf`) and took 128–168 s. Full hashes are in each `info.txt`.

## What differed, and why

### lyra.exe: 20 bytes (timestamp and PDB GUID)
`cmp -l a/lyra.exe b/lyra.exe`: 20 of 18,753,536 bytes differ. `llvm-readobj --file-headers
--coff-debug-directory` maps them to these fields:
- the COFF header `TimeDateStamp` (offset 248), and the same timestamp in three debug-directory entries
  (CodeView, VCFeature, POGO);
- the 16-byte CodeView `PDBGUID`.

The machine code was already identical. The PDB name is stored without a folder (`turntable.pdb`), so the
target folder does not leak: a vs a2 (same folder) differ in exactly the same fields as a vs b.

**Fix: `/Brepro`** for the `lyra` binary (`src-tauri/build.rs`, `cargo:rustc-link-arg-bins=/Brepro` on MSVC).
The linker then derives the timestamp and the GUID from a hash of the output. brepro-a = brepro-b.

### setup.exe: file times stored by NSIS
The installers differed from byte 52,761 on, right after the NSIS stub (whose PE header was identical):
the NSIS header and the solid LZMA data. Tauri's generated `installer.nsi` files differed only in the
absolute target-folder paths. Running makensis by hand (`target/repro/nsis-exp*`) showed:
1. Same script, same inputs: identical output. makensis itself is deterministic.
2. Touching `lyra.exe` changes the output. NSIS `File` stores each file's last-write time by default
   (`SetDateSave on`), and Tauri rewrites `lyra.exe` just before bundling (see below), so its time is always new.
3. Touching the NSIS toolchain's `Contrib\Graphics` files also changes the output. With no `sidebarImage`
   set, MUI2 packs the default wizard bitmap with `File` and stores its time, and on CI that is the time
   Tauri unpacked NSIS. Touching `Stubs`, `Plugins`, `Include`, `Bin` or the root files changed nothing.

**Fix: `SetDateSave off`**, in `src-tauri/nsis/installer-hooks.nsh` (`bundle.windows.nsis.installerHooks`).
Tauri's template (`tauri-cli-v2.12.6`, `installer.nsi` line 36) includes the hooks file before every page and
section. A compiler flag there applies to every later `File` command. Checks after the fix:
- The generated script differs from before only by the added `!include` line.
- With the fixed script, changing `lyra.exe`'s mtime or touching every NSIS toolchain file no longer changes
  the output.
- fix-a = fix-b.

Side effect: the installed `lyra.exe` gets the install time as its "Date modified" instead of the build time.
Lyra never reads its own file times. `current_exe()` is only used for the Open-with registry path.

### Why makensis by hand first looked different from Tauri's output
Tauri's bundler patches `lyra.exe` in place before NSIS: it replaces the marker `__TAURI_BUNDLE_TYPE_VAR_UNK`
with `__TAURI_BUNDLE_TYPE_VAR_NSS` (`crates/tauri-bundler/src/bundle.rs`, `patch_binary`). After bundling it
restores the original. So `target\release\lyra.exe` is the unpatched file, while the installer contains the
patched one. Doing the same patch and running makensis with Tauri's flags (`-INPUTCHARSET UTF8 -OUTPUTCHARSET
UTF8`, in the staging folder) reproduced fix-b's `setup.exe` byte for byte, also with `lyra.exe`'s mtime set to 2020.

### Absolute Cargo paths (only matters for another user or machine)
fix-b's `lyra.exe` contained 1,492 absolute paths, all panic-location strings of dependencies:
1,490 under `C:\Users\LENOVO\.cargo\registry\src\…` and 2 under `.cargo\git\checkouts\applog-crate…`.
Workspace crates use relative paths, so there were 0 worktree paths. A build by another user would differ.

Cargo's `trim-paths` profile option is still unstable in cargo 1.100 ("feature `trim-paths` is required").
**Fix: `RUSTFLAGS=--remap-path-prefix=<CARGO_HOME>=/cargo`** for the release build only. It is in the CI
"Build installer" step and in `build-clean.sh`. The remapped `lyra.exe` contains 0 `C:\Users` paths, and
remap-home1 = remap-home2 although their crates were downloaded to different folders. The only change is the
path text in a dependency panic message.

### SOURCE_DATE_EPOCH
Not needed. After the two fixes no time-dependent input remains: builds made at different times are
identical. makensis and the MSVC linker were not tested for honouring it.

## Limits (not shown)
- **Another machine / the CI runner.** Same-toolchain repeatability is shown. To match a CI build on a laptop
  you also need the same rustc (CI uses the runner's stable; there is no `rust-toolchain.toml`), the same MSVC
  linker (runner image), the same Node packages (`package-lock.json`, pinned) and the same NSIS (pinned by Tauri).
  Next step for OpenSSF gold `build_reproducible`: pin rustc in `rust-toolchain.toml`, record the MSVC and NSIS
  versions in the release notes, and rebuild one release on a second machine.
- **Code signing.** A future Authenticode signature would add bytes after the build. Repeatability then
  applies to the unsigned file.
- The installer was built only, never run (it would overwrite the installed app's registration).

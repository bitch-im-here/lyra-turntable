fn main() {
    // Repeatable builds (docs/benchmarks/2026-12-20-repeatable-build.md): by default the MSVC
    // linker writes the build time into the PE header and the debug directory, and a random PDB
    // GUID, so two clean builds of the same commit differ in those 20 bytes only. /Brepro makes
    // the linker derive both from a hash of the output instead. It changes no code and no
    // behaviour; only those header fields. Applies to the `lyra` binary only.
    if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
        println!("cargo:rustc-link-arg-bins=/Brepro");
    }
    tauri_build::build()
}

#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(
    |data: &[u8]| lyra_cargo_fuzz::with_file("cue", data, |path| {
        let _ = lyra_library::parse_cue(path);
    })
);

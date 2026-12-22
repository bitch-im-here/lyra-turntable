#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(
    |data: &[u8]| lyra_cargo_fuzz::with_file("flac", data, |path| {
        let _ = lyra_library::read_tags(path);
    })
);

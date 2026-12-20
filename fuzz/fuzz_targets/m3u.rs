#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(
    |data: &[u8]| lyra_cargo_fuzz::playlist("m3u", data, |store, path| {
        let _ = store.import_m3u(path);
    })
);

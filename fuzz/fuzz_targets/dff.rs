#![no_main]
use libfuzzer_sys::fuzz_target;

fuzz_target!(|data: &[u8]| lyra_cargo_fuzz::dsd("dff", data));

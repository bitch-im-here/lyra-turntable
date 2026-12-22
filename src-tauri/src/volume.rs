// Endpoint (device) volume for the native backend.
//
// Uses the Windows endpoint volume API (IAudioEndpointVolume). It sits after the
// render client, so the PCM/DoP bytes Lyra hands to WASAPI are never touched:
// playback stays bit-perfect. On devices with a hardware volume control (USB DACs,
// most onboard codecs) this is the device's own volume; in WASAPI exclusive mode a
// device without hardware volume may ignore it - then adjust on the DAC/amp.

#[cfg(windows)]
mod imp {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
    use windows::Win32::Media::Audio::Endpoints::{IAudioEndpointVolume, IAudioMeterInformation};
    use windows::Win32::Media::Audio::{
        eConsole, eRender, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
    };
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };

    struct ComGuard(bool);
    impl ComGuard {
        fn enter() -> Result<Self, String> {
            // SAFETY: standard COM init on the current thread.
            let hr = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
            if hr.is_ok() {
                Ok(Self(true))
            } else if hr == RPC_E_CHANGED_MODE {
                Ok(Self(false))
            } else {
                Err(format!("CoInitializeEx failed: {hr:?}"))
            }
        }
    }
    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.0 {
                // SAFETY: balances the CoInitializeEx above.
                unsafe { CoUninitialize() };
            }
        }
    }

    fn with_endpoint<T>(
        device: Option<&str>,
        f: impl FnOnce(&IAudioEndpointVolume) -> Result<T, String>,
    ) -> Result<T, String> {
        let _com = ComGuard::enter()?;
        // SAFETY: COM is initialised on this thread; interfaces are released on drop.
        unsafe {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("MMDeviceEnumerator: {e}"))?;
            let dev: IMMDevice = match device.filter(|d| !d.is_empty()) {
                None => en
                    .GetDefaultAudioEndpoint(eRender, eConsole)
                    .map_err(|e| format!("default endpoint: {e}"))?,
                Some(id) => {
                    let w: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
                    en.GetDevice(PCWSTR(w.as_ptr()))
                        .map_err(|e| format!("endpoint {id}: {e}"))?
                }
            };
            let ep: IAudioEndpointVolume = dev
                .Activate(CLSCTX_ALL, None)
                .map_err(|e| format!("IAudioEndpointVolume: {e}"))?;
            f(&ep)
        }
    }

    pub fn get(device: Option<&str>) -> Result<f32, String> {
        // SAFETY: ep is a live interface for the duration of the closure.
        with_endpoint(device, |ep| unsafe {
            ep.GetMasterVolumeLevelScalar()
                .map_err(|e| format!("get volume: {e}"))
        })
    }

    pub fn set(device: Option<&str>, level: f32) -> Result<(), String> {
        let level = level.clamp(0.0, 1.0);
        // SAFETY: ep is a live interface for the duration of the closure.
        with_endpoint(device, |ep| unsafe {
            ep.SetMasterVolumeLevelScalar(level, std::ptr::null())
                .map_err(|e| format!("set volume: {e}"))
        })
    }

    unsafe fn read_device_meter(dev: &IMMDevice) -> Result<[f32; 2], String> {
        let meter: IAudioMeterInformation = dev
            .Activate(CLSCTX_ALL, None)
            .map_err(|e| format!("IAudioMeterInformation: {e}"))?;
        let ch = meter
            .GetMeteringChannelCount()
            .map_err(|e| format!("GetMeteringChannelCount: {e}"))?;
        if ch >= 2 {
            let mut peaks = vec![0.0f32; ch as usize];
            meter
                .GetChannelsPeakValues(&mut peaks)
                .map_err(|e| format!("GetChannelsPeakValues: {e}"))?;
            return Ok([peaks[0].clamp(0.0, 1.0), peaks[1].clamp(0.0, 1.0)]);
        }
        let p = meter
            .GetPeakValue()
            .map_err(|e| format!("GetPeakValue: {e}"))?
            .clamp(0.0, 1.0);
        Ok([p, p])
    }

    pub fn meter(device: Option<&str>) -> Result<[f32; 2], String> {
        let _com = ComGuard::enter()?;
        // SAFETY: COM is initialised on this thread; interfaces are released on drop.
        unsafe {
            let en: IMMDeviceEnumerator = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
                .map_err(|e| format!("MMDeviceEnumerator: {e}"))?;
            if let Some(id) = device.filter(|d| !d.is_empty()) {
                let w: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
                let dev = en
                    .GetDevice(PCWSTR(w.as_ptr()))
                    .map_err(|e| format!("endpoint {id}: {e}"))?;
                return read_device_meter(&dev);
            }
            if let Ok(def) = en.GetDefaultAudioEndpoint(eRender, eConsole) {
                if let Ok(peaks) = read_device_meter(&def) {
                    if peaks[0] > 1e-5 || peaks[1] > 1e-5 {
                        return Ok(peaks);
                    }
                }
            }
            let mut best = [0.0f32, 0.0f32];
            let mut best_max = 0.0f32;
            if let Ok(col) = en.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) {
                let count = col.GetCount().unwrap_or(0);
                for i in 0..count {
                    if let Ok(dev) = col.Item(i) {
                        if let Ok(peaks) = read_device_meter(&dev) {
                            let m = peaks[0].max(peaks[1]);
                            if m > best_max {
                                best_max = m;
                                best = peaks;
                            }
                        }
                    }
                }
            }
            Ok(best)
        }
    }
}

#[cfg(not(windows))]
mod imp {
    pub fn get(_: Option<&str>) -> Result<f32, String> {
        Err("endpoint volume is Windows-only".into())
    }
    pub fn set(_: Option<&str>, _: f32) -> Result<(), String> {
        Err("endpoint volume is Windows-only".into())
    }
    pub fn meter(_: Option<&str>) -> Result<[f32; 2], String> {
        Ok([0.0, 0.0])
    }
}

/// Current endpoint volume, 0.0..=1.0. `device_id` empty/None = system default.
#[tauri::command]
pub fn endpoint_volume_get(device_id: Option<String>) -> Result<f32, String> {
    imp::get(device_id.as_deref())
}

/// Set the endpoint volume, 0.0..=1.0. Does not touch the audio stream.
#[tauri::command]
pub fn endpoint_volume_set(device_id: Option<String>, level: f32) -> Result<(), String> {
    if !level.is_finite() {
        return Err("volume level must be finite".into());
    }
    imp::set(device_id.as_deref(), level)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn endpoint_volume_set_rejects_non_finite_level() {
        assert!(endpoint_volume_set(None, f32::NAN).is_err());
        assert!(endpoint_volume_set(None, f32::INFINITY).is_err());
        assert!(endpoint_volume_set(None, f32::NEG_INFINITY).is_err());
    }
}

/// Live stereo peak meter `[left, right]` (`0.0..=1.0`) from Windows Core Audio.
/// Read-only hardware/shared-mixer telemetry used when an external backend (foobar2000) drives audio.
#[tauri::command]
pub fn endpoint_meter_get(device_id: Option<String>) -> Result<[f32; 2], String> {
    imp::meter(device_id.as_deref())
}

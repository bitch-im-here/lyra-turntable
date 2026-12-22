use lyra_output::{DeviceId, ExclusiveFormat};
use serde::Serialize;

use super::events::{dsd_label, format_name};

/// One probed exclusive-mode format, for the device-caps payload.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FormatDto {
    /// Sample rate in Hz.
    pub rate: u32,
    /// Container word, `"S16" | "S24" | "S32" | "F32"`.
    pub format: &'static str,
    /// Valid bits advertised to the driver.
    pub valid_bits: u8,
}

impl From<&ExclusiveFormat> for FormatDto {
    fn from(f: &ExclusiveFormat) -> Self {
        Self {
            rate: f.rate,
            format: format_name(f.format),
            valid_bits: f.valid_bits,
        }
    }
}

/// A render endpoint with its exclusive-mode capabilities, for the settings UI.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceDto {
    /// Stable WASAPI endpoint id (empty-safe: pass back as `device_id`).
    pub id: String,
    /// Human-readable name.
    pub name: String,
    /// `true` if this is the current default render endpoint.
    pub is_default: bool,
    /// Exclusive-mode formats the device accepted on the probe grid. Empty when
    /// probing failed for this device.
    pub exclusive_formats: Vec<FormatDto>,
    /// Marked DoP-capable (never assumed for unknown devices, ADR-009).
    pub dop_capable: bool,
    /// Native DSD rates over ASIO, e.g. `["DSD64", "DSD128"]` (empty without an
    /// ASIO driver).
    pub native_dsd_rates: Vec<&'static str>,
}

/// Resolve the configured output device against the devices actually present.
///
/// If a specific saved endpoint is selected but is **not** currently connected, fall
/// back to the system default render device (the Windows default itself is never
/// changed) and return a friendly, id-free message naming the fallback. A `Default`
/// device, a present endpoint, or an enumeration failure all pass through unchanged
/// (let the open attempt proceed and report its own result).
pub(super) fn resolve_device(dev: &DeviceId, saved_name: &str) -> (DeviceId, Option<String>) {
    let DeviceId::Endpoint(_) = dev else {
        return (dev.clone(), None);
    };
    resolve_against(lyra_output::devices().ok(), dev, saved_name)
}

/// Body of [`resolve_device`] for an endpoint id, given the enumerated devices
/// (`None` when enumeration failed).
fn resolve_against(
    list: Option<Vec<lyra_output::DeviceInfo>>,
    dev: &DeviceId,
    saved_name: &str,
) -> (DeviceId, Option<String>) {
    let DeviceId::Endpoint(id) = dev else {
        return (dev.clone(), None);
    };
    match list {
        Some(list) if !list.iter().any(|d| &d.id == id) => {
            let def_name = list.iter().find(|d| d.is_default).map(|d| d.name.clone());
            let saved = if saved_name.is_empty() {
                "The selected audio device".to_string()
            } else {
                saved_name.to_string()
            };
            let msg = match def_name {
                Some(dn) => format!("{saved} isn’t connected — playing on {dn}."),
                None => format!("{saved} isn’t connected — playing on the default device."),
            };
            (DeviceId::Default, Some(msg))
        }
        _ => (dev.clone(), None),
    }
}

/// A device label for the signal path from the configured device id.
pub(super) fn device_label(device: &DeviceId) -> String {
    match device {
        DeviceId::Default => "System default".to_string(),
        DeviceId::Endpoint(id) => id.clone(),
    }
}

/// Enumerate render endpoints and probe each for its exclusive-mode caps.
///
/// Probing calls `IsFormatSupported` (no stream is opened for playback); a device
/// that fails to probe is still returned with empty `exclusive_formats`.
pub(super) fn list_devices() -> Result<Vec<DeviceDto>, String> {
    let infos = lyra_output::devices().map_err(|e| e.to_string())?;
    Ok(device_dtos(infos, |id| lyra_output::probe(id).ok()))
}

/// Body of [`list_devices`] with the per-device probe passed in.
fn device_dtos(
    infos: Vec<lyra_output::DeviceInfo>,
    probe: impl Fn(&DeviceId) -> Option<lyra_output::DeviceProbe>,
) -> Vec<DeviceDto> {
    let mut out = Vec::with_capacity(infos.len());
    for info in infos {
        let probe = probe(&DeviceId::Endpoint(info.id.clone()));
        let (exclusive_formats, dop_capable, native_dsd_rates) = match probe {
            Some(p) => (
                p.exclusive_formats.iter().map(FormatDto::from).collect(),
                p.dop_capable,
                p.native_dsd_rates.iter().map(|r| dsd_label(*r)).collect(),
            ),
            None => (Vec::new(), false, Vec::new()),
        };
        out.push(DeviceDto {
            id: info.id,
            name: info.name,
            is_default: info.is_default,
            exclusive_formats,
            dop_capable,
            native_dsd_rates,
        });
    }
    out
}

#[cfg(test)]
mod device_fallback {
    use super::resolve_device;
    use lyra_output::DeviceId;

    #[test]
    fn default_device_is_never_overridden() {
        // Default resolves without enumerating (no COM call) and never falls back.
        let (dev, notice) = resolve_device(&DeviceId::Default, "");
        assert!(matches!(dev, DeviceId::Default));
        assert!(notice.is_none());
    }

    #[test]
    fn format_dto_and_device_label_map_values() {
        use super::{device_label, FormatDto};
        use lyra_core::SampleFormat;
        use lyra_output::ExclusiveFormat;

        let dto = FormatDto::from(&ExclusiveFormat {
            rate: 96_000,
            format: SampleFormat::S32,
            valid_bits: 24,
        });
        assert_eq!(dto.rate, 96_000);
        assert_eq!(dto.format, "S32");
        assert_eq!(dto.valid_bits, 24);
        assert_eq!(device_label(&DeviceId::Default), "System default");
        assert_eq!(device_label(&DeviceId::Endpoint("ep-9".into())), "ep-9");
    }

    fn info(id: &str, name: &str, is_default: bool) -> lyra_output::DeviceInfo {
        lyra_output::DeviceInfo {
            id: id.into(),
            name: name.into(),
            is_default,
        }
    }

    #[test]
    fn missing_endpoint_falls_back_to_default_with_a_named_notice() {
        use super::resolve_against;
        let saved = DeviceId::Endpoint("ep-usb".into());
        let present = vec![
            info("ep-usb", "USB DAC", false),
            info("ep-spk", "Speakers", true),
        ];
        let (dev, notice) = resolve_against(Some(present), &saved, "USB DAC");
        assert_eq!(dev, saved);
        assert!(notice.is_none());

        let (dev, notice) = resolve_against(
            Some(vec![info("ep-spk", "Speakers", true)]),
            &saved,
            "USB DAC",
        );
        assert_eq!(dev, DeviceId::Default);
        assert_eq!(
            notice.as_deref(),
            Some("USB DAC isn’t connected — playing on Speakers.")
        );

        let (_, notice) =
            resolve_against(Some(vec![info("ep-spk", "Speakers", false)]), &saved, "");
        assert_eq!(
            notice.as_deref(),
            Some("The selected audio device isn’t connected — playing on the default device.")
        );

        // Enumeration failure: open the saved endpoint and let the open report.
        assert_eq!(
            resolve_against(None, &saved, "USB DAC"),
            (saved.clone(), None)
        );
        assert_eq!(
            resolve_against(None, &DeviceId::Default, ""),
            (DeviceId::Default, None)
        );
    }

    #[test]
    fn device_dtos_carry_probe_caps_and_survive_probe_failure() {
        use super::device_dtos;
        use lyra_core::{DsdRate, SampleFormat};
        use lyra_output::{DeviceProbe, ExclusiveFormat};
        let infos = vec![info("ep-a", "DAC", true), info("ep-b", "Broken", false)];
        let dtos = device_dtos(infos, |id| match id {
            DeviceId::Endpoint(e) if e == "ep-a" => Some(DeviceProbe {
                info: info("ep-a", "DAC", true),
                shared_mix_rate: Some(48_000),
                exclusive_formats: vec![ExclusiveFormat {
                    rate: 44_100,
                    format: SampleFormat::S24,
                    valid_bits: 24,
                }],
                dop_capable: true,
                native_dsd_rates: vec![DsdRate::Dsd64],
            }),
            _ => None,
        });
        assert_eq!(dtos.len(), 2);
        assert_eq!(
            (
                dtos[0].id.as_str(),
                dtos[0].name.as_str(),
                dtos[0].is_default
            ),
            ("ep-a", "DAC", true)
        );
        assert_eq!(dtos[0].exclusive_formats.len(), 1);
        assert_eq!(dtos[0].exclusive_formats[0].rate, 44_100);
        assert!(dtos[0].dop_capable);
        assert_eq!(dtos[0].native_dsd_rates, vec!["DSD64"]);
        assert!(
            dtos[1].exclusive_formats.is_empty()
                && !dtos[1].dop_capable
                && dtos[1].native_dsd_rates.is_empty()
        );
    }
}

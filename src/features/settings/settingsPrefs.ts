import { readSettingsMirror, type DeviceDto } from "../../shared/api/tauri";
import type { CassetteColour, MeterStyle, PlayerStyle, TurntableColour } from "../player-deck";
import type { DsdPref } from "./DsdDelivery";

export type Backend = "foobar" | "native";
export type Mode = "exclusive" | "shared";
export type DsdMode = "auto" | "dop" | "native" | "pcm";

export type AppSettings = {
  backend: Backend;
  deviceId: string;
  deviceName: string;
  mode: Mode;
  dsdMode: DsdMode;
  dsdDevices: Record<string, DsdPref>;
  vuMeters: boolean;
  playerStyle: PlayerStyle;
  cassetteColour: CassetteColour;
  turntableColour: TurntableColour;
  meterStyle: MeterStyle;
};

export const DEFAULTS: AppSettings = {
  backend: "native",
  deviceId: "",
  deviceName: "",
  mode: "exclusive",
  dsdMode: "auto",
  dsdDevices: {},
  vuMeters: true,
  playerStyle: "turntable",
  cassetteColour: "orange",
  turntableColour: "walnut",
  meterStyle: "vu",
};

export const loadLocalSettings = (): AppSettings => {
  const s = readSettingsMirror(DEFAULTS);
  return { ...s, mode: s.mode === "shared" ? "shared" : "exclusive" };
};

export function maxRateKHz(d: DeviceDto): number | null {
  if (!d.exclusiveFormats.length) return null;
  return Math.max(...d.exclusiveFormats.map((f) => f.rate)) / 1000;
}

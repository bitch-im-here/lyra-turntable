import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { storage } from "../lib/storage";

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export const inTauri = isTauri();

export function invokeTauri<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return tauriInvoke<T>(cmd, args);
}

/** Shared localStorage mirror key for persisted Rust `AppSettings`. */
export const SETTINGS_KEY = "tt.settings";

export function readSettingsMirror<T extends Record<string, unknown>>(defaults: T): T {
  const saved = storage.getJson<Partial<T> | null>(SETTINGS_KEY, null);
  return saved ? { ...defaults, ...saved } : { ...defaults };
}

export function writeSettingsMirror(settings: unknown): void {
  storage.setJson(SETTINGS_KEY, settings);
}

/** Mirror of Rust `FormatDto` & `DeviceDto` (serde camelCase) from `src-tauri/src/engine.rs`. */
export type FormatDto = { rate: number; format: string; validBits: number };

export type DeviceDto = {
  id: string;
  name: string;
  isDefault: boolean;
  exclusiveFormats: FormatDto[];
  dopCapable: boolean;
  nativeDsdRates: string[];
};

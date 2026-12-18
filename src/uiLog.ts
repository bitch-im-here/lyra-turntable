// Report a webview event to the app log (src-tauri/src/uilog.rs, docs/APPLOG.md).
// Use it where an error would otherwise be swallowed. No-op outside Tauri; never throws.
import { invoke } from "@tauri-apps/api/core";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export type UiLogLevel = "error" | "warn" | "info" | "debug";

export function uiLog(level: UiLogLevel, event: string, detail?: unknown): void {
  if (!inTauri) return;
  try {
    void invoke("ui_log", { level, event, detail }).catch(() => {});
  } catch {
    /* logging must never break the UI */
  }
}

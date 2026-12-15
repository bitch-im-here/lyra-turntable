// React hook over the signal-path read model (src-tauri/src/signalpath.rs, ADR-022).
// The engine does not own a signal path; the app layer builds one from the live
// pipeline (source/device format, codec, EQ/crossfeed/ReplayGain state, output mode
// + device) and emits it on the `signal_path` channel, caching the latest so
// `signal_path_get` returns the current one. This hook mirrors that: it fetches the
// current path on mount and follows the channel for live updates as DSP toggles
// change. Read-only: it never sends a command.

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
export const SIGNAL_PATH_CHANNEL = "signal_path";

/** One step of the chain (mirrors SignalStageDto, camelCase from serde). */
export type SignalStage = {
  name: string;
  format: string | null;
  detail: string | null;
  quality: "bitPerfect" | "processed" | "off";
};

/** The full live chain, source→device (mirrors SignalPathDto). */
export type SignalPath = {
  stages: SignalStage[];
  bitPerfect: boolean;
};

export function useSignalPath(): SignalPath | null {
  const [path, setPath] = useState<SignalPath | null>(null);

  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    // Current cached path, so the panel fills in before the next change event.
    void invoke<SignalPath>("signal_path_get")
      .then((p) => {
        if (alive && p && p.stages && p.stages.length) setPath(p);
      })
      .catch(() => {});
    const un = listen<SignalPath>(SIGNAL_PATH_CHANNEL, (e) => {
      if (alive && e.payload) setPath(e.payload);
    });
    return () => {
      alive = false;
      void un.then((f) => f());
    };
  }, []);

  return path;
}

import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { S } from "./strings";

// Per-device DSD delivery (feat-ui-002, design-003). Radios PCM / DoP (ASIO
// hidden until it exists), remembered per device id, with a safe Test DoP flow:
// lowers the endpoint volume, plays a near-silent DSD64 signal with force_dop on
// the device, then asks Yes/No. DoP is only ever enabled after a passing test.

const inTauri = "__TAURI_INTERNALS__" in window;
const TEST_VOLUME = 0.12; // endpoint volume held during the test

export type DsdPref = { delivery: "pcm" | "dop"; dopTested: boolean; signature: string };
export const defaultPref: DsdPref = { delivery: "pcm", dopTested: false, signature: "" };

type Phase = "idle" | "testing" | "done";

export function DsdDelivery({
  deviceId,
  deviceName,
  signature,
  pref,
  onSave,
  onToast,
  // injected for tests: override the engine/volume IPC
  ipc,
}: {
  deviceId: string;
  deviceName: string;
  signature: string;
  pref: DsdPref;
  onSave: (p: DsdPref) => void;
  onToast?: (msg: string) => void;
  ipc?: {
    volGet: (d: string) => Promise<number>;
    volSet: (d: string, v: number) => Promise<void>;
    testPlay: (d: string) => Promise<void>;
    testStop: () => Promise<void>;
    // R20: persist/clear the crash-safe endpoint-volume restore (optional in tests).
    armRestore?: (d: string, v: number) => Promise<void>;
    disarmRestore?: () => Promise<void>;
  };
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [elapsed, setElapsed] = useState(0); // seconds into the test
  const prevVolume = useRef<number>(1);
  const timer = useRef<number | undefined>(undefined);

  const io = ipc ?? {
    volGet: (d: string) => invoke<number>("endpoint_volume_get", { deviceId: d }).catch(() => 1),
    volSet: (d: string, v: number) => invoke<void>("endpoint_volume_set", { deviceId: d, level: v }).catch(() => undefined),
    testPlay: (d: string) => invoke<string>("dsd_test_play", { deviceId: d }).then(() => undefined),
    testStop: () => invoke<void>("dsd_test_stop").catch(() => undefined),
    // R20: crash-safe restore — persisted on disk, honored on next start / exit.
    armRestore: (d: string, v: number) => invoke<void>("dsd_test_arm_restore", { deviceId: d, level: v }).catch(() => undefined),
    disarmRestore: () => invoke<void>("dsd_test_disarm_restore").catch(() => undefined),
  };

  // The selected delivery actually in force. DoP is only honoured once tested; a
  // changed signature (new DAC/driver) invalidates a prior pass and prompts re-test.
  const sigChanged = pref.dopTested && pref.signature !== "" && pref.signature !== signature;
  const dopActive = pref.delivery === "dop" && pref.dopTested && !sigChanged;
  const noDevice = deviceId === "";

  // Clean up any running test on unmount (restore volume + stop the engine).
  useEffect(() => {
    return () => {
      window.clearTimeout(timer.current);
      if (phase === "testing") {
        void io.volSet(deviceId, prevVolume.current);
        void io.testStop();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // While testing, auto-cancel if the engine reports an error (e.g. device unplugged).
  useEffect(() => {
    if (phase !== "testing" || !inTauri) return;
    let alive = true;
    const un = listen<{ kind: string }>("engine://event", (e) => {
      if (alive && e.payload?.kind === "error") void finish(false, S.dsdTestUnplugged);
    });
    return () => {
      alive = false;
      void un.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  const pick = (delivery: "pcm" | "dop") => {
    if (delivery === "pcm") {
      onSave({ ...pref, delivery: "pcm" });
      return;
    }
    // DoP requires a passing test on this device (or a re-test after a change).
    if (pref.dopTested && !sigChanged) {
      onSave({ ...pref, delivery: "dop" });
    } else {
      void startTest();
    }
  };

  const startTest = async () => {
    if (noDevice) {
      onToast?.(S.dsdNoDevice);
      return;
    }
    setElapsed(0);
    setPhase("testing");
    prevVolume.current = await io.volGet(deviceId);
    // R20: persist the pre-test volume BEFORE lowering it, so a close/crash mid-test
    // cannot leave the DAC turned down — the next start / app exit restores it.
    await io.armRestore?.(deviceId, prevVolume.current);
    await io.volSet(deviceId, TEST_VOLUME);
    await io.testPlay(deviceId);
    const t0 = Date.now();
    const tick = () => {
      const e = (Date.now() - t0) / 1000;
      setElapsed(e);
      if (e < 6) timer.current = window.setTimeout(tick, 100);
    };
    tick();
  };

  // End the test: restore the endpoint volume, stop the engine, persist the result.
  const finish = async (accepted: boolean, toast?: string) => {
    window.clearTimeout(timer.current);
    try {
      await io.volSet(deviceId, prevVolume.current);
      // R20: volume is back — drop the persisted restore so the next start does nothing.
      await io.disarmRestore?.();
    } finally {
      await io.testStop();
    }
    if (accepted) {
      onSave({ delivery: "dop", dopTested: true, signature });
      onToast?.(S.dsdTestPassed);
    } else {
      onSave({ delivery: "pcm", dopTested: pref.dopTested, signature: pref.signature });
      if (toast) onToast?.(toast);
      else onToast?.(S.dsdTestFailed);
    }
    setPhase("done");
    setTimeout(() => setPhase("idle"), 0);
  };

  const pctTest = Math.min(100, (elapsed / 5) * 100);

  return (
    <fieldset className="sfield dsd-field">
      <legend>{S.dsdDeliveryLabel}</legend>
      <div className="dsd-radios">
        <label className="dsd-opt">
          <input type="radio" name="dsd-delivery" checked={!dopActive} onChange={() => pick("pcm")} />
          <span>
            <b>{S.dsdDeliveryPcm}</b> <span className="dsd-tag ok">{S.dsdDeliveryPcmTag}</span>
            <br />
            <span className="dsd-sub">{S.dsdDeliveryPcmHint}</span>
          </span>
        </label>
        <label className="dsd-opt">
          <input type="radio" name="dsd-delivery" checked={dopActive} onChange={() => pick("dop")} disabled={noDevice} />
          <span>
            <b>{S.dsdDeliveryDop}</b> <span className="dsd-tag">{S.dsdDeliveryDopTag}</span>
            {(!pref.dopTested || sigChanged) && <span className="dsd-tag warn">{S.dsdDeliveryNeedsTest}</span>}
            <br />
            <span className="dsd-sub">{S.dsdDeliveryDopHint}</span>
          </span>
        </label>
        {/* ASIO row hidden until ASIO exists (Hoai deferred ASIO) */}
      </div>

      <p className="hint dsd-remember">
        {noDevice ? S.dsdNoDevice : `${S.dsdDeliveryRemembered} — ${deviceName}.`}
      </p>

      {sigChanged && (
        <div className="dsd-retest">
          <span>{S.dsdRetestPrompt}</span>
          <button type="button" className="eq-btn" onClick={() => void startTest()}>{S.dsdRetestButton}</button>
        </div>
      )}

      <div className="dsd-testrow">
        <button type="button" className="dsd-testbtn" onClick={() => void startTest()} disabled={noDevice || phase === "testing"}>
          🛡 {S.dsdTestButton}
        </button>
        <span className="hint">{S.dsdTestButtonHint}</span>
      </div>

      {/* Badge chips explaining the current delivery (design-003 badge comparison) */}
      <div className="dsd-badges">
        <span className={"dsd-chip" + (dopActive ? " on" : "")} style={{ background: "#2f6b3a" }}>{S.dsdBadgeDop}</span>
        <span className={"dsd-chip" + (!dopActive ? " on" : "")} style={{ background: "#9c6a1e" }}>{S.dsdBadgePcm}</span>
      </div>

      {phase === "testing" && (
        <div className="modal" role="dialog" aria-modal="true" aria-label={S.dsdTestTitle} onClick={() => void finish(false, S.dsdTestFailed)}>
          <div className="dialog dsd-test" onClick={(e) => e.stopPropagation()}>
            <h2>🛡 {S.dsdTestTitle}</h2>
            <div className="dsd-warn">
              <p><b>{S.dsdTestWhy}</b> {S.dsdTestWhyBody}</p>
              <ol className="dsd-steps mono">
                <li><span className="dsd-step-n ok">1</span> {S.dsdTestStep1}</li>
                <li><span className="dsd-step-n ok">2</span> {S.dsdTestStep2}</li>
                <li><span className="dsd-step-n warn">3</span> {S.dsdTestStep3}</li>
              </ol>
              <p className="hint">{S.dsdTestAmpHint}</p>
            </div>
            <div className="dsd-progress">
              <div className="mono dsd-progress-row"><span>{S.dsdTestPlaying}</span><span>{Math.max(0, Math.ceil(5 - elapsed))} s</span></div>
              <div className="dsd-bar"><i style={{ width: `${pctTest}%` }} /></div>
              <div className="mono dsd-held"><span className="dot" />{S.dsdTestVolumeHeld} ({Math.round(TEST_VOLUME * 100)}%)</div>
            </div>
            <div className="dsd-confirm">
              <p className="dsd-q">{S.dsdTestQuestion}</p>
              <div className="dsd-ans">
                <button type="button" className="dsd-yes" onClick={() => void finish(true)}>✓ {S.dsdTestYes}</button>
                <button type="button" className="dsd-no" onClick={() => void finish(false, S.dsdTestFailed)}>{S.dsdTestNo}</button>
              </div>
              <p className="hint">{S.dsdTestKeepPcm}</p>
            </div>
          </div>
        </div>
      )}
    </fieldset>
  );
}

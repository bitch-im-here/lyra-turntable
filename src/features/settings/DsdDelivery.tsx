import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { inTauri, invokeTauri } from "../../shared/api/tauri";
import { S } from "../../shared/i18n";

// Per-device DSD delivery (feat-ui-002, design-003). Radios PCM / DoP (ASIO
// hidden until it exists), remembered per device id, with a safe Test DoP flow:
// lowers the endpoint volume, plays a near-silent DSD64 signal with force_dop on
// the device, then asks Yes/No. DoP is only ever enabled after a passing test.

const TEST_VOLUME = 0.12; // endpoint volume held during the test

export type DsdPref = { delivery: "pcm" | "dop"; dopTested: boolean; signature: string };
export const defaultPref: DsdPref = { delivery: "pcm", dopTested: false, signature: "" };

type Phase = "idle" | "starting" | "testing" | "stopping";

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
  const session = useRef<{ finish: (accept: boolean, message?: string) => void } | null>(null);

  const io = ipc ?? {
    volGet: (d: string) => invokeTauri<number>("endpoint_volume_get", { deviceId: d }),
    volSet: (d: string, v: number) => invokeTauri<void>("endpoint_volume_set", { deviceId: d, level: v }),
    testPlay: (d: string) => invokeTauri<string>("dsd_test_play", { deviceId: d }).then(() => undefined),
    testStop: () => invokeTauri<void>("dsd_test_stop"),
    // R20: crash-safe restore — persisted on disk, honored on next start / exit.
    armRestore: (d: string, v: number) => invokeTauri<void>("dsd_test_arm_restore", { deviceId: d, level: v }),
    disarmRestore: () => invokeTauri<void>("dsd_test_disarm_restore"),
  };

  // The selected delivery actually in force. DoP is only honoured once tested; a
  // changed signature (new DAC/driver) invalidates a prior pass and prompts re-test.
  const sigChanged = pref.dopTested && pref.signature !== "" && pref.signature !== signature;
  const dopActive = pref.delivery === "dop" && pref.dopTested && !sigChanged;
  const noDevice = deviceId === "";

  useEffect(() => {
    setPhase("idle");
    return () => {
      session.current?.finish(false);
      session.current = null;
    };
  }, [deviceId]);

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
    if (session.current) return;
    let ended = false;
    let message: string | undefined;
    let answer!: (accepted: boolean) => void;
    const decision = new Promise<boolean>((resolve) => { answer = resolve; });
    const active = {
      finish(accepted: boolean, reason?: string) {
        if (ended) return;
        ended = true;
        message = reason;
        answer(accepted);
      },
    };
    session.current = active;
    setElapsed(0);
    setPhase("starting");
    let armed = false;
    let started = false;
    let accepted = false;
    let timer: number | undefined;
    let unlisten: (() => void) | undefined;
    try {
      const previous = await io.volGet(deviceId);
      if (!Number.isFinite(previous) || previous < 0 || previous > 1) throw new Error(S.dsdTestError);
      if (ended) return;
      await io.armRestore?.(deviceId, previous);
      armed = true;
      try {
        if (ended) return;
        await io.volSet(deviceId, Math.min(previous, TEST_VOLUME));
        if (ended) return;
        if (inTauri) {
          unlisten = await listen<{ kind: string }>("engine://event", ({ payload }) => {
            if (payload.kind === "error" || payload.kind === "deviceLost") active.finish(false, S.dsdTestUnplugged);
          });
        }
        if (ended) return;
        started = true;
        await io.testPlay(deviceId);
        if (ended) return;
        setPhase("testing");
        const t0 = Date.now();
        const tick = () => {
          const seconds = (Date.now() - t0) / 1000;
          setElapsed(seconds);
          if (seconds < 6) timer = window.setTimeout(tick, 100);
        };
        tick();
        accepted = await decision;
      } finally {
        window.clearTimeout(timer);
        unlisten?.();
        if (session.current === active) setPhase("stopping");
        // Never raise the endpoint while the test stream may still be running.
        if (started) await io.testStop();
        await io.volSet(deviceId, previous);
        await io.disarmRestore?.();
        armed = false;
      }
      if (session.current !== active) return;
      onSave(accepted ? { delivery: "dop", dopTested: true, signature } : { ...pref, delivery: "pcm" });
      onToast?.(accepted ? S.dsdTestPassed : message ?? S.dsdTestFailed);
    } catch {
      onToast?.(armed ? S.dsdRestorePending : S.dsdTestError);
    } finally {
      if (session.current === active) {
        session.current = null;
        setPhase("idle");
      }
    }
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
        <button type="button" className="dsd-testbtn" onClick={() => void startTest()} disabled={noDevice || phase !== "idle"}>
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
        <div className="modal" role="dialog" aria-modal="true" aria-label={S.dsdTestTitle} onClick={() => session.current?.finish(false)}>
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
              <div className="mono dsd-held"><span className="dot" />{S.dsdTestVolumeHeld} (≤ {Math.round(TEST_VOLUME * 100)}%)</div>
            </div>
            <div className="dsd-confirm">
              <p className="dsd-q">{S.dsdTestQuestion}</p>
              <div className="dsd-ans">
                <button type="button" className="dsd-yes" onClick={() => session.current?.finish(true)}>✓ {S.dsdTestYes}</button>
                <button type="button" className="dsd-no" onClick={() => session.current?.finish(false)}>{S.dsdTestNo}</button>
              </div>
              <p className="hint">{S.dsdTestKeepPcm}</p>
            </div>
          </div>
        </div>
      )}
    </fieldset>
  );
}

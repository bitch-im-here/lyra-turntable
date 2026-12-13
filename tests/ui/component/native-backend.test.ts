// fix-ux-001 — pure mapping helpers in src/backend/NativeBackend.ts. These cover
// bug #5: a raw WASAPI endpoint id must never reach the user, and a device error
// must be recognised so the UI can pause + show a friendly message.
import { describe, it, expect } from "vitest";
import { friendlyEngineError, isDeviceError, statusFor, baseName, trackFromEvent } from "../../../src/backend/NativeBackend";

describe("friendlyEngineError — never leak a raw endpoint id (bug #5)", () => {
  it("scrubs the exact message Hoai saw", () => {
    const raw = "device error: no Render endpoint with id {0.0.0.00000000}.{f9acaf4a-1234}";
    const out = friendlyEngineError(raw);
    expect(out).not.toMatch(/\{0\.0\.0/);
    expect(out).not.toContain("{");
    expect(out).toBe("The selected audio device is no longer available.");
  });

  it("scrubs a bare 'endpoint with id' message", () => {
    expect(friendlyEngineError("no Capture endpoint with id {abc}")).toBe(
      "The selected audio device is no longer available.",
    );
  });

  it("passes non-device errors through unchanged", () => {
    const raw = "unsupported format: this codec is not supported";
    expect(friendlyEngineError(raw)).toBe(raw);
  });
});

describe("isDeviceError — recognise a device going away", () => {
  it("is true for endpoint / device errors", () => {
    expect(isDeviceError("no Render endpoint with id {x}")).toBe(true);
    expect(isDeviceError("device error: something")).toBe(true);
  });
  it("is false for a decode error", () => {
    expect(isDeviceError("could not decode frame 42")).toBe(false);
  });
});

describe("other pure helpers", () => {
  it("statusFor prefixes the badge", () => {
    expect(statusFor("FLAC 24/96 → 24/96 ✓")).toContain("FLAC 24/96");
    expect(statusFor(null)).toBeTruthy();
  });
  it("baseName takes the final path component", () => {
    expect(baseName("C:/music/sub/Song.flac")).toBe("Song.flac");
    expect(baseName("D:\\a\\b\\Track.dsf")).toBe("Track.dsf");
  });
  it("trackFromEvent falls back to the file name when untitled", () => {
    const t = trackFromEvent({ kind: "track", path: "C:/x/My Tune.flac", durationSeconds: 100 });
    expect(t.title).toBe("My Tune.flac");
    expect(t.length).toBe(100);
  });
});

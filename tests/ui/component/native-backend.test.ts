// fix-ux-001 — pure mapping helpers in src/backend/NativeBackend.ts. These cover
// bug #5: a raw WASAPI endpoint id must never reach the user, and a device error
// must be recognised so the UI can pause + show a friendly message.
import { describe, it, expect } from "vitest";
import { friendlyEngineError, isDeviceError, statusFor, baseName, trackFromEvent } from "../../../src/backend/NativeBackend";
import { nfc } from "../../../src/backend/PlayerBackend";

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

  // fix-ux-003 B5: a raw OS/Rust I/O error (the folder "Access is denied (os error 5)"
  // Hoai hit, a missing file, a directory) must never reach the toast verbatim.
  it("humanises 'Access is denied (os error 5)'", () => {
    const out = friendlyEngineError("i/o error: Access is denied. (os error 5)");
    expect(out.toLowerCase()).not.toContain("os error");
    expect(out.toLowerCase()).not.toContain("i/o");
    expect(out.toLowerCase()).toContain("skip");
  });
  it("humanises a missing/moved file", () => {
    const out = friendlyEngineError("i/o error: The system cannot find the file specified. (os error 2)");
    expect(out.toLowerCase()).not.toContain("os error");
    expect(out).toMatch(/missing|moved/i);
  });
  it("humanises a directory opened as a file", () => {
    const out = friendlyEngineError("i/o error: Is a directory (os error 21)");
    expect(out.toLowerCase()).not.toContain("os error");
    expect(out).toMatch(/folder/i);
  });
  it("humanises a generic i/o error with no raw tail", () => {
    const out = friendlyEngineError("i/o error: unexpected end of file (os error 38)");
    expect(out.toLowerCase().startsWith("i/o")).toBe(false);
    expect(out).not.toContain("os error");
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

describe("Vietnamese NFC normalization (controller Round 1 #3)", () => {
  const NFC = "Yến Lê";
  const NFD = NFC.normalize("NFD"); // decomposed: base letters + combining marks
  it("nfc() composes decomposed (NFD) text", () => {
    expect(NFD).not.toBe(NFC); // the two forms differ by code points
    expect(nfc(NFD)).toBe(NFC);
    expect([...nfc(NFD)].length).toBeLessThan([...NFD].length); // combining marks gone
  });
  it("nfc() is a no-op for already-composed and ASCII text", () => {
    expect(nfc(NFC)).toBe(NFC);
    expect(nfc("Plain ASCII")).toBe("Plain ASCII");
    expect(nfc(null)).toBe("");
  });
  it("trackFromEvent normalizes NFD title/artist/album to NFC", () => {
    const t = trackFromEvent({ kind: "track", path: "x.flac", title: "Cò Lả".normalize("NFD"), artist: NFD, album: "Remix".normalize("NFD") });
    expect(t.title).toBe("Cò Lả");
    expect(t.artist).toBe(NFC);
    expect(t.album).toBe("Remix");
  });
});

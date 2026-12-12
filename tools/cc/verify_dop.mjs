// Offline DoP-stream verifier (H-DoP, long-tests-001).
//
// Reads a raw 24-bit little-endian PCM capture produced by
//   lyra-play --force-dop --offline <out.raw> <dsf>
// and checks the three DoP correctness properties:
//   1. markers: byte[2] of every S24 sample is 0x05 or 0xFA, alternating per PCM
//      frame starting at 0x05 (both channels in a frame share the marker).
//   2. payload = source DSD bits: reconstruct the MSB-first, channel-interleaved
//      DSD byte stream from the data bytes and SHA-256 it; it must equal the
//      decoder's sha256Canonical for the source file.
//   3. idle/continuity: marker alternation never breaks across the whole stream.
//
// Usage: node verify_dop.mjs <capture.raw> <channels> <expectedCanonicalSha256>
import fs from 'node:fs';
import crypto from 'node:crypto';

const [, , capPath, chStr, expectCanon] = process.argv;
const channels = parseInt(chStr, 10);
if (!capPath || !channels) {
  console.error('usage: node verify_dop.mjs <capture.raw> <channels> <expectedCanonicalSha256>');
  process.exit(2);
}

const SAMPLE = 3;               // S24 container bytes per sample
const frameBytes = SAMPLE * channels;
const stat = fs.statSync(capPath);
if (stat.size % frameBytes !== 0) {
  console.error(`capture size ${stat.size} not a multiple of frame ${frameBytes}`);
}
const frames = Math.floor(stat.size / frameBytes);

const fd = fs.openSync(capPath, 'r');
const CHUNK_FRAMES = 1 << 16;
const buf = Buffer.alloc(CHUNK_FRAMES * frameBytes);
const canon = crypto.createHash('sha256');

let frameIdx = 0;
let markerOk = true;
let firstMarkerViolation = -1;
let markerAlternations = 0;
let seenA = 0, seenB = 0;
// reconstructed interleaved order per frame: A_ch0..A_ch{n}, B_ch0..B_ch{n}
const aBytes = Buffer.alloc(channels);
const bBytes = Buffer.alloc(channels);

let done = false;
while (!done) {
  const want = Math.min(CHUNK_FRAMES, frames - frameIdx) * frameBytes;
  if (want <= 0) break;
  let got = 0;
  while (got < want) {
    const n = fs.readSync(fd, buf, got, want - got, null);
    if (n === 0) { done = true; break; }
    got += n;
  }
  const nFrames = Math.floor(got / frameBytes);
  for (let f = 0; f < nFrames; f++) {
    const base = f * frameBytes;
    const expMarker = (frameIdx % 2 === 0) ? 0x05 : 0xFA;
    for (let c = 0; c < channels; c++) {
      const s = base + c * SAMPLE;
      const b = buf[s];       // low  byte  (B, newer)
      const a = buf[s + 1];   // mid  byte  (A, older)
      const m = buf[s + 2];   // high byte  (marker)
      if (m !== expMarker && markerOk) {
        markerOk = false;
        firstMarkerViolation = frameIdx;
      }
      if (m === 0x05) seenA++; else if (m === 0xFA) seenB++;
      aBytes[c] = a;
      bBytes[c] = b;
    }
    // interleaved MSB-first: all A (older) then all B (newer)
    canon.update(aBytes);
    canon.update(bBytes);
    if (frameIdx > 0) markerAlternations++;
    frameIdx++;
  }
}
fs.closeSync(fd);

const canonHex = canon.digest('hex');
const payloadOk = expectCanon ? (canonHex === expectCanon) : null;

const result = {
  capture: capPath,
  channels,
  frames: frameIdx,
  durationSecAt176k4: +(frameIdx / 176400).toFixed(3),
  markersValid: markerOk,
  firstMarkerViolationFrame: firstMarkerViolation,
  markerCount_0x05: seenA / channels,
  markerCount_0xFA: seenB / channels,
  reconstructedCanonicalSha256: canonHex,
  expectedCanonicalSha256: expectCanon || null,
  payloadBitExact: payloadOk,
  verdict: (markerOk && (payloadOk === true || expectCanon === undefined)) ? 'PASS' : 'FAIL',
};
console.log(JSON.stringify(result, null, 2));
process.exit(result.verdict === 'PASS' ? 0 : 1);

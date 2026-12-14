// ux-004 A5: real encoded audio fixtures, so test files show a real duration (not a
// blank "—") in the real-app shots. The journey fixtures used to write non-WAV formats
// (.flac/.mp3/.m4a/.dsf) as EMPTY stubs — good enough to prove folder expansion by
// extension, but the engine can read no length from an empty file, so every non-WAV row
// had a missing duration. Hoai's real FLAC shows 3:56, so the metadata path is fine; the
// fixtures were the problem. These are real, short (2 s), quiet tones.
//
// WAV and DSF are synthesised in pure JS (no external tool). FLAC/MP3/M4A are encoded
// with ffmpeg when it is on PATH (it is on Hoai's laptop, where the real-app shots run);
// if ffmpeg is missing the file falls back to an empty stub so expansion-by-extension
// tests still pass — only the duration is then absent, exactly as before.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";

const CACHE = join(tmpdir(), "lyra-audio-seeds-v1");
const SECONDS = 2;

let ffmpegChecked: boolean | null = null;
export function haveFfmpeg(): boolean {
  if (ffmpegChecked !== null) return ffmpegChecked;
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    ffmpegChecked = true;
  } catch {
    ffmpegChecked = false;
  }
  return ffmpegChecked;
}

/** A real, decodable, (near-)silent PCM WAV. */
export function wavBytes(seconds = SECONDS, sr = 8000): Buffer {
  const dataLen = sr * 2 * seconds;
  const b = Buffer.alloc(44 + dataLen);
  b.write("RIFF", 0); b.writeUInt32LE(36 + dataLen, 4); b.write("WAVE", 8);
  b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(dataLen, 40);
  return b;
}

/** A valid DSF (DSD64 stereo) whose header declares `seconds` of audio, so the engine
 *  reads a real duration. Layout matches `crates/lyra-dsd/src/dsf.rs`: DSD(28) + fmt(52)
 *  + data(12 header) chunks, per-channel block-padded data. */
export function dsfBytes(seconds = SECONDS): Buffer {
  const rate = 2822400, channels = 2, blockSize = 4096; // DSD64
  const sampleCount = Math.floor(rate * seconds);        // samples per channel
  const blocks = Math.ceil(Math.ceil(sampleCount / 8) / blockSize);
  const bytesPerCh = blocks * blockSize;
  const dataLen = bytesPerCh * channels;
  const b = Buffer.alloc(92 + dataLen);
  b.write("DSD ", 0); b.writeBigUInt64LE(28n, 4); b.writeBigUInt64LE(BigInt(92 + dataLen), 12); b.writeBigUInt64LE(0n, 20);
  b.write("fmt ", 28); b.writeBigUInt64LE(52n, 32); b.writeUInt32LE(1, 40); b.writeUInt32LE(0, 44);
  b.writeUInt32LE(2, 48);            // channel type: stereo
  b.writeUInt32LE(channels, 52);
  b.writeUInt32LE(rate, 56);
  b.writeUInt32LE(1, 60);            // bits per sample
  b.writeBigUInt64LE(BigInt(sampleCount), 64);
  b.writeUInt32LE(blockSize, 72);
  b.writeUInt32LE(0, 76);            // reserved
  b.write("data", 80); b.writeBigUInt64LE(BigInt(12 + dataLen), 84);
  b.fill(0x69, 92);                  // DSD idle pattern (content unused by the duration read)
  return b;
}

// Encode (once) a cached seed for the given extension; returns its path, or null if the
// format needs ffmpeg and ffmpeg is unavailable.
function seedFor(ext: string): string | null {
  mkdirSync(CACHE, { recursive: true });
  const out = join(CACHE, `seed.${ext}`);
  if (existsSync(out)) return out;
  if (ext === "wav" || ext === "aiff" || ext === "aif") { writeFileSync(out, wavBytes()); return out; }
  if (ext === "dsf") { writeFileSync(out, dsfBytes()); return out; }
  if (!haveFfmpeg()) return null;
  const fmt: string[] =
    ext === "m4a" || ext === "aac" || ext === "alac"
      ? ["-c:a", ext === "alac" ? "alac" : "aac", "-b:a", "128k", "-f", ext === "alac" ? "ipod" : "ipod"]
      : ext === "mp3"
        ? ["-c:a", "libmp3lame", "-b:a", "128k"]
        : ext === "flac"
          ? ["-c:a", "flac"]
          : ext === "ogg"
            ? ["-c:a", "libvorbis"]
            : [];
  execFileSync("ffmpeg", [
    "-hide_banner", "-loglevel", "error", "-y",
    "-f", "lavfi", "-i", `sine=frequency=440:duration=${SECONDS}:sample_rate=44100`,
    "-af", "volume=0.02", "-ac", "2", ...fmt, out,
  ]);
  return out;
}

/** Write a real, short, decodable audio file at `path`, chosen by its extension. Falls
 *  back to an empty stub only when the format needs ffmpeg and ffmpeg is missing. */
export function writeAudio(path: string): void {
  const ext = extname(path).slice(1).toLowerCase();
  const seed = seedFor(ext);
  if (seed) copyFileSync(seed, path);
  else writeFileSync(path, ""); // ffmpeg-less fallback: expansion still works, duration absent
}

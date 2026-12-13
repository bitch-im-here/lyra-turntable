#!/usr/bin/env bash
# Build a labelled audio-quality test set under target/quality-testset/.
# Reads the music corpus READ-ONLY; writes only under target/. Requires ffmpeg.
#
# Categories:
#  - genuine CD / genuine hi-res / upsampled / bit-padded: synthetic broadband
#    noise masters (fully controlled ground truth).
#  - lossy transcodes (MP3 320, AAC ~256, Vorbis): derived from genuine full-band
#    real corpus tracks, re-wrapped to FLAC. AAC/Vorbis are given a realistic
#    encoder low-pass (ffmpeg's native AAC otherwise keeps near-full bandwidth,
#    unlike Apple/FDK/real encoders), so the files look like real-world transcodes.
set -euo pipefail
OUT="target/quality-testset"
mkdir -p "$OUT"
MAN="$OUT/manifest.csv"
echo "file,expected_verdict" > "$MAN"

# Full-band genuine corpus sources (verified to reach ~22 kHz).
SRC_A="C:/SoulSeek_Music/complete/+-+/CD 01/12 - Summer.flac"
SRC_B="C:/SoulSeek_Music/complete/1337haXXor/2008-01-25 - The Legend Original Soundtrack Vol.2/1-15 First Love.flac"

derive_synth() {  # base color
  local b="$1" color="$2"
  # Genuine CD: generated NATIVELY at 44.1 kHz (full band to ~22 kHz — do NOT make it
  # by downsampling, which would stamp the resampler's own sub-Nyquist wall on it).
  ffmpeg -y -v error -f lavfi -i "anoisesrc=d=12:c=${color}:a=0.22:r=44100:s=11" \
    -f lavfi -i "anoisesrc=d=12:c=${color}:a=0.22:r=44100:s=22" \
    -filter_complex "[0:a][1:a]join=inputs=2:channel_layout=stereo[a]" -map "[a]" \
    -c:a flac -sample_fmt s16 "$OUT/${b}_genuine_cd_16_44.flac"
  echo "${b}_genuine_cd_16_44.flac,genuine" >> "$MAN"
  # Genuine hi-res: generated NATIVELY at 96 kHz (content to ~48 kHz).
  ffmpeg -y -v error -f lavfi -i "anoisesrc=d=12:c=${color}:a=0.22:r=96000:s=33" \
    -f lavfi -i "anoisesrc=d=12:c=${color}:a=0.22:r=96000:s=44" \
    -filter_complex "[0:a][1:a]join=inputs=2:channel_layout=stereo[a]" -map "[a]" \
    -c:a flac -sample_fmt s32 -bits_per_raw_sample 24 "$OUT/${b}_genuine_hires_24_96.flac"
  echo "${b}_genuine_hires_24_96.flac,genuine" >> "$MAN"
  # Upsampled: the genuine CD resampled up to 96 kHz (content stays ≤ 22 kHz).
  ffmpeg -y -v error -i "$OUT/${b}_genuine_cd_16_44.flac" -af "aresample=96000:resampler=soxr:precision=28" -c:a flac -sample_fmt s32 -bits_per_raw_sample 24 "$OUT/${b}_upsampled_44to96.flac"
  echo "${b}_upsampled_44to96.flac,upsampled" >> "$MAN"
  # Bit-padded: the genuine CD's 16-bit values carried in a 24-bit FLAC.
  ffmpeg -y -v error -i "$OUT/${b}_genuine_cd_16_44.flac" -c:a flac -sample_fmt s32 -bits_per_raw_sample 24 "$OUT/${b}_bitpadded_16to24.flac"
  echo "${b}_bitpadded_16to24.flac,bitPadded" >> "$MAN"
  # MP3 320 brick-walls ~20 kHz even on noise.
  ffmpeg -y -v error -i "$OUT/${b}_genuine_cd_16_44.flac" -c:a libmp3lame -b:a 320k "$OUT/${b}_tmp.mp3"
  ffmpeg -y -v error -i "$OUT/${b}_tmp.mp3" -c:a flac -sample_fmt s16 "$OUT/${b}_mp3_320_to_flac.flac"
  echo "${b}_mp3_320_to_flac.flac,lossyTranscode" >> "$MAN"
  rm -f "$OUT/${b}_tmp.mp3"
}

derive_lossy_from_real() {  # src tag
  local src="$1" tag="$2"
  # genuine reference (the real full-band master, trimmed, re-wrapped untouched).
  ffmpeg -y -v error -t 25 -i "$src" -vn -c:a flac -sample_fmt s16 "$OUT/${tag}_genuine.flac"
  echo "${tag}_genuine.flac,genuine" >> "$MAN"
  # MP3 320.
  ffmpeg -y -v error -t 25 -i "$src" -vn -c:a libmp3lame -b:a 320k "$OUT/${tag}_tmp.mp3"
  ffmpeg -y -v error -i "$OUT/${tag}_tmp.mp3" -vn -c:a flac -sample_fmt s16 "$OUT/${tag}_mp3_320.flac"
  echo "${tag}_mp3_320.flac,lossyTranscode" >> "$MAN"
  # AAC ~256 with a realistic 19 kHz encoder low-pass (ffmpeg native AAC otherwise
  # keeps full bandwidth; real AAC-256 encoders low-pass ~19-20 kHz).
  ffmpeg -y -v error -t 25 -i "$src" -vn -c:a aac -b:a 256k -cutoff 19000 "$OUT/${tag}_tmp.m4a"
  ffmpeg -y -v error -i "$OUT/${tag}_tmp.m4a" -vn -c:a flac -sample_fmt s16 "$OUT/${tag}_aac_256.flac"
  echo "${tag}_aac_256.flac,lossyTranscode" >> "$MAN"
  # Vorbis ~q5 (≈160 kbps, low-passes ~19 kHz) — a common mid-bitrate Vorbis.
  ffmpeg -y -v error -t 25 -i "$src" -vn -c:a libvorbis -q:a 5 "$OUT/${tag}_tmp.ogg"
  ffmpeg -y -v error -i "$OUT/${tag}_tmp.ogg" -vn -c:a flac -sample_fmt s16 "$OUT/${tag}_vorbis.flac"
  echo "${tag}_vorbis.flac,lossyTranscode" >> "$MAN"
  rm -f "$OUT/${tag}_tmp."*
}

# Clean prior run (keep the directory).
rm -f "$OUT"/*.flac "$OUT"/*.wav


derive_synth pink pink
derive_synth white white
derive_lossy_from_real "$SRC_A" summer
derive_lossy_from_real "$SRC_B" firstlove
echo "done. flac files: $(ls -1 "$OUT"/*.flac | wc -l)"

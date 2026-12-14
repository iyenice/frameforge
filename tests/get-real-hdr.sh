#!/bin/sh
# Downloads small real HDR10 / Dolby Vision clips from FFmpeg's own test suite (fate-suite.ffmpeg.org) for
# tests/run.js. They are FFmpeg project test material and are deliberately not stored in this repository.
set -e
D="${REAL_HDR:-$(dirname "$0")/samples/real}"; mkdir -p "$D"; cd "$D"
for p in hevc/dv84.mov mov/dovi-p81.mp4 mov/dovi-p5.mp4 mov/dovi-p7.mp4 mkv/hdr10tags-both.mkv; do
  f=$(basename "$p"); [ -s "$f" ] || curl -fsSL -o "$f" "https://fate-suite.ffmpeg.org/$p"
done
echo "real HDR clips in $D"

#!/usr/bin/env bash
# Generate a test H.264/AAC mp4 from ffmpeg's testsrc2 + sine sources.
# Usage: gen-media.sh <out.mp4> [--seconds N] [--size WxH] [--no-audio]
set -euo pipefail

usage() { echo "usage: $0 <out.mp4> [--seconds N] [--size WxH] [--no-audio]" >&2; exit 2; }

[ $# -ge 1 ] || usage
out=$1; shift
seconds=10; size=1280x720; audio=1
while [ $# -gt 0 ]; do
  case $1 in
    --seconds) [ $# -ge 2 ] || usage; seconds=$2; shift 2 ;;
    --size) [ $# -ge 2 ] || usage; size=$2; shift 2 ;;
    --no-audio) audio=0; shift ;;
    *) usage ;;
  esac
done

args=(-y -hide_banner -loglevel error -f lavfi -i "testsrc2=size=${size}:rate=30:duration=${seconds}")
if [ "$audio" = 1 ]; then
  args+=(-f lavfi -i "sine=frequency=440:sample_rate=44100:duration=${seconds}")
fi
args+=(-c:v libx264 -pix_fmt yuv420p -preset veryfast -g 60)
if [ "$audio" = 1 ]; then args+=(-c:a aac -b:a 96k); fi
args+=(-movflags +faststart "$out")
exec ffmpeg "${args[@]}"

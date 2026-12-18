# Encoding and packaging: what streamlab does and why

This page explains the numbers in `backends/ts/src/worker/ffmpeg.ts` (the VOD ladder) and
`infra/mediamtx.yml` (live). Every figure below is either in that code or was measured by running
the worker's exact ffmpeg arguments with ffmpeg 8.1 on a synthetic 20 s clip
(`testsrc2` 1920x1080 plus a sine tone).

## The VOD ladder

One ffmpeg process decodes the source once, `split`s it, scales each branch and encodes all rungs
with libx264 (`veryfast`, High profile, `yuv420p`). Audio is AAC-LC stereo at 128 kbit/s.

| rung | size (16:9 source) | video kbit/s | maxrate (x1.07) | bufsize (x1.5) | bits per pixel at 24 / 30 fps |
| ---- | ------------------ | ------------ | --------------- | -------------- | ----------------------------- |
| 1080 | 1920x1080          | 5000         | 5350            | 7500           | 0.100 / 0.080                 |
| 720  | 1280x720           | 2800         | 2996            | 4200           | 0.127 / 0.101                 |
| 480  | 854x480            | 1400         | 1498            | 2100           | 0.142 / 0.114                 |
| 360  | 640x360            | 800          | 856             | 1200           | 0.145 / 0.116                 |

Bits per pixel is `bitrate / (width x height x fps)`. The ladder gives the small rungs more bits
per pixel on purpose: at low resolution each pixel carries more of the picture, and those rungs
are what a phone on a weak network sees. Each step down roughly halves the bitrate (x1.8, x2.0,
x1.75) while pixels drop by x2.25, x2.25 and x1.78, so neighbouring rungs are far enough apart
for the player to tell them apart and close enough that a switch is not a visible jump.

Choices that follow from `ladder()`:

- **No upscaling.** Only rungs no taller than the source are made. A 720p upload gets 720, 480
  and 360.
- **Tiny sources get one rung** at their own height (rounded down to even, which x264 needs for
  4:2:0), at 800 kbit/s.
- **Phone video is measured after rotation.** `probe()` swaps width and height when the display
  matrix says 90 or 270 degrees, so a portrait 1080x1920 clip is a 1920-tall source.
- **Width follows the aspect ratio** (`scale=-2:<height>`), so a 4:3 or vertical source keeps its
  shape and the table's widths only hold for 16:9.

### Capped ABR, not CRF

Each rung is a target bitrate (`-b:v`) with a cap 7% above it and a 1.5 s VBV buffer at the
target. CRF (constant quality) would save bits on easy content, but its bitrate is unknown until
the encode ends and can spike on hard scenes. A player picks a rung from the playlist's
`BANDWIDTH`, so streamlab wants that number to be true. Measured peak `BANDWIDTH` (video plus
audio) came out at most 6.8% above nominal (720p at 25 fps: 3,127,235 against 2,928,000), and
`AVERAGE-BANDWIDTH` within 3%. The cost is that a static talking head gets as many bits as a
football match. Per-title or CRF-capped encoding is the usual next step and is not done here.

### Keyframes and segments

`-g 48 -keyint_min 48 -sc_threshold 0` puts a keyframe exactly every 48 frames in every rung and
never adds one at a scene cut. Because all rungs come from one process with the same GOP, their
keyframes line up, segment boundaries line up, and a player can switch rung at any segment edge.
`-hls_time 4` then cuts a segment at the first keyframe at or after each 4 s mark.

48 frames is 2 s only at 24 fps, so the segment lengths depend on the source's frame rate
(measured, same clip, `v0` and `v3` identical in each case):

| source fps | GOP    | segment durations (s)        | `TARGETDURATION` |
| ---------- | ------ | ---------------------------- | ---------------- |
| 24         | 2.0 s  | 4.0, 4.0, 4.0, 4.0, 4.0      | 4                |
| 25         | 1.92 s | 5.76, 3.84, 3.84, 3.84, 2.72 | 6                |
| 30         | 1.6 s  | 4.8, 3.2, 4.8, 3.2, 4.0      | 5                |

The playlists are valid either way and rungs stay aligned, but 25 and 30 fps sources get uneven
segments and a larger target duration, which slows the first switch up. The fix is a keyframe
interval in seconds, not frames: `-force_key_frames "expr:gte(t,n_forced*2)"`, or `-g` set to
`round(2 x fps)` from `probe()`. That is a known limit, not yet changed.

### Packaging: HLS with fMP4 segments, no DASH

- **HLS only.** Safari plays HLS natively, and the web player uses hls.js everywhere else (with a
  native fallback, see `web/src/components/Player.tsx`). One manifest format means one thing to
  test in the contract tests and e2e.
- **fMP4 (`-hls_segment_type fmp4`), not MPEG-TS.** fMP4 segments are smaller (no 188-byte TS
  packet overhead), are what HEVC and AV1 rungs would need later, and are CMAF-shaped, so a DASH
  manifest could be written over the same files without re-encoding.
- **Audio is muxed into every rung** (`-var_stream_map "v:0,a:0 v:1,a:1 ..."`). That keeps the
  playlist simple and works with every player, at the cost of storing the 128 kbit/s track once
  per rung. A separate audio rendition (`EXT-X-MEDIA`) would save that and is the way to add
  more languages.
- **`-hls_playlist_type vod`** writes `#EXT-X-ENDLIST` and a complete playlist, so players can
  seek anywhere and a cache can keep it as long as the video exists.

### Storage and bandwidth maths

For a 1080p-or-taller source, all four rungs total 5000 + 2800 + 1400 + 800 = 10,000 kbit/s of
video plus 4 x 128 = 512 kbit/s of audio. One hour is 10,512 x 3,600 / 8 = about **4.7 GB** of
HLS output, plus the source upload, the poster and the thumbnail sprite (one 160x90 tile per
interval, ten to a row). A viewer on the top rung uses about 5.1 Mbit/s, so 1 GB of egress is
roughly 26 minutes of 1080p.

## Live

OBS sends one RTMP stream to MediaMTX. streamlab does **not** transcode live video:

- **Playback is a remux to LL-HLS** (`hlsVariant: lowLatency`). Viewers get exactly what OBS
  sends, one rendition, so OBS's bitrate is the only bitrate. A ladder for live would need a
  live transcoder and is out of scope.
- MediaMTX can only cut a segment at a keyframe. Set OBS's **keyframe interval to 1 or 2 s**
  (Settings, Output, Output Mode: Advanced, Streaming); with OBS's "auto" setting segments get longer and latency rises.
- **Recording** writes fMP4 files of 10 s (`recordSegmentDuration: 10s`), again split at
  keyframes. When the stream ends, the worker concatenates them and sends the result through the
  same VOD ladder above, so a recording ends up like any upload.

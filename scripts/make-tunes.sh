#!/usr/bin/env bash
# Builds the English tones and placeholder voice prompts (needs ffmpeg with libflite).
# For other languages, record files with the same names into tunes/<code>/ (e.g. tunes/ml/).
set -euo pipefail
out="$(cd "$(dirname "$0")/.." && pwd)/tunes/en"; mkdir -p "$out"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fmt=(-ar 16000 -ac 1 -c:a pcm_s16le)
tone() { ffmpeg -loglevel error -y -f lavfi -i "sine=frequency=$1:duration=$2" -af "volume=2.0,apad=pad_dur=$3" "${fmt[@]}" "$4"; }
say() { printf '%s' "$1" > "$tmp/t.txt"; ffmpeg -loglevel error -y -f lavfi -i "flite=textfile=$tmp/t.txt:voice=slt" "${fmt[@]}" "$2"; }
join() { local o="$1"; shift; : > "$tmp/l"; for f in "$@"; do echo "file '$f'" >> "$tmp/l"; done; ffmpeg -loglevel error -y -f concat -safe 0 -i "$tmp/l" "${fmt[@]}" "$o"; }

tone 425 1.0 3.0 "$out/ringback.wav"            # loops while ringing
tone 425 0.4 0.4 "$tmp/beep.wav"
join "$tmp/beeps.wav" "$tmp/beep.wav" "$tmp/beep.wav"
say "The person you are calling is busy on another call." "$tmp/a.wav"; join "$out/busy.wav" "$tmp/beeps.wav" "$tmp/a.wav"
say "The person you are calling is switched off, or not reachable." "$tmp/a.wav"; join "$out/unavailable.wav" "$tmp/beeps.wav" "$tmp/a.wav"
say "The person you are calling did not answer." "$out/no_answer.wav"
say "The network is busy. Please stay on. Your call will start shortly." "$out/queued.wav"
say "The network is very busy. Please try again after some time." "$tmp/a.wav"; join "$out/network_busy.wav" "$tmp/beeps.wav" "$tmp/a.wav"

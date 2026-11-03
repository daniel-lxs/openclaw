#!/bin/sh
# Builds the capture helper for this Mac and signs it ad hoc.
# usage: native/build.sh [OUTPUT_PATH]
# OUTPUT_PATH defaults to ~/.openclaw/tools/screen-watch-capture, where the node
# host looks for it. OPENCLAW_SCREEN_WATCH_HELPER overrides that lookup.
set -eu
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
out=${1:-"$HOME/.openclaw/tools/screen-watch-capture"}
mkdir -p "$(dirname -- "$out")"
xcrun swiftc -O -target arm64-apple-macos14 "$here/screen-watch-capture.swift" -o "$out"
codesign --force --sign - "$out"
echo "built: $out"

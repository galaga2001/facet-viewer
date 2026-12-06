#!/usr/bin/env bash
# Builds the web app into a folder for the website (GitHub Pages) and the iPhone app (Capacitor).
# The page source is written for claude.ai artifacts (no doctype/html tags), so this wraps it.
# Usage: bash tools/build_web.sh <out-dir>
set -euo pipefail
out="${1:?output folder}"
rm -rf "$out"
mkdir -p "$out"
cp -r app/. "$out/"
rm -rf "$out/_test"
{ printf '<!doctype html>\n<html lang="en">\n'; cat app/index.html; printf '\n</html>\n'; } > "$out/index.html"

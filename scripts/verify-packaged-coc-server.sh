#!/usr/bin/env bash
# Check that a packaged desktop app carries coc-server, the Rust front of the
# CoC server, where the desktop app resolves it (unpacked from the asar, so it
# can be executed) and that it runs on this runner.
#
# Usage: verify-packaged-coc-server.sh <electron-builder output dir> <triple>
#
# electron-builder leaves the unpacked app beside the installer
# (`mac-arm64/CoC.app`, `win-unpacked`, `linux-unpacked`).
set -euo pipefail

out="$1"
triple="$2"
name="coc-server.${triple}"
case "$triple" in win32-*) name="${name}.exe" ;; esac

mapfile -t found < <(find "$out" -path "*app.asar.unpacked/node_modules/@plusplusoneplusplus/coc-native/prebuilt/${triple}/${name}" -type f)
if [ "${#found[@]}" -eq 0 ]; then
  echo "::error::the packaged app has no app.asar.unpacked/.../prebuilt/${triple}/${name}"
  find "$out" -name 'coc-server*' || true
  exit 1
fi
for bin in "${found[@]}"; do
  echo "found ${bin}"
  case "$triple" in win32-*) ;; *) test -x "$bin" ;; esac
  "$bin" --help | grep -F "Usage: coc-server"
done

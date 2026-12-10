#!/usr/bin/env bash
# Usage: wait-for-health.sh <url> <seconds> [native]
# Polls <url> once a second until it answers. With `native`, the answer must be
# CoC's /api/health reporting both native capabilities (file and Notes index)
# loaded.
set -uo pipefail
url="$1" seconds="$2" check="${3:-}"

for i in $(seq 1 "$seconds"); do
    if body="$(curl -sf "$url" 2>/dev/null)"; then
        if [ "$check" = native ]; then
            printf '%s' "$body" | node -e '
              const h = JSON.parse(require("fs").readFileSync(0, "utf8"));
              if (!h.nativeFileIndex?.loaded || !h.nativeNotesIndex?.loaded) {
                console.error("✗ native capabilities did not load:", {
                  fileIndex: h.nativeFileIndex?.reason,
                  notesIndex: h.nativeNotesIndex?.reason,
                });
                process.exit(1);
              }' || exit 1
        fi
        echo "✓ $url healthy after ${i}s"
        exit 0
    fi
    sleep 1
done
echo "✗ $url failed to respond within ${seconds}s"
exit 1

#!/usr/bin/env bash
# Decides what a CI run covers and prints GitHub step outputs (key=value).
#
# Usage: changes.sh <event-name>, with the pull request's changed files, one
# per line, on stdin when the event is pull_request.
#
# Main (push, schedule, dispatch) covers everything. A pull request:
#   - runs macOS only when it touches non-Markdown files in the native or
#     desktop packages, or this workflow, where macOS-specific breakage lives.
#     GitHub's macOS ARM64 pool is small and often out of capacity;
#   - leaves the five macOS coc-test shards to main either way;
#   - skips every build and test suite when it changes only Markdown or docs/;
#   - audits dependencies only when it changes a dependency manifest or lockfile.
set -euo pipefail

macos=true
coc_test_macos=true
docs_only=false
deps_changed=true
if [ "${1:-}" = pull_request ]; then
    files="$(cat)"
    coc_test_macos=false
    code="$(grep -vE '\.md$' <<<"$files" || true)"
    if ! grep -qE '^(packages/coc-native/|packages/coc-desktop/|\.github/workflows/ci\.yml$)' <<<"$code"; then
        macos=false
    fi
    if [ -n "$files" ] && ! grep -qvE '(\.md$|^docs/)' <<<"$files"; then
        docs_only=true
    fi
    if ! grep -qE '(^|/)(package\.json|package-lock\.json|Cargo\.toml|Cargo\.lock)$|^scripts/ci-npm-audit\.sh$|^\.github/workflows/ci\.yml$' <<<"$files"; then
        deps_changed=false
    fi
fi

exclude() { if [ "$1" = true ]; then echo '[]'; else echo '[{"os":"macos-15"}]'; fi; }
[ "$macos" = true ] || coc_test_macos=false
echo "exclude=$(exclude "$macos")"
echo "coc_test_exclude=$(exclude "$coc_test_macos")"
echo "docs_only=$docs_only"
echo "deps_changed=$deps_changed"

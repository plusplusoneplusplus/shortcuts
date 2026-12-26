#!/usr/bin/env bash
# Decides what a CI run covers and prints GitHub step outputs (key=value).
#
# Usage: changes.sh <event-name> [changed-lines-file], with the pull request's
# changed files, one per line, on stdin when the event is pull_request. The
# file holds the added and removed lines of its non-Markdown files, with
# "<<no patch>>" for a file GitHub sends no patch for (binary or too large).
#
# A draft pull request (DRAFT=true in the environment) gets the fast tier:
# Linux only, and full=false, which skips the e2e, smoke, desktop and docker
# jobs. Drafts cannot merge; marking one ready runs the full tier below.
#
# Main (push, schedule, dispatch) covers everything, except a manual run with
# its macos input off (MACOS=false in the environment), which skips the macOS
# legs. A ready pull request:
#   - runs macOS only when it touches non-Markdown files in the native or
#     desktop packages (coc-native, coc-desktop), or this workflow,
#     where macOS-specific breakage lives.
#     GitHub's macOS ARM64 pool is small and often out of capacity;
#   - leaves the five macOS coc-test shards to main either way;
#   - runs the five Windows coc-test shards only when it touches the native or
#     desktop packages, this workflow, dependencies, Windows scripts, or lines
#     that deal with paths, processes, shells, line endings or home/temp dirs,
#     where Windows behaves differently. A file without a patch counts too;
#   - skips every build and test suite when it changes only Markdown or docs/;
#   - audits dependencies only when it changes a dependency manifest or lockfile;
#   - runs the Rust lint and crate suites only when it changes the Rust
#     sources, their script or this workflow;
#   - runs monaco-kit's typecheck and suite only when it changes monaco-kit,
#     a dependency manifest, this script or this workflow (nothing in CoC is
#     imported by monaco-kit), and off Linux only when the change is also
#     Windows-sensitive as above. monaco_kit is all, linux or none;
#   - runs the suites that need a real WSL distribution only when it changes
#     sandboxes, what starts the agent CLIs, how Git runs in WSL, dependencies
#     or this workflow.
#
# skippable lists the jobs a pull request may leave out on those grounds.
set -euo pipefail

macos=true
coc_test_macos=true
windows=true
coc_test_windows=true
docs_only=false
deps_changed=true
full=true
rust_changed=true
monaco_kit=all
wsl=true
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
    lines="$(cat "${2:-/dev/null}")"
    windows_files='^(packages/coc-native/|packages/coc-desktop/|\.github/workflows/ci\.yml$|\.gitattributes$)|(^|/)(package\.json|package-lock\.json)$|\.(ps1|cmd|bat)$'
    windows_lines='<<no patch>>|process\.platform|win32|\bpath\.|node:path|from .path.|require\(.path.\)|child_process|\b(spawn|execFile|execSync|fork)\b|\bexec\(|shell:|\\r\\n|\bEOL\b|\b(homedir|tmpdir)\b|(fileURLToPath|pathToFileURL)|\bsep\b|\b(chmod|symlink|realpath)|(USERPROFILE|APPDATA|LOCALAPPDATA)'
    if ! grep -qE "$windows_files" <<<"$code" && ! grep -qE "$windows_lines" <<<"$lines"; then
        coc_test_windows=false
    fi
    if ! grep -qE '(^|/)(package\.json|package-lock\.json|Cargo\.toml|Cargo\.lock)$|^scripts/ci-npm-audit\.sh$|^\.github/workflows/ci\.yml$' <<<"$files"; then
        deps_changed=false
    fi
    if ! grep -qE '^(packages/coc-native/rust/|packages/coc-native/sdks/addon/|scripts/ci/native-rust-checks\.sh$|\.github/workflows/ci\.yml$)' <<<"$code"; then
        rust_changed=false
    fi
    if ! grep -qE '^(packages/monaco-kit/|scripts/ci/changes\.sh$|\.github/workflows/ci\.yml$)|(^|/)(package\.json|package-lock\.json)$' <<<"$code"; then
        monaco_kit=none
    elif [ "$coc_test_windows" = false ]; then
        monaco_kit=linux
    fi
    if ! grep -qE '^packages/coc/src/(server/sandboxes/|agents/(wsl/|claude-cli/|copilot-cli/|[a-z]+-sdk-service\.ts$))|^packages/coc/test/(agents/wsl/|server/sandboxes/sandbox-wsl|conformance/rust-front-wsl)|^packages/coc-native/rust/(base/src/|core/src/(forge_git/|sandbox|agent_rules/wsl)|server/src/(wsl_agent|sandbox|own_sandboxes))|^package-lock\.json$|^\.github/workflows/ci\.yml$' <<<"$code"; then
        wsl=false
    fi
fi

if [ "${1:-}" = workflow_dispatch ]; then
    case "${MACOS:-}" in
        true) ;;
        false) macos=false coc_test_macos=false ;;
        *) echo "workflow_dispatch needs MACOS=true or MACOS=false, got '${MACOS:-}'" >&2; exit 1 ;;
    esac
fi

if [ "${1:-}" = pull_request ] && [ "${DRAFT:-false}" = true ]; then
    full=false macos=false coc_test_macos=false coc_test_windows=false windows=false wsl=false
fi

# A matrix exclude list for the platforms that are off.
exclude() {
    local off=()
    [ "$1" = true ] || off+=('{"os":"macos-15"}')
    [ "$windows" = true ] || off+=('{"os":"windows-latest"}')
    (IFS=,; echo "[${off[*]}]")
}
[ "$macos" = true ] || coc_test_macos=false
[ "$windows" = true ] || coc_test_windows=false
echo "exclude=$(exclude "$macos")"
echo "coc_test_windows=$coc_test_windows"
echo "docs_only=$docs_only"
echo "deps_changed=$deps_changed"
echo "full=$full"
echo "rust_changed=$rust_changed"
echo "monaco_kit=$monaco_kit"
echo "wsl=$wsl"
skippable=()
[ "$deps_changed" = true ] || skippable+=('"dependency-security"')
[ "$rust_changed" = true ] || skippable+=('"native-rust-checks"')
[ "$wsl" = true ] || skippable+=('"wsl-sandbox-test"')
# The macOS addon and its consumers are separate jobs (so Linux and Windows
# never wait on the macOS queue); they skip when macOS is off.
# macos-go, which holds them back until Linux passed, skips with them.
[ "$macos" = true ] || skippable+=('"macos-go"' '"coc-native-macos"' '"coc-server-macos"' '"native-rust-checks-macos"' '"forge-test-macos"' '"coc-desktop-test-macos"')
[ "$macos" != true ] || [ "$rust_changed" = true ] || skippable+=('"native-rust-checks-macos"')
[ "$coc_test_macos" = true ] || skippable+=('"coc-test-macos"')
[ "$coc_test_windows" = true ] || skippable+=('"coc-test-windows"')
echo "skippable=[$(IFS=,; echo "${skippable[*]}")]"
# Which addon legs build: coc-native (Windows) and coc-native-macos.
# coc-native-linux always runs.
echo "macos=$macos"
echo "windows=$windows"
echo "coc_test_macos=$coc_test_macos"

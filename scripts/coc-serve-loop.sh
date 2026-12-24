#!/usr/bin/env bash
#
# Runs `coc serve` in a rebuild-restart loop.
# Hit POST /api/admin/restart from any browser/node to trigger a rebuild + restart.
#
# 1. Builds and npm-links the packages, unless the last successful build is
#    still current in a clean checkout. Use --force-build to rebuild anyway.
# 2. Starts `coc serve --no-open`.
# 3. When the server exits with code 75 (restart requested), loops back to step 1.
# 4. Any other exit code (0 = clean shutdown, Ctrl+C, etc.) stops the loop, and
#    the loop exits with that code. 78 means coc-server can't start (see
#    packages/coc/src/commands/serve-front.ts): a service manager should not
#    restart on it (systemd: RestartPreventExitStatus=78).
#
# Updating without a long outage: send the loop SIGUSR1 (POST /api/admin/restart
# does this automatically when the loop manages the server, and
# `systemctl reload coc` does with the ExecReload line in coc.service.template).
# The loop then builds the slow Rust part into a stage directory while the old
# server keeps serving. Only if that succeeds does it stop the server, move the
# staged binaries in, run the TypeScript build and start again. If the Rust build
# fails the old server keeps running.
# The TypeScript build (`coc:link` deletes and rewrites each package's dist) still
# runs after the stop: replacing dist under a live server breaks lazy imports and
# dashboard files. A failure there leaves the server down until the retry works.
#
# --prebuild runs just the staged Rust step and exits (safe while a server is
# running); the next build publishes the staged binaries:
#   ./scripts/coc-serve-loop.sh --prebuild
# --prebuilt stages a downloaded native-update artifact instead, without Rust:
#   ./scripts/coc-serve-loop.sh --prebuilt /path/to/downloaded-artifact
# Only after it succeeds, request the normal SIGUSR1 update or restart the service.
# Without a prebuilt stage, SIGUSR1 still performs the normal local prebuild.
#
# In tunnel mode (--tunnel-id), hosts the Microsoft Dev Tunnel configured by
# config-devtunnel.sh and serves on its configured HTTP port. Run
# `devtunnel host` is managed for you per serve iteration.
#
# Usage:
#   ./scripts/coc-serve-loop.sh
#   ./scripts/coc-serve-loop.sh -p 8080
#   ./scripts/coc-serve-loop.sh --skip-initial-build
#   ./scripts/coc-serve-loop.sh --force-build
#   ./scripts/coc-serve-loop.sh --prebuild
#   ./scripts/config-devtunnel.sh --tunnel-id my-remote-coc
#   ./scripts/coc-serve-loop.sh --tunnel-id my-remote-coc

set -euo pipefail

RESTART_EXIT_CODE=75
FRONT_CANNOT_START_EXIT_CODE=78
PORT=4000
PORT_PROVIDED=false
HOST=127.0.0.1
SKIP_INITIAL_BUILD=false
FORCE_BUILD=false
PREBUILD=false
PREBUILT=""
TUNNEL_ID=""

while [[ $# -gt 0 ]]; do
    case "$1" in
        -p|--port)
            PORT="$2"
            PORT_PROVIDED=true
            shift 2
            ;;
        -H|--host)
            HOST="$2"
            shift 2
            ;;
        -t|--tunnel-id)
            TUNNEL_ID="$2"
            shift 2
            ;;
        --skip-initial-build)
            SKIP_INITIAL_BUILD=true
            shift
            ;;
        --force-build)
            FORCE_BUILD=true
            shift
            ;;
        --prebuild)
            PREBUILD=true
            shift
            ;;
        --prebuilt)
            if [[ $# -lt 2 || -z "$2" || "$2" == --* ]]; then
                echo "--prebuilt requires an artifact folder" >&2
                exit 2
            fi
            PREBUILT="$2"
            shift 2
            ;;
        -h|--help)
            echo "Usage: $0 [-p|--port PORT] [-H|--host ADDR] [-t|--tunnel-id ID] [--skip-initial-build] [--force-build] [--prebuild | --prebuilt FOLDER]"
            echo ""
            echo "Options:"
            echo "  -p, --port PORT        Port to serve on (default: 4000). Cannot be used"
            echo "                         with --tunnel-id; configure tunnel ports with"
            echo "                         config-devtunnel.sh instead."
            echo "  -H, --host ADDR        Bind address (default: 127.0.0.1)"
            echo "  -t, --tunnel-id ID     Host the Dev Tunnel with this ID and serve on its"
            echo "                         configured HTTP port (see config-devtunnel.sh)."
            echo "  --skip-initial-build   Skip the first build"
            echo "  --force-build          Rebuild on every start or restart"
            echo "  --prebuild             Build only the Rust addon and helpers, then exit"
            echo "                         (safe while a server is running; exit 0 = ready to restart)"
            echo "  --prebuilt FOLDER      Verify and stage a downloaded native-update artifact, then exit"
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            exit 1
            ;;
    esac
done

if $PREBUILD && [[ -n "$PREBUILT" ]]; then
    echo "--prebuild and --prebuilt cannot be used together" >&2
    exit 2
fi

if [[ -n "$TUNNEL_ID" ]] && $PORT_PROVIDED; then
    echo "--port cannot be used with --tunnel-id. Configure the tunnel port with config-devtunnel.sh, then start the loop with only --tunnel-id." >&2
    exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# shellcheck source=scripts/devtunnel-utils.sh
. "$SCRIPT_DIR/devtunnel-utils.sh"

if [[ -d "$PWD/packages/coc" ]]; then
    REPO_ROOT="$PWD"
fi

# Slow half of the build. It writes every Rust output into a stage directory, never
# next to the running server's binaries, and publish_native_stage moves them in only
# after the server has stopped. Nothing the running server may still load or spawn
# changes, so the old JavaScript never meets a new addon.
native_stage_dir() { echo "$REPO_ROOT/packages/coc-native/.native-stage"; }
STAGE_LOCK=false

build_marker() {
    printf '%s\n' "$REPO_ROOT/.cache/coc-serve-loop-build"
}

build_snapshot() {
    local status files commit lock node_version
    status="$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all --ignore-submodules=none)" || return 1
    [[ -z "$status" ]] || return 1
    files="$(git -C "$REPO_ROOT" ls-files -v)" || return 1
    if grep -qE '^[a-zS] ' <<< "$files"; then return 1; fi
    commit="$(git -C "$REPO_ROOT" rev-parse --verify HEAD)" || return 1
    lock="$(git -C "$REPO_ROOT" hash-object -- "$REPO_ROOT/package-lock.json")" || return 1
    node_version="$(node --version)" || return 1
    printf '%s\n%s\n%s\n' "$commit" "$lock" "$node_version"
}

build_outputs_exist() {
    local package name names coc_path
    [[ -d "$REPO_ROOT/node_modules" && -f "$REPO_ROOT/packages/coc-dashboard/dist/bundle.js" ]] || return 1
    [[ -f "$REPO_ROOT/packages/coc-native/dist/src/index.js" ]] || return 1
    for package in coc-core coc-shared forge coc-api coc; do
        [[ -f "$REPO_ROOT/packages/$package/dist/index.js" ]] || return 1
    done
    names="$(prebuilt_names)" || return 1
    [[ -n "$names" ]] || return 1
    while IFS= read -r name; do
        [[ -f "$REPO_ROOT/packages/coc-native/$name" ]] || return 1
    done <<< "$names"
    # ensure:native may deliberately continue with stale binaries after a
    # failed build. Do not cache that fallback; the next restart must retry.
    node --input-type=module - "$REPO_ROOT" <<'NODE' || return 1
import { pathToFileURL } from 'node:url';
const root = process.argv[2];
const native = await import(pathToFileURL(`${root}/packages/coc-native/scripts/ensure-native.mjs`));
if (native.checkStaleness(native.builtBinaryPaths(), native.CORE_SOURCE_DIRS).stale ||
    native.checkStaleness([native.sdksBinaryPath()], native.SDKS_DIR).stale) process.exit(1);
NODE
    coc_path="$(command -v coc)" || return 1
    node -e 'const fs = require("fs"); process.exit(fs.realpathSync(process.argv[1]) === fs.realpathSync(process.argv[2]) ? 0 : 1)' \
        "$coc_path" "$REPO_ROOT/packages/coc/dist/index.js"
}

build_is_current() {
    local marker snapshot saved
    ${FORCE_BUILD:-false} && return 1
    [[ ! -e "$(native_stage_dir)" && ! -e "$REPO_ROOT/packages/coc-native/.native-prebuilt-pending" ]] || return 1
    marker="$(build_marker)" || return 1
    [[ -f "$marker" ]] || return 1
    snapshot="$(build_snapshot)" || return 1
    saved="$(cat "$marker")" || return 1
    [[ "$snapshot" == "$saved" ]] || return 1
    build_outputs_exist
}

rebuild_reason() {
    local marker status untracked snapshot saved
    if ${FORCE_BUILD:-false}; then
        echo "forced by --force-build"
    elif [[ -e "$(native_stage_dir)" || -e "$REPO_ROOT/packages/coc-native/.native-prebuilt-pending" ]]; then
        echo "native update is waiting"
    elif ! status="$(git -C "$REPO_ROOT" status --porcelain --untracked-files=all --ignore-submodules=none)"; then
        echo "could not check working tree"
    elif [[ -n "$status" ]]; then
        untracked="$(printf '%s\n' "$status" | awk '/^\?\? / { if (!count) first = substr($0, 4); count++ } END { if (count) printf "%d untracked file%s (first: %.160s)", count, (count == 1 ? "" : "s"), first }')"
        if [[ -n "$untracked" ]]; then
            echo "$untracked"
        else
            echo "working tree has changed files"
        fi
    elif ! marker="$(build_marker)" || [[ ! -f "$marker" ]]; then
        echo "no successful build mark"
    elif ! snapshot="$(build_snapshot)" || ! saved="$(cat "$marker")"; then
        echo "could not verify the last build"
    elif [[ "${snapshot%%$'\n'*}" != "${saved%%$'\n'*}" ]]; then
        echo "new commit ${snapshot%%$'\n'*}"
    elif [[ "$(printf '%s\n' "$snapshot" | sed -n '2p')" != "$(printf '%s\n' "$saved" | sed -n '2p')" ]]; then
        echo "lockfile changed"
    elif [[ "$(printf '%s\n' "$snapshot" | sed -n '3p')" != "$(printf '%s\n' "$saved" | sed -n '3p')" ]]; then
        echo "Node version changed"
    else
        echo "build outputs are missing, stale, or cannot be verified"
    fi
}

invalidate_build_marker() {
    local marker
    marker="$(build_marker)" || return 0
    rm -f "$marker"
}

record_build_marker() {
    local before="$1" marker after temp
    [[ -n "$before" ]] || return 0
    after="$(build_snapshot)" || return 0
    [[ "$before" == "$after" ]] || return 0
    build_outputs_exist || return 0
    marker="$(build_marker)" || return 0
    temp="$marker.$$"
    if ! { mkdir -p "$REPO_ROOT/.cache" && printf '%s\n' "$after" > "$temp" && mv -f "$temp" "$marker"; }; then
        echo "Could not record the successful build; the next restart will rebuild." >&2
        rm -f "$temp"
    fi
}

lock_native_stage() {
    local lock
    lock="$(native_stage_dir).lockfile"
    if ! command -v perl >/dev/null 2>&1; then
        echo "Cannot lock the native stage: perl is not installed." >&2
        return 1
    fi
    if ! { exec 9>>"$lock"; }; then
        echo "Cannot open native stage lock ($lock)." >&2
        return 1
    fi
    # flock follows the open file description, so bash holds it on fd 9 after
    # Perl exits. The OS releases it when the last holder exits, even after SIGKILL.
    if ! perl -MFcntl=:flock -e 'flock(STDIN, LOCK_EX | LOCK_NB) or exit 1' <&9; then
        exec 9>&-
        echo "Native stage is locked ($lock); another update may be in progress." >&2
        return 1
    fi
    STAGE_LOCK=true
}

unlock_native_stage() {
    if $STAGE_LOCK; then
        exec 9>&-
        STAGE_LOCK=false
    fi
}

# Keep the expected set in step with the existing staged-build checker.
prebuilt_names() {
    node --input-type=module - "$REPO_ROOT" <<'NODE'
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const root = path.join(process.argv[2], 'packages/coc-native');
const { builtBinaryPaths, sdksBinaryPath } = await import(pathToFileURL(path.join(root, 'scripts/ensure-native.mjs')));
console.log([...builtBinaryPaths(root), sdksBinaryPath(root)].map(file => path.basename(file)).join('\n'));
NODE
}

verify_prebuilt() {
    local dir="$1" commit_file="$2" commit head names name
    if [[ ! -f "$commit_file" ]] || ! commit="$(cat "$commit_file")"; then
        echo "Prebuilt check FAILED: cannot read commit from $commit_file." >&2
        return 1
    fi
    if ! head="$(git -C "$REPO_ROOT" rev-parse --verify HEAD)"; then
        echo "Prebuilt check FAILED: cannot determine checkout commit." >&2
        return 1
    fi
    if [[ "$commit" != "$head" ]]; then
        echo "Prebuilt check FAILED: artifact commit '$commit' does not match checkout $head." >&2
        return 1
    fi
    if ! names="$(prebuilt_names)"; then
        echo "Prebuilt check FAILED: cannot determine expected binaries." >&2
        return 1
    fi
    while IFS= read -r name; do
        if [[ ! -f "$dir/$name" || -L "$dir/$name" ]]; then
            echo "Prebuilt check FAILED: missing or invalid binary $name." >&2
            return 1
        fi
    done <<< "$names"
    if ! node "$REPO_ROOT/packages/coc-native/scripts/check-staged.mjs" "$dir"; then
        echo "Prebuilt check FAILED: staged binary verification." >&2
        return 1
    fi
}

stage_prebuilt() {
    local source="$1" stage tmp backup names name status
    stage="$(native_stage_dir)"
    lock_native_stage || return 1
    if ! tmp="$(mktemp -d "${stage}.incoming.XXXXXX")"; then
        echo "Prebuilt staging FAILED: cannot create temporary stage." >&2
        unlock_native_stage
        return 1
    fi
    status=0
    if [[ ! -f "$source/commit" ]] || ! cp "$source/commit" "$tmp/.prebuilt-commit"; then
        echo "Prebuilt check FAILED: cannot read artifact commit." >&2
        status=1
    elif ! names="$(prebuilt_names)"; then
        echo "Prebuilt check FAILED: cannot determine expected binaries." >&2
        status=1
    else
        while IFS= read -r name; do
            if [[ ! -f "$source/$name" || -L "$source/$name" ]] || ! cp "$source/$name" "$tmp/$name"; then
                echo "Prebuilt check FAILED: missing or invalid binary $name." >&2
                status=1
                break
            fi
            case "$name" in
                coc-server.*|coc-symbols-lsp.*|skiff.*) chmod +x "$tmp/$name" || { status=1; break; } ;;
            esac
        done <<< "$names"
    fi
    if [[ $status -eq 0 ]] && ! verify_prebuilt "$tmp" "$tmp/.prebuilt-commit"; then status=1; fi
    if [[ $status -eq 0 ]] && ! : > "$tmp/.complete"; then
        echo "Prebuilt staging FAILED: cannot write .complete marker." >&2
        status=1
    fi
    if [[ $status -eq 0 ]]; then
        backup="${tmp}.previous"
        if [[ -e "$stage" ]] && ! mv "$stage" "$backup"; then
            echo "Prebuilt staging FAILED: cannot preserve existing stage." >&2
            status=1
        elif ! mv "$tmp" "$stage"; then
            echo "Prebuilt staging FAILED: cannot install verified stage." >&2
            [[ ! -e "$backup" ]] || mv "$backup" "$stage"
            status=1
        else
            [[ ! -e "$backup" ]] || rm -rf "$backup"
            echo "Prebuilt native binaries staged. They go live at the next restart."
        fi
    fi
    [[ ! -d "$tmp" ]] || rm -rf "$tmp"
    unlock_native_stage
    return "$status"
}

# The live prebuild shares two cores with the serving server, so it runs at the
# lowest CPU (and idle I/O) priority; cargo and rustc inherit it. Builds with the
# server stopped are not affected. COC_PREBUILD_LOW_PRIORITY=0 turns this off.
low_priority_prefix() {
    LOW_PRIORITY=()
    [[ "${COC_PREBUILD_LOW_PRIORITY:-1}" == "0" ]] && return 0
    command -v nice > /dev/null 2>&1 && LOW_PRIORITY+=(nice -n 19)
    command -v ionice > /dev/null 2>&1 && ionice -c 3 true > /dev/null 2>&1 && LOW_PRIORITY+=(ionice -c 3)
    return 0
}

prebuild_native_unlocked() {
    local status stage
    stage="$(native_stage_dir)"
    pushd "$REPO_ROOT" > /dev/null
    echo -e "\033[36m=== Prebuilding native addon (staged) ===\033[0m"
    rm -rf "$stage"
    low_priority_prefix
    ${LOW_PRIORITY[@]+"${LOW_PRIORITY[@]}"} env COC_NATIVE_STAGE_DIR="$stage" COC_ENSURE_NATIVE_STRICT=1 npm run ensure:native || {
        status=$?
        rm -rf "$stage"
        echo -e "\033[31mNative prebuild FAILED at step: build (exit $status; the \"native build step ...\" line above names it). The running server was not touched. If dependencies changed, restart normally (e.g. systemctl restart) to build with the server stopped.\033[0m"
        popd > /dev/null
        return 1
    }
    node "$REPO_ROOT/packages/coc-native/scripts/check-staged.mjs" "$stage" || {
        rm -rf "$stage"
        echo -e "\033[31mNative prebuild FAILED at step: verify staged binaries. The running server was not touched. Do not restart on this result.\033[0m"
        popd > /dev/null
        return 1
    }
    { mkdir -p "$stage" && : > "$stage/.complete"; } || {
        rm -rf "$stage"
        echo -e "\033[31mNative prebuild FAILED at step: write the .complete marker. The running server was not touched. Do not restart on this result.\033[0m"
        popd > /dev/null
        return 1
    }
    echo -e "\033[32mNative prebuild succeeded. It goes live at the next restart.\033[0m"
    popd > /dev/null
}

prebuild_native() {
    local status=0
    lock_native_stage || return 1
    invalidate_build_marker || { unlock_native_stage; return 1; }
    prebuild_native_unlocked || status=$?
    unlock_native_stage
    return "$status"
}

prepare_native_update() {
    local stage status=0
    stage="$(native_stage_dir)"
    lock_native_stage || return 1
    invalidate_build_marker || { unlock_native_stage; return 1; }
    if [[ -e "$stage/.prebuilt-commit" ]]; then
        if [[ ! -f "$stage/.complete" ]]; then
            echo "Prebuilt check FAILED: stage is incomplete." >&2
            status=1
        else
            verify_prebuilt "$stage" "$stage/.prebuilt-commit" || status=$?
        fi
    else
        prebuild_native_unlocked || status=$?
    fi
    unlock_native_stage
    return "$status"
}

# Moves a finished stage into place; the server must not be running.
publish_native_stage() {
    local stage
    stage="$(native_stage_dir)"
    [[ -d "$stage" ]] || return 0
    node "$REPO_ROOT/packages/coc-native/scripts/publish-staged.mjs" "$stage"
}

build_coc() {
    local status prebuilt=false stage pending snapshot
    pushd "$REPO_ROOT" > /dev/null
    stage="$(native_stage_dir)"
    pending="$REPO_ROOT/packages/coc-native/.native-prebuilt-pending"
    lock_native_stage || { popd > /dev/null; return 1; }
    if build_is_current; then
        echo "Build is current; skipping install and build."
        unlock_native_stage
        popd > /dev/null
        return 0
    fi
    echo "Rebuilding: $(rebuild_reason)"
    invalidate_build_marker || { unlock_native_stage; popd > /dev/null; return 1; }
    snapshot="$(build_snapshot)" || snapshot=""
    if [[ -e "$stage/.prebuilt-commit" ]]; then
        prebuilt=true
        if [[ ! -f "$stage/.complete" ]] || ! verify_prebuilt "$stage" "$stage/.prebuilt-commit"; then
            echo "Prebuilt stage is invalid; refusing to publish or build locally." >&2
            unlock_native_stage
            popd > /dev/null
            return 1
        fi
        if ! cp "$stage/.prebuilt-commit" "$pending"; then
            echo "Prebuilt staging FAILED: cannot record pending update." >&2
            unlock_native_stage
            popd > /dev/null
            return 1
        fi
    elif [[ -e "$pending" ]]; then
        prebuilt=true
        if ! verify_prebuilt "$REPO_ROOT/packages/coc-native" "$pending"; then
            echo "Pending prebuilt update is invalid; refusing to build locally." >&2
            unlock_native_stage
            popd > /dev/null
            return 1
        fi
    fi
    publish_native_stage || {
        status=$?
        echo -e "\033[31mPublishing the staged native build failed with exit code $status.\033[0m"
        unlock_native_stage
        popd > /dev/null
        return 1
    }
    echo ""
    echo -e "\033[36m=== Installing dependencies ===\033[0m"
    npm install || {
        status=$?
        echo -e "\033[31mnpm install failed with exit code $status.\033[0m"
        unlock_native_stage
        popd > /dev/null
        return 1
    }
    # The Rust addon is not part of `coc:link` (coc-native's `build` is plain
    # tsc on purpose). Without this the loop would restart onto a stale — or on
    # a fresh clone, absent — `.node`, and the server dies on first native use.
    # Exits 0 quietly when the addon is already newer than rust/.
    if ! $prebuilt; then
        echo -e "\033[36m=== Ensuring native addon is up to date ===\033[0m"
        npm run ensure:native || {
            status=$?
            echo -e "\033[31mNative addon build failed with exit code $status.\033[0m"
            unlock_native_stage
            popd > /dev/null
            return 1
        }
    else
        echo "Using verified prebuilt native binaries; skipping the local native build."
    fi
    echo -e "\033[36m=== Building coc packages ===\033[0m"
    if COC_BUILD_DEPS_ALREADY_BUILT=1 npm run coc:link; then
        # Re-run npm install after coc:link because npm link inside workspace packages
        # (packages/forge, packages/coc) triggers a workspace tree re-evaluation that
        # prunes optional peer dependencies (@openai/codex-sdk)
        # from root node_modules. A second install restores them from the local cache.
        npm install || {
            status=$?
            echo -e "\033[31mPost-link npm install failed with exit code $status.\033[0m"
            unlock_native_stage
            popd > /dev/null
            return 1
        }
        if $prebuilt && ! rm -f "$pending"; then
            echo "Could not clear the pending prebuilt update." >&2
            unlock_native_stage
            popd > /dev/null
            return 1
        fi
        record_build_marker "$snapshot"
        unlock_native_stage
        echo -e "\033[32mBuild succeeded.\033[0m"
        popd > /dev/null
        return 0
    else
        status=$?
        echo -e "\033[31mBuild failed with exit code $status.\033[0m"
        unlock_native_stage
        popd > /dev/null
        return 1
    fi
}

# ── Dev Tunnel host process ──────────────────────────────────────────────────────

DEVTUNNEL_HOST_PID=""
DEVTUNNEL_HOST_OUT=""
DEVTUNNEL_URL=""

resolve_devtunnel_cmd() {
    if command -v devtunnel >/dev/null 2>&1; then
        command -v devtunnel
        return 0
    fi
    local local_exe="$HOME/.coc/bin/devtunnel"
    if [[ -x "$local_exe" ]]; then
        echo "$local_exe"
        return 0
    fi
    return 1
}

# Selects the public devtunnels.ms URL that matches the served port, falling
# back to the first URL found. Mirrors Select-DevTunnelUrl.
select_devtunnel_url() {
    node -e '
        const text = process.argv[1] || "";
        const port = Number(process.argv[2]);
        const m = text.match(/https:\/\/[^\s,]+devtunnels\.ms[^\s,]*/g);
        if (!m) process.exit(0);
        const urls = m.map((u) => u.replace(/[.;)\]]+$/, ""));
        const matchesPort = (u) => {
            try {
                const x = new URL(u);
                if (Number(x.port) === port) return true;
                const esc = String(port).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                return new RegExp("(^|[-.])" + esc + "([-.]|$)").test(x.hostname);
            } catch {
                return false;
            }
        };
        for (const u of urls) if (matchesPort(u)) { console.log(u); process.exit(0); }
        console.log(urls[0]);
    ' "$1" "$2"
}

# Reads the single configured HTTP port for the tunnel. Prints the port on
# success; logs to stderr and returns non-zero otherwise.
resolve_configured_devtunnel_port() {
    local id="$1" cmd out rc=0
    if ! cmd="$(resolve_devtunnel_cmd)"; then
        echo -e "\033[31mdevtunnel CLI not found. Run ./scripts/config-devtunnel.sh before starting the loop with --tunnel-id.\033[0m" >&2
        return 1
    fi

    out="$("$cmd" port list "$id" 2>&1)" || rc=$?
    if is_devtunnel_auth_error "$out"; then
        echo -e "\033[31mdevtunnel is not authenticated. Run '$cmd user login', then rerun this script.\033[0m" >&2
        return 1
    fi
    if is_devtunnel_not_owned_error "$out"; then
        echo -e "\033[31mDev tunnel '$id' is not accessible to the current account; the tunnel ID is owned by a different account or in use elsewhere. Log in as the owner with '$cmd user login', or pick a new tunnel ID.\033[0m" >&2
        return 1
    fi
    if (( rc != 0 )); then
        echo -e "\033[31mFailed to list dev tunnel ports for '$id': $out\033[0m" >&2
        return 1
    fi

    local ports=()
    local line
    while IFS= read -r line; do
        [[ -n "$line" ]] && ports+=("$line")
    done < <(get_http_devtunnel_ports "$out" | grep -E '^[0-9]+$')
    if (( ${#ports[@]} == 0 )); then
        echo -e "\033[31mDev tunnel '$id' has no configured HTTP port. Run ./scripts/config-devtunnel.sh -t $id first.\033[0m" >&2
        return 1
    fi
    if (( ${#ports[@]} > 1 )); then
        echo -e "\033[31mDev tunnel '$id' has multiple HTTP ports (${ports[*]}). Remove the extra ports or recreate the tunnel, then rerun this script.\033[0m" >&2
        return 1
    fi
    echo "${ports[0]}"
}

start_devtunnel_host() {
    local id="$1" port="$2" cmd
    if ! cmd="$(resolve_devtunnel_cmd)"; then
        echo -e "\033[33mdevtunnel CLI not found. Run ./scripts/config-devtunnel.sh before starting the loop with --tunnel-id.\033[0m" >&2
        return 1
    fi

    DEVTUNNEL_HOST_OUT="$(mktemp "${TMPDIR:-/tmp}/coc-devtunnel-XXXXXX")"
    "$cmd" host "$id" >"$DEVTUNNEL_HOST_OUT" 2>&1 &
    DEVTUNNEL_HOST_PID=$!

    local timeout="${COC_DEVTUNNEL_URL_TIMEOUT:-30}"
    [[ "$timeout" =~ ^[1-9][0-9]*$ ]] || timeout=30
    local deadline url=""
    deadline=$(( $(date +%s) + timeout ))
    while (( $(date +%s) < deadline )); do
        if ! kill -0 "$DEVTUNNEL_HOST_PID" 2>/dev/null; then break; fi
        url="$(select_devtunnel_url "$(cat "$DEVTUNNEL_HOST_OUT" 2>/dev/null)" "$port")"
        [[ -n "$url" ]] && break
        sleep 0.5
    done

    if [[ -n "$url" ]]; then
        DEVTUNNEL_URL="$url"
        echo -e "\033[32mDev tunnel URL: $url\033[0m"
        return 0
    fi
    return 1
}

# Recursively terminates a process and its descendants (portable; no pkill).
# Sends SIGTERM, then SIGKILL to any survivor after a short grace period.
kill_process_tree() {
    local pid="$1" child
    local children
    children="$(ps -ax -o pid=,ppid= 2>/dev/null | awk -v p="$pid" '$2==p{print $1}')"
    for child in $children; do
        kill_process_tree "$child"
    done
    kill "$pid" 2>/dev/null || true
    local i
    for i in 1 2 3 4 5 6; do
        kill -0 "$pid" 2>/dev/null || return 0
        sleep 0.25
    done
    kill -9 "$pid" 2>/dev/null || true
}

stop_devtunnel_host() {
    if [[ -n "$DEVTUNNEL_HOST_PID" ]]; then
        if kill -0 "$DEVTUNNEL_HOST_PID" 2>/dev/null; then
            echo -e "\033[33mStopping dev tunnel process $DEVTUNNEL_HOST_PID...\033[0m"
            kill_process_tree "$DEVTUNNEL_HOST_PID"
        fi
        # Reap the direct background child even if it already exited so it does
        # not linger as a zombie.
        wait "$DEVTUNNEL_HOST_PID" 2>/dev/null || true
    fi
    [[ -n "$DEVTUNNEL_HOST_OUT" ]] && rm -f "$DEVTUNNEL_HOST_OUT" 2>/dev/null || true
    DEVTUNNEL_HOST_PID=""
    DEVTUNNEL_HOST_OUT=""
}

# Prints the number of hosts the Dev Tunnels service sees connected to tunnel
# $2, or nothing when unknown. `devtunnel show` is time-boxed (perl alarm, when
# perl exists) so a call hung by sleep or a network change cannot stall the watch.
devtunnel_host_connections() {
    local cmd="$1" id="$2" out timeout="${COC_DEVTUNNEL_CLI_TIMEOUT_SEC:-30}"
    [[ "$timeout" =~ ^[1-9][0-9]*$ ]] || timeout=30
    if command -v perl >/dev/null 2>&1; then
        out="$(perl -e 'alarm shift; exec @ARGV' "$timeout" "$cmd" show "$id" 2>&1)" || return 0
    else
        out="$("$cmd" show "$id" 2>&1)" || return 0
    fi
    printf '%s\n' "$out" | grep -oiE 'host connections? *: *[0-9]+' | head -n1 | grep -oE '[0-9]+$' || true
}

# Background watchdog for one serve iteration: re-hosts the tunnel when the
# `devtunnel host` process exits or the service reports zero host connections
# on two checks in a row, retrying with backoff (2s doubling to 2 minutes).
# Checks every COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC seconds (default 60). Runs in
# a subshell that owns whichever host it started; TERM stops it and that host.
devtunnel_watchdog() {
    local id="$1" port="$2" cmd misses=0 delay=2 hosts
    local interval="${COC_DEVTUNNEL_LIVENESS_INTERVAL_SEC:-60}"
    [[ "$interval" =~ ^[1-9][0-9]*$ ]] || interval=60
    cmd="$(resolve_devtunnel_cmd)" || return 0
    trap 'stop_devtunnel_host; exit 0' TERM INT
    while :; do
        sleep "$interval" & wait $!
        if kill -0 "$DEVTUNNEL_HOST_PID" 2>/dev/null; then
            hosts="$(devtunnel_host_connections "$cmd" "$id")"
            if [[ "$hosts" == "0" ]]; then
                misses=$((misses + 1))
            elif [[ -n "$hosts" ]]; then
                misses=0
            fi
            (( misses >= 2 )) || continue
            echo -e "\033[33mDev tunnel '$id' shows no host connection; re-hosting...\033[0m" >&2
        else
            echo -e "\033[33mDev tunnel host for '$id' exited; re-hosting...\033[0m" >&2
        fi
        misses=0
        stop_devtunnel_host
        until start_devtunnel_host "$id" "$port"; do
            stop_devtunnel_host
            echo -e "\033[33mRe-hosting dev tunnel '$id' failed; retrying in ${delay}s.\033[0m" >&2
            sleep "$delay" & wait $!
            delay=$(( delay * 2 > 120 ? 120 : delay * 2 ))
        done
        delay=2
    done
}

DEVTUNNEL_WATCHDOG_PID=""
stop_devtunnel_watchdog() {
    if [[ -n "$DEVTUNNEL_WATCHDOG_PID" ]]; then
        kill -TERM "$DEVTUNNEL_WATCHDOG_PID" 2>/dev/null || true
        wait "$DEVTUNNEL_WATCHDOG_PID" 2>/dev/null || true
    fi
    DEVTUNNEL_WATCHDOG_PID=""
}

# The server runs as a background child so the loop can build while it serves.
# Background jobs of a non-interactive shell ignore SIGINT, so forward a TERM.
SERVER_PID=""
stop_server() {
    if [[ -n "$SERVER_PID" ]] && kill -0 "$SERVER_PID" 2>/dev/null; then
        kill -TERM "$SERVER_PID" 2>/dev/null || true
        wait "$SERVER_PID" 2>/dev/null || true
    fi
    SERVER_PID=""
}

# Set by SIGUSR1: build first, then restart the server (see header).
UPDATE_REQUESTED=false
trap 'UPDATE_REQUESTED=true' USR1
export COC_SERVE_LOOP_PID=$$

trap 'stop_server; stop_devtunnel_watchdog; stop_devtunnel_host; unlock_native_stage' EXIT
trap 'stop_server; stop_devtunnel_watchdog; stop_devtunnel_host; exit 130' INT
trap 'stop_server; stop_devtunnel_watchdog; stop_devtunnel_host; exit 143' TERM

# ── Main loop ────────────────────────────────────────────────────────────────────

tunnel_enabled=false
if [[ -n "$TUNNEL_ID" ]]; then
    tunnel_enabled=true
    resolve_rc=0
    resolved_port="$(resolve_configured_devtunnel_port "$TUNNEL_ID")" || resolve_rc=$?
    if [[ $resolve_rc -ne 0 ]]; then
        exit 2
    fi
    PORT="$resolved_port"
    echo -e "\033[32mUsing dev tunnel '$TUNNEL_ID' configured HTTP port $PORT.\033[0m"
fi

if $PREBUILD; then
    prebuild_native
    exit $?
fi
if [[ -n "$PREBUILT" ]]; then
    stage_prebuilt "$PREBUILT"
    exit $?
fi

first=true

while true; do
    if $first && $SKIP_INITIAL_BUILD; then
        echo -e "\033[33mSkipping initial build (--skip-initial-build).\033[0m"
    else
        set +e
        build_coc
        build_ok=$?
        set -e
        if [[ $build_ok -ne 0 ]]; then
            echo -e "\033[31mBuild failed. Waiting 5s before retrying...\033[0m"
            sleep 5
            continue
        fi
    fi
    first=false

    if $tunnel_enabled; then
        if ! start_devtunnel_host "$TUNNEL_ID" "$PORT"; then
            echo -e "\033[31mFailed to host dev tunnel '$TUNNEL_ID'. Aborting startup instead of serving locally without a working tunnel.\033[0m" >&2
            if [[ -n "$DEVTUNNEL_HOST_OUT" && -s "$DEVTUNNEL_HOST_OUT" ]]; then
                echo -e "\033[31mdevtunnel host output:\033[0m" >&2
                cat "$DEVTUNNEL_HOST_OUT" >&2
            fi
            echo -e "\033[33mVerify you are logged in as the tunnel owner ('devtunnel user login') and that 'devtunnel host $TUNNEL_ID' works, then retry. Set COC_DEVTUNNEL_URL_TIMEOUT to wait longer.\033[0m" >&2
            stop_devtunnel_host
            exit 1
        fi
        devtunnel_watchdog "$TUNNEL_ID" "$PORT" &
        DEVTUNNEL_WATCHDOG_PID=$!
    fi

    echo ""
    echo -e "\033[36m=== Starting coc serve (host $HOST, port $PORT) ===\033[0m"
    echo -e "\033[90mPOST /api/admin/restart to rebuild & restart.\033[0m"
    echo ""

    UPDATE_REQUESTED=false
    update_stop=false
    if $tunnel_enabled; then
        # Tells the server which tunnel shares it, so phone pairing can mint
        # connect tokens for it (Admin > Server > Phones).
        COC_DEVTUNNEL_ID="$TUNNEL_ID" COC_DEVTUNNEL_URL="$DEVTUNNEL_URL" \
            coc serve --no-open --port "$PORT" --host "$HOST" &
    else
        coc serve --no-open --port "$PORT" --host "$HOST" &
    fi
    SERVER_PID=$!

    while :; do
        # Polling (not a bare `wait`) so a SIGUSR1 that lands before this point
        # is still seen; the signal also cuts the sleep short.
        while kill -0 "$SERVER_PID" 2>/dev/null && ! $UPDATE_REQUESTED; do
            sleep 1 & wait $! || true
        done
        set +e
        if kill -0 "$SERVER_PID" 2>/dev/null; then exit_code=0; else wait "$SERVER_PID"; exit_code=$?; fi
        set -e
        if $UPDATE_REQUESTED && kill -0 "$SERVER_PID" 2>/dev/null; then
            UPDATE_REQUESTED=false
            echo -e "\n\033[33mUpdate requested. Building while the server keeps serving...\033[0m"
            if build_is_current || prepare_native_update; then
                echo -e "\033[33mStopping the server for the rest of the build...\033[0m"
                kill -TERM "$SERVER_PID" 2>/dev/null || true
                set +e
                wait "$SERVER_PID"
                exit_code=$?
                set -e
                update_stop=true
                break
            fi
            echo -e "\033[33mUpdate aborted; the current server keeps running.\033[0m"
            continue
        fi
        break
    done
    SERVER_PID=""

    stop_devtunnel_watchdog
    stop_devtunnel_host

    if $update_stop || [[ $exit_code -eq $RESTART_EXIT_CODE ]]; then
        echo -e "\n\033[33mRestart requested (exit code $RESTART_EXIT_CODE). Rebuilding...\033[0m"
        continue
    fi

    # On 78 the server's "coc-server can't start" line stays the last in the log.
    if [[ $exit_code -ne $FRONT_CANNOT_START_EXIT_CODE ]]; then
        echo -e "\n\033[36mServer exited with code $exit_code. Stopping loop.\033[0m"
    fi
    exit "$exit_code"
done

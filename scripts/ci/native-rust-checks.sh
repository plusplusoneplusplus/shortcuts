#!/usr/bin/env bash
# The coc-native Rust gate CI runs before building the addon: formatting,
# clippy, the crate suites, and builds of the standalone crates outside the
# workspace. Run it from the repository root to reproduce CI locally.
set -euo pipefail

manifest=packages/coc-native/rust/Cargo.toml
rust=packages/coc-native/rust
target="${GITHUB_WORKSPACE:-$PWD}/$rust/target"

# Git Bash puts its own MSYS perl first on Windows, and vendored OpenSSL's
# Configure cannot run under it (no Locale::Maketext::Simple). The steps this
# script replaced ran in pwsh, which finds Strawberry Perl first; do the same.
if [ "${RUNNER_OS:-}" = Windows ] && [ -x /c/Strawberry/perl/bin/perl.exe ]; then
    export PATH="/c/Strawberry/perl/bin:$PATH"
fi

step() { echo "::endgroup::"; echo "::group::$*"; }
echo "::group::Check formatting"
cargo fmt --manifest-path "$manifest" --all -- --check

# The addon links against Node's symbols, so it gets no --all-targets.
step "Lint"
cargo clippy --locked --manifest-path "$manifest" -p skiff --no-default-features --all-targets -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-native-core --all-targets -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-native -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p teams --all-targets --all-features -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p teams --no-default-features --all-targets -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p auth --no-default-features --all-targets -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p auth --all-targets -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p whatsapp --all-targets -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p messaging-connector --all-targets -- -D warnings

step "Rust unit tests"
cargo test --no-fail-fast --manifest-path "$manifest" -p coc-native-core

step "Shared native browser contracts"
cargo test --locked --manifest-path "$manifest" -p skiff --no-default-features

step "Authentication library, with and without its CLI"
cargo test --locked --manifest-path "$manifest" -p auth
cargo test --locked --manifest-path "$manifest" -p auth --no-default-features

# A crate copied out of the workspace, with the workspace lockfile.
standalone() {
    local dir
    dir="$(mktemp -d)"
    for crate in "$@"; do cp -R "$rust/$crate" "$dir/$crate"; done
    cp "$rust/Cargo.lock" "$dir/$1/Cargo.lock"
    echo "$dir/$1/Cargo.toml"
}

step "Authentication crate outside the workspace"
auth_manifest="$(standalone auth)"
cargo build --offline --manifest-path "$auth_manifest"
cargo check --offline --manifest-path "$auth_manifest" --no-default-features

step "Isolated OS credential store"
if [ "${RUNNER_OS:-}" = Linux ]; then
    apt-get update -qq
    apt-get install -y --no-install-recommends dbus gnome-keyring
    fixture="$(mktemp -d)"
    mkdir -p "$fixture/data" "$fixture/config" "$fixture/runtime"
    chmod 700 "$fixture/runtime"
    XDG_DATA_HOME="$fixture/data" XDG_CONFIG_HOME="$fixture/config" XDG_RUNTIME_DIR="$fixture/runtime" \
        dbus-run-session -- bash -c '
          printf "%s" "synthetic-fixture-password" | gnome-keyring-daemon --unlock --components=secrets
          cargo test --locked --manifest-path "$0" -p auth isolated_os_store_fixture -- --ignored
        ' "$manifest"
else
    cargo test --locked --manifest-path "$manifest" -p auth isolated_os_store_fixture -- --ignored
fi

step "Teams library and CLI feature sets"
cargo test --locked --manifest-path "$manifest" -p teams
cargo test --locked --manifest-path "$manifest" -p teams --no-default-features
cargo test --locked --manifest-path "$manifest" -p teams --no-default-features --features cli
cargo test --locked --manifest-path "$manifest" -p teams --no-default-features --features graph

step "Standalone WhatsApp library"
cargo test --locked --manifest-path "$manifest" -p whatsapp -p messaging-connector

step "Teams crate outside the workspace"
teams_manifest="$(standalone teams auth)"
cargo build --offline --manifest-path "$teams_manifest"
cargo check --offline --manifest-path "$teams_manifest" --no-default-features

# The macOS real-helper N-API suite spawns this debug build.
step "Lint, test and build the native browser helper"
cargo clippy --locked --manifest-path "$manifest" -p skiff --all-targets -- -D warnings
cargo test --locked --manifest-path "$manifest" -p skiff
cargo build --locked --manifest-path "$manifest" -p skiff

# Portable contracts on every platform, and the selected backend compiles.
step "Skiff outside the CoC workspace"
skiff_manifest="$(standalone skiff)"
cargo test --offline --manifest-path "$skiff_manifest" --target-dir "$target" --no-default-features
cargo build --offline --manifest-path "$skiff_manifest" --target-dir "$target"
echo "::endgroup::"

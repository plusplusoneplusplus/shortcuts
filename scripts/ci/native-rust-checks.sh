#!/usr/bin/env bash
# The coc-native Rust gate CI runs before building the addon: formatting,
# clippy, the crate suites, and builds of the standalone crates outside the
# workspace. The auth and messaging (Teams, WhatsApp) SDKs and their N-API
# bindings (submodules under sdks/) are tested in their own repos and linked
# into the separate SDK addon (sdks/addon/), which the coc-native job builds;
# here that crate only gets a formatting check. Run it from the repository
# root to reproduce CI locally.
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
cargo fmt --manifest-path packages/coc-native/sdks/addon/Cargo.toml -- --check

# The addon links against Node's symbols, so it gets no --all-targets.
step "Lint"
cargo clippy --locked --manifest-path "$manifest" -p skiff --no-default-features --all-targets -- -D warnings
cargo clippy --locked --manifest-path "$manifest" -p coc-base --all-targets -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-native-core --all-targets -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-native -- -D warnings

step "Rust unit tests"
cargo test --no-fail-fast --locked --manifest-path "$manifest" -p coc-base
cargo test --no-fail-fast --manifest-path "$manifest" -p coc-native-core

step "Shared native browser contracts"
cargo test --locked --manifest-path "$manifest" -p skiff --no-default-features

# A crate copied out of the workspace, with the workspace lockfile.
standalone() {
    local dir
    dir="$(mktemp -d)"
    for crate in "$@"; do cp -R "$rust/$crate" "$dir/$crate"; done
    cp "$rust/Cargo.lock" "$dir/$1/Cargo.lock"
    echo "$dir/$1/Cargo.toml"
}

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

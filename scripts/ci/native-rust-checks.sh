#!/usr/bin/env bash
# The coc-native Rust gate CI runs before building the addon: formatting,
# clippy and the crate suites. The auth and messaging (Teams, WhatsApp) SDKs
# and their N-API bindings (submodules under sdks/) are tested in their own
# repos and linked into the separate SDK addon (sdks/addon/), which the
# coc-native job builds; here that crate only gets a formatting check. The
# skiff browser helper (submodule sdks/skiff) is likewise tested in its own
# repo; the coc-native job builds it. Run it from the repository
# root to reproduce CI locally.
#
# Usage: native-rust-checks.sh [lint|tests]. CI runs the two halves as two
# jobs on Linux and Windows: clippy only checks (no code generation) and the
# suites build test binaries, so they share no compiled crate and a split
# compiles nothing twice. Without an argument it runs both, as macOS and
# native-rust-warm do.
set -euo pipefail

part=${1:-all}
case "$part" in
    lint|tests|all) ;;
    *) echo "usage: native-rust-checks.sh [lint|tests], got '$part'" >&2; exit 2 ;;
esac

manifest=packages/coc-native/rust/Cargo.toml

# Git Bash puts its own MSYS perl first on Windows, and vendored OpenSSL's
# Configure cannot run under it (no Locale::Maketext::Simple). The steps this
# script replaced ran in pwsh, which finds Strawberry Perl first; do the same.
if [ "${RUNNER_OS:-}" = Windows ] && [ -x /c/Strawberry/perl/bin/perl.exe ]; then
    export PATH="/c/Strawberry/perl/bin:$PATH"
fi

step() { echo "::endgroup::"; echo "::group::$*"; }
if [ "$part" != tests ]; then
echo "::group::Check formatting"
cargo fmt --manifest-path "$manifest" --all -- --check
cargo fmt --manifest-path packages/coc-native/sdks/addon/Cargo.toml -- --check
cargo fmt --manifest-path packages/coc-native/sdks/connector/Cargo.toml -- --check

# The addon links against Node's symbols, so it gets no --all-targets.
step "Lint"
cargo clippy --locked --manifest-path "$manifest" -p coc-base -p coc-api --all-targets -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-native-core --all-targets -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-native -- -D warnings
cargo clippy --manifest-path "$manifest" -p coc-server --all-targets -- -D warnings
cargo clippy --manifest-path packages/coc-native/sdks/connector/Cargo.toml --all-targets -- -D warnings

echo "::endgroup::"
fi
[ "$part" = lint ] && exit 0

echo "::group::Rust unit tests"
cargo test --no-fail-fast --locked --manifest-path "$manifest" -p coc-base -p coc-api
env -u COC_TEST_POSTGRES cargo test --no-fail-fast --manifest-path "$manifest" -p coc-native-core
# Again on Postgres, with COC_TEST_POSTGRES set to an empty database's address:
# the tests that open their chat database through tests/support.
if [ -n "${COC_TEST_POSTGRES:-}" ]; then
    on_postgres=()
    for file in $(grep -l '^mod chat_database;' packages/coc-native/rust/core/tests/*.rs); do
        on_postgres+=(--test "$(basename "$file" .rs)")
    done
    cargo test --no-fail-fast --manifest-path "$manifest" -p coc-native-core "${on_postgres[@]}" -- --test-threads=4
fi
# The Rust front's lifecycle tests run a node fixture; they skip without node.
cargo test --no-fail-fast --manifest-path "$manifest" -p coc-server
# The WhatsApp bot crate (sdks/connector) links into the SDK addon.
cargo test --no-fail-fast --manifest-path packages/coc-native/sdks/connector/Cargo.toml

echo "::endgroup::"

#!/usr/bin/env bash
#
# CI-safe wrapper around `npm audit`.
#
# `npm audit` talks to npm's advisory endpoint
# (registry.npmjs.org/-/npm/v1/security/advisories/bulk). When that endpoint has
# a transient outage it returns HTTP 503 and npm exits non-zero with
# "audit endpoint returned an error" — failing the build even though nothing is
# wrong with our dependencies. This wrapper retries those transient endpoint
# errors with exponential backoff and, if the endpoint stays down for the whole
# window, warns and passes (an npm infrastructure outage must not block merges).
#
# Beyond transient endpoint retries, it keeps the security gate strict: a real
# vulnerability at/above --audit-level fails the build. The ONE exception is a
# small, hand-reviewed allowlist of advisory GHSA IDs (see AUDIT_ALLOWLIST
# below) for which no fixed version is reachable yet. Those entries are dev-only;
# production audits (`--omit=dev`, run separately in CI) cannot use the allowlist.
# If npm reports any blocking advisory that is NOT allowlisted, the build
# still fails.
#
# Usage: ci-npm-audit.sh [extra npm-audit args...]   (e.g. --omit=dev)
# The --audit-level is fixed at "high". Runs in the current working directory,
# so callers set `working-directory:` for sub-package audits (e.g. SkillOpt).
#
# Tunables (env): CI_AUDIT_ATTEMPTS (default 4), CI_AUDIT_DELAY seconds (default 10).

set -uo pipefail

attempts="${CI_AUDIT_ATTEMPTS:-4}"
delay="${CI_AUDIT_DELAY:-10}"

# Patterns that identify a transient advisory-endpoint/network failure (as
# opposed to actual vulnerabilities being reported).
endpoint_error_re='audit endpoint returned an error|Service Unavailable|Internal Server Error|Bad Gateway|Gateway Time-?out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network|429 Too Many Requests|50[0-9] '

# ---------------------------------------------------------------------------
# Reviewed advisory allowlist
# ---------------------------------------------------------------------------
# GHSA IDs we have reviewed and temporarily accept because no fixed version is
# reachable yet. Every entry MUST be dev-only — the production audit
# (`--omit=dev`) never consults this list. Remove an entry
# the moment the upstream parent ships a release that pulls the patched version.
#
# Reviewed 2026-10-22; this advisory has no patched npm release:
# - GHSA-vfj7-8cjw-p6xm (braces): dev glob tooling consumes repository patterns,
#   not untrusted runtime requests. Excalidraw uses a Sass override that removes
#   braces from the production graph.
# Reviewed 2026-11-18; this advisory covers every picomatch release (<= 4.0.7):
# - GHSA-fc5q-39xc-vjpf (picomatch): dev glob tooling (Vite, Vitest, chokidar)
#   compiles repository patterns, not untrusted input. Excalidraw's Sass override
#   (1.79.4, before the optional @parcel/watcher) keeps picomatch out of the
#   production graph.
# Reviewed 2026-12-03; app-builder-lib and node-gyp still require tar 7.
# tar 8 uses Web Streams instead of the Node stream consumed by node-gyp,
# so an override is incompatible. tar 7.5.24 includes the available PAX-size
# backport (GHSA-ph3c-p786-j4rp); the remaining advisories below require tar 8.
# These cover archive path/link containment, header parsing, extraction hangs,
# resource exhaustion and unsupported zstd. Our tar consumers only package local
# files or extract trusted Node/Electron build archives; tar is dev-only.
# Remove these exceptions when both parents support the patched stream API.
# Advisory details: https://github.com/advisories/<GHSA-ID>.
AUDIT_ALLOWLIST="${AUDIT_ALLOWLIST-GHSA-vfj7-8cjw-p6xm GHSA-fc5q-39xc-vjpf GHSA-25mm-r35j-6hgm GHSA-mhqm-9wj8-w7r4 GHSA-jmj2-9c5q-vw73 GHSA-hqgx-p3r3-2cfg GHSA-gvrf-jx37-rjv5 GHSA-6wwr-g865-f46r GHSA-4pf9-5fpx-xmr6 GHSA-3wwj-8j6r-q339 GHSA-98v3-7xjr-fg83 GHSA-wpwg-r92p-fjjh GHSA-rgjp-p5j7-w36x GHSA-qv2w-fc3h-pm27 GHSA-mpg7-vg3p-wc3m GHSA-ffhw-4r4q-5cwv GHSA-7c32-79xj-j3jp GHSA-72fp-85cc-g945 GHSA-xm6h-2993-3ch9 GHSA-9hmx-4f52-v64x}"

# Exit 0 iff `npm audit` reports at least one blocking (>= high) advisory AND
# every blocking advisory is in AUDIT_ALLOWLIST. Any non-allowlisted blocking
# advisory — or a parse failure — yields non-zero, so the real gate still fires.
blocking_advisories_all_allowlisted() {
    local json="$1"
    shift
    # Honor npm flags and environment defaults; fail closed for omit/only flags.
    case "${npm_config_omit:-} ${npm_config_only:-} ${NODE_ENV:-}" in
        *dev*|*prod*) return 1 ;;
    esac
    [ "${npm_config_production:-false}" != "true" ] || return 1
    local arg
    for arg in "$@"; do
        case "$arg" in
            --omit=*dev*|--omit|--prod|--production|--production=true|--only|--only=prod|--only=production) return 1 ;;
        esac
    done
    [ -n "$json" ] || return 1
    printf '%s' "$json" | AUDIT_ALLOWLIST="$AUDIT_ALLOWLIST" node -e '
        const allow = new Set((process.env.AUDIT_ALLOWLIST || "").split(/\s+/).filter(Boolean));
        let raw = "";
        process.stdin.on("data", d => (raw += d));
        process.stdin.on("end", () => {
            let data;
            try { data = JSON.parse(raw); } catch { process.exit(1); }
            const blocking = new Set();
            for (const pkg of Object.values(data.vulnerabilities || {})) {
                for (const via of pkg.via || []) {
                    if (via && typeof via === "object" && (via.severity === "high" || via.severity === "critical")) {
                        const m = /GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}/i.exec(via.url || "");
                        blocking.add(m ? m[0] : (via.url || String(via.source)));
                    }
                }
            }
            if (blocking.size === 0) process.exit(1);
            for (const id of blocking) if (!allow.has(id)) process.exit(1);
            process.exit(0);
        });
    '
}

# Exit 0 iff stdout is a parsed audit report. Advisory titles can mention
# network errors (e.g. "Unhandled `ECONNRESET`"), so a report is never an outage.
is_audit_report() {
    printf '%s' "$1" | node -e '
        let raw = "";
        process.stdin.on("data", d => (raw += d));
        process.stdin.on("end", () => {
            try {
                const data = JSON.parse(raw);
                process.exit(data && typeof data.vulnerabilities === "object" && !data.error ? 0 : 1);
            } catch { process.exit(1); }
        });
    '
}

errfile="$(mktemp)"
trap 'rm -f "$errfile"' EXIT

for i in $(seq 1 "$attempts"); do
    # Use one snapshot for retry classification and the reviewed exceptions.
    # stderr stays separate so npm warnings cannot corrupt the JSON report.
    out="$(npm audit --json --audit-level=high "$@" 2>"$errfile")"
    code=$?
    err="$(cat "$errfile")"
    printf '%s\n' "$out"
    [ -z "$err" ] || printf '%s\n' "$err" >&2

    if [ "$code" -eq 0 ]; then
        exit 0
    fi

    if ! is_audit_report "$out" && printf '%s\n%s' "$out" "$err" | grep -qiE "$endpoint_error_re"; then
        echo "::warning::npm audit advisory endpoint error (attempt ${i}/${attempts})."
        if [ "$i" -lt "$attempts" ]; then
            sleep "$delay"
            delay=$((delay * 2))
            continue
        fi
        echo "::warning::npm audit advisory endpoint unavailable after ${attempts} attempts; skipping the audit gate for this run. This is a transient npm infrastructure outage (HTTP 5xx from the advisories endpoint), not a dependency problem."
        exit 0
    fi

    # A non-endpoint failure means npm audit found vulnerabilities at/above the
    # configured level. Before failing, allow through the reviewed dev-only
    # advisories in AUDIT_ALLOWLIST (see above). Anything else is the real gate.
    if blocking_advisories_all_allowlisted "$out" "$@"; then
        echo "::warning::npm audit: every blocking (>=high) advisory is in the reviewed allowlist (${AUDIT_ALLOWLIST}); passing. See scripts/ci-npm-audit.sh to review or remove entries."
        exit 0
    fi

    # Real, non-allowlisted vulnerability — this is the security gate.
    exit "$code"
done

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./changes.sh", import.meta.url));
const MACOS = '[{"os":"macos-15"}]';

function decide(event, files = []) {
    const result = spawnSync("bash", [script, event], { input: files.join("\n"), encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(result.stdout.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
}

test("main covers every platform and suite", () => {
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
        assert.deepEqual(decide(event), { exclude: "[]", coc_test_exclude: "[]", docs_only: "false", deps_changed: "true" });
    }
});

test("a pull request outside the native and desktop packages skips macOS", () => {
    assert.deepEqual(decide("pull_request", ["packages/coc/src/server.ts", "packages/forge/src/index.ts"]),
        { exclude: MACOS, coc_test_exclude: MACOS, docs_only: "false", deps_changed: "false" });
});

test("native, desktop and workflow changes run macOS, but leave the coc-test shards to main", () => {
    for (const file of ["packages/coc-native/rust/core/src/lib.rs", "packages/coc-desktop/src/main.ts", ".github/workflows/ci.yml"]) {
        const { deps_changed: _deps, ...platforms } = decide("pull_request", ["packages/coc/src/a.ts", file]);
        assert.deepEqual(platforms, { exclude: "[]", coc_test_exclude: MACOS, docs_only: "false" }, file);
    }
});

test("Markdown in the native or desktop packages does not trigger macOS", () => {
    assert.equal(decide("pull_request", ["packages/coc-desktop/AGENTS.md", "packages/coc-native/rust/auth/README.md", "packages/coc/src/a.ts"]).exclude, MACOS);
});

test("a pull request of only Markdown or docs/ is docs-only", () => {
    assert.equal(decide("pull_request", ["README.md", "docs/designs/plan.png", "packages/coc/AGENTS.md"]).docs_only, "true");
    assert.equal(decide("pull_request", ["README.md", "packages/coc/src/a.ts"]).docs_only, "false");
    assert.equal(decide("pull_request", []).docs_only, "false", "an empty file list is never docs-only");
});

test("a pull request audits dependencies only when it changes a manifest or lockfile", () => {
    for (const file of ["package-lock.json", "packages/coc/package.json", "scripts/skillopt/package-lock.json",
        "packages/coc-native/rust/Cargo.lock", "packages/coc-native/rust/auth/Cargo.toml", "scripts/ci-npm-audit.sh", ".github/workflows/ci.yml"]) {
        assert.equal(decide("pull_request", ["packages/coc/src/a.ts", file]).deps_changed, "true", file);
    }
    assert.equal(decide("pull_request", ["packages/coc/src/package.ts", "packages/coc/src/a.json"]).deps_changed, "false");
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isStranded, jobId, parseJobs, strandedJobs } from "./stranded.mjs";

const leg = (name, conclusion, { label = "ubuntu-latest", runner = "GitHub Actions 1" } = {}) =>
    ({ name, conclusion, labels: [label], runner_name: runner });
const stranded = (name) => leg(name, "cancelled", { label: "macos-15", runner: "" });

test("only a cancelled macOS leg without a runner is stranded", () => {
    assert.ok(isStranded(stranded("coc-native (macos-15)")));
    assert.ok(isStranded({ ...stranded("x"), runner_name: null }));
    assert.ok(!isStranded(leg("x", "cancelled", { label: "macos-15" })), "a leg that got a runner and was cancelled is a real cancellation");
    assert.ok(!isStranded(leg("x", "failure", { label: "macos-15", runner: "" })));
    assert.ok(!isStranded(leg("x", "cancelled", { label: "windows-latest", runner: "" })), "only the macOS pool is short");
});

test("legs map to their workflow job id", () => {
    assert.equal(jobId({ name: "coc-native (macos-15)" }), "coc-native");
    assert.equal(jobId({ name: "coc-test (ubuntu-latest, 3)" }), "coc-test");
    assert.equal(jobId({ name: "lint" }), "lint");
});

test("a job counts as stranded only when every unsuccessful leg was", () => {
    assert.deepEqual(strandedJobs([
        leg("coc-native (ubuntu-latest)", "success"),
        stranded("coc-native (macos-15)"),
        stranded("forge-test (macos-15)"),
        leg("forge-test (windows-latest)", "failure", { label: "windows-latest" }),
        leg("lint", "success"),
        leg("e2e (1)", "skipped"),
    ]), ["coc-native"]);
    assert.deepEqual(strandedJobs([leg("lint", "success")]), []);
});

test("the CLI reads the API's one-object-per-line output", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "stranded-"));
    const file = path.join(dir, "jobs.json");
    writeFileSync(file, [leg("coc-native (ubuntu-latest)", "success"), stranded("coc-native (macos-15)")].map((j) => JSON.stringify(j)).join("\n") + "\n");
    assert.equal(parseJobs("").length, 0);
    const script = fileURLToPath(new URL("./stranded.mjs", import.meta.url));
    const needs = spawnSync(process.execPath, [script, "needs", file], { encoding: "utf8" });
    assert.equal(needs.stdout.trim(), '["coc-native"]');
});

test("a stranded macOS addon also covers the macOS jobs that waited for it", () => {
    assert.deepEqual(strandedJobs([stranded("coc-native-macos (macos-15)")]),
        ["coc-desktop-test-macos", "coc-native-macos", "coc-test-macos", "forge-test-macos"]);
    assert.deepEqual(strandedJobs([stranded("coc-server-macos (macos-15)")]),
        ["coc-desktop-test-macos", "coc-server-macos", "coc-test-macos", "forge-test-macos"]);
    assert.deepEqual(strandedJobs([leg("coc-native-macos (macos-15)", "failure", { label: "macos-15" })]), [],
        "a macOS addon that failed for real covers nothing");
});

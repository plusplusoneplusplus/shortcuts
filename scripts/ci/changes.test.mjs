import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./changes.sh", import.meta.url));
const MACOS = '[{"os":"macos-15"}]';
const MACOS_WINDOWS = '[{"os":"macos-15"},{"os":"windows-latest"}]';

function decide(event, files = [], lines = [], env = {}) {
    const dir = mkdtempSync(join(tmpdir(), "changes-"));
    const linesFile = join(dir, "lines");
    writeFileSync(linesFile, lines.join("\n"));
    const result = spawnSync("bash", [script, event, linesFile], { input: files.join("\n"), encoding: "utf8", env: { ...process.env, DRAFT: "", ...env } });
    rmSync(dir, { recursive: true, force: true });
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(result.stdout.trim().split("\n").map((line) => line.split(/=(.*)/s).slice(0, 2)));
}

test("main covers every platform and suite", () => {
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
        assert.deepEqual(decide(event, [], [], { MACOS: event === "workflow_dispatch" ? "true" : "" }), { exclude: "[]", coc_test_windows: "true", docs_only: "false", deps_changed: "true", full: "true", rust_changed: "true", monaco_kit: "all", wsl: "true", skippable: "[]", macos: "true", windows: "true", coc_test_macos: "true" });
    }
});

test("a pull request outside the native and desktop packages skips macOS", () => {
    assert.deepEqual(decide("pull_request", ["packages/coc/src/server.ts", "packages/forge/src/index.ts"]),
        { exclude: MACOS, coc_test_windows: "false", docs_only: "false", deps_changed: "false", full: "true", rust_changed: "false", monaco_kit: "none", wsl: "false", skippable: '["dependency-security","native-rust-checks","wsl-sandbox-test","macos-go","coc-native-macos","coc-server-macos","native-rust-checks-macos","forge-test-macos","coc-desktop-test-macos","coc-test-macos","coc-test-windows"]', macos: "false", windows: "true", coc_test_macos: "false" });
});

test("native, desktop and workflow changes run macOS, but leave the coc-test shards to main", () => {
    for (const file of ["packages/coc-native/rust/core/src/lib.rs", "packages/coc-desktop/src/main.ts", "packages/coc-native/src/devtunnel/host.ts", ".github/workflows/ci.yml"]) {
        const { deps_changed: _deps, full: _full, rust_changed: _rust, monaco_kit: _monaco, wsl: _wsl, skippable: _skip, macos: _macos, windows: _windows, coc_test_macos: _cocTestMacos, ...platforms } = decide("pull_request", ["packages/coc/src/a.ts", file]);
        assert.deepEqual(platforms, { exclude: "[]", coc_test_windows: String(file === ".github/workflows/ci.yml" || file.startsWith("packages/coc-")), docs_only: "false" }, file);
    }
});

test("Markdown in the native or desktop packages does not trigger macOS", () => {
    assert.equal(decide("pull_request", ["packages/coc-desktop/AGENTS.md", "packages/coc-native/sdks/auth-sdk/README.md", "packages/coc/src/a.ts"]).exclude, MACOS);
});

test("a pull request of only Markdown or docs/ is docs-only", () => {
    assert.equal(decide("pull_request", ["README.md", "docs/designs/plan.png", "packages/coc/AGENTS.md"]).docs_only, "true");
    assert.equal(decide("pull_request", ["README.md", "packages/coc/src/a.ts"]).docs_only, "false");
    assert.equal(decide("pull_request", []).docs_only, "false", "an empty file list is never docs-only");
});

test("a pull request audits dependencies only when it changes a manifest or lockfile", () => {
    for (const file of ["package-lock.json", "packages/coc/package.json",
        "packages/coc-native/rust/Cargo.lock", "packages/coc-native/sdks/auth-sdk/Cargo.toml", "scripts/ci-npm-audit.sh", ".github/workflows/ci.yml"]) {
        assert.equal(decide("pull_request", ["packages/coc/src/a.ts", file]).deps_changed, "true", file);
    }
    assert.equal(decide("pull_request", ["packages/coc/src/package.ts", "packages/coc/src/a.json"]).deps_changed, "false");
});

test("a pull request runs the Windows coc-test shards only for Windows-sensitive changes", () => {
    const code = ["packages/coc/src/server/routes.ts"];
    assert.equal(decide("pull_request", code, ["+const total = a + b;", "-const total = a - b;"]).coc_test_windows, "false");
    for (const file of ["packages/coc-native/src/index.ts", "packages/coc-desktop/src/main.ts", ".github/workflows/ci.yml",
        "package-lock.json", "packages/coc/package.json", "scripts/install.ps1", ".gitattributes"]) {
        assert.equal(decide("pull_request", [...code, file]).coc_test_windows, "true", file);
    }
    for (const line of ["+const file = path.join(root, name);", "-import path from 'node:path';", "+if (process.platform === 'win32') {",
        "+const child = spawn(cmd, args);", "+import { execFile } from 'node:child_process';", "+  shell: true,", "+text.split('\\r\\n')",
        "+const home = os.homedir();", "+fileURLToPath(url)", "+fs.chmodSync(p, 0o755)", "+process.env.APPDATA", "<<no patch>>"]) {
        assert.equal(decide("pull_request", code, [line]).coc_test_windows, "true", line);
    }
});

test("Markdown alone never runs the Windows coc-test shards", () => {
    assert.equal(decide("pull_request", ["packages/coc-native/README.md", "packages/coc/src/a.ts"], ["+const x = 1;"]).coc_test_windows, "false");
});

test("a draft pull request runs the fast tier: Linux only, no full-tier jobs", () => {
    for (const file of ["packages/coc/src/a.ts", "packages/coc-native/rust/core/src/lib.rs", ".github/workflows/ci.yml"]) {
        const draft = decide("pull_request", [file], ["+const p = path.join(a, b);"], { DRAFT: "true" });
        assert.deepEqual({ exclude: draft.exclude, coc_test_windows: draft.coc_test_windows, full: draft.full, macos: draft.macos, windows: draft.windows },
            { exclude: MACOS_WINDOWS, coc_test_windows: "false", full: "false", macos: "false", windows: "false" }, file);
    }
    assert.equal(decide("pull_request", ["package-lock.json"], [], { DRAFT: "true" }).deps_changed, "true", "drafts still audit changed dependencies");
    assert.equal(decide("pull_request", ["packages/coc/src/a.ts"], [], { DRAFT: "false" }).full, "true", "a ready pull request runs the full tier");
    assert.equal(decide("push", [], [], { DRAFT: "true" }).full, "true", "only pull requests are ever drafts");
});

test("a pull request runs the Rust suites only when it changes the Rust sources", () => {
    for (const file of ["packages/coc-native/sdks/addon/src/lib.rs", "packages/coc-native/rust/Cargo.lock", "scripts/ci/native-rust-checks.sh", ".github/workflows/ci.yml"]) {
        const out = decide("pull_request", ["packages/coc/src/a.ts", file]);
        assert.equal(out.rust_changed, "true", file);
        assert.ok(!JSON.parse(out.skippable).includes("native-rust-checks"), file);
    }
    for (const files of [["packages/coc-native/src/index.ts"], ["packages/coc-native/rust/README.md"], ["packages/coc/src/a.ts"]]) {
        const out = decide("pull_request", files);
        assert.equal(out.rust_changed, "false", files.join());
        assert.ok(JSON.parse(out.skippable).includes("native-rust-checks"), files.join());
    }
});

test("a pull request runs monaco-kit only when it or the dependencies change, off Linux only when Windows-sensitive", () => {
    for (const files of [["packages/coc/src/a.ts"], ["packages/coc-dashboard/src/react/shared/file-viewer/MonacoFileEditor.tsx"], ["packages/monaco-kit/AGENTS.md"]]) {
        assert.equal(decide("pull_request", files, ["+const p = path.join(a, b);"]).monaco_kit, "none", files.join());
    }
    for (const file of ["packages/monaco-kit/src/CodeEditor.tsx", "packages/monaco-kit/test/leanLanguage.test.ts", "packages/monaco-kit/vitest.config.ts"]) {
        assert.equal(decide("pull_request", [file], ["+const total = a + b;"]).monaco_kit, "linux", file);
        assert.equal(decide("pull_request", [file], ["+if (process.platform === 'win32') {"]).monaco_kit, "all", file);
    }
    for (const file of ["package-lock.json", "packages/monaco-kit/package.json", ".github/workflows/ci.yml"]) {
        assert.equal(decide("pull_request", ["packages/coc/src/a.ts", file]).monaco_kit, "all", file);
    }
    assert.equal(decide("pull_request", ["scripts/ci/changes.sh"], ["+x=1"]).monaco_kit, "linux");
});

test("a pull request runs the WSL suites only when it changes what they cover, and never as a draft", () => {
    for (const file of ["packages/coc/src/agents/wsl/wsl-agent.ts", "packages/coc/src/agents/codex-sdk-service.ts", "packages/coc/src/server/sandboxes/sandbox-manager.ts",
        "packages/coc-native/rust/base/src/workspace.rs", "packages/coc-native/rust/core/src/sandbox_manager.rs", "packages/coc-native/rust/server/src/wsl_agent.rs",
        "packages/coc-native/rust/core/src/sandboxes/engine.rs", "packages/coc-native/rust/server/src/sandbox_setup.rs", "packages/coc/test/conformance/rust-front-wsl-sandboxes.conformance.test.ts", "package-lock.json", ".github/workflows/ci.yml"]) {
        const out = decide("pull_request", ["packages/coc/src/a.ts", file]);
        assert.equal(out.wsl, "true", file);
        assert.ok(!JSON.parse(out.skippable).includes("wsl-sandbox-test"), file);
        assert.equal(decide("pull_request", [file], [], { DRAFT: "true" }).wsl, "false", file);
    }
    const out = decide("pull_request", ["packages/coc/src/agents/types.ts", "packages/coc/src/server/sandboxes/README.md"]);
    assert.equal(out.wsl, "false");
    assert.ok(JSON.parse(out.skippable).includes("wsl-sandbox-test"));
});

test("a manual run with its macos input off skips the macOS legs and lets them skip", () => {
    const out = decide("workflow_dispatch", [], [], { MACOS: "false" });
    assert.deepEqual({ exclude: out.exclude, macos: out.macos, coc_test_macos: out.coc_test_macos, windows: out.windows, coc_test_windows: out.coc_test_windows, full: out.full },
        { exclude: MACOS, macos: "false", coc_test_macos: "false", windows: "true", coc_test_windows: "true", full: "true" });
    assert.deepEqual(JSON.parse(out.skippable), ["macos-go", "coc-native-macos", "coc-server-macos", "native-rust-checks-macos", "forge-test-macos", "coc-desktop-test-macos", "coc-test-macos"]);
    assert.equal(decide("schedule", [], [], { MACOS: "false" }).macos, "true", "only a manual run reads the input");
});

// macos-go holds a pull request's macOS jobs back until Linux passed. When it
// fails because Linux did, the gate must not let it, or the macOS jobs behind
// it, skip: a pull request whose macOS never ran never gets a green ci.
test("macOS and its macos-go wait may skip only when macOS is off", () => {
    const on = JSON.parse(decide("pull_request", ["packages/coc-native/rust/core/src/lib.rs"]).skippable);
    for (const job of ["macos-go", "coc-native-macos", "coc-server-macos", "native-rust-checks-macos", "forge-test-macos", "coc-desktop-test-macos"]) {
        assert.ok(!on.includes(job), `${job} must not skip on a pull request that runs macOS`);
    }
    const noRust = JSON.parse(decide("pull_request", ["packages/coc-desktop/src/main.ts"]).skippable);
    assert.ok(noRust.includes("native-rust-checks-macos") && !noRust.includes("macos-go"), "the Rust suites skip on macOS too when the Rust sources are unchanged");
    for (const event of ["push", "schedule"]) assert.deepEqual(JSON.parse(decide(event).skippable), []);
});

test("a manual run without a macos input value fails instead of guessing", () => {
    const result = spawnSync("bash", [script, "workflow_dispatch"], { input: "", encoding: "utf8", env: { ...process.env, MACOS: "" } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /workflow_dispatch needs MACOS=true or MACOS=false/);
});
